import { createTestPostgresDatabase } from "../../adapters/postgres/test-db.js";
import { PostgresPlatformSyncStore } from "../../adapters/postgres/platform-sync-store.js";
import type { ApprovalLinkInput, MeegleRef, TicketRef } from "../../domain/lark-approval.js";
import { previewApprovalLinks, loadApprovalLinks } from "./approval-links.js";
import type { LarkBaseWorkflowConfig } from "../../modules/lark-base/lark-base-workflow-config.js";

const scope = { tenantKey: "tenant", approvalCode: "definition" };
const source = { baseId: "base", tableId: "table" };
const cutoff = "2026-04-01T00:00:00Z";
const config = { ...scope, tickets: source, historyBefore: cutoff, meegle: [{ projectKey: "project", workItemTypeKeys: ["story"] }] };
const workflow: LarkBaseWorkflowConfig = { issueTypeMappings: [{
  workitemTypeKey: "story", templateId: "template", urlSlug: "feature", larkLabels: ["Feature"],
  fieldMappings: [
    { meegleField: "record", source: { sourceType: "record_url" }, fallbackLarkFields: [], transform: "text", fallbackSources: [] },
    { meegleField: "chat", source: { sourceType: "field", sourceField: "Lark Message Link" }, fallbackLarkFields: [], transform: "text", fallbackSources: [] },
  ],
}] };
const topic = (thread: string, chat = "group") => "https://applink.larksuite.com/client/thread/open?chatid=" + chat + "&threadid=" + thread;
const url = (id: string) => "https://project.larksuite.com/project/feature/detail/" + id;
const approval = (serialNumber: string, supportLink: string | null, startedAt = "2026-03-31T23:59:59Z"): ApprovalLinkInput => ({
  ref: { kind: "lark-approval", ...scope, instanceCode: "instance-" + serialNumber },
  serialNumber, startedAt, supportLink,
});
const ticket = (recordId: string): TicketRef => ({ recordId, kind: "lark-ticket", ...source });
const item = (workItemId: string): MeegleRef => ({ workItemId, kind: "meegle-workitem", projectKey: "project", workItemTypeKey: "story" });

describe("Approval linkage with scoped Ticket and Meegle snapshots", () => {
  let fixture: Awaited<ReturnType<typeof createTestPostgresDatabase>>;
  let store: PostgresPlatformSyncStore;
  beforeEach(async () => {
    vi.stubEnv("MEEGLE_BASE_URL", "https://project.larksuite.com");
    fixture = await createTestPostgresDatabase();
    store = new PostgresPlatformSyncStore(fixture.db);
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await fixture.db.destroy();
    await fixture.pool.end();
  });
  const addTicket = (recordId: string, fields: Record<string, unknown>, tableId = "table") => store.upsertLarkBaseTicket({
    ...source, tableId, title: "Same subject", record: { record_id: recordId, fields },
  });
  const addItem = (id: string, fields: Record<string, unknown> = {}, projectKey = "project") => store.upsertMeegleWorkitem({
    projectKey, workItemTypeKey: "story", workitem: { id, key: id, name: "Work", status: "Open", type: "story", fields },
  });
  const input = (...approvals: ApprovalLinkInput[]) => ({ db: fixture.db, config, approvals, workflow });

  it("matches repeated applications against the current message link and ignores numbers, including on correction", async () => {
    const old = approval("100", topic("one")), fresh = approval("101", topic("one") + "&thread_position=3", cutoff);
    const other = approval("102", topic("two"), cutoff);
    const args = input(old, fresh, other);
    await addTicket("a", { "lark审批单号": "102", "Lark Message Link": { link: topic("one") + "&thread_position=0" },
      "meegle链接": [url("1"), url("1")] });
    await addItem("1");
    await addItem("2", { work_item_fields: [{ key: "chat", value: topic("one") }] });
    const graph = await loadApprovalLinks(args);
    expect(graph.partial).toBe(false);
    expect(graph.related(old.ref).confirmed.map(t => t.ref)).toEqual([ticket("a"), item("1"), item("2")]);
    expect(graph.related(fresh.ref).confirmed.map(t => t.ref)).toEqual([ticket("a"), item("1")]);
    expect(graph.related(other.ref)).toEqual({ confirmed: [], candidates: [] });
    expect(graph.related(ticket("a")).confirmed.map(t => t.ref)).toEqual([old.ref, fresh.ref, item("1"), item("2")]);
    expect(graph.related(item("2")).confirmed.map(t => t.ref)).toEqual([ticket("a"), old.ref]);
    const preview = await previewApprovalLinks(args);
    expect(preview.totals).toMatchObject({ approvals: 3, linked: 2, tickets: 1, byTopic: 2, withMeegle: 2, workItems: 2 });
    expect(preview.rows[0].confirmed).toEqual(graph.related(old.ref).confirmed);
    await addTicket("a", { "lark审批单号": "100", "Message Link": topic("two"), "meegle链接": url("1") });
    const moved = await loadApprovalLinks(args);
    expect(moved.related(other.ref).confirmed.map(t => t.ref)).toEqual([ticket("a"), item("1")]);
    expect(moved.related(old.ref).confirmed).toEqual([]);
    expect(moved.related(fresh.ref).confirmed).toEqual([]);
    await addTicket("a", { "lark审批单号": "102" });
    expect((await loadApprovalLinks(args)).related(other.ref).confirmed).toEqual([]);
    expect(await fixture.db.selectFrom("lark_approval_history").selectAll().execute()).toEqual([]);
  });

  it("uses description fallback only before the cutoff, even when the cleaned Ticket URL contains the same thread", async () => {
    const old = approval("100", topic("one")), fresh = approval("101", topic("one"), cutoff);
    await addTicket("a", { "Details Description": "Discuss " + topic("one") });
    await addItem("1", { chat: topic("one") });
    const graph = await loadApprovalLinks(input(old, fresh));
    expect(graph.related(old.ref).confirmed[0].paths).toEqual([{ via: [], historical: true, evidence: ["ticket_description_topic"] }]);
    expect(graph.related(fresh.ref)).toEqual({ confirmed: [], candidates: [] });
    expect((await loadApprovalLinks(input())).related(ticket("a")).confirmed).toEqual([]);
    await addTicket("a", { "Lark Message Link": topic("other"), "Details Description": topic("one") });
    expect((await loadApprovalLinks(input(old))).related(old.ref).confirmed).toEqual([]);
  });

  it("never uses outdated persisted evidence or requires an old history snapshot", async () => {
    const old = approval("100", topic("one"));
    const args = input(old);
    await addTicket("a", { "Lark Message Link": topic("other") });
    await addItem("1", { chat: null });
    const edges = [{ ticket: ticket("a"), target: old.ref, evidence: "support_topic" }];
    await fixture.db.insertInto("lark_approval_history").values({
      tenant_key: scope.tenantKey, approval_code: scope.approvalCode,
      base_id: source.baseId, table_id: source.tableId, cutoff, edges_json: JSON.stringify(edges), computed_at: cutoff,
    }).execute();
    const graph = await loadApprovalLinks(args);
    expect(graph.partial).toBe(false);
    expect(graph.related(old.ref).confirmed).toEqual([]);
    expect((await previewApprovalLinks(args)).totals.linked).toBe(0);
    expect((await fixture.db.selectFrom("lark_approval_history").select("edges_json").executeTakeFirst())?.edges_json).toBe(JSON.stringify(edges));
  });

  it("isolates other scopes and sibling Tickets and deduplicates corroboration", async () => {
    const a = approval("100", topic("one")), b = approval("101", topic("two"));
    const args = input(a, b);
    await addTicket("a", { "Lark Message Link": topic("one"), "meegle链接": url("1") + "\n" + url("2") });
    await addTicket("b", { "Lark Message Link": topic("two"), "meegle链接": "", "Meegle Link": url("1") });
    await addTicket("a", { "Lark Message Link": topic("one"), "meegle链接": url("3") }, "other");
    await addItem("1", { record: "https://base.larksuite.com/base/base/table/table/record/b", chat: topic("one") });
    await addItem("2");
    await addItem("1", {}, "other");
    await addItem("3");
    const graph = await loadApprovalLinks(args);
    expect(graph.related(a.ref).confirmed.map(t => t.ref)).toEqual([ticket("a"), item("1"), item("2")]);
    expect(graph.related(a.ref).confirmed[0].paths).toEqual([{ via: [], evidence: ["support_topic"], historical: false }]);
    expect(graph.related(item("1")).confirmed.find(t => t.ref.kind === "lark-approval" && t.ref.instanceCode === b.ref.instanceCode)?.paths).toEqual([
      { via: [ticket("b")], historical: false, evidence: ["support_topic", "ticket_meegle_link", "meegle_record_link"] },
    ]);
    expect(graph.related(item("2")).confirmed.map(t => t.ref)).toEqual([ticket("a"), a.ref]);
    expect(graph.related(ticket("b")).confirmed.map(t => t.ref)).toEqual([b.ref, item("1")]);
    expect(graph.summary({ ...item("1"), projectKey: "other" })).toBeUndefined();
    expect(graph.summary({ ...ticket("a"), tableId: "other" })).toBeUndefined();
    expect(graph.related({ ...a.ref, tenantKey: "other" }).confirmed).toEqual([]);
    expect(graph.related({ ...a.ref, approvalCode: "other" }).confirmed).toEqual([]);
    const hidden = await loadApprovalLinks({ ...args, config: { ...config, tickets: undefined } });
    expect(hidden.related(a.ref).confirmed).toEqual([]);
    expect(hidden.related(item("1")).confirmed).toEqual([]);
  });

  it("keeps ambiguous topics separate and never promotes candidates after one Ticket is hidden", async () => {
    const shared = approval("100", topic("shared")), old = approval("101", topic("old"));
    const wrongGroup = approval("102", topic("old", "other")), text = approval("103", "Same subject");
    const args = input(shared, old, wrongGroup, text);
    await addTicket("a", { "Lark Message Link": topic("shared"), "meegle链接": url("1") });
    await addTicket("b", { "Lark Message Link": topic("shared") });
    await addTicket("c", { "Details Description": "Discuss " + topic("old") });
    await addItem("1", { fields: [{ field_key: "record", field_value: "https://base.larksuite.com/base/base?table=table&record=c" }] });
    const preview = await previewApprovalLinks(args);
    expect(preview.totals).toMatchObject({ approvals: 4, linked: 1, needsReview: 1, byDescription: 1, reverseOnly: 1 });
    const graph = await loadApprovalLinks(args);
    expect(graph.linkState(shared.ref)).toBe("needs_review");
    expect(graph.related(shared.ref).confirmed).toEqual([]);
    expect(graph.related(shared.ref).candidates.map(t => t.reason)).toEqual(["ambiguous_topic", "ambiguous_topic"]);
    expect(graph.related(item("1")).confirmed.map(t => t.ref)).not.toContainEqual(shared.ref);
    expect(graph.related(old.ref).confirmed.map(t => t.ref)).toEqual([ticket("c"), item("1")]);
    await store.markLarkBaseTicketDeleted({ ...ticket("a"), deletedBy: "tester" });
    const hidden = await loadApprovalLinks(args);
    expect(hidden.summary(ticket("a"))).toBeUndefined();
    expect(hidden.related(shared.ref).candidates.map(t => t.ref)).toEqual([ticket("b")]);
    expect(hidden.related(shared.ref).confirmed).toEqual([]);
    const rerun = await previewApprovalLinks(args);
    expect(rerun.rows[0].confirmed).toEqual([]);
    expect(rerun.rows[0].candidates.map(c => c.ref)).toEqual([ticket("b")]);
  });

  it("keeps a direct match for new applications when only a historical description competes", async () => {
    const old = approval("100", topic("one")), fresh = approval("101", topic("one"), cutoff);
    const args = input(old, fresh);
    await addTicket("a", { "Lark Message Link": topic("one") });
    await addTicket("b", { "Issue Description": topic("one") });
    await addItem("1", { chat: null });
    const graph = await loadApprovalLinks(args);
    expect(graph.related(old.ref).confirmed).toEqual([]);
    expect(graph.related(old.ref).candidates.map(t => t.ref)).toEqual([ticket("a"), ticket("b")]);
    expect(graph.related(fresh.ref).confirmed.map(t => t.ref)).toEqual([ticket("a")]);
    await addTicket("b", { "Issue Description": "cleared" });
    expect((await loadApprovalLinks(args)).related(old.ref).confirmed.map(t => t.ref)).toEqual([ticket("a")]);
  });

  it("does not infer uniqueness from a partially readable Ticket table", async () => {
    const a = approval("100", topic("one"), cutoff);
    await addTicket("a", { "Lark Message Link": topic("one"), "meegle链接": url("1") });
    await addTicket("b", { "Lark Message Link": topic("one") });
    await addItem("1");
    await fixture.db.updateTable("lark_base_ticket_syncs").where("record_id", "=", "b").set({ fields_json: "invalid" }).execute();
    const graph = await loadApprovalLinks(input(a));
    expect(graph).toMatchObject({ partial: true, ticketsAvailable: false });
    expect(graph.related(a.ref).confirmed).toEqual([]);
    expect(graph.related(item("1")).confirmed).toEqual([]);
    expect(graph.summary(item("1"))).toBeDefined();
  });

  it("limits the optional reverse lookup to mapped fields, does not persist the result or accept unverified items", async () => {
    const old = approval("100", topic("one"));
    const args = input(old);
    await addTicket("a", { "Lark Message Link": topic("one") });
    await addItem("1");
    const getWorkitemDetails = vi.fn().mockResolvedValue([{ id: "1", type: "story", fields: { chat: topic("one") } }]);
    const run = () => previewApprovalLinks({ ...args, meegleClient: { getWorkitemDetails } });
    expect((await run()).totals.reverseOnly).toBe(1);
    expect(getWorkitemDetails).toHaveBeenCalledWith("project", "story", ["1"], ["record", "chat"]);
    getWorkitemDetails.mockResolvedValue([{ id: "1", type: "other", fields: { chat: topic("one") } }]);
    expect(await run()).toMatchObject({ partial: true, totals: { withMeegle: 0 } });
    const graph = await loadApprovalLinks(args);
    expect(graph.related(old.ref).confirmed.map(t => t.ref)).toEqual([ticket("a")]);
    expect(getWorkitemDetails).toHaveBeenCalledTimes(2);
  });

  it("retries only missing IDs from an incomplete successful CLI batch", async () => {
    const args = input(approval("100", topic("one")));
    await addTicket("a", { "Lark Message Link": topic("one") });
    await addItem("1");
    await addItem("2");
    const getWorkitemDetails = vi.fn()
      .mockResolvedValueOnce([{ id: "1", type: "story", fields: {} }])
      .mockResolvedValueOnce([{ id: "2", type: "story", fields: { chat: topic("one") } }]);
    const result = await previewApprovalLinks({ ...args, meegleClient: { getWorkitemDetails } });
    expect(getWorkitemDetails.mock.calls.map(call => call[2])).toEqual([["1", "2"], ["2"]]);
    expect(result).toMatchObject({ partial: false, totals: { linked: 1, withMeegle: 1, reverseOnly: 1 } });
  });

  it("reports partial/stale snapshots while preserving available paths", async () => {
    const fresh = approval("100", topic("one"), cutoff);
    const args = input(fresh);
    await addTicket("a", { "Lark Message Link": topic("one") });
    await fixture.db.updateTable("lark_base_ticket_syncs").set({ stale: true }).execute();
    const graph = await loadApprovalLinks(args);
    expect(graph).toMatchObject({ partial: true, stale: true, ticketsAvailable: true, meegleAvailable: false });
    expect(graph.related(fresh.ref).confirmed.map(t => t.ref)).toEqual([ticket("a")]);
    expect(graph.typeAvailable(item("1"))).toBe(false);
  });

  it("does not attach a reverse-only work item to a new Ticket just because older approvals exist", async () => {
    const old = approval("100", topic("one")), fresh = approval("101", topic("two"), cutoff);
    const args = input(old, fresh);
    await addTicket("a", { "Lark Message Link": topic("one") });
    await addTicket("b", { "Lark Message Link": topic("two"), "lark审批单号": "101" });
    await addItem("1", { chat: topic("two") });
    const graph = await loadApprovalLinks(args);
    expect(graph.related(item("1"))).toEqual({ confirmed: [], candidates: [] });
    expect(graph.related(ticket("b")).confirmed.map(t => t.ref)).toEqual([fresh.ref]);
    expect(graph.related(fresh.ref).confirmed.map(t => t.ref)).toEqual([ticket("b")]);
  });

  it("ignores even exact serials, rejects partial and wrong-source identities, and never follows weak links", async () => {
    const a = approval("100", null, cutoff);
    const duplicate = { ...a, ref: { ...a.ref, instanceCode: "second" } };
    const args = input(a, duplicate);
    await addTicket("a", { "lark审批单号": "100", "meegle链接": [
      "https://other.example/project/feature/detail/1",
      "https://project.larksuite.com/other/feature/detail/1",
      "https://project.larksuite.com/project/bug/detail/1",
      "1",
    ] });
    await addTicket("b", { "lark审批单号": "1000" });
    await addItem("1");
    const graph = await loadApprovalLinks(args);
    expect(graph.related(ticket("a")).candidates).toEqual([]);
    expect(graph.related(ticket("a")).confirmed).toEqual([]);
    expect(graph.related(ticket("b"))).toEqual({ confirmed: [], candidates: [] });
    expect(graph.related(item("1")).confirmed).toEqual([]);
  });

  it("matches exact string IDs in either order and rejects wrong groups, repeated parameters and malformed links", async () => {
    const link = topic("7711111000000000001", "7531111000000000001");
    const a = approval("100", link, cutoff);
    const args = input(a);
    for (const value of [link + "&thread_id=other", link + "&chatid=other", link.split("&")[0],
      link.replace("7711111000000000001", "7711111000000000002"), link.replace("7531111000000000001", "7531111000000000002"),
      link.replace("applink.larksuite.com", "other.example"), link.replace("https:", "http:")]) {
      await addTicket("x", { "Lark Message Link": value, "lark审批单号": "100" });
      expect((await loadApprovalLinks(args)).related(a.ref)).toEqual({ confirmed: [], candidates: [] });
    }
    await addTicket("x", { "Lark Message Link": "https://applink.larksuite.com/client/thread/open?threadid=7711111000000000001&chatid=7531111000000000001" });
    expect((await loadApprovalLinks(args)).related(a.ref).confirmed.map(r => r.ref)).toEqual([ticket("x")]);
  });

  it("does not expose a reverse-only work item after a projection disappears or is cleared", async () => {
    const old = approval("100", topic("one"));
    const args = input(old);
    await addTicket("a", { "Lark Message Link": topic("one") });
    await addItem("1", { chat: topic("one") });
    expect((await loadApprovalLinks(args)).related(old.ref).confirmed.map(t => t.ref)).toEqual([ticket("a"), item("1")]);
    await addItem("1");
    const missing = await loadApprovalLinks(args);
    expect(missing.partial).toBe(true);
    expect(missing.related(old.ref).confirmed.map(t => t.ref)).toEqual([ticket("a")]);
    await addItem("1", { chat: null });
    expect(await previewApprovalLinks(args)).toMatchObject({ partial: false, totals: { workItems: 0 } });
  });

  it("never substitutes a matching topic for an explicit record link outside the source", async () => {
    const args = input(approval("100", topic("one")));
    await addTicket("a", { "Lark Message Link": topic("one") });
    await addItem("1", { record: "https://base.larksuite.com/base/other/table/table/record/a", chat: topic("one") });
    await addItem("2", { record: "https://base.larksuite.com/base/other?record=a", chat: topic("one") });
    expect((await previewApprovalLinks(args)).totals.workItems).toBe(0);
  });

  it("reports an omitted reverse projection or failed read without hiding valid forward links", async () => {
    const args = input(approval("100", topic("one")));
    await addTicket("a", { "Lark Message Link": topic("one"), "meegle链接": url("1") });
    await addItem("1");
    const snapshot = await previewApprovalLinks(args);
    expect(snapshot).toMatchObject({ partial: true, totals: { linked: 1, withMeegle: 1 } });
    const getWorkitemDetails = vi.fn().mockRejectedValue(new Error("unavailable"));
    const refresh = await previewApprovalLinks({ ...args, meegleClient: { getWorkitemDetails } });
    expect(refresh).toMatchObject({ partial: true, totals: { linked: 1, withMeegle: 1 } });
    vi.stubEnv("MEEGLE_BASE_URL", "invalid");
    const broken = await previewApprovalLinks(args);
    expect(broken).toMatchObject({ partial: true, totals: { linked: 1, withMeegle: 0 } });
  });
});
