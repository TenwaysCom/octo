import { testAccess } from "../lark-auth/workspace-fixtures.test-support.js";
import type { ApprovalScope } from "../lark-auth/web-workspace-access.js";
import express from "express";
import { createServer, type Server } from "node:http";
import { parseApprovalSnapshot } from "../../adapters/lark/approval-snapshot.js";
import { createTestPostgresDatabase } from "../../adapters/postgres/test-db.js";
import { PostgresLarkApprovalEventStore } from "../../adapters/postgres/lark-approval-event-store.js";
import { PostgresLarkApprovalStore } from "../../adapters/postgres/lark-approval-store.js";
import { PostgresPlatformSyncCheckpointStore } from "../../adapters/postgres/platform-sync-checkpoint-store.js";
import { PostgresPlatformSyncStore } from "../../adapters/postgres/platform-sync-store.js";
import { createApprovalEventHealth } from "../../application/services/approval-event-health.js";
import { approvalScopeKey } from "../../application/services/lark-approval-sync.service.js";
import { larkApprovalTaskSchema } from "../../config/platform-sync-config.js";
import type { ApprovalSnapshot } from "../../domain/lark-approval.js";
import { createApiAuthMiddleware } from "../../http/api-auth.js";
import { registerApprovalRoutes } from "./approval.controller.js";

const scope = { tenantKey: "tenant", approvalCode: "definition" };
const root = "/api/web/platform-data/lark-approvals";
const ticket = { kind: "lark-ticket", baseId: "base", tableId: "table", recordId: "record" };
const work = { kind: "meegle-workitem", projectKey: "project", workItemTypeKey: "story", workItemId: "1" };
const startedAt = "2026-01-01T00:00:00.000Z";
const topic = "https://applink.larksuite.com/client/thread/open?chatid=123&threadid=456";
const secondTopic = topic.replace("456", "457");
const source = { baseId: ticket.baseId, tableId: ticket.tableId };
const task = () => larkApprovalTaskSchema.parse({
  ...scope, startAt: startedAt, tickets: source, meegle: [{ projectKey: work.projectKey, workItemTypeKeys: ["story"] }],
  readers: [{ masterUserId: "user", sources: ["lark-approval", "lark-ticket", "meegle-workitem"],
    fields: ["people", "form", "opinions", "comments"], attachments: ["form", "comment", "timeline"],
    aiAllowedFields: ["status", "form.goal", "comments", "raw"] }],
});
const approval = (instanceCode: string): ApprovalSnapshot => ({
  ref: { ...scope, kind: "lark-approval", instanceCode }, serialNumber: "A" + instanceCode,
  requestType: instanceCode === "2" ? "configuration" : "feature", status: "PENDING", startedAt,
  syncedAt: startedAt, updatedAt: startedAt, endedAt: null, title: "Request", sourceUrl: null, supportLink: instanceCode === "1" ? topic : secondTopic,
  system: "ERP,BI", applicant: "applicant-1", requester: "staff", department: "dept", currentNodes: ["Review"],
  form: instanceCode === "2" ? { adjustment: "change" } : { goal: "Export" },
  raw: { secret: "sensitive" }, tasks: [{ taskId: "task", node: "Review", status: "PENDING", handler: "staff", startedAt, endedAt: null }],
  timeline: [{ id: "action", taskId: "task", action: "PASS", handler: "staff", opinion: "private opinion", time: startedAt }],
  comments: [{ id: "post", author: "staff", content: "private comment", time: startedAt }],
  attachments: (["form", "comment", "timeline"] as const).map(ownerType => ({
    ownerType, ownerId: ownerType === "comment" ? "post" : ownerType === "timeline" ? "action" : "widget",
    attachmentId: ownerType + instanceCode, name: "文件.png", mimeType: null, size: null,
  })),
});

describe("approval web contract with isolated platform snapshots", () => {
  let server: Server;
  let base: string;
  let fixture: Awaited<ReturnType<typeof createTestPostgresDatabase>>;
  let config: ReturnType<typeof task>;
  let grants: ApprovalScope & { sources: string[] };
  let store: PostgresLarkApprovalStore;
  let platform: PostgresPlatformSyncStore;
  const image = Buffer.from("89504e470d0a1a0a", "hex");
  const download = vi.fn(async () => ({ mimeType: "image/png", bytes: image }));
  const get = (path = "", params: Record<string, string> = {}, session = "valid") =>
    fetch(base + root + path + "?" + new URLSearchParams({ ...scope, ...params }),
      { headers: { Cookie: "octo_web_session=" + session, "master-user-id": "ignored" } });
  const related = (ref: unknown) => fetch(base + "/api/web/platform-data/related-objects/query", {
    method: "POST", headers: { Cookie: "octo_web_session=valid", "Content-Type": "application/json" }, body: JSON.stringify({ ref }),
  });
  const addTicket = (recordId: string, fields: Record<string, string>) => platform.upsertLarkBaseTicket({
    ...source, title: "Ticket", record: { record_id: recordId, fields },
  });
  beforeEach(async () => {
    vi.stubEnv("MEEGLE_BASE_URL", "https://project.larksuite.com");
    vi.stubEnv("LARK_BASE_WORKFLOW_CONFIG_PATH", "does-not-exist");
    fixture = await createTestPostgresDatabase();
    config = task();
    grants = { fields: ["people","form","opinions","comments"], attachments: ["form","comment","timeline"], sources: ["lark-approval","lark-ticket","meegle-workitem"], aiAllowedFields: ["status","form.goal"] };
    const { db } = fixture;
    store = new PostgresLarkApprovalStore(db);
    platform = new PostgresPlatformSyncStore(db);
    for (const code of ["2", "1"]) await store.upsert(approval(code));
    const now = new Date().toISOString();
    await new PostgresPlatformSyncCheckpointStore(db).createIfMissing({
      platform: "lark", scopeKey: approvalScopeKey(scope), lastSuccessAt: now, watermarkUpdatedAt: now, watermarkTiebreaker: "",
    });
    await addTicket(ticket.recordId, { "Lark Message Link": topic, "lark审批单号": "A2", "meegle链接": "https://project.larksuite.com/project/story/detail/1" });
    await platform.upsertMeegleWorkitem({ ...work, workitem: { id: "1", key: "1", type: "story", name: "Item", status: "Open",
      fields: { "Lark Record Link": "" } } });
    const app = express();
    app.use(express.json(), createApiAuthMiddleware());
    registerApprovalRoutes(app, {
      session: async token => token === "missing"
        ? { ok: false, errorCode: "REJECT", errorMessage: "private" }
        : { ok: true, role: "pm",
          workspaceAccess: testAccess(token === "denied" ? {} : {
            approval: grants.sources.includes("lark-approval") ? 1 : 0,
            ticket: grants.sources.includes("lark-ticket") ? 1 : 0,
            meegle: grants.sources.includes("meegle-workitem") ? 1 : 0,
          }),
          approvalScope: { fields: grants.fields, attachments: grants.attachments, aiAllowedFields: grants.aiAllowedFields }, tenantKey: token === "wrong" ? "other" : "tenant",
          masterUserId: "user", baseUrl: "https://example.org", user: {} },
      task: async () => config, database: () => db, download,
    });
    server = createServer(app);
    await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
    base = "http://127.0.0.1:" + (server.address() as { port: number }).port;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    download.mockClear();
    server?.closeAllConnections();
    server?.close();
    await fixture.db.destroy();
    await fixture.pool.end();
  });

  it("checks real cookie routing, full scope, strict DTOs and role before a scoped read", async () => {
    for (const [cookie, status] of [["missing", 401], ["denied", 403], ["wrong", 403]] as const) {
      const response = await get("", {}, cookie);
      expect(response.status).toBe(status);
      expect(await response.json()).toMatchObject({ ok: false, error: { code: expect.any(String), message: expect.any(String), layer: "server" } });
    }
    const invalid: Record<string, string>[] = [{ limit: "101" }, { startedFrom: "2026-01-01" }, { startedTo: startedAt, startedFrom: startedAt }, { extra: "x" }];
    for (const params of invalid) {
      expect((await get("", params)).status).toBe(400);
    }
    expect((await get("/1", { tenantKey: "other" })).status).toBe(404);
    expect((await related({ ...ticket, tableId: undefined })).status).toBe(400);
    for (const ref of [{ ...approval("1").ref, approvalCode: "other" }, { ...ticket, tableId: "other" }, { ...work, projectKey: "other" }]) {
      expect((await related(ref)).status).toBe(404);
    }
    expect(config).not.toHaveProperty("readers");
    expect((await get()).status).toBe(200);
  });

  it("filters before totals with stable ties, literal search, time boundaries and independent applications", async () => {
    const first = await (await get("", { limit: "1" })).json();
    expect(first.data).toMatchObject({ total: 2, hasMore: true, items: [{ serialNumber: "A1", ticketCount: 1, workItemCount: 1 }] });
    expect((await (await get("", { offset: "1" })).json()).data).toMatchObject({ hasMore: false, items: [{ serialNumber: "A2" }] });
    const params = { q: "ExpOrt", requestType: "feature", status: "PENDING", system: "BI", applicantId: "applicant-1",
      startedFrom: "2026-01-01T08:00:00+08:00", startedTo: "2026-01-01T00:01:00Z", linkState: "linked" };
    expect((await (await get("", params)).json()).data.total).toBe(1);
    expect((await (await get("", { q: "%" })).json()).data.total).toBe(0);
    expect((await (await get("", { startedTo: startedAt })).json()).data.total).toBe(0);
    expect((await (await get("", { q: "A2", linkState: "unlinked" })).json()).data.total).toBe(1);
    const a = (await (await get("/1")).json()).data;
    expect(a).toMatchObject({ form: { goal: "Export" }, timeline: [{ opinion: "private opinion" }], comments: [{ content: "private comment" }],
      aiAllowedFields: ["status", "form.goal"] });
    const { supportLink, ...rest } = a;
    expect(supportLink).toBe(topic);
    expect(JSON.stringify(rest)).not.toMatch(/sensitive|threadid/);
    expect((await (await get("/2")).json()).data.form).toEqual({ adjustment: "change" });
    const changed = { ...approval("1"), syncedAt: new Date().toISOString() };
    await store.upsert(changed);
    expect((await (await get("/1")).json()).data.revision).toBe(a.revision);
    await store.upsert({ ...changed, comments: [] });
    expect((await (await get("/1")).json()).data.revision).not.toBe(a.revision);
  });

  it("exposes the submitted support link on form-authorized details only, independent of Ticket links", async () => {
    const grant = grants;
    const originalFields = grant.fields;
    // Even malformed legacy AI keys must not expose support links in the projection.
    Object.assign(grant, { aiAllowedFields: [...grant.aiAllowedFields, "supportLink", "form.supportLink"] });
    const detail = async () => (await (await get("/2")).json()).data;
    const visible = await detail();
    expect(visible).toMatchObject({ supportLink: secondTopic, linkState: "unlinked", aiAllowedFields: ["status"] });
    expect(await (await get()).text()).not.toMatch(/supportLink|threadid/);
    expect(await (await related(ticket)).text()).not.toMatch(/supportLink|threadid/);
    grant.fields = ["people"];
    const hidden = await detail();
    expect(hidden).not.toHaveProperty("supportLink");
    expect(JSON.stringify(hidden)).not.toContain("threadid");
    await store.upsert({ ...approval("2"), supportLink: null });
    expect((await detail()).revision).toBe(hidden.revision);
    grant.fields = originalFields;
    const blank = await detail();
    expect(blank.supportLink).toBeNull();
    expect(blank.revision).not.toBe(visible.revision);
  });

  it("honors each field grant, with no indirect counts or paths through hidden objects", async () => {
    const grant = grants;
    grant.fields = [];
    grant.sources = ["lark-approval", "meegle-workitem"];
    const a = (await (await get("/1")).json()).data;
    expect(a).toMatchObject({ title: "A1", ticketCount: 0, workItemCount: 0, applicant: null, form: {}, attachments: [], comments: [],
      aiAllowedFields: ["status"], timeline: [{ opinion: null, handler: null }] });
    expect((await (await get("", { q: "Export" })).json()).data.total).toBe(0);
    expect((await (await get("", { q: "Request" })).json()).data.total).toBe(0);
    expect((await get("", { applicantId: "applicant-1" })).status).toBe(403);
    expect((await (await related(work)).json()).data.confirmed).toEqual([]);
    expect((await related(ticket)).status).toBe(404);
    grant.sources = ["lark-ticket", "meegle-workitem"];
    expect((await get()).status).toBe(403);
    expect((await (await related(ticket)).json()).data.confirmed).toHaveLength(1);
    expect((await get("/1")).status).toBe(403);
  });

  it("keeps hidden comment timestamps out of summaries, related targets and visible revisions", async () => {
    const grant = grants;
    grant.fields = [];
    const ref = approval("1").ref;
    // Older snapshots only have the all-fields timestamp, which can include a private comment.
    await store.upsert({ ...approval("1"), updatedAt: "2026-01-01T00:05:00.000Z" });
    expect((await (await get("/1")).json()).data.updatedAt).toBe(startedAt);
    const raw = {
      approval_code: ref.approvalCode, instance_code: ref.instanceCode, serial_number: "A1", status: "PENDING",
      start_time: "1767225600000", form: "[]", task_list: [], timeline: [{ type: "PASS", create_time: "1767225601000" }],
    };
    await store.upsert({ ...parseApprovalSnapshot(ref, raw).snapshot, supportLink: topic });
    const before = (await (await get("/1")).json()).data;
    await store.upsert({ ...parseApprovalSnapshot(ref, {
      ...raw, comment_list: [{ id: "private", comment: "private", create_time: "1767225900000" }],
    }).snapshot, supportLink: topic });
    const flowTime = "2026-01-01T00:00:01.000Z";
    expect((await (await get("/1")).json()).data).toMatchObject({ updatedAt: flowTime, revision: before.revision, comments: [] });
    expect((await (await get("", { q: "A1" })).json()).data.items[0].updatedAt).toBe(flowTime);
    expect((await (await related(ticket)).json()).data.confirmed).toContainEqual(expect.objectContaining({
      target: expect.objectContaining({ ref, updatedAt: flowTime }),
    }));
    grant.fields = ["comments"];
    expect((await (await get("/1")).json()).data.updatedAt).toBe("2026-01-01T00:05:00.000Z");
  });

  it("hides old snapshots, links and files after narrowing the start time", async () => {
    config.startAt = "2026-01-01T08:00:00.001+08:00";
    await store.upsert({ ...approval("2"), startedAt: "2026-01-01T00:00:00.001Z" });
    expect((await (await get()).json()).data).toMatchObject({ total: 1, items: [{ serialNumber: "A2" }] });
    expect((await get("/1")).status).toBe(404);
    expect((await get("/1/attachments/form1")).status).toBe(404);
    expect(download).not.toHaveBeenCalled();
    expect((await related(approval("1").ref)).status).toBe(404);
    expect((await (await related(ticket)).json()).data.confirmed).toMatchObject([{ target: { ref: work } }]);
  });

  it("checks ownership and current permission before fetching, limits inline and sanitizes file errors", async () => {
    const path = "/1/attachments/form1";
    expect((await get("/2/attachments/form1")).status).toBe(404);
    grants.attachments = [];
    expect((await get(path)).status).toBe(404);
    expect(download).not.toHaveBeenCalled();
    grants.attachments = ["form", "comment", "timeline"];
    for (const owner of ["form", "comment", "timeline"]) {
      const response = await get("/1/attachments/" + owner + "1", { disposition: "inline" });
      expect(response.headers.get("content-disposition")).toContain("inline");
      expect(response.headers.get("cache-control")).toContain("no-store");
      expect(Buffer.from(await response.arrayBuffer())).toEqual(image);
    }
    download.mockResolvedValueOnce({ mimeType: "image/png", bytes: Buffer.from("<script>") });
    expect((await get(path, { disposition: "inline" })).headers.get("content-disposition")).toContain("attachment");
    download.mockRejectedValueOnce(new Error("internal URL"));
    const failed = await get(path);
    expect(failed.status).toBe(503);
    expect(await failed.text()).not.toContain("internal URL");
  });

  it("serves the four consumer scenarios without propagating a candidate", async () => {
    for (const ref of [approval("1").ref, ticket, work]) {
      const result = (await (await related(ref)).json()).data;
      expect(result.confirmed).toHaveLength(2);
      expect(result.sync.state).toBe("ready");
      if (ref !== ticket) expect(result.confirmed[1].paths[0].via).toEqual([ticket]);
    }
    expect((await (await related(approval("2").ref)).json()).data).toMatchObject({ confirmed: [], candidates: [] });
    config.historyBefore = "2026-02-01T00:00:00Z";
    expect((await (await get("", { linkState: "unlinked" })).json()).data.total).toBe(1);
    expect((await (await get("/2")).json()).data.linkState).toBe("unlinked");
    for (const id of ["b", "c"]) await addTicket(id, { "Lark Message Link": secondTopic });
    expect((await (await related(approval("2").ref)).json()).data).toMatchObject({ confirmed: [], candidates: [
      { reason: "ambiguous_topic" }, { reason: "ambiguous_topic" },
    ] });
    expect((await (await get("", { linkState: "needs_review" })).json()).data.total).toBe(1);
    vi.spyOn(PostgresLarkApprovalStore.prototype, "list").mockRejectedValue(new Error("reader failed"));
    expect((await (await related(ticket)).json()).data).toMatchObject({
      confirmed: [{ target: { ref: work } }], sync: { state: "partial", reason: "approval_incomplete" },
    });
    expect((await get()).status).toBe(503);
  });

  it("recomputes the three directions on snapshots alone and does not let numbers break a tie", async () => {
    const ref = approval("1").ref;
    const query = async (from: unknown) => (await (await related(from)).json()).data;
    const fields = { "Lark Message Link": topic + "&thread_position=3", "meegle链接": "https://project.larksuite.com/project/story/detail/1" };
    await addTicket(ticket.recordId, fields);
    await store.upsert({ ...approval("2"), supportLink: topic });
    expect((await query(ref)).confirmed).toMatchObject([
      { target: { ref: ticket }, paths: [{ historical: false, evidence: ["support_topic"] }] },
      { target: { ref: work }, paths: [{ via: [ticket], evidence: ["support_topic", "ticket_meegle_link"] }] },
    ]);
    expect((await query(work)).confirmed).toHaveLength(3);
    await addTicket("collision", { "Lark Message Link": topic, "lark审批单号": "A1" });
    expect((await query(ref)).candidates).toHaveLength(2);
    expect((await query(work)).confirmed).toEqual([expect.objectContaining({ target: expect.objectContaining({ ref: ticket }) })]);
    expect((await (await get("", { linkState: "needs_review" })).json()).data.total).toBe(2);
    await addTicket("collision", { "lark审批单号": "A1" });
    expect((await query(ref)).confirmed).toHaveLength(2);
    await store.upsert({ ...approval("1"), supportLink: null });
    expect(await query(ref)).toMatchObject({ confirmed: [], candidates: [] });
    expect((await (await get("/1")).json()).data).toMatchObject({ linkState: "unlinked", workItemCount: 0, ticketCount: 0 });
  });

  it("reports a missing in-scope target only for the affected branch, without returning the missing ID", async () => {
    const path = "https://project.larksuite.com/project/story/detail/";
    await addTicket(ticket.recordId, { "Lark Message Link": topic, "lark审批单号": "A2", "meegle链接": path + "1 " + path + "lost" });
    const incomplete = { state: "partial", reason: "links_incomplete" };
    const branch = (await (await related(approval("1").ref)).json()).data;
    expect(branch.sync).toMatchObject(incomplete);
    expect(branch.confirmed).toHaveLength(2);
    expect(JSON.stringify(branch)).not.toContain("lost");
    expect((await (await related(ticket)).json()).data.sync).toMatchObject(incomplete);
    expect((await (await get()).json()).data.sync).toMatchObject(incomplete);
    expect((await (await get("/1")).json()).data.sync).toMatchObject(incomplete);
    expect((await (await get("", { q: "A2" })).json()).data.sync.state).toBe("ready");
    await addTicket(ticket.recordId, { "Lark Message Link": topic, "lark审批单号": "A2", "meegle链接": path.replace("/project/", "/other/") + "lost" });
    expect((await (await get()).json()).data.sync.state).toBe("ready");
  });

  it("distinguishes stale, empty and failed initial reads", async () => {
    const db = fixture.db;
    await db.updateTable("platform_sync_checkpoints").set({ watermark_updated_at: startedAt }).execute();
    expect((await (await get()).json()).data.sync.state).toBe("stale");
    await db.deleteFrom("lark_approval_syncs").execute();
    expect((await (await get()).json()).data.total).toBe(0);
    await db.deleteFrom("platform_sync_checkpoints").execute();
    expect((await get()).status).toBe(503);
    expect((await get("/1")).status).toBe(503);
  });

  it("requires continuous event coverage, flags unfinished work and keeps the manual checkpoint intact", async () => {
    config.enabled = true;
    const { db } = fixture;
    const connection = createApprovalEventHealth(db, scope);
    const events = new PostgresLarkApprovalEventStore(db);
    const now = new Date().toISOString();
    await db.updateTable("platform_sync_checkpoints").set({ watermark_updated_at: startedAt, last_success_at: startedAt }).execute();
    const checkpoints = new PostgresPlatformSyncCheckpointStore(db);
    const baseline = await checkpoints.get("lark", approvalScopeKey(scope));
    const status = async () => (await (await get()).json()).data.sync;
    const ready = { state: "ready", lastSuccessAt: startedAt, reason: null };
    const stale = { state: "stale", lastSuccessAt: startedAt, reason: "refresh_due" };
    const partial = { state: "partial", lastSuccessAt: startedAt, reason: "approval_incomplete" };
    expect(await status()).toEqual(stale);
    await connection.heartbeat(startedAt, startedAt);
    expect(await status()).toEqual(stale);
    await connection.heartbeat(startedAt, now);
    expect(await status()).toEqual(ready);
    const event = { eventId: "private-event", instanceCode: "3", status: "PENDING", eventTime: now,
      eventType: "approval_instance" as const, taskId: null };
    await events.enqueue({ ...scope, tenantKey: "other" }, event, now, now);
    expect(await status()).toEqual(ready);
    await events.enqueue(scope, event, now, new Date(Date.now() + 60_000).toISOString());
    expect(await status()).toEqual(partial);
    expect((await (await related(ticket)).json()).data.sync).toEqual(partial);
    expect((await get("/3")).status).toBe(503);
    expect((await get("/3/attachments/file")).status).toBe(503);
    await events.complete(scope, [event.eventId], now);
    expect(await status()).toEqual(ready);
    expect((await get("/3")).status).toBe(404);
    await connection.offline(now);
    expect(await status()).toEqual(stale);
    await connection.heartbeat(now, now);
    expect(await status()).toEqual(stale);
    expect(await checkpoints.get("lark", approvalScopeKey(scope))).toEqual(baseline);
    await checkpoints.markSuccess({ platform: "lark", scopeKey: approvalScopeKey(scope), watermarkUpdatedAt: now }, now);
    expect(await status()).toEqual({ ...ready, lastSuccessAt: now });
    await db.deleteFrom("platform_sync_checkpoints").where("scope_key", "=", approvalScopeKey(scope)).execute();
    expect(await status()).toEqual({ ...partial, lastSuccessAt: null });
  });

  it("checks event health only for authorized approval reads and degrades on an unreadable queue", async () => {
    config.enabled = true;
    const next = vi.spyOn(PostgresLarkApprovalEventStore.prototype, "nextAt").mockRejectedValue(new Error("private queue"));
    grants.sources = ["lark-ticket", "meegle-workitem"];
    expect((await (await related(ticket)).json()).data.sync).toEqual({ state: "partial", reason: "scope_limited", lastSuccessAt: null });
    expect(next).not.toHaveBeenCalled();
    grants.sources.push("lark-approval");
    expect((await (await get()).json()).data.sync).toMatchObject({ state: "partial", reason: "approval_incomplete" });
    expect(next).toHaveBeenCalledTimes(1);
  });
});
