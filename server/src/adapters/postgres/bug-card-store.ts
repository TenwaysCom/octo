import { randomUUID } from "node:crypto";
import type { Kysely, Selectable } from "kysely";
import { getSharedDatabase } from "./database.js";
import type { DatabaseSchema } from "./schema.js";
import {
  BUG_CARD_DEVIATION_TAGS,
  BugCardError,
  type BugCardContent,
  type BugCardDeviationTag,
  type BugCardListQuery,
  type BugCardStatus,
  type BugCardVerdict,
  type CreateBugCardReview,
  type BugCardSensitiveHit,
} from "../../domain/bug-card.js";
import { bugCardSyncErrorText, parseStoredSyncError, toStoredSyncError, type BugCardSyncErrorCode } from "../../domain/bug-card-sync-error.js";
import { toMeegleWorkitemTypeKey } from "../../domain/meegle-workitem-types.js";
import { readLarkTicketMeegleLinks } from "../../domain/lark-ticket-fields.js";

export interface BugCardTicketRef { baseId: string; tableId: string; recordId: string }
export interface BugCardActor { id: string; name: string }
export interface BugCardMeegleTarget {
  projectKey: string;
  typeKey: string;
  workitemId: string;
}

export interface BugCardMeegleLink extends BugCardMeegleTarget {
  link: string;
  /** When Meegle created the workitem; left out while unknown, and the card's own date is used instead. */
  createdAt?: string;
  /** Set when Meegle already carries this revision of the card. */
  syncedRevision?: number;
}

export interface BugCardSummary {
  id: string;
  ticket: BugCardTicketRef;
  ticketNo?: string;
  status: BugCardStatus;
  currentRevision: number;
  createdByUserId: string;
  createdByName: string;
  meegle?: {
    projectKey?: string;
    typeKey?: string;
    workitemId?: string;
    link?: string;
    createdAt?: string;
    syncStatus?: string;
    syncErrorCode?: BugCardSyncErrorCode;
    /** Fixed text for the code; never a raw message from Meegle. */
    syncError?: string;
    syncedRevision?: number;
  };
  createdAt: string;
  updatedAt: string;
}

export interface BugCardRevisionView {
  revision: number;
  content: BugCardContent;
  contentHash: string;
  sourceSessionId?: string;
  savedByName: string;
  savedAt: string;
}

export interface BugCardReviewView {
  id: string;
  revision: number;
  verdict: BugCardVerdict;
  deviationTags: BugCardDeviationTag[];
  note?: string;
  prLink?: string;
  reviewerUserId: string;
  reviewerName: string;
  /** Role at review time (dev / devops / admin); absent on reviews written before the redesign. */
  reviewerRole?: string;
  reviewedAt: string;
}

export interface BugCardDetail {
  card: BugCardSummary;
  current: BugCardRevisionView;
  revisions: Array<{ revision: number; savedByName: string; savedAt: string }>;
  reviews: BugCardReviewView[];
}

export interface SaveBugCardInput {
  ticket: BugCardTicketRef;
  ticketNo?: string;
  expectedRevision: number;
  content: BugCardContent;
  contentHash: string;
  sourceSessionId?: string;
  actor: BugCardActor;
  now: string;
}

export interface BugCardListItem {
  card: BugCardSummary;
  regions: string[];
  summary: string;
  /** Newest review of the card's current revision; older revisions' reviews are history only. */
  latestReview?: BugCardReviewView;
}

export interface BugCardListResult {
  items: BugCardListItem[];
  total: number;
  counts: { pending: number; reviewed: number } & Record<BugCardVerdict, number>;
}

export class PostgresBugCardStore {
  constructor(private readonly db?: Kysely<DatabaseSchema>) {}
  private get database() { return this.db ?? getSharedDatabase(); }
  private transaction<T>(work: (db: Kysely<DatabaseSchema>) => Promise<T>): Promise<T> {
    return this.database.isTransaction ? work(this.database) : this.database.transaction().execute(work);
  }
  /** Reads that take several queries all see the data as it was at the first one. */
  private snapshot<T>(work: (db: Kysely<DatabaseSchema>) => Promise<T>): Promise<T> {
    return this.database.isTransaction ? work(this.database)
      : this.database.transaction().setIsolationLevel("repeatable read").setAccessMode("read only").execute(work);
  }

  async getByTicket(ticket: BugCardTicketRef): Promise<BugCardDetail | undefined> {
    const row = await this.database.selectFrom("bug_cards").selectAll()
      .where("base_id", "=", ticket.baseId).where("table_id", "=", ticket.tableId).where("record_id", "=", ticket.recordId)
      .executeTakeFirst();
    return row ? this.detail(this.database, row) : undefined;
  }

  /** The card without its content, to find out which Ticket a card ID really belongs to. */
  async getSummary(cardId: string): Promise<BugCardSummary | undefined> {
    const row = await this.database.selectFrom("bug_cards").selectAll().where("id", "=", cardId).executeTakeFirst();
    return row ? toSummary(row) : undefined;
  }

  /** The ticket's Issue type as synced from Lark; only a Bug ticket may have a card (decision log R15). */
  async findTicketIssueType(ticket: BugCardTicketRef): Promise<string | undefined> {
    const row = await this.database.selectFrom("lark_base_ticket_syncs").select("issue_type")
      .where("base_id", "=", ticket.baseId).where("table_id", "=", ticket.tableId).where("record_id", "=", ticket.recordId)
      .executeTakeFirst();
    return row?.issue_type?.trim() || undefined;
  }

  /**
   * The ticket's Meegle links (set when the workitems were created), for linking a card saved afterwards.
   * The meegle_link column keeps only the first one, so they are read from the synced fields.
   */
  async findTicketMeegleLinks(ticket: BugCardTicketRef): Promise<string[]> {
    const row = await this.database.selectFrom("lark_base_ticket_syncs").select(["meegle_link", "fields_json"])
      .where("base_id", "=", ticket.baseId).where("table_id", "=", ticket.tableId).where("record_id", "=", ticket.recordId)
      .executeTakeFirst();
    if (!row) return [];
    let fields: Record<string, unknown> = {};
    try { fields = (JSON.parse(row.fields_json) ?? {}) as Record<string, unknown>; } catch { /* The column is still usable. */ }
    const links = readLarkTicketMeegleLinks(fields);
    return links.length ? links : [row.meegle_link?.trim()].filter((link): link is string => Boolean(link));
  }

  /** The ticket's urgency as last synced from Lark, for the card header in Meegle. */
  async findTicketPriority(ticket: BugCardTicketRef): Promise<string | undefined> {
    const row = await this.database.selectFrom("lark_base_ticket_syncs").select("priority")
      .where("base_id", "=", ticket.baseId).where("table_id", "=", ticket.tableId).where("record_id", "=", ticket.recordId)
      .executeTakeFirst();
    return row?.priority?.trim() || undefined;
  }

  /** The card linked to a Meegle workitem; the workbench's Meegle detail reads it with the workitem it is showing. */
  async getByMeegleWorkitem(ref: { projectKey: string; workitemId: string }): Promise<BugCardDetail | undefined> {
    const row = await this.database.selectFrom("bug_cards").selectAll()
      .where("meegle_project_key", "=", ref.projectKey).where("meegle_workitem_id", "=", ref.workitemId)
      .orderBy("updated_at", "desc").executeTakeFirst();
    return row ? this.detail(this.database, row) : undefined;
  }

  async getRevision(ticket: BugCardTicketRef, revision: number): Promise<{ card: BugCardSummary; revision: BugCardRevisionView } | undefined> {
    const card = await this.database.selectFrom("bug_cards").selectAll()
      .where("base_id", "=", ticket.baseId).where("table_id", "=", ticket.tableId).where("record_id", "=", ticket.recordId)
      .executeTakeFirst();
    if (!card) return undefined;
    const row = await this.database.selectFrom("bug_card_revisions").selectAll()
      .where("card_id", "=", card.id).where("revision", "=", revision).executeTakeFirst();
    return row ? { card: toSummary(card), revision: toRevision(row) } : undefined;
  }

  /**
   * Saves a new revision. Unchanged content returns the current revision without a new one,
   * which also makes a retried save idempotent.
   */
  async save(input: SaveBugCardInput): Promise<{ detail: BugCardDetail; changed: boolean }> {
    return this.transaction(async (trx) => {
      const existing = await trx.selectFrom("bug_cards").selectAll()
        .where("base_id", "=", input.ticket.baseId).where("table_id", "=", input.ticket.tableId)
        .where("record_id", "=", input.ticket.recordId).forUpdate().executeTakeFirst();
      if (!existing) {
        if (input.expectedRevision !== 0) throw revisionConflict(0);
        const inserted = await trx.insertInto("bug_cards").values({
          id: randomUUID(), base_id: input.ticket.baseId, table_id: input.ticket.tableId, record_id: input.ticket.recordId,
          ticket_no: input.ticketNo ?? null, status: "open", current_revision: 1,
          created_by_user_id: input.actor.id, created_by_name: input.actor.name,
          meegle_project_key: null, meegle_type_key: null, meegle_workitem_id: null, meegle_link: null, meegle_created_at: null,
          meegle_sync_status: null, meegle_sync_error: null, meegle_synced_revision: null,
          created_at: input.now, updated_at: input.now,
        }).onConflict((oc) => oc.columns(["base_id", "table_id", "record_id"]).doNothing()).returningAll().executeTakeFirst();
        // Another user created the card between our read and insert.
        if (!inserted) throw revisionConflict(1);
        await insertRevision(trx, inserted.id, 1, input);
        return { detail: await this.detail(trx, inserted), changed: true };
      }
      const current = await trx.selectFrom("bug_card_revisions").select("content_hash")
        .where("card_id", "=", existing.id).where("revision", "=", existing.current_revision).executeTakeFirstOrThrow();
      if (current.content_hash === input.contentHash) return { detail: await this.detail(trx, existing), changed: false };
      // A reviewed card is locked: the reviewer judged exactly this revision (decision log, "评价后锁定").
      if (existing.status === "reviewed") throw new BugCardError("BUG_CARD_LOCKED", "卡片已被研发评价并锁定，不能再修改。");
      if (input.expectedRevision !== existing.current_revision) throw revisionConflict(existing.current_revision);
      const next = existing.current_revision + 1;
      await insertRevision(trx, existing.id, next, input);
      const updated = await trx.updateTable("bug_cards").set({
        current_revision: next,
        ticket_no: input.ticketNo ?? existing.ticket_no,
        updated_at: input.now,
      }).where("id", "=", existing.id).returningAll().executeTakeFirstOrThrow();
      return { detail: await this.detail(trx, updated), changed: true };
    });
  }

  async addReview(cardId: string, review: CreateBugCardReview, reviewer: BugCardActor & { role?: string }, now: string): Promise<{ review: BugCardReviewView; card: BugCardSummary; replayed: boolean }> {
    return this.transaction(async (trx) => {
      // Lock first: a retry sent at the same moment waits here and then finds the stored review below.
      const card = await trx.selectFrom("bug_cards").selectAll().where("id", "=", cardId).forUpdate().executeTakeFirst();
      if (!card) throw new BugCardError("BUG_CARD_NOT_FOUND", "卡片不存在。");
      const previous = await trx.selectFrom("bug_card_reviews").selectAll().where("action_run_id", "=", review.actionRunId).executeTakeFirst();
      if (previous) {
        if (previous.card_id !== cardId || previous.reviewer_user_id !== reviewer.id) {
          throw actionRunConflict();
        }
        return { review: toReview(previous), card: toSummary(card), replayed: true };
      }
      if (card.created_by_user_id === reviewer.id) {
        throw new BugCardError("BUG_CARD_SELF_REVIEW_FORBIDDEN", "卡片创建者不能评价自己的卡片。");
      }
      if (review.revision !== card.current_revision) {
        throw new BugCardError("BUG_CARD_REVISION_STALE", "卡片已更新，请刷新后评价最新版本。", { currentRevision: card.current_revision });
      }
      const last = await trx.selectFrom("bug_card_reviews").select("reviewed_at").where("card_id", "=", cardId)
        .orderBy("reviewed_at", "desc").executeTakeFirst();
      // Monotonic per card, so "latest review" is unambiguous even within one millisecond.
      const reviewedAt = last ? new Date(Math.max(Date.parse(now), Date.parse(last.reviewed_at) + 1)).toISOString() : now;
      const row = await trx.insertInto("bug_card_reviews").values({
        id: randomUUID(), card_id: cardId, revision: review.revision, verdict: review.verdict,
        deviation_tags_json: JSON.stringify(review.deviationTags), note: review.note || null, pr_link: review.prLink || null,
        reviewer_user_id: reviewer.id, reviewer_name: reviewer.name, reviewer_role: reviewer.role?.trim() || null, reviewed_at: reviewedAt, action_run_id: review.actionRunId,
      }).onConflict((oc) => oc.column("action_run_id").doNothing()).returningAll().executeTakeFirst();
      // The lock covers one card; a review of another card may have taken the id since the check above.
      if (!row) throw actionRunConflict();
      const updated = await trx.updateTable("bug_cards").set({ status: "reviewed", updated_at: reviewedAt })
        .where("id", "=", cardId).returningAll().executeTakeFirstOrThrow();
      return { review: toReview(row), card: toSummary(updated), replayed: false };
    });
  }

  /** Review queue. Filtering happens in memory: the card volume is a few hundred per month. */
  async list(query: BugCardListQuery): Promise<BugCardListResult> {
    const enriched = await this.snapshot(async (db) => {
      let cardQuery = db.selectFrom("bug_cards").selectAll();
      if (query.reviewStatus === "pending") cardQuery = cardQuery.where("status", "=", "open");
      if (query.reviewStatus === "reviewed") cardQuery = cardQuery.where("status", "=", "reviewed");
      if (query.scope) {
        const tables = query.scope.map((value) => value.split("/") as [string, string]);
        cardQuery = cardQuery.where((eb) => eb.or(tables.map(([baseId, tableId]) =>
          eb.and([eb("base_id", "=", baseId), eb("table_id", "=", tableId)]))));
      }
      const cards = await cardQuery.execute();
      return cards.length ? await this.enrich(db, cards) : [];
    });
    const counts: BugCardListResult["counts"] = { pending: 0, reviewed: 0, accurate: 0, partial: 0, wrong: 0 };
    const from = query.from ? Date.parse(query.from) : undefined;
    const to = query.to ? Date.parse(query.to) : undefined;
    const filtered = enriched.filter((item) => {
      const at = Date.parse(item.card.meegle?.createdAt ?? item.card.createdAt);
      if (from !== undefined && at < from) return false;
      if (to !== undefined && at >= to) return false;
      if (query.verdict && item.latestReview?.verdict !== query.verdict) return false;
      if (query.region && !item.regions.includes(query.region)) return false;
      return true;
    }).sort((left, right) => (right.card.meegle?.createdAt ?? right.card.createdAt).localeCompare(left.card.meegle?.createdAt ?? left.card.createdAt));
    for (const item of filtered) {
      counts[item.card.status === "open" ? "pending" : "reviewed"] += 1;
      if (item.latestReview) counts[item.latestReview.verdict] += 1;
    }
    return { items: filtered.slice(query.offset, query.offset + query.limit), total: filtered.length, counts };
  }

  /**
   * Links the card to a Meegle workitem. The card stays open until a reviewer judges it. The sync result belongs to one
   * workitem, so moving to another one clears it and the next sync writes the card there.
   */
  async linkMeegle(cardId: string, meegle: BugCardMeegleLink, now: string): Promise<void> {
    await this.transaction(async (trx) => {
      const card = await trx.selectFrom("bug_cards").select(["meegle_project_key", "meegle_type_key", "meegle_workitem_id"])
        .where("id", "=", cardId).forUpdate().executeTakeFirst();
      if (!card) throw new BugCardError("BUG_CARD_NOT_FOUND", "卡片不存在。");
      // Older cards hold the type's URL name; that is still the same workitem.
      const sameWorkitem = card.meegle_project_key === meegle.projectKey && card.meegle_workitem_id === meegle.workitemId
        && toMeegleWorkitemTypeKey(card.meegle_type_key ?? "") === toMeegleWorkitemTypeKey(meegle.typeKey);
      await trx.updateTable("bug_cards").set({
        meegle_project_key: meegle.projectKey, meegle_type_key: meegle.typeKey, meegle_workitem_id: meegle.workitemId,
        meegle_link: meegle.link, meegle_created_at: meegle.createdAt ?? null,
        ...(sameWorkitem ? {} : { meegle_sync_status: null, meegle_synced_revision: null, meegle_sync_error: null }),
        ...(meegle.syncedRevision !== undefined ? { meegle_sync_status: "synced" as const, meegle_synced_revision: meegle.syncedRevision, meegle_sync_error: null } : {}),
        updated_at: now,
      }).where("id", "=", cardId).execute();
    });
  }

  /** Stores the workitem's real creation time, unless the card has been linked to another workitem meanwhile. */
  async setMeegleCreatedAt(cardId: string, workitemId: string, createdAt: string): Promise<void> {
    await this.database.updateTable("bug_cards").set({ meegle_created_at: createdAt })
      .where("id", "=", cardId).where("meegle_workitem_id", "=", workitemId).execute();
  }

  /** Stores the result of writing to `target`. Returns false, storing nothing, when the card has moved to another workitem. */
  async setMeegleSync(cardId: string, target: BugCardMeegleTarget, result: { status: "synced"; revision: number } | { status: "failed"; errorCode: BugCardSyncErrorCode; hits?: readonly BugCardSensitiveHit[] }, now: string): Promise<boolean> {
    const updated = await this.database.updateTable("bug_cards").set(result.status === "synced"
      ? { meegle_sync_status: "synced", meegle_synced_revision: result.revision, meegle_sync_error: null, updated_at: now }
      : { meegle_sync_status: "failed", meegle_sync_error: toStoredSyncError(result.errorCode, result.hits), updated_at: now })
      .where("id", "=", cardId).where("meegle_project_key", "=", target.projectKey)
      .where("meegle_type_key", "=", target.typeKey).where("meegle_workitem_id", "=", target.workitemId)
      .returning("id").execute();
    return updated.length > 0;
  }

  private async detail(db: Kysely<DatabaseSchema>, card: Selectable<DatabaseSchema["bug_cards"]>): Promise<BugCardDetail> {
    const revisions = await db.selectFrom("bug_card_revisions").selectAll().where("card_id", "=", card.id).orderBy("revision", "desc").execute();
    const reviews = await db.selectFrom("bug_card_reviews").selectAll().where("card_id", "=", card.id).orderBy("reviewed_at", "desc").execute();
    const current = revisions.find((row) => row.revision === card.current_revision);
    if (!current) throw new Error(`bug card ${card.id} is missing revision ${card.current_revision}`);
    return {
      card: toSummary(card),
      current: toRevision(current),
      revisions: revisions.map((row) => ({ revision: row.revision, savedByName: row.saved_by_name, savedAt: row.saved_at })),
      reviews: reviews.map(toReview),
    };
  }

  private async enrich(db: Kysely<DatabaseSchema>, cards: Array<Selectable<DatabaseSchema["bug_cards"]>>): Promise<BugCardListItem[]> {
    const ids = cards.map((card) => card.id);
    const revisions = await db.selectFrom("bug_card_revisions").select(["card_id", "revision", "content_json"]).where("card_id", "in", ids).execute();
    const reviews = await db.selectFrom("bug_card_reviews").selectAll().where("card_id", "in", ids).orderBy("reviewed_at", "desc").execute();
    return cards.map((card) => {
      const content = parseContent(revisions.find((row) => row.card_id === card.id && row.revision === card.current_revision)?.content_json);
      // Reviews are bound to a revision; a reviewed card is locked, so the current revision is the one that was judged.
      const latest = reviews.find((row) => row.card_id === card.id && row.revision === card.current_revision);
      return {
        card: toSummary(card),
        regions: content.scope?.regions ?? [],
        summary: (content.summary ?? "").slice(0, 200),
        ...(latest ? { latestReview: toReview(latest) } : {}),
      };
    });
  }
}

async function insertRevision(db: Kysely<DatabaseSchema>, cardId: string, revision: number, input: SaveBugCardInput) {
  await db.insertInto("bug_card_revisions").values({
    card_id: cardId, revision, content_json: JSON.stringify(input.content), content_hash: input.contentHash,
    source_session_id: input.sourceSessionId ?? null, saved_by_user_id: input.actor.id, saved_by_name: input.actor.name, saved_at: input.now,
  }).execute();
}

function revisionConflict(currentRevision: number) {
  return new BugCardError("BUG_CARD_REVISION_CONFLICT", "卡片已被其他人修改，请刷新后合并你的修改再保存。", { currentRevision });
}

function actionRunConflict(): BugCardError {
  return new BugCardError("BUG_CARD_ACTION_RUN_CONFLICT", "这次操作编号已被其他评价使用，请刷新后重试。");
}

function parseContent(value: string | undefined): Partial<BugCardContent> {
  if (!value) return {};
  try { return JSON.parse(value) as Partial<BugCardContent>; } catch { return {}; }
}

function parseTags(value: string): BugCardDeviationTag[] {
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.filter((tag): tag is BugCardDeviationTag => typeof tag === "string" && tag in BUG_CARD_DEVIATION_TAGS) : [];
  } catch { return []; }
}

function toSummary(row: Selectable<DatabaseSchema["bug_cards"]>): BugCardSummary {
  const syncError = row.meegle_sync_error ? parseStoredSyncError(row.meegle_sync_error) : undefined;
  const meegle = {
    ...(row.meegle_project_key ? { projectKey: row.meegle_project_key } : {}),
    ...(row.meegle_type_key ? { typeKey: row.meegle_type_key } : {}),
    ...(row.meegle_workitem_id ? { workitemId: row.meegle_workitem_id } : {}),
    ...(row.meegle_link ? { link: row.meegle_link } : {}),
    ...(row.meegle_created_at ? { createdAt: row.meegle_created_at } : {}),
    ...(row.meegle_sync_status ? { syncStatus: row.meegle_sync_status } : {}),
    ...(syncError ? { syncErrorCode: syncError.code, syncError: bugCardSyncErrorText(syncError.code, syncError.hits) } : {}),
    ...(row.meegle_synced_revision !== null ? { syncedRevision: row.meegle_synced_revision } : {}),
  };
  return {
    id: row.id, ticket: { baseId: row.base_id, tableId: row.table_id, recordId: row.record_id },
    ...(row.ticket_no ? { ticketNo: row.ticket_no } : {}),
    status: row.status, currentRevision: row.current_revision,
    createdByUserId: row.created_by_user_id, createdByName: row.created_by_name,
    ...(Object.keys(meegle).length ? { meegle } : {}),
    createdAt: row.created_at, updatedAt: row.updated_at,
  };
}

function toRevision(row: Selectable<DatabaseSchema["bug_card_revisions"]>): BugCardRevisionView {
  return {
    revision: row.revision, content: JSON.parse(row.content_json) as BugCardContent, contentHash: row.content_hash,
    ...(row.source_session_id ? { sourceSessionId: row.source_session_id } : {}),
    savedByName: row.saved_by_name, savedAt: row.saved_at,
  };
}

function toReview(row: Selectable<DatabaseSchema["bug_card_reviews"]>): BugCardReviewView {
  return {
    id: row.id, revision: row.revision, verdict: row.verdict, deviationTags: parseTags(row.deviation_tags_json),
    ...(row.note ? { note: row.note } : {}), ...(row.pr_link ? { prLink: row.pr_link } : {}),
    reviewerUserId: row.reviewer_user_id, reviewerName: row.reviewer_name,
    ...(row.reviewer_role ? { reviewerRole: row.reviewer_role } : {}), reviewedAt: row.reviewed_at,
  };
}
