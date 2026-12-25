import { vi } from "vitest";
import type { Kysely } from "kysely";
import { createPostgresDatabase, ensureBugCardSchema, ensurePostgresSchema } from "../../adapters/postgres/database.js";
import type { DatabaseSchema } from "../../adapters/postgres/schema.js";
import { PostgresBugCardStore } from "../../adapters/postgres/bug-card-store.js";
import { createDevDescriptionSync } from "../../application/services/bug-card-meegle.service.js";
import { createBugCardController } from "./bug-card.controller.js";
import { MeegleAPIError } from "../../adapters/meegle/meegle-client.js";
import { MEEGLE_PRODUCTION_BUG_API_NAME } from "../../domain/meegle-workitem-types.js";
import { sampleBugCard } from "../../domain/bug-card-fixtures.js";
import type { Modules } from "../lark-auth/web-workspace-access.js";
import { testAccess } from "../lark-auth/workspace-fixtures.test-support.js";

// Issue #43 acceptance on a real PostgreSQL: the real store behind the real controller.
// Only a disposable local octo_eval_test database is allowed, same guard as the other integration tests.
const uri = process.env.OCTO_EVAL_TEST_POSTGRES_URI;
const run = uri ? describe : describe.skip;

const access = (roles: string[], modules: Partial<Modules>) => ({ ...testAccess(modules), roles });
const sessions: Record<string, unknown> = {
  s1: { ok: true, workspaceAccess: access(["pm"], { ticket: 2 }), masterUserId: "support-1", baseUrl: "https://open.larksuite.com", user: { larkName: "Support One" } },
  s2: { ok: true, workspaceAccess: access(["pm"], { ticket: 2 }), masterUserId: "support-2", baseUrl: "https://open.larksuite.com", user: { larkName: "Support Two" } },
  ops: { ok: true, workspaceAccess: access(["devops"], { ticket: 2, meegle: 1 }), masterUserId: "ops-1", baseUrl: "https://open.larksuite.com", user: { larkName: "Ops One" } },
  dev: { ok: true, workspaceAccess: access(["dev"], { ticket: 1, meegle: 1 }), masterUserId: "dev-1", baseUrl: "https://open.larksuite.com", user: { larkName: "Dev One" } },
};
const cookie = (name: string) => `octo_web_session=${name}`;
const content = (extra: Record<string, unknown> = {}) => ({ ...structuredClone(sampleBugCard), ...extra });
const NOW = "2026-12-10T02:00:00.000Z"; // 2026-12-10 10:00 Beijing

run("Bug card / real PostgreSQL acceptance", () => {
  let db: Kysely<DatabaseSchema>;
  let store: PostgresBugCardStore;
  let controller: ReturnType<typeof createBugCardController>;
  const run1 = Date.now().toString(36);
  let tables = [`acc-${run1}`, `queue-${run1}`].map((baseId) => ({ baseId, tableId: "tbl" }));
  const ticket = (name: string) => ({ baseId: `acc-${run1}`, tableId: "tbl", recordId: `${name}-${run1}` });
  const q = (t: { baseId: string; tableId: string }) => ({ baseId: t.baseId, tableId: t.tableId });
  /** The ticket as synced from Lark; a card can only be saved for a synced Bug. */
  const syncTicket = (t: ReturnType<typeof ticket>, issueType = "Bug") => db.insertInto("lark_base_ticket_syncs").values({
    base_id: t.baseId, table_id: t.tableId, record_id: t.recordId, title: "Ticket", ticket_status: "Open", fields_json: "{}", shared_url: null,
    created_time: NOW, source_updated_at: NOW, synced_at: NOW, last_seen_at: NOW, stale: false, issue_type: issueType,
  }).onConflict((oc) => oc.columns(["base_id", "table_id", "record_id"]).doNothing()).execute();
  const save = async (as: string, t: ReturnType<typeof ticket>, body: Record<string, unknown>) => {
    await syncTicket(t);
    return saveOnly(as, t, body);
  };
  const saveOnly = (as: string, t: ReturnType<typeof ticket>, body: Record<string, unknown>) =>
    controller.saveCard({ cookieHeader: cookie(as), recordId: t.recordId, body: { baseId: t.baseId, tableId: t.tableId, actionRunId: `run-${Math.random()}`, ...body } });
  const review = (as: string, cardId: string, body: Record<string, unknown>) =>
    controller.createReview({ cookieHeader: cookie(as), cardId, body: { actionRunId: `rev-${Math.random()}`, ...body } });
  const load = (as: string, t: ReturnType<typeof ticket>) => controller.loadCard({ cookieHeader: cookie(as), recordId: t.recordId, query: q(t) });
  const data = (result: { body: unknown }) => (result.body as { data: any }).data;
  const errorOf = (result: { body: unknown }) => (result.body as { error: { errorCode: string } }).error.errorCode;

  beforeAll(async () => {
    const url = new URL(uri!);
    if (!["localhost", "127.0.0.1"].includes(url.hostname) || !url.pathname.startsWith("/octo_eval_test")) throw new Error("Use a disposable local octo_eval_test database.");
    db = createPostgresDatabase(uri!);
    await ensurePostgresSchema(db);
    await ensureBugCardSchema(db);
    store = new PostgresBugCardStore(db);
    // The other tests do not look at Meegle; the Description2 test builds its own controller with a fake client.
    controller = createBugCardController({ store, now: () => NOW, ticketTables: async () => tables, syncDevDescription: async () => ({ status: "skipped", reason: "no_workitem" }),
      resolveSession: async (token) => (token && sessions[token]) as never ?? { ok: false, errorCode: "WEB_SESSION_REQUIRED", errorMessage: "请登录" } });
  }, 30_000);
  afterAll(async () => { await db?.destroy(); });

  it("save, reload, revision conflict, unchanged save, validation, sensitive content (AC1)", async () => {
    const t = ticket("save");
    const first = await save("s1", t, { expectedRevision: 0, ticketNo: "2602", content: content() });
    expect(first.statusCode).toBe(200);
    expect(data(first).card.currentRevision).toBe(1);
    expect(data(await load("s1", t)).current.content).toEqual(content());

    expect(data(await save("s1", t, { expectedRevision: 1, content: content() })).changed).toBe(false); // unchanged
    expect(data(await load("s1", t)).revisions).toHaveLength(1);

    expect(data(await save("s2", t, { expectedRevision: 1, content: content({ summary: "EU 全部仓库" }) })).card.currentRevision).toBe(2);
    const stale = await save("s1", t, { expectedRevision: 1, content: content({ summary: "我的版本" }) });
    expect(stale.statusCode).toBe(409);
    expect(errorOf(stale)).toBe("BUG_CARD_REVISION_CONFLICT");

    const missing = await save("s1", ticket("missing"), { expectedRevision: 0, content: content({ summary: "" }) });
    expect([missing.statusCode, errorOf(missing)]).toEqual([400, "BUG_CARD_INVALID"]);
    const secret = await save("s1", ticket("secret"), { expectedRevision: 0, content: content({ summary: "连 postgres://odoo:s3cret@db:5432/prod" }) });
    expect([secret.statusCode, errorOf(secret)]).toEqual([422, "BUG_CARD_SENSITIVE_CONTENT"]);
    expect((await load("s1", ticket("secret"))).body).toEqual({ ok: true, data: { card: null, ticketIssueType: "Bug" } });

    // Only a synced Bug may have a card, also when the API is called directly.
    const unknown = ticket("unknown"), story = ticket("story");
    await syncTicket(story, "User Story");
    for (const refused of [unknown, story]) {
      const result = await saveOnly("s1", refused, { expectedRevision: 0, content: content() });
      expect([result.statusCode, errorOf(result)]).toEqual([409, "BUG_CARD_NOT_APPLICABLE"]);
      expect(data(await load("s1", refused)).card).toBeNull();
    }
  });

  it("login and role checks (401 / 403)", async () => {
    const t = ticket("auth");
    const anonymous = await save("nobody", t, { expectedRevision: 0, content: content() });
    expect([anonymous.statusCode, errorOf(anonymous)]).toEqual([401, "WEB_SESSION_REQUIRED"]);
    const dev = await save("dev", t, { expectedRevision: 0, content: content() });
    expect(dev.statusCode).toBe(403);
    expect((await load("dev", t)).statusCode).toBe(200); // reading tickets is enough to read a card
  });

  it("review rules, replay, re-review and locking after review (AC6)", async () => {
    const t = ticket("review");
    const saved = data(await save("s1", t, { expectedRevision: 0, ticketNo: "2700", content: content() }));
    const cardId = saved.card.id as string;
    expect(saved.card.status).toBe("open");

    // A saved card can be reviewed without any Meegle link.
    const opsCard = data(await save("ops", ticket("ops-self"), { expectedRevision: 0, content: content() }));
    const self = await review("ops", opsCard.card.id, { revision: 1, verdict: "accurate" }); // Meegle access does not let anyone judge their own card
    expect([self.statusCode, errorOf(self)]).toEqual([403, "BUG_CARD_SELF_REVIEW_FORBIDDEN"]);
    expect(data(await controller.loadCard({ cookieHeader: cookie("ops"), recordId: ticket("ops-self").recordId, query: q(ticket("ops-self")) })).viewer).toEqual({ isCreator: true, canReview: false });
    expect(data(await load("s1", t)).viewer).toEqual({ isCreator: true, canReview: false });
    expect(data(await load("s2", t)).viewer).toEqual({ isCreator: false, canReview: false }); // without Meegle: read and edit, but not judge
    expect(data(await load("dev", t)).viewer).toEqual({ isCreator: false, canReview: true });
    const pmReview = await review("s2", cardId, { revision: 1, verdict: "accurate" });
    expect([pmReview.statusCode, errorOf(pmReview)]).toEqual([403, "WORKSPACE_ACCESS_DENIED"]);

    // s2 edits the card (not the creator) while it is still open; the developer may still review it.
    const edited = data(await save("s2", t, { expectedRevision: 1, content: content({ summary: "EU" }) }));
    expect(edited.card.currentRevision).toBe(2);
    const old = await review("dev", cardId, { revision: 1, verdict: "accurate" });
    expect([old.statusCode, errorOf(old)]).toEqual([409, "BUG_CARD_REVISION_STALE"]);

    const partial = await review("dev", cardId, { revision: 2, verdict: "partial", deviationTags: ["module_misplaced", "module_misplaced"], note: "模块偏了", actionRunId: `same-run-${run1}` });
    expect(partial.statusCode).toBe(200);
    const replay = await review("dev", cardId, { revision: 2, verdict: "partial", deviationTags: ["module_misplaced"], note: "模块偏了", actionRunId: `same-run-${run1}` });
    expect(data(replay).replayed).toBe(true);
    expect(data(await load("s2", t)).reviews).toHaveLength(1);

    expect(data(await review("dev", cardId, { revision: 2, verdict: "accurate", deviationTags: ["not_code_bug"] })).review.deviationTags).toEqual([]); // ✅ drops tags
    const detail = data(await load("s2", t));
    expect(detail.reviews).toHaveLength(2); // re-review appends
    expect(detail.reviews.every((r: { reviewerRole?: string }) => r.reviewerRole === "dev")).toBe(true); // the reviewer's role is recorded
    expect(detail.card.status).toBe("reviewed");

    // After a review the card is locked: a changed save is refused and the stored revision stays.
    const locked = await save("s1", t, { expectedRevision: 2, content: content({ summary: "EU+UK" }) });
    expect([locked.statusCode, errorOf(locked)]).toEqual([409, "BUG_CARD_LOCKED"]);
    const after = data(await load("s1", t));
    expect(after.card).toMatchObject({ status: "reviewed", currentRevision: 2 });
    expect(after.reviews.map((r: { revision: number }) => r.revision)).toEqual([2, 2]);
    // Saving the same content again is not an edit, so a retried request stays harmless.
    expect(data(await save("s1", t, { expectedRevision: 2, content: content({ summary: "EU" }) })).changed).toBe(false);
  });

  it("refuses a review from an old page once the card's table was removed from the team, and leaves the card open", async () => {
    const t = ticket("revoked");
    const cardId = data(await save("s1", t, { expectedRevision: 0, content: content() })).card.id;
    const keep = tables;
    tables = tables.filter((table) => table.baseId !== t.baseId);
    try {
      const refused = await review("dev", cardId, { revision: 1, verdict: "accurate" });
      expect([refused.statusCode, errorOf(refused)]).toEqual([404, "BUG_CARD_NOT_FOUND"]);
    } finally { tables = keep; }
    const after = data(await load("dev", t));
    expect(after.card.status).toBe("open");
    expect(after.reviews).toEqual([]);
    expect((await review("dev", cardId, { revision: 1, verdict: "accurate" })).statusCode).toBe(200);
  });

  it("queue filters and counts follow the open/reviewed model (AC5)", async () => {
    const stat = { baseId: `queue-${run1}`, tableId: "tbl" };
    const mk = async (name: string, regions: string[], verdict?: "accurate" | "partial" | "wrong", tags: string[] = []) => {
      const t = { ...stat, recordId: `${name}-${run1}` };
      const saved = data(await save("s1", t, { expectedRevision: 0, ticketNo: name, content: content({ scope: { regions } }) }));
      if (verdict) await review("dev", saved.card.id, { revision: 1, verdict, deviationTags: tags });
    };
    await mk("q-a", ["eu"], "accurate");
    await mk("q-b", ["uk"], "partial", ["module_misplaced", "insufficient_evidence"]);
    await mk("q-c", ["eu", "us"], "wrong", ["root_cause_wrong"]);
    await mk("q-d", ["us"]); // saved, waiting for review
    const scope = `${stat.baseId}/${stat.tableId}`;
    const queue = (query: Record<string, string> = {}) => controller.listCards({ cookieHeader: cookie("s2"), query: { scope, limit: "200", ...query } }).then(data);
    expect((await queue()).items).toHaveLength(4);
    expect((await queue()).counts).toMatchObject({ pending: 1, reviewed: 3, accurate: 1, partial: 1, wrong: 1 });
    expect((await queue({ reviewStatus: "pending" })).items).toHaveLength(1);
    expect((await queue({ reviewStatus: "reviewed" })).items).toHaveLength(3);
    expect((await queue({ verdict: "partial" })).items).toHaveLength(1);
    expect((await queue({ region: "us" })).items).toHaveLength(2);
    expect((await queue({ reviewStatus: "draft" }).catch(() => undefined))).toBeUndefined(); // the old draft status is gone
  });

  it("linking the Meegle workitem keeps the card open and shows the link", async () => {
    const t = ticket("link");
    const saved = data(await save("s1", t, { expectedRevision: 0, content: content() }));
    await store.linkMeegle(saved.card.id, { projectKey: "p", typeKey: MEEGLE_PRODUCTION_BUG_API_NAME, workitemId: "w-link", link: "https://meegle.example/link", createdAt: NOW }, NOW);
    expect(data(await load("s1", t)).card).toMatchObject({ status: "open", meegle: { workitemId: "w-link", link: "https://meegle.example/link" } });
  });

  it("finds the card by its Meegle workitem and returns null for an unlinked one", async () => {
    const t = ticket("by-meegle");
    const saved = data(await save("s1", t, { expectedRevision: 0, content: content() }));
    const read = (workitemId: string) => controller.loadCardByMeegle({ cookieHeader: cookie("dev"), query: { projectKey: "proj-x", workitemId } }).then(data);
    expect((await read(`w-${run1}`)).card).toBeNull();
    await store.linkMeegle(saved.card.id, { projectKey: "proj-x", typeKey: MEEGLE_PRODUCTION_BUG_API_NAME, workitemId: `w-${run1}`, link: "https://meegle.example/x", createdAt: NOW }, NOW);
    const found = await read(`w-${run1}`);
    expect(found.card.id).toBe(saved.card.id);
    expect(found.current.content).toEqual(content());
    expect(found.viewer).toEqual({ isCreator: false, canReview: true });
  });

  it("writes the card into Description2 on save, keeps developer text, and recovers after a failure (AC3)", async () => {
    const t = ticket("devdesc");
    await syncTicket(t);
    const field = { value: "" };
    const client = {
      // The words without their signs are close enough here: only the text around the card is compared.
      getWorkitemsWithRichText: vi.fn(async () => [{ id: "w-dd", fields: { multi_texts: [{ field_key: "dev_description",
        field_value: { doc_text: field.value, is_empty: !field.value }, field_value_markdown: { markdown: field.value } }] } }]),
      updateWorkitem: vi.fn(async (_p: string, _t: string, _id: string, pairs: Array<{ markdown: string }>) => { field.value = pairs[0]!.markdown; return {}; }),
    };
    const syncing = createBugCardController({ store, now: () => NOW, ticketTables: async () => tables, syncDevDescription: (input) => createDevDescriptionSync({
      store, createClient: async () => client as never, fieldKeyForType: () => "dev_description", now: () => NOW }).syncTicket(input),
      resolveSession: async (token) => (token && sessions[token]) as never ?? { ok: false, errorCode: "WEB_SESSION_REQUIRED", errorMessage: "请登录" } });
    const put = (as: string, body: Record<string, unknown>) => syncing.saveCard({ cookieHeader: cookie(as), recordId: t.recordId,
      body: { baseId: t.baseId, tableId: t.tableId, actionRunId: `run-${Math.random()}`, ...body } });

    // Saved before the workitem exists: nothing to write yet, and that is not an error.
    const first = await put("s1", { expectedRevision: 0, ticketNo: "TK-9", content: content() });
    expect(data(first).meegleSync).toEqual({ status: "skipped", reason: "no_workitem" });
    const cardId = data(first).card.id as string;

    // The workitem is created and linked: the next sync writes r1.
    await store.linkMeegle(cardId, { projectKey: "p-dd", typeKey: MEEGLE_PRODUCTION_BUG_API_NAME, workitemId: "w-dd", link: "https://meegle.example/p-dd/production_bug/detail/1", createdAt: NOW }, NOW);
    expect(data(await syncing.retryMeegleSync({ cookieHeader: cookie("s1"), recordId: t.recordId, body: { baseId: t.baseId, tableId: t.tableId, actionRunId: "retry-1" } })).meegleSync)
      .toEqual({ status: "synced", revision: 1 });
    expect(field.value).toContain("—— Bug 卡片 r1");

    // A developer writes around the segment; the next save replaces only the segment.
    field.value = `研发先看了库存\n\n${field.value}\n\n研发结论：已修复`;
    const second = await put("s1", { expectedRevision: 1, content: content({ summary: "EU 全部仓库" }) });
    expect(data(second).meegleSync).toEqual({ status: "synced", revision: 2 });
    expect(field.value.startsWith("研发先看了库存")).toBe(true);
    expect(field.value.endsWith("研发结论：已修复")).toBe(true);
    expect(field.value).toContain("r2（");
    expect(field.value).not.toContain("r1（");
    expect(data(second).card.meegle).toMatchObject({ syncStatus: "synced", syncedRevision: 2 });

    // Meegle fails: the save still succeeds, the card shows 未同步, and the retry writes it.
    client.updateWorkitem.mockRejectedValueOnce(new MeegleAPIError("MEEGLE 500", 500));
    const third = await put("s1", { expectedRevision: 2, content: content({ summary: "EU+UK" }) });
    expect(third.statusCode).toBe(200);
    expect(data(third).card).toMatchObject({ currentRevision: 3, meegle: { syncStatus: "failed", syncErrorCode: "MEEGLE_UNAVAILABLE", syncedRevision: 2 } });
    const retry = await syncing.retryMeegleSync({ cookieHeader: cookie("s1"), recordId: t.recordId, body: { baseId: t.baseId, tableId: t.tableId, actionRunId: "retry-2" } });
    expect(data(retry).meegleSync).toEqual({ status: "synced", revision: 3 });
    expect(data(retry).card.meegle).toMatchObject({ syncStatus: "synced", syncedRevision: 3 });
    expect(field.value).toContain("r3（");

    // Moved to another workitem: the old "synced" is gone and an ordinary sync writes the card there.
    field.value = "B 的研发笔记";
    await store.linkMeegle(cardId, { projectKey: "p-dd", typeKey: MEEGLE_PRODUCTION_BUG_API_NAME, workitemId: "w-dd-b", link: "https://meegle.example/p-dd/production_bug/detail/2" }, NOW);
    expect((await store.getByTicket(t))?.card.meegle).not.toHaveProperty("syncStatus");
    const moved = await put("s1", { expectedRevision: 3, content: content({ summary: "EU+UK" }) });
    expect(data(moved)).toMatchObject({ changed: false, meegleSync: { status: "synced", revision: 3 } });
    expect(client.updateWorkitem).toHaveBeenLastCalledWith("p-dd", expect.any(String), "w-dd-b", expect.any(Array));
    expect(field.value).toMatch(/^B 的研发笔记[^]*r3（/);

    // After the review the card is locked, so nothing more is written.
    await review("dev", cardId, { revision: 3, verdict: "accurate" });
    const writes = client.updateWorkitem.mock.calls.length;
    expect((await put("s1", { expectedRevision: 3, content: content({ summary: "X" }) })).statusCode).toBe(409);
    expect(client.updateWorkitem.mock.calls.length).toBe(writes);
  });
});
