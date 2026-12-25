import { randomUUID } from "node:crypto";
import { sql, type Kysely, type KyselyPlugin } from "kysely";
import { createPostgresDatabase, ensureBugCardSchema, ensurePostgresSchema } from "./database.js";
import type { DatabaseSchema } from "./schema.js";
import { PostgresBugCardStore } from "./bug-card-store.js";
import { hashBugCardContent, parseBugCardContent } from "../../domain/bug-card.js";
import { sampleBugCard } from "../../domain/bug-card-fixtures.js";

// Same guard as the Shadow Eval integration test: only a disposable local octo_eval_test database.
const uri = process.env.OCTO_EVAL_TEST_POSTGRES_URI;
const run = uri ? describe : describe.skip;
run("Bug card / isolated PostgreSQL integration", () => {
  let db: Kysely<DatabaseSchema>;

  beforeAll(async () => {
    const url = new URL(uri!);
    if (!["localhost", "127.0.0.1"].includes(url.hostname) || !url.pathname.startsWith("/octo_eval_test")) throw new Error("Use a disposable local octo_eval_test database.");
    db = createPostgresDatabase(uri!);
    // Startup runs the schema on every boot, so both runs must succeed on existing tables.
    await ensurePostgresSchema(db);
    await ensurePostgresSchema(db);
    await ensureBugCardSchema(db);
  }, 30_000);
  afterAll(async () => { await db?.destroy(); });

  it("saves a card and rejects a concurrent stale save on real PostgreSQL", async () => {
    const store = new PostgresBugCardStore(db);
    const ticket = { baseId: "bug-card-test", tableId: "table", recordId: randomUUID() };
    const content = parseBugCardContent(sampleBugCard);
    const actor = { id: "support", name: "Support" };
    const input = { ticket, expectedRevision: 0, content, contentHash: hashBugCardContent(content), actor, now: new Date().toISOString() };
    await store.save(input);
    const edited = { ...content, summary: "改后" };
    const results = await Promise.allSettled([1, 2].map((n) => store.save({ ...input, expectedRevision: 1,
      content: { ...edited, summary: `改后-${n}` }, contentHash: hashBugCardContent({ ...edited, summary: `改后-${n}` }) })));
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect((await store.getByTicket(ticket))?.card.currentRevision).toBe(2);
  });

  it("filters, counts and pages the review queue by base/table scope (Q8)", async () => {
    const store = new PostgresBugCardStore(db);
    // Fresh table names per run, so earlier runs in this database never enter the counts.
    const baseId = `scope-${randomUUID().slice(0, 8)}`;
    const content = parseBugCardContent(sampleBugCard);
    const actor = { id: "support", name: "Support" };
    for (const tableId of ["mine", "mine", "other"]) {
      await store.save({ ticket: { baseId, tableId, recordId: randomUUID() }, expectedRevision: 0, content, contentHash: hashBugCardContent(content), actor, now: new Date().toISOString() });
    }
    const mine = await store.list({ reviewStatus: "all", scope: [`${baseId}/mine`], offset: 0, limit: 1 });
    expect(mine.total).toBe(2);
    expect(mine.counts.pending).toBe(2);
    expect(mine.items).toHaveLength(1);
    expect((await store.list({ reviewStatus: "all", scope: [`${baseId}/mine`, `${baseId}/other`], offset: 0, limit: 50 })).total).toBe(3);
  });

  it("locks a reviewed card on real PostgreSQL while keeping every review", async () => {
    const store = new PostgresBugCardStore(db);
    const baseId = `rev-${randomUUID().slice(0, 8)}`;
    const ticket = { baseId, tableId: "table", recordId: randomUUID() };
    const content = parseBugCardContent(sampleBugCard);
    const support = { id: "support", name: "Support" };
    const dev = { id: "dev", name: "Dev" };
    const now = "2031-03-10T04:00:00.000Z";
    const review = (verdict: "accurate" | "wrong") => ({ revision: 1, verdict, deviationTags: [], actionRunId: randomUUID() });
    const queue = () => store.list({ reviewStatus: "all", scope: [`${baseId}/table`], offset: 0, limit: 10 });
    try {
      const saved = await store.save({ ticket, expectedRevision: 0, content, contentHash: hashBugCardContent(content), actor: support, now });
      const cardId = saved.detail.card.id;
      expect((await queue()).counts).toMatchObject({ pending: 1, reviewed: 0 });
      await store.addReview(cardId, review("wrong"), dev, "2031-03-10T05:00:00.000Z");
      expect((await queue()).counts).toMatchObject({ pending: 0, reviewed: 1, wrong: 1 });

      // Locked: a changed save is refused with the stored revision untouched.
      const edited = { ...content, summary: "改后" };
      await expect(store.save({ ticket, expectedRevision: 1, content: edited, contentHash: hashBugCardContent(edited), actor: support, now: "2031-03-10T06:00:00.000Z" }))
        .rejects.toMatchObject({ code: "BUG_CARD_LOCKED" });
      expect((await store.getByTicket(ticket))?.card).toMatchObject({ status: "reviewed", currentRevision: 1 });

      // The same revision can be reviewed again; the newest review wins and the old one stays in history.
      await store.addReview(cardId, review("accurate"), dev, "2031-03-10T07:00:00.000Z");
      expect((await queue()).counts).toMatchObject({ reviewed: 1, accurate: 1, wrong: 0 });
      expect((await store.getByTicket(ticket))?.reviews.map((item) => item.verdict)).toEqual(["accurate", "wrong"]);
    } finally {
      await db.deleteFrom("bug_cards").where("base_id", "=", baseId).execute();
    }
  });

  it("answers reviews sent at the same moment under one operation id without a database error", async () => {
    const store = new PostgresBugCardStore(db);
    const baseId = `race-${randomUUID().slice(0, 8)}`;
    const content = parseBugCardContent(sampleBugCard);
    const now = "2031-03-10T04:00:00.000Z", dev = { id: "dev", name: "Dev" }, other = { id: "dev-2", name: "Dev 2" };
    const newCard = async () => (await store.save({ ticket: { baseId, tableId: "table", recordId: randomUUID() }, expectedRevision: 0, content,
      contentHash: hashBugCardContent(content), actor: { id: "support", name: "Support" }, now })).detail.card.id;
    // Holds the cards' rows until every request has passed its first queries, so that they really overlap.
    const together = async (requests: Array<{ cardId: string; reviewer: typeof dev }>) => {
      const review = { revision: 1, verdict: "accurate" as const, deviationTags: [], actionRunId: randomUUID() };
      let pending: Array<ReturnType<typeof store.addReview>> = [];
      await db.transaction().execute(async (trx) => {
        await trx.selectFrom("bug_cards").select("id").where("id", "in", requests.map((item) => item.cardId)).forUpdate().execute();
        pending = requests.map((item) => store.addReview(item.cardId, review, item.reviewer, now));
        pending.forEach((item) => { item.catch(() => undefined); });
        await new Promise((resolve) => setTimeout(resolve, 200));
      });
      return Promise.allSettled(pending);
    };
    const conflicts = (results: PromiseSettledResult<unknown>[]) => results.filter((item) => item.status === "rejected").map((item) => (item as PromiseRejectedResult).reason);
    try {
      const a = await newCard(), b = await newCard(), c = await newCard();
      // The same review twice: one is stored, the other gets it back.
      const same = await together([{ cardId: a, reviewer: dev }, { cardId: a, reviewer: dev }]);
      expect(conflicts(same)).toEqual([]);
      const values = same.map((item) => (item as PromiseFulfilledResult<Awaited<ReturnType<typeof store.addReview>>>).value);
      expect(values.map((item) => item.replayed).sort()).toEqual([false, true]);
      expect(values[0]!.review).toEqual(values[1]!.review);
      expect(values.map((item) => item.card.status)).toEqual(["reviewed", "reviewed"]);
      expect(await db.selectFrom("bug_card_reviews").select("id").where("card_id", "=", a).execute()).toHaveLength(1);
      // Another person or another card under that id: a clear conflict, and only one review is stored.
      for (const requests of [[{ cardId: b, reviewer: dev }, { cardId: b, reviewer: other }], [{ cardId: b, reviewer: dev }, { cardId: c, reviewer: dev }]]) {
        expect(conflicts(await together(requests))).toEqual([expect.objectContaining({ code: "BUG_CARD_ACTION_RUN_CONFLICT", statusCode: 409 })]);
      }
      expect(await db.selectFrom("bug_card_reviews").select("id").where("card_id", "in", [b, c]).execute()).toHaveLength(2);
    } finally {
      await db.deleteFrom("bug_cards").where("base_id", "=", baseId).execute();
    }
  });

  it("counts a card reviewed while the list is being read as pending or reviewed, never both", async () => {
    const store = new PostgresBugCardStore(db);
    const baseId = `snap-${randomUUID().slice(0, 8)}`;
    const content = parseBugCardContent(sampleBugCard);
    const now = "2031-03-10T04:00:00.000Z";
    const query = { reviewStatus: "all" as const, scope: [`${baseId}/table`], offset: 0, limit: 10 };
    try {
      const cardId = (await store.save({ ticket: { baseId, tableId: "table", recordId: randomUUID() }, expectedRevision: 0, content,
        contentHash: hashBugCardContent(content), actor: { id: "support", name: "Support" }, now })).detail.card.id;
      // Someone else's review is committed right after the list's first query has read the cards.
      let reviewed = false;
      const reviewAfterFirstQuery: KyselyPlugin = {
        transformQuery: ({ node }) => node,
        transformResult: async ({ result }) => {
          if (!reviewed) {
            reviewed = true;
            await store.addReview(cardId, { revision: 1, verdict: "accurate", deviationTags: [], actionRunId: randomUUID() }, { id: "dev", name: "Dev" }, now);
          }
          return result;
        },
      };
      const during = await new PostgresBugCardStore(db.withPlugin(reviewAfterFirstQuery)).list(query);
      expect(reviewed).toBe(true);
      expect(during.counts).toMatchObject({ pending: 1, reviewed: 0, accurate: 0 });
      expect(during.items[0]).not.toHaveProperty("latestReview");
      const after = await store.list(query);
      expect(after.counts).toMatchObject({ pending: 0, reviewed: 1, accurate: 1 });
      expect(after.items[0]?.latestReview?.verdict).toBe("accurate");
    } finally {
      await db.deleteFrom("bug_cards").where("base_id", "=", baseId).execute();
    }
  });

  it("keeps existing rows untouched when the service starts again, including tables it no longer uses", async () => {
    const baseId = `boot-${randomUUID().slice(0, 8)}`;
    const base = { base_id: baseId, table_id: "table", ticket_no: null, current_revision: 1, created_by_user_id: "u", created_by_name: "U",
      meegle_project_key: null, meegle_type_key: null, meegle_workitem_id: null, meegle_link: null, meegle_created_at: null,
      meegle_sync_status: null, meegle_sync_error: null, meegle_synced_revision: null, created_at: "2026-12-01T00:00:00.000Z", updated_at: "2026-12-01T00:00:00.000Z" };
    try {
      await sql.raw("CREATE TABLE IF NOT EXISTS bug_card_p0_exemptions (id text PRIMARY KEY, reason text NOT NULL)").execute(db);
      await sql`INSERT INTO bug_card_p0_exemptions VALUES (${baseId}, '线上中断，先修')`.execute(db);
      for (const status of ["draft", "open", "reviewed"]) {
        await db.insertInto("bug_cards").values({ ...base, id: randomUUID(), record_id: status, status: status as never }).execute();
      }
      await ensurePostgresSchema(db);
      await ensurePostgresSchema(db);
      const kept = await sql<{ reason: string }>`SELECT reason FROM bug_card_p0_exemptions WHERE id = ${baseId}`.execute(db);
      expect(kept.rows).toEqual([{ reason: "线上中断，先修" }]);
      const rows = await db.selectFrom("bug_cards").select(["record_id", "status"]).where("base_id", "=", baseId).orderBy("record_id").execute();
      expect(rows).toEqual([{ record_id: "draft", status: "draft" }, { record_id: "open", status: "open" }, { record_id: "reviewed", status: "reviewed" }]);
    } finally {
      await db.deleteFrom("bug_cards").where("base_id", "=", baseId).execute();
      await sql.raw("DROP TABLE IF EXISTS bug_card_p0_exemptions").execute(db);
    }
  }, 30_000);
});
