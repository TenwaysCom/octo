import { afterEach, describe, expect, it } from "vitest";
import { PostgresBugCardStore, type SaveBugCardInput } from "./bug-card-store.js";
import { createTestPostgresDatabase } from "./test-db.js";
import { BugCardError, hashBugCardContent, parseBugCardContent, type BugCardContent } from "../../domain/bug-card.js";
import { sampleBugCard } from "../../domain/bug-card-fixtures.js";

const ticket = { baseId: "app_1", tableId: "tbl_1", recordId: "rec_1" };
const support = { id: "support-1", name: "小王" };
const developer = { id: "dev-1", name: "小李" };
const content: BugCardContent = parseBugCardContent(sampleBugCard);

function saveInput(overrides: Partial<SaveBugCardInput> = {}): SaveBugCardInput {
  const body = overrides.content ?? content;
  return { ticket, ticketNo: "2602", expectedRevision: 0, content: body, contentHash: hashBugCardContent(body),
    actor: support, now: "2026-12-16T01:00:00.000Z", ...overrides };
}

async function expectBugCardError(promise: Promise<unknown>, code: string) {
  await expect(promise).rejects.toSatisfy((error: unknown) => error instanceof BugCardError && error.code === code);
}

describe("PostgresBugCardStore", () => {
  let close: (() => Promise<void>) | undefined;
  afterEach(async () => { await close?.(); close = undefined; });

  async function setup() {
    const { db } = await createTestPostgresDatabase();
    close = () => db.destroy();
    return { db, store: new PostgresBugCardStore(db) };
  }

  async function link(db: Awaited<ReturnType<typeof setup>>["db"], cardId: string, createdAt = "2026-12-16T02:00:00.000Z") {
    // Tests set the Meegle columns directly; the workflow does this through linkMeegle.
    await db.updateTable("bug_cards").set({ meegle_link: "https://meegle/1", meegle_created_at: createdAt })
      .where("id", "=", cardId).execute();
  }

  it("creates the three bug card tables at startup", async () => {
    const { db } = await setup();
    for (const table of ["bug_cards", "bug_card_revisions", "bug_card_reviews"] as const) {
      await expect(db.selectFrom(table).selectAll().execute()).resolves.toEqual([]);
    }
    // Rerunning on existing tables is covered against real PostgreSQL in bug-card-store.integration.test.ts (pg-mem cannot replay it).
  });

  it("saves revision 1 and reads the same content back", async () => {
    const { store } = await setup();
    const { detail, changed } = await store.save(saveInput());
    expect(changed).toBe(true);
    expect(detail.card).toMatchObject({ status: "open", currentRevision: 1, ticketNo: "2602", createdByName: "小王" });
    const loaded = await store.getByTicket(ticket);
    expect(loaded?.current.content).toEqual(content);
    expect(loaded?.revisions).toHaveLength(1);
  });

  it("rejects a stale expectedRevision and keeps the stored revision", async () => {
    const { store } = await setup();
    await store.save(saveInput());
    const edited = { ...content, summary: "订单确认报错" };
    await store.save(saveInput({ expectedRevision: 1, content: edited, contentHash: hashBugCardContent(edited) }));
    const other = { ...content, summary: "另一个人的修改" };
    await expectBugCardError(store.save(saveInput({ expectedRevision: 1, content: other, contentHash: hashBugCardContent(other) })), "BUG_CARD_REVISION_CONFLICT");
    await expectBugCardError(store.save(saveInput({ expectedRevision: 0, content: other, contentHash: hashBugCardContent(other) })), "BUG_CARD_REVISION_CONFLICT");
    expect((await store.getByTicket(ticket))?.card.currentRevision).toBe(2);
  });

  it("does not create a revision when the content is unchanged, even on a retried save", async () => {
    const { store } = await setup();
    await store.save(saveInput());
    const retried = await store.save(saveInput({ expectedRevision: 0 }));
    expect(retried.changed).toBe(false);
    expect(retried.detail.card.currentRevision).toBe(1);
  });

  it("forbids the creator from reviewing, allows an editor who is not the creator", async () => {
    const { store } = await setup();
    const { detail } = await store.save(saveInput());
    const edited = { ...content, summary: "补套装校验" };
    await store.save(saveInput({ expectedRevision: 1, content: edited, contentHash: hashBugCardContent(edited), actor: developer }));
    const review = { revision: 2, verdict: "accurate" as const, deviationTags: [], actionRunId: "run-self" };
    await expectBugCardError(store.addReview(detail.card.id, review, support, "2026-12-16T03:00:00.000Z"), "BUG_CARD_SELF_REVIEW_FORBIDDEN");
    const result = await store.addReview(detail.card.id, { ...review, actionRunId: "run-editor" }, developer, "2026-12-16T03:00:00.000Z");
    expect(result.card.status).toBe("reviewed");
  });

  it("lets a reviewer judge a saved card without any Meegle link, and rejects stale revisions and missing cards", async () => {
    const { store } = await setup();
    const { detail } = await store.save(saveInput());
    const review = { revision: 1, verdict: "accurate" as const, deviationTags: [], actionRunId: "run-1" };
    const edited = { ...content, summary: "eu 全部套装订单" };
    await store.save(saveInput({ expectedRevision: 1, content: edited, contentHash: hashBugCardContent(edited) }));
    await expectBugCardError(store.addReview(detail.card.id, review, developer, "2026-12-16T03:00:00.000Z"), "BUG_CARD_REVISION_STALE");
    await expectBugCardError(store.addReview("missing", review, developer, "2026-12-16T03:00:00.000Z"), "BUG_CARD_NOT_FOUND");
    const result = await store.addReview(detail.card.id, { ...review, revision: 2, actionRunId: "run-2" }, developer, "2026-12-16T03:00:00.000Z");
    expect(result.card).toMatchObject({ status: "reviewed", currentRevision: 2 });
  });

  it("records one review per actionRunId and keeps re-review history", async () => {
    const { store } = await setup();
    const { detail } = await store.save(saveInput());
    const partial = { revision: 1, verdict: "partial" as const, deviationTags: ["module_misplaced" as const], actionRunId: "run-1" };
    const first = await store.addReview(detail.card.id, partial, developer, "2026-12-16T03:00:00.000Z");
    const replay = await store.addReview(detail.card.id, partial, developer, "2026-12-16T03:00:00.000Z");
    expect(replay).toMatchObject({ replayed: true, review: { id: first.review.id } });
    await expectBugCardError(store.addReview(detail.card.id, partial, { id: "dev-2", name: "别人" }, "2026-12-16T03:00:00.000Z"), "BUG_CARD_ACTION_RUN_CONFLICT");
    // Same millisecond: the second review must still be the latest.
    await store.addReview(detail.card.id, { revision: 1, verdict: "accurate", deviationTags: [], actionRunId: "run-2" }, developer, "2026-12-16T03:00:00.000Z");
    const loaded = await store.getByTicket(ticket);
    expect(loaded?.reviews.map((review) => review.verdict)).toEqual(["accurate", "partial"]);
    const queue = await store.list({ reviewStatus: "all", offset: 0, limit: 50 });
    expect(queue.items[0]?.latestReview?.verdict).toBe("accurate");
  });

  it("locks a reviewed card: a changed save is refused, an unchanged retry is not, and re-review still works", async () => {
    const { store } = await setup();
    const { detail } = await store.save(saveInput());
    await store.addReview(detail.card.id, { revision: 1, verdict: "wrong", deviationTags: [], actionRunId: "run-1" }, developer, "2026-12-16T03:00:00.000Z");
    const edited = { ...content, summary: "价格表配置错误" };
    await expectBugCardError(store.save(saveInput({ expectedRevision: 1, content: edited, contentHash: hashBugCardContent(edited) })), "BUG_CARD_LOCKED");
    const retried = await store.save(saveInput({ expectedRevision: 1 }));
    expect(retried).toMatchObject({ changed: false, detail: { card: { status: "reviewed", currentRevision: 1 } } });
    await store.addReview(detail.card.id, { revision: 1, verdict: "accurate", deviationTags: [], actionRunId: "run-2" }, developer, "2026-12-16T04:00:00.000Z");
    const loaded = await store.getByTicket(ticket);
    expect(loaded?.card).toMatchObject({ status: "reviewed", currentRevision: 1 });
    expect(loaded?.reviews.map((review) => review.verdict)).toEqual(["accurate", "wrong"]);
  });

  it("filters the review queue and counts the filtered set", async () => {
    const { db, store } = await setup();
    const tickets = ["rec_a", "rec_b", "rec_c"].map((recordId) => ({ ...ticket, recordId }));
    const ids: string[] = [];
    for (const [index, ref] of tickets.entries()) {
      const body = { ...content, scope: { regions: index === 2 ? ["us" as const] : ["eu" as const] } };
      ids.push((await store.save(saveInput({ ticket: ref, content: body, contentHash: hashBugCardContent(body) }))).detail.card.id);
    }
    await link(db, ids[0]!, "2026-12-01T00:00:00.000Z");
    await link(db, ids[1]!, "2026-11-20T00:00:00.000Z");
    await store.addReview(ids[0]!, { revision: 1, verdict: "accurate", deviationTags: [], actionRunId: "r0" }, developer, "2026-12-16T03:00:00.000Z");

    expect(await store.list({ reviewStatus: "all", offset: 0, limit: 50 })).toMatchObject({ total: 3,
      counts: { pending: 2, reviewed: 1, accurate: 1, partial: 0, wrong: 0 } });
    expect((await store.list({ reviewStatus: "pending", offset: 0, limit: 50 })).items.map((item) => item.card.ticket.recordId).sort()).toEqual(["rec_b", "rec_c"]);
    expect((await store.list({ reviewStatus: "reviewed", offset: 0, limit: 50 })).items.map((item) => item.card.ticket.recordId)).toEqual(["rec_a"]);
    expect((await store.list({ reviewStatus: "all", verdict: "accurate", offset: 0, limit: 50 })).total).toBe(1);
    expect((await store.list({ reviewStatus: "all", region: "us", offset: 0, limit: 50 })).items[0]?.card.ticket.recordId).toBe("rec_c");
    expect((await store.list({ reviewStatus: "all", from: "2026-12-01T00:00:00.000Z", to: "2026-12-02T00:00:00.000Z", offset: 0, limit: 50 })).total).toBe(1);
    const paged = await store.list({ reviewStatus: "all", offset: 1, limit: 1 });
    expect(paged).toMatchObject({ total: 3 });
    expect(paged.items).toHaveLength(1);
  });

  it("limits the queue and its counts to the given base/table scopes (Q8)", async () => {
    const { store } = await setup();
    const refs = [{ ...ticket, recordId: "rec_a" }, { ...ticket, tableId: "tbl_other", recordId: "rec_b" }, { ...ticket, baseId: "base_x", recordId: "rec_c" }];
    for (const ref of refs) {
      await store.save(saveInput({ ticket: ref }));
    }
    const mine = await store.list({ reviewStatus: "all", scope: [`${ticket.baseId}/${ticket.tableId}`], offset: 0, limit: 50 });
    expect(mine).toMatchObject({ total: 1, counts: { pending: 1 } });
    expect(mine.items.map((item) => item.card.ticket.recordId)).toEqual(["rec_a"]);
    const two = await store.list({ reviewStatus: "all", scope: [`${ticket.baseId}/${ticket.tableId}`, `${ticket.baseId}/tbl_other`], offset: 0, limit: 50 });
    expect(two.counts.pending).toBe(2);
    expect((await store.list({ reviewStatus: "all", offset: 0, limit: 50 })).total).toBe(3);
  });

  it("returns every Meegle link of the ticket, also those the synced column leaves out", async () => {
    const { db, store } = await setup();
    const story = "https://meegle.example/p9/story/detail/76", bug = "https://meegle.example/p9/production_bug/detail/77";
    const links = async (fields: Record<string, unknown>, column: string | null) => {
      await db.deleteFrom("lark_base_ticket_syncs").execute();
      await db.insertInto("lark_base_ticket_syncs").values({ base_id: ticket.baseId, table_id: ticket.tableId, record_id: ticket.recordId,
        title: "t", fields_json: JSON.stringify(fields), synced_at: "2026-12-16T01:00:00.000Z", meegle_link: column } as never).execute();
      return store.findTicketMeegleLinks(ticket);
    };
    expect(await store.findTicketMeegleLinks(ticket)).toEqual([]);
    expect(await links({ "meegle链接": `${story}\n${bug}` }, story)).toEqual([story, bug]);
    expect(await links({ "meegle链接": [{ type: "url", text: story, link: story }, { type: "text", text: "\n" }, { type: "url", text: "Bug", link: bug }] }, story)).toEqual([story, bug]);
    expect(await links({ "meegle链接": { text: bug, link: bug } }, bug)).toEqual([bug]);
    expect(await links({}, bug)).toEqual([bug]);
    expect(await links({ "Details Description": bug }, null)).toEqual([]);
  });

  it("keeps the field and rule that stopped a card from being sent", async () => {
    const { store } = await setup();
    const { detail } = await store.save(saveInput());
    const target = { projectKey: "p", typeKey: "t", workitemId: "w" };
    await store.linkMeegle(detail.card.id, { ...target, link: "l" }, "2026-12-16T02:00:00.000Z");
    await store.setMeegleSync(detail.card.id, target, { status: "failed", errorCode: "BUG_CARD_SENSITIVE_CONTENT", hits: [{ field: "symptom", rule: "customer_email" }] }, "2026-12-16T03:00:00.000Z");
    expect((await store.getByTicket(ticket))?.card.meegle).toMatchObject({ syncStatus: "failed", syncErrorCode: "BUG_CARD_SENSITIVE_CONTENT", syncError: expect.stringContaining("问题现象 customer_email") });
  });

  it("does not show a raw error stored before error codes were used", async () => {
    const { db, store } = await setup();
    const { detail } = await store.save(saveInput());
    await db.updateTable("bug_cards").set({ meegle_workitem_id: "w", meegle_sync_status: "failed", meegle_sync_error: "Resolved user is missing SECRET" }).where("id", "=", detail.card.id).execute();
    const meegle = (await store.getByTicket(ticket))?.card.meegle;
    expect(meegle).toMatchObject({ syncStatus: "failed", syncErrorCode: "BUG_CARD_SYNC_FAILED" });
    expect(JSON.stringify(meegle)).not.toContain("SECRET");
  });

  it("dates a card by its workitem in Beijing days, and by the card itself while that is unknown", async () => {
    const { store } = await setup();
    const { detail } = await store.save(saveInput({ now: "2026-12-20T01:00:00.000Z" }));
    const link = { projectKey: "p", typeKey: "bug", workitemId: "wi_1", link: "https://meegle/wi_1" };
    await store.linkMeegle(detail.card.id, link, "2026-12-21T01:00:00.000Z");
    const day = async (date: string) => (await store.list({ reviewStatus: "all", offset: 0, limit: 50,
      from: `${date}T00:00:00+08:00`, to: new Date(Date.parse(`${date}T00:00:00+08:00`) + 86_400_000).toISOString() })).total;
    expect((await store.getByTicket(ticket))?.card.meegle?.createdAt).toBeUndefined();
    expect([await day("2026-12-20"), await day("2026-12-21")]).toEqual([1, 0]);
    // 00:30 on the 17th in Beijing, still the 16th in UTC.
    await store.setMeegleCreatedAt(detail.card.id, "wi_1", "2026-12-16T16:30:00.000Z");
    expect([await day("2026-12-16"), await day("2026-12-17"), await day("2026-12-20")]).toEqual([0, 1, 0]);
    // A late answer for another workitem changes nothing.
    await store.setMeegleCreatedAt(detail.card.id, "wi_old", "2026-12-01T00:00:00.000Z");
    expect((await store.getByTicket(ticket))?.card.meegle?.createdAt).toBe("2026-12-16T16:30:00.000Z");
  });

  it.each([
    ["workitem", { workitemId: "w-b" }], ["project", { projectKey: "p-b" }], ["type", { typeKey: "story" }],
  ])("forgets the sync result when the card moves to another %s", async (_label, change) => {
    const { store } = await setup();
    const { detail } = await store.save(saveInput());
    const a = { projectKey: "p-a", typeKey: "bug", workitemId: "w-a" }, b = { ...a, ...change };
    const now = "2026-12-16T02:00:00.000Z", meegle = async () => (await store.getByTicket(ticket))?.card.meegle;
    await store.linkMeegle(detail.card.id, { ...a, link: "https://meegle/a" }, now);
    expect(await store.setMeegleSync(detail.card.id, a, { status: "synced", revision: 1 }, now)).toBe(true);
    await store.linkMeegle(detail.card.id, { ...b, link: "https://meegle/b" }, now);
    expect(await meegle()).toEqual({ ...b, link: "https://meegle/b" });
    // Late answers for the old workitem say nothing about the new one.
    expect(await store.setMeegleSync(detail.card.id, a, { status: "synced", revision: 1 }, now)).toBe(false);
    expect(await store.setMeegleSync(detail.card.id, a, { status: "failed", errorCode: "MEEGLE_UNAVAILABLE" }, now)).toBe(false);
    expect(await meegle()).toEqual({ ...b, link: "https://meegle/b" });
    // An earlier failure is forgotten too.
    await store.setMeegleSync(detail.card.id, b, { status: "failed", errorCode: "MEEGLE_UNAVAILABLE" }, now);
    await store.linkMeegle(detail.card.id, { ...a, link: "https://meegle/a" }, now);
    expect(await meegle()).toEqual({ ...a, link: "https://meegle/a" });
  });

  it("keeps the sync result when the same workitem is linked again, also under the type's URL name", async () => {
    const { store } = await setup();
    const { detail } = await store.save(saveInput());
    const target = { projectKey: "p-a", typeKey: "production_bug", workitemId: "w-a" }, now = "2026-12-16T02:00:00.000Z";
    await store.linkMeegle(detail.card.id, { ...target, link: "l" }, now);
    await store.setMeegleSync(detail.card.id, target, { status: "synced", revision: 1 }, now);
    await store.linkMeegle(detail.card.id, { ...target, typeKey: "6932e40429d1cd8aac635c82", link: "l" }, now);
    expect((await store.getByTicket(ticket))?.card.meegle).toMatchObject({ syncStatus: "synced", syncedRevision: 1 });
  });

  it("links the Meegle workitem without changing the review status", async () => {
    const { store } = await setup();
    const { detail } = await store.save(saveInput());
    await store.linkMeegle(detail.card.id, { projectKey: "4c3fv6", typeKey: "bug", workitemId: "wi_1", link: "https://meegle/wi_1",
      createdAt: "2026-12-16T02:00:00.000Z", syncedRevision: 1 }, "2026-12-16T02:00:00.000Z");
    const loaded = await store.getByTicket(ticket);
    expect(loaded?.card).toMatchObject({ status: "open",
      meegle: { workitemId: "wi_1", link: "https://meegle/wi_1", createdAt: "2026-12-16T02:00:00.000Z", syncStatus: "synced", syncedRevision: 1 } });
    await store.setMeegleSync(detail.card.id, { projectKey: "4c3fv6", typeKey: "bug", workitemId: "wi_1" }, { status: "failed", errorCode: "MEEGLE_ACCESS_DENIED" }, "2026-12-16T03:00:00.000Z");
    expect((await store.getByTicket(ticket))?.card.meegle).toMatchObject({ syncStatus: "failed", syncErrorCode: "MEEGLE_ACCESS_DENIED", syncError: expect.stringContaining("没有这个工作项的权限"), syncedRevision: 1 });
    await expectBugCardError(store.linkMeegle("missing", { projectKey: "p", typeKey: "t", workitemId: "w", link: "l", createdAt: "c" }, "n"), "BUG_CARD_NOT_FOUND");
  });
});
