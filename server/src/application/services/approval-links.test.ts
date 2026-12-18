import { createTestPostgresDatabase } from "../../adapters/postgres/test-db.js";
import { PostgresPlatformSyncStore } from "../../adapters/postgres/platform-sync-store.js";
import type { ApprovalLinkInput, MeegleRef, TicketRef } from "../../domain/lark-approval.js";
import { backfillApprovalLinks, loadApprovalLinks } from "./approval-links.js";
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

  it("previews without writing, applies idempotently and isolates post-cutoff resubmissions from historical back-links", async () => {
    const old = approval("100", topic("one")), fresh = approval("101", topic("one"), cutoff);
    const other = approval("102", null, cutoff);
    const args = input(old, fresh, other);
    await addTicket("a", { "Lark Message Link": { link: topic("one") }, "lark审批单号": "199", "meegle链接": [url("1"), url("1")] });
    await addItem("1");
    await addItem("2", { work_item_fields: [{ key: "chat", value: topic("one") }] });
    const before = await loadApprovalLinks(args);
    expect(before.historyAvailable).toBe(false);
    expect(before.partial).toBe(true);
    expect(before.linkState(old.ref)).toBe("unlinked");
    const preview = await backfillApprovalLinks({ ...args, apply: false });
    expect(preview.partial).toBe(false);
    expect(preview.totals).toEqual({ approvals: 1, linked: 1, tickets: 1, withMeegle: 1, workItems: 2, needsReview: 0,
      byNumber: 0, byTopic: 1, byDescription: 0, otherNumber: 1, reverseOnly: 0 });
    expect(await fixture.db.selectFrom("lark_approval_history").selectAll().execute()).toHaveLength(0);
    for (let i = 0; i < 2; i++) expect(await backfillApprovalLinks({ ...args, apply: true })).toEqual(preview);
    expect(await fixture.db.selectFrom("lark_approval_history").selectAll().execute()).toHaveLength(1);
    const saved = await loadApprovalLinks(args);
    expect(saved.historyAvailable).toBe(true);
    const changed = await loadApprovalLinks({ ...args, config: { ...config, historyBefore: "2026-04-02T00:00:00Z" } });
    expect(changed.historyAvailable).toBe(false);
    expect(saved.partial).toBe(false);
    expect(saved.related(old.ref).confirmed).toEqual(preview.rows[0].confirmed);
    expect(saved.related(fresh.ref)).toEqual({ confirmed: [], candidates: [] });
    await addTicket("a", { "lark审批单号": [{ text: "101" }], "meegle链接": { text: "Work", link: url("1") } });
    const filled = await loadApprovalLinks(args);
    expect(filled.related(fresh.ref).confirmed.map(t => t.ref)).toEqual([ticket("a"), item("1")]);
    expect(filled.related(item("2")).confirmed.map(t => t.ref)).toEqual([ticket("a"), old.ref]);
    await addTicket("a", { "lark审批单号": 102, "meegle链接": url("1") });
    const corrected = await loadApprovalLinks(args);
    expect(corrected.linkState(fresh.ref)).toBe("unlinked");
    expect(corrected.linkState(other.ref)).toBe("linked");
    expect(corrected.linkState(old.ref)).toBe("linked");
  });

  it("flags newly imported historical approvals until a repeat backfill covers the same identities", async () => {
    const old = approval("100", topic("one")), added = approval("101", topic("one"));
    await addTicket("a", { "Lark Message Link": topic("one") });
    await addItem("1", { chat: topic("one") });
    await backfillApprovalLinks({ ...input(old), apply: true });
    const expanded = await loadApprovalLinks(input(old, added));
    expect(expanded).toMatchObject({ historyAvailable: false, partial: true });
    expect(expanded.related(old.ref).confirmed.map(t => t.ref)).toEqual([ticket("a"), item("1")]);
    expect(expanded.related(added.ref).confirmed).toEqual([]);
    expect(await loadApprovalLinks(input(added))).toMatchObject({ historyAvailable: false, partial: true });

    await backfillApprovalLinks({ ...input(old, added), apply: true });
    const covered = await loadApprovalLinks(input(added, old, approval("102", topic("one"), cutoff)));
    expect(covered).toMatchObject({ historyAvailable: true, partial: false });
    expect(covered.related(added.ref).confirmed.map(t => t.ref)).toEqual([ticket("a"), item("1")]);
    const restricted = await loadApprovalLinks({ ...input(old, added), config: { ...config, meegle: [] } });
    expect(restricted.related(old.ref).confirmed.map(t => t.ref)).toEqual([ticket("a")]);
    expect((await loadApprovalLinks(input())).related(ticket("a")).confirmed).toEqual([]);
  });

  it("keeps legacy evidence visible without claiming full coverage until backfilled again", async () => {
    const old = approval("100", topic("one"));
    const args = input(old);
    await addTicket("a", { "Lark Message Link": topic("one") });
    await addItem("1", { chat: null });
    const edges = [{ ticket: ticket("a"), target: old.ref, evidence: "support_topic" }];
    await fixture.db.insertInto("lark_approval_history").values({
      tenant_key: scope.tenantKey, approval_code: scope.approvalCode,
      base_id: source.baseId, table_id: source.tableId, cutoff, edges_json: JSON.stringify(edges), computed_at: cutoff,
    }).execute();
    const legacy = await loadApprovalLinks(args);
    expect(legacy).toMatchObject({ historyAvailable: false, partial: true });
    expect(legacy.related(old.ref).confirmed.map(t => t.ref)).toEqual([ticket("a")]);
    await backfillApprovalLinks({ ...args, apply: true });
    expect(await loadApprovalLinks(args)).toMatchObject({ historyAvailable: true, partial: false });
  });

  it("preserves all paths and corroboration without spreading through another Ticket or matching same IDs in other scopes", async () => {
    const a = approval("100", topic("one"));
    const args = input(a);
    await addTicket("a", { "lark审批单号": "100", "Lark Message Link": topic("one"), "meegle链接": url("1") + "\n" + url("2") });
    await addTicket("b", { "lark审批单号": "100", "meegle链接": "", "Meegle Link": url("1") });
    await addTicket("a", { "lark审批单号": "100", "meegle链接": url("3") }, "other");
    await addItem("1", { record: "https://base.larksuite.com/base/base/table/table/record/b", chat: topic("one") });
    await addItem("2");
    await addItem("1", {}, "other");
    await addItem("3");
    await backfillApprovalLinks({ ...args, apply: true });
    const graph = await loadApprovalLinks(args);
    expect(graph.related(a.ref).confirmed).toHaveLength(4);
    expect(graph.related(a.ref).confirmed.find(t => t.ref.kind === "lark-ticket" && t.ref.recordId === "a")?.paths)
      .toEqual([{ via: [], evidence: ["approval_number", "support_topic"], historical: false }]);
    expect(graph.related(item("1")).confirmed.find(t => t.ref.kind === "lark-approval")?.paths).toEqual([
      { via: [ticket("a")], historical: false, evidence: ["approval_number", "support_topic", "ticket_meegle_link"] },
      { via: [ticket("b")], historical: false, evidence: ["approval_number", "ticket_meegle_link", "meegle_record_link"] },
    ]);
    expect(graph.related(item("2")).confirmed.map(t => t.ref)).toEqual([ticket("a"), a.ref]);
    expect(graph.related(ticket("b")).confirmed.map(t => t.ref)).toEqual([a.ref, item("1")]);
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
    const preview = await backfillApprovalLinks({ ...args, apply: true });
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
    const rerun = await backfillApprovalLinks({ ...args, apply: true });
    expect(rerun.rows[0].confirmed).toEqual([]);
    expect(rerun.rows[0].candidates.map(c => c.ref)).toEqual([ticket("b")]);
  });

  it("limits the optional reverse lookup to mapped fields, never accepts an unverified item or replaces history after incomplete reads", async () => {
    const old = approval("100", topic("one"));
    const args = input(old);
    await addTicket("a", { "Lark Message Link": topic("one") });
    await addItem("1");
    const getWorkitemDetails = vi.fn().mockResolvedValue([{ id: "1", type: "story", fields: { chat: topic("one") } }]);
    const run = () => backfillApprovalLinks({ ...args, apply: true, meegleClient: { getWorkitemDetails } });
    expect((await run()).totals.reverseOnly).toBe(1);
    expect(getWorkitemDetails).toHaveBeenCalledWith("project", "story", ["1"], ["record", "chat"]);
    getWorkitemDetails.mockResolvedValue([{ id: "1", type: "other", fields: { chat: topic("one") } }]);
    await expect(run()).rejects.toThrow("INCOMPLETE_HISTORY_SOURCES");
    const graph = await loadApprovalLinks(args);
    expect(graph.related(old.ref).confirmed.map(t => t.ref)).toEqual([ticket("a"), item("1")]);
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
    const result = await backfillApprovalLinks({ ...args, apply: true, meegleClient: { getWorkitemDetails } });
    expect(getWorkitemDetails.mock.calls.map(call => call[2])).toEqual([["1", "2"], ["2"]]);
    expect(result).toMatchObject({ partial: false, totals: { linked: 1, withMeegle: 1, reverseOnly: 1 } });
  });

  it("reports partial/stale snapshots while preserving available paths", async () => {
    const fresh = approval("100", null, cutoff);
    const args = input(fresh);
    await addTicket("a", { "lark审批单号": "100" });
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
    await backfillApprovalLinks({ ...args, apply: true });
    const graph = await loadApprovalLinks(args);
    expect(graph.related(item("1"))).toEqual({ confirmed: [], candidates: [] });
    expect(graph.related(ticket("b")).confirmed.map(t => t.ref)).toEqual([fresh.ref]);
    expect(graph.related(fresh.ref).confirmed.map(t => t.ref)).toEqual([ticket("b")]);
  });

  it("treats ambiguous serials as candidates, rejects partial and wrong-source identities, and never follows weak links", async () => {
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
    expect(graph.related(ticket("a")).candidates.map(c => c.reason)).toEqual(["ambiguous_approval_number", "ambiguous_approval_number"]);
    expect(graph.related(ticket("a")).confirmed).toEqual([]);
    expect(graph.related(ticket("b"))).toEqual({ confirmed: [], candidates: [] });
    expect(graph.related(item("1")).confirmed).toEqual([]);
  });

  it("keeps separate designated and conflicting history entries, excluding the candidate from indirect paths", async () => {
    const old = approval("100", topic("one"));
    const args = input(old);
    await addTicket("a", { "lark审批单号": "100" });
    await addTicket("b", { "Lark Message Link": topic("one"), "meegle链接": url("1") });
    await addItem("1", { record: null, chat: null });
    await backfillApprovalLinks({ ...args, apply: true });
    const graph = await loadApprovalLinks(args);
    expect(graph.linkState(old.ref)).toBe("needs_review");
    expect(graph.related(old.ref).confirmed.map(t => t.ref)).toEqual([ticket("a")]);
    expect(graph.related(old.ref).candidates).toMatchObject([{ ref: ticket("b"), reason: "conflicting_approval_number" }]);
    expect(graph.related(item("1")).confirmed.map(t => t.ref)).toEqual([ticket("b")]);
    await store.markLarkBaseTicketDeleted({ ...ticket("a"), deletedBy: "tester" });
    for (const rerun of [false, true]) {
      if (rerun) await backfillApprovalLinks({ ...args, apply: true });
      const hidden = await loadApprovalLinks(args);
      expect(hidden.related(old.ref).confirmed).toEqual([]);
      expect(hidden.related(old.ref).candidates).toMatchObject([{ ref: ticket("b"), reason: "conflicting_approval_number" }]);
      expect(hidden.related(item("1")).confirmed.map(t => t.ref)).toEqual([ticket("b")]);
    }
  });

  it("requires evidence of clearing the specific prior back-link before replacing history", async () => {
    const old = approval("100", topic("one"));
    const args = input(old);
    await addTicket("a", { "Lark Message Link": topic("one") });
    await addItem("1", { chat: null });
    await addItem("2", { chat: topic("one") });
    await backfillApprovalLinks({ ...args, apply: true });
    await addItem("2", {});
    expect((await backfillApprovalLinks({ ...args, apply: false })).partial).toBe(true);
    await expect(backfillApprovalLinks({ ...args, apply: true })).rejects.toThrow("INCOMPLETE_HISTORY_SOURCES");
    expect((await loadApprovalLinks(args)).related(old.ref).confirmed.map(t => t.ref)).toEqual([ticket("a"), item("2")]);
    await addItem("2", { chat: null });
    expect((await backfillApprovalLinks({ ...args, apply: true })).totals.workItems).toBe(0);
    expect((await loadApprovalLinks(args)).related(old.ref).confirmed.map(t => t.ref)).toEqual([ticket("a")]);
  });

  it("protects a prior reverse link when the CLI returns its item but omits its mapped field", async () => {
    const old = approval("100", topic("one"));
    const args = input(old);
    await addTicket("a", { "Lark Message Link": topic("one") });
    await addItem("1");
    const getWorkitemDetails = vi.fn();
    const run = (apply: boolean) => backfillApprovalLinks({ ...args, apply, meegleClient: { getWorkitemDetails } });
    getWorkitemDetails.mockResolvedValue([{ id: "1", type: "story", fields: { chat: topic("one") } }]);
    expect((await run(true)).totals.reverseOnly).toBe(1);

    getWorkitemDetails.mockResolvedValue([{ id: "1", type: "story", fields: { record: null } }]);
    expect((await run(false)).partial).toBe(true);
    await expect(run(true)).rejects.toThrow("INCOMPLETE_HISTORY_SOURCES");
    expect((await loadApprovalLinks(args)).related(old.ref).confirmed.map(t => t.ref)).toEqual([ticket("a"), item("1")]);

    getWorkitemDetails.mockResolvedValue([{ id: "1", type: "story", fields: { chat: null } }]);
    expect(await run(true)).toMatchObject({ partial: false, totals: { workItems: 0 } });
    expect((await loadApprovalLinks(args)).related(old.ref).confirmed.map(t => t.ref)).toEqual([ticket("a")]);
  });

  it("never substitutes a matching topic for an explicit record link outside the source", async () => {
    const args = input(approval("100", topic("one")));
    await addTicket("a", { "Lark Message Link": topic("one") });
    await addItem("1", { record: "https://base.larksuite.com/base/other/table/table/record/a", chat: topic("one") });
    await addItem("2", { record: "https://base.larksuite.com/base/other?record=a", chat: topic("one") });
    expect((await backfillApprovalLinks({ ...args, apply: true })).totals.workItems).toBe(0);
  });

  it("reports an omitted reverse projection or failed read without hiding valid forward links", async () => {
    const args = input(approval("100", topic("one")));
    await addTicket("a", { "Lark Message Link": topic("one"), "meegle链接": url("1") });
    await addItem("1");
    const snapshot = await backfillApprovalLinks({ ...args, apply: false });
    expect(snapshot).toMatchObject({ partial: true, totals: { linked: 1, withMeegle: 1 } });
    await expect(backfillApprovalLinks({ ...args, apply: true })).rejects.toThrow("INCOMPLETE_HISTORY_SOURCES");
    const getWorkitemDetails = vi.fn().mockRejectedValue(new Error("unavailable"));
    const refresh = await backfillApprovalLinks({ ...args, apply: false, meegleClient: { getWorkitemDetails } });
    expect(refresh).toMatchObject({ partial: true, totals: { linked: 1, withMeegle: 1 } });
    vi.stubEnv("MEEGLE_BASE_URL", "invalid");
    const broken = await backfillApprovalLinks({ ...args, apply: false });
    expect(broken).toMatchObject({ partial: true, totals: { linked: 1, withMeegle: 0 } });
  });
});
