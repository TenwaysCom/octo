import { OdooDevopsBranchesClientError, type OdooDevopsEnvironment } from "../../adapters/odoo-devops/odoo-devops-branches-client.js";
import { PostgresMessageOutboxStore } from "../../adapters/postgres/message-outbox-store.js";
import { PostgresOdooShBuildStore } from "../../adapters/postgres/odoo-sh-build-store.js";
import { createTestPostgresDatabase } from "../../adapters/postgres/test-db.js";
import { OdooDevopsAuthNotificationService, OdooShSyncNotificationService } from "./odoo-devops-auth-notification.service.js";
import { OdooShBuildRefreshScheduler } from "./odoo-sh-build-refresh-scheduler.js";

async function setup() {
  const { db, pool } = await createTestPostgresDatabase();
  const store = new PostgresOdooShBuildStore(db);
  const outbox = new PostgresMessageOutboxStore(db);
  const getByGithubId = vi.fn().mockResolvedValue({ status: "active", larkId: "ou_user", larkName: "Test" });
  const recipients = { users: { getByGithubId }, recipientGithubLogins: ["test"], chatId: "alert-chat" };
  const failures = new Map<OdooDevopsEnvironment, Error>();
  function scheduler(deployment = "production", threshold = 3, enabled = true) {
    const auth = new OdooDevopsAuthNotificationService({ ...recipients, outbox, sessionFingerprint: "test-fingerprint" });
    const sync = new OdooShSyncNotificationService({ recipients: enabled ? recipients : undefined, store, deployment, threshold });
    return new OdooShBuildRefreshScheduler({
      async refresh(environment) {
        const error = failures.get(environment);
        if (error) throw error;
      },
      notifyAuthFailure: enabled ? (input) => auth.notify(input) : undefined,
      recordCycle: (id, results) => sync.recordCycle(id, results),
    });
  }
  return {
    scheduler, failures, store, getByGithubId,
    messages: () => db.selectFrom("message_outbox").selectAll().execute(),
    async close() { await db.destroy(); await pool.end(); },
  };
}

it("counts scheduled failures by deployment and region across restarts, deduplicates until success, then re-arms", async () => {
  const fixture = await setup();
  const { scheduler, failures, messages } = fixture;
  try {
    const production = scheduler();
    failures.set("eu", new OdooDevopsBranchesClientError("ODOO_DEVOPS_UNAVAILABLE"));
    await production.runCycle();
    failures.set("eu", new Error("timeout / private upstream payload"));
    failures.set("uk", new Error("timeout"));
    await production.runCycle();
    await scheduler("staging", 2).runCycle();
    expect(await messages()).toHaveLength(0);

    failures.set("eu", new SyntaxError("private upstream payload"));
    await scheduler().runCycle();
    const [first] = await messages();
    expect(first.chat_id).toBe("alert-chat");
    expect(first.text).toContain("production");
    expect(first.text).toContain("EU 连续 3 轮");
    expect(first.text).not.toContain("UK");
    expect(first.text).toContain('<at user_id="ou_user">Test</at>');
    expect(JSON.stringify(first)).not.toMatch(/private upstream|timeout|fingerprint/);

    await scheduler("staging", 2).runCycle();
    const staging = (await messages()).find((m) => m.text.includes("staging"));
    expect(staging?.text).toContain("EU 连续 2 轮");
    expect(staging?.text).toContain("UK 连续 2 轮");
    await production.runCycle();
    await scheduler().runCycle();
    expect(await messages()).toHaveLength(3);
    const uk = (await messages()).find((m) => m.text.includes("UK 连续 3 轮"));
    expect(uk?.text).not.toContain("EU");

    failures.delete("eu");
    await production.runCycle();
    failures.set("eu", new Error("502"));
    await production.runCycle();
    await production.runCycle();
    expect(await messages()).toHaveLength(3);
    await production.runCycle();
    const final = await messages();
    expect(final).toHaveLength(4);
    expect(new Set(final.map((m) => m.idempotency_key)).size).toBe(4);
    expect(final.filter((m) => m.text.includes("EU 连续 3 轮"))).toHaveLength(2);
  } finally { await fixture.close(); }
});

it("clears resolved incidents even when alerts are disabled between restarts", async () => {
  const fixture = await setup();
  try {
    const { scheduler, failures, messages } = fixture;
    failures.set("eu", new Error("502"));
    await scheduler(" ", 1).runCycle();
    expect((await messages())[0].text).toContain("development");
    failures.delete("eu");
    failures.set("uk", new Error("502"));
    await scheduler("development", 1, false).runCycle();
    expect(await messages()).toHaveLength(1);
    failures.set("eu", new Error("502"));
    await scheduler("development", 2).runCycle();
    expect(await messages()).toHaveLength(1);
    await scheduler("development", 2).runCycle();
    const rows = await messages();
    expect(rows).toHaveLength(2);
    expect(rows[1].text).toContain("EU 连续 2 轮");
    expect(rows[1].text).toContain("UK 连续 2 轮");
  } finally { await fixture.close(); }
});

it("keeps auth failures on the immediate session alert and independently notifies other failed regions", async () => {
  const fixture = await setup();
  try {
    const { failures, messages, scheduler } = fixture;
    failures.set("eu", new OdooDevopsBranchesClientError("ODOO_DEVOPS_AUTH_REQUIRED"));
    failures.set("us", new OdooDevopsBranchesClientError("ODOO_DEVOPS_AUTH_REQUIRED"));
    failures.set("uk", new SyntaxError("secret error"));
    await scheduler().runCycle();
    const [auth] = await messages();
    expect(auth.text).toContain("登录态失效");
    expect(auth.text).toContain("EU / US");
    for (let i = 0; i < 4; i++) await scheduler().runCycle();
    const rows = await messages();
    expect(rows).toHaveLength(2);
    const sync = rows.find((m) => m.text.includes("定时同步"));
    expect(sync?.text).toContain("UK 连续 3 轮");
    expect(sync?.text).not.toMatch(/EU|US|secret error/);
    failures.set("us", new Error("502"));
    await scheduler().runCycle();
    expect((await messages()).some((m) => m.text.includes("US 连续 6 轮"))).toBe(true);
  } finally { await fixture.close(); }
});

it("retries failed alert preparation without disrupting the next refresh or changing the incident key", async () => {
  const fixture = await setup();
  try {
    const { scheduler, failures, messages, store, getByGithubId } = fixture;
    failures.set("uk", new Error("timeout"));
    const worker = scheduler("staging", 1);
    getByGithubId.mockRejectedValueOnce(new Error("identity unavailable"));
    const queue = vi.spyOn(store, "queueRefreshAlert").mockRejectedValueOnce(new Error("outbox unavailable"));
    await worker.runCycle();
    await worker.runCycle();
    expect(await messages()).toHaveLength(0);
    await worker.runCycle();
    await worker.runCycle();
    expect(queue).toHaveBeenCalledTimes(2);
    expect(queue.mock.calls[0][2].idempotencyKey).toBe(queue.mock.calls[1][2].idempotencyKey);
    expect(await messages()).toHaveLength(1);
  } finally { await fixture.close(); }
});
