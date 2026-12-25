import { MeegleAPIError, type MeegleClient } from "../../adapters/meegle/meegle-client.js";
import { PostgresBugCardStore, type BugCardMeegleTarget, type BugCardSummary } from "../../adapters/postgres/bug-card-store.js";
import { bugCardSegmentStart, renderBugCardSegment, replaceBugCardSegment, textOutsideBugCard } from "../../domain/bug-card-render.js";
import { findBugCardSensitiveContent, type BugCardSensitiveHit } from "../../domain/bug-card.js";
import { BugCardSyncError, bugCardSyncErrorText, type BugCardSyncErrorCode } from "../../domain/bug-card-sync-error.js";
import { isMeegleProductionBugType, toMeegleWorkitemTypeKey } from "../../domain/meegle-workitem-types.js";
import { logger } from "../../logger.js";
import { getDevDescriptionFieldKey } from "../../modules/lark-base/lark-base-workflow-config.js";
import { getErrorResponseSummary, getErrorStatusCode } from "../action-error-envelope.js";
import { createMeegleClientForMasterUser, MeegleApplyError } from "./meegle-apply.service.js";

const syncLogger = logger.child({ module: "bug-card-meegle" });
/**
 * Links from Meegle back to the workbench. The card text itself is written to the Meegle
 * "Description2" field by the sync below (decision log C54; "Dev Description" belongs to the developers);
 * the old description summary block was removed in the 2026-12-18 redesign.
 */
export interface BugCardTicket { baseId: string; tableId: string; recordId: string }

/** Workbench link from BUG_CARD_WORKBENCH_URL_TEMPLATE, e.g. https://dsh.example.com/workbench?ticket={recordId}&base={baseId}&table={tableId}. */
export function buildBugCardWorkbenchUrl(ticket: BugCardTicket, template = process.env.BUG_CARD_WORKBENCH_URL_TEMPLATE): string | undefined {
  if (!template?.trim()) return undefined;
  return template.trim()
    .replaceAll("{baseId}", encodeURIComponent(ticket.baseId))
    .replaceAll("{tableId}", encodeURIComponent(ticket.tableId))
    .replaceAll("{recordId}", encodeURIComponent(ticket.recordId));
}

// ---------------------------------------------------------------------------
// Description2 sync (Issue #43, step 5.7 ⑩, C52-C55)
// ---------------------------------------------------------------------------

export type DevDescriptionSyncResult =
  | { status: "synced"; revision: number }
  | { status: "skipped"; reason: "no_card" | "no_workitem" | "up_to_date" }
  | { status: "failed"; errorCode: BugCardSyncErrorCode; error: string };

type SyncStore = Pick<PostgresBugCardStore, "getByTicket" | "setMeegleSync" | "setMeegleCreatedAt" | "linkMeegle" | "findTicketMeegleLinks" | "findTicketPriority">;
type SyncClient = Pick<MeegleClient, "getWorkitemsWithRichText" | "updateWorkitem">;

export interface DevDescriptionSyncDeps {
  store?: SyncStore;
  createClient?: (masterUserId: string) => Promise<SyncClient>;
  fieldKeyForType?: (workitemTypeKey: string) => string | undefined;
  now?: () => string;
  log?: Pick<typeof syncLogger, "warn" | "error">;
}

/** What went wrong, as a code that is safe to store and show. `phase` tells a refused write from a refused read. */
function syncErrorCode(error: unknown, phase: "read" | "write"): BugCardSyncErrorCode {
  if (error instanceof BugCardSyncError) return error.code;
  if (error instanceof MeegleApplyError) return error.errorCode === "MEEGLE_AUTH_REQUIRED" ? "MEEGLE_AUTH_REQUIRED" : "MEEGLE_BINDING_REQUIRED";
  if (error instanceof MeegleAPIError) {
    const status = error.statusCode ?? 0;
    if (status === 401) return "MEEGLE_AUTH_REQUIRED";
    if (status === 403) return "MEEGLE_ACCESS_DENIED";
    if (status === 404) return "MEEGLE_WORKITEM_NOT_FOUND";
    if (status === 429) return "MEEGLE_RATE_LIMITED";
    if (status === 408 || status >= 500) return "MEEGLE_UNAVAILABLE";
    return phase === "write" ? "MEEGLE_WRITE_REFUSED" : "MEEGLE_READ_FAILED";
  }
  if (error instanceof TypeError && error.message === "fetch failed") return "MEEGLE_UNAVAILABLE";
  return "BUG_CARD_SYNC_FAILED";
}

/** The workitem a card is linked to, exactly as stored, so that a result can be matched against it later. */
function linkedWorkitem(meegle: BugCardSummary["meegle"]): BugCardMeegleTarget | undefined {
  return meegle?.projectKey && meegle.typeKey && meegle.workitemId
    ? { projectKey: meegle.projectKey, typeKey: meegle.typeKey, workitemId: meegle.workitemId } : undefined;
}

const failedSync = (errorCode: BugCardSyncErrorCode, hits: readonly BugCardSensitiveHit[] = []) =>
  ({ status: "failed" as const, errorCode, error: bugCardSyncErrorText(errorCode, hits) });
const errorMessage = (error: unknown) => error instanceof Error ? error.message : String(error);

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

const isBlank = (value: unknown): boolean => value === null || value === undefined
  || (typeof value === "string" ? !value.trim() || value.trim() === "[]" : Array.isArray(value) && value.length === 0);

/** Only a value Meegle clearly gives as empty. Anything else without words (a picture, an unknown shape) is not. */
function isEmptyFieldValue(value: unknown): boolean {
  const doc = asRecord(value);
  if (!doc) return value !== undefined && isBlank(value);
  if (doc.is_empty === false) return false;
  if (doc.is_empty === true) return isBlank(doc.doc_text);
  const contents = ["value", "doc", "doc_text", "doc_html"].filter((key) => Object.hasOwn(doc, key));
  return contents.length > 0 && contents.every((key) => isBlank(doc[key]));
}

/**
 * The field's raw value, from an array of pairs (`field_key`/`field_value` or `key`/`value`) or a map by field
 * key, either one possibly nested under `fields`. Undefined means Meegle did not give it, which is not "empty".
 */
function findFieldValue(container: unknown, fieldKey: string, depth = 0): unknown {
  if (Array.isArray(container)) {
    const pair = container.map(asRecord).find((item) => (item?.field_key ?? item?.key) === fieldKey);
    return pair && Object.hasOwn(pair, "field_value") ? pair.field_value : pair?.value;
  }
  const map = asRecord(container);
  if (!map || depth > 3) return undefined;
  if (map[fieldKey] !== undefined) return map[fieldKey];
  const nested = findFieldValue(map.fields, fieldKey, depth + 1);
  return nested !== undefined ? nested : findFieldValue(map.work_item_fields, fieldKey, depth + 1);
}

/** The field's entry in `multi_texts`: its rich-text document and its Markdown, present when they were asked for. */
function findRichText(fields: unknown, fieldKey: string): Record<string, unknown> | undefined {
  const entries = asRecord(fields)?.multi_texts;
  return Array.isArray(entries) ? entries.map(asRecord).find((entry) => entry?.field_key === fieldKey) : undefined;
}

const fieldContains = (fields: unknown, fieldKey: string, text: string): boolean =>
  JSON.stringify([findFieldValue(fields, fieldKey), findRichText(fields, fieldKey)]).includes(text);

/** Pictures, files and mentions, in Markdown, HTML or the document's own JSON. */
const EMBEDDED = /!\[|<(?:img|video|audio|iframe|object)\b|(?:image|img|picture|video|audio|file|attachment|mention)\\*"\s*:|type\\*"\s*:\s*\\*"(?:image|img|picture|video|audio|file|attachment|mention)/i;
const EMBEDDED_NAME = "(?:image|img|picture|video|audio|file|attachment|mention)";
const EMBEDDED_KEY = new RegExp(`${EMBEDDED_NAME}$`, "i"), EMBEDDED_TYPE = new RegExp(`^${EMBEDDED_NAME}`, "i");
const EMBEDDED_TAG = /<(?:img|video|audio|iframe|object)\b/i;
const EMBEDDED_MARKDOWN = /!\[[^\]\n]*\]\(|<(?:img|video|audio|iframe|object)\b/gi;

/** Whether a node of the document is a picture, a file or a mention. Its texts are not looked at: an error message in the card may say `"file":`. */
function hasEmbeddedNode(node: unknown): boolean {
  if (Array.isArray(node)) return node.some(hasEmbeddedNode);
  const map = asRecord(node);
  return map !== undefined && Object.entries(map).some(([key, value]) =>
    EMBEDDED_KEY.test(key) || (/type$/i.test(key) && typeof value === "string" && EMBEDDED_TYPE.test(value)) || hasEmbeddedNode(value));
}

/**
 * Whether the field holds anything besides words, also inside our own segment, where a developer may have pasted a picture.
 * The card's own text may look like one (`<img`, `"image":`), so inside the segment only what the plain words do not have counts.
 */
function hasEmbedded(rich: Record<string, unknown>, markdown: string): boolean {
  const { doc, doc_html: html, doc_text: text, is_empty: _empty, ...others } = rich;
  let document = doc;
  if (typeof doc === "string" && doc.trim()) {
    try { document = JSON.parse(doc); } catch { if (EMBEDDED.test(doc)) return true; }
  }
  const count = (value: unknown) => (typeof value === "string" ? value.match(EMBEDDED_MARKDOWN)?.length ?? 0 : 0);
  return hasEmbeddedNode(document) || (typeof html === "string" && EMBEDDED_TAG.test(html)) || EMBEDDED.test(JSON.stringify(others))
    || EMBEDDED.test(textOutsideBugCard(markdown)) || count(markdown) > count(text);
}

const ESCAPED = /\\([!-/:-@[-`{-~])/g;
const BLOCK_MARKUP = /^\s*(?:#{1,6}\s|>|[-*+]\s|\d+[.)]\s|\||```|(?:[-*_]\s*){3,}$)|^ {4,}\S/m;
const INLINE_MARKUP = /\*(?=\S)|(?<=\S)\*|~~|`|<[/!a-z]|\]\(|(?<!\w)_+(?=\S)|\{\{/i;
const words = (text: string) => text.replace(/\s+/g, "");

/** Markdown that is no more than its words, so writing it back leaves the text as it was. */
function isPlainMarkdown(markdown: string, plain: string): boolean {
  const bare = markdown.replace(ESCAPED, "");
  return !BLOCK_MARKUP.test(bare) && !INLINE_MARKUP.test(bare) && words(markdown.replace(ESCAPED, "$1")) === words(plain);
}

/**
 * The field's current Markdown. Writing replaces the whole field, so this throws, and nothing is written, when the
 * formatting was not read or when the developers' part has any. Only the text outside our own card is judged: the
 * card itself has headings and lists.
 */
function readFieldMarkdown(fields: unknown, fieldKey: string): string {
  const value = findFieldValue(fields, fieldKey);
  const rich = findRichText(fields, fieldKey);
  if (!rich) {
    if (value !== undefined && isEmptyFieldValue(value)) return "";
    throw new BugCardSyncError("DEV_DESCRIPTION_UNREAD");
  }
  const doc = asRecord(rich.field_value);
  const markdown = asRecord(rich.field_value_markdown)?.markdown;
  if (isEmptyFieldValue(rich.field_value) && isBlank(markdown) && (value === undefined || isEmptyFieldValue(value))) return "";
  if (!doc || typeof doc.doc_text !== "string" || typeof markdown !== "string") throw new BugCardSyncError("DEV_DESCRIPTION_UNREAD");
  if (hasEmbedded(doc, markdown)) throw new BugCardSyncError("DEV_DESCRIPTION_FORMATTED");
  const [outside, outsidePlain] = [textOutsideBugCard(markdown), textOutsideBugCard(doc.doc_text)];
  if (!outside.trim() && !outsidePlain.trim()) {
    // Neither words nor a card, yet Meegle does not call the field empty: something we cannot see is in there.
    if (!markdown.trim()) throw new BugCardSyncError("DEV_DESCRIPTION_UNREAD");
    return "";
  }
  if (!isPlainMarkdown(outside, outsidePlain)) throw new BugCardSyncError("DEV_DESCRIPTION_FORMATTED");
  return markdown;
}

/** "https://meegle.example/<project>/<type slug>/detail/<id>" → its three parts. */
export function parseMeegleWorkitemLink(link: string): { projectKey: string; typeKey: string; workitemId: string } | undefined {
  const match = /\/([^/?#]+)\/([^/?#]+)\/detail\/(\d+)/.exec(link);
  return match ? { projectKey: match[1]!, typeKey: match[2]!, workitemId: match[3]! } : undefined;
}

/** How often one sync follows a card that is being moved to another workitem. */
const MAX_TARGETS = 3;

const chains = new Map<string, Promise<unknown>>();

/** One sync at a time per card, so two quick saves cannot write their revisions out of order. */
function serialize<T>(key: string, work: () => Promise<T>): Promise<T> {
  const run = (chains.get(key) ?? Promise.resolve()).catch(() => undefined).then(work);
  chains.set(key, run);
  void run.finally(() => { if (chains.get(key) === run) chains.delete(key); }).catch(() => undefined);
  return run;
}

/**
 * Writes the ticket's card into the Description2 field of its Meegle workitem. Only the Octo segment is replaced;
 * the developers' own text stays. Never throws: the code of a failure is stored on the card ("未同步到 Meegle") so the
 * workbench can show it and retry, and saving the card or creating the workitem is never blocked by it.
 * Only a revision higher than the one already written is sent, unless `force` (the manual retry) is set.
 */
export function createDevDescriptionSync(deps: DevDescriptionSyncDeps = {}) {
  const getStore = () => deps.store ?? new PostgresBugCardStore();
  const log = deps.log ?? syncLogger;
  const now = deps.now ?? (() => new Date().toISOString());
  const fieldKeyFor = deps.fieldKeyForType ?? ((typeKey: string) => getDevDescriptionFieldKey(typeKey));
  const createClient = deps.createClient ?? ((masterUserId: string) => createMeegleClientForMasterUser(masterUserId));

  return {
    async syncTicket(input: { ticket: BugCardTicket; masterUserId: string; force?: boolean; actionRunId?: string }): Promise<DevDescriptionSyncResult> {
      const store = getStore();
      const { actionRunId } = input;
      let detail: Awaited<ReturnType<typeof store.getByTicket>>;
      try {
        detail = await store.getByTicket(input.ticket);
      } catch (error) {
        log.error({ actionRunId, recordId: input.ticket.recordId, message: errorMessage(error) }, "BUG_CARD_SYNC_LOOKUP_FAILED");
        return failedSync("BUG_CARD_LOOKUP_FAILED");
      }
      if (!detail) return { status: "skipped", reason: "no_card" };
      const cardId = detail.card.id;
      /** One write to the workitem the card is linked to now; "moved" when it was linked to another one meanwhile. */
      const writeOnce = async (): Promise<DevDescriptionSyncResult | "moved"> => {
        let target = linkedWorkitem(detail!.card.meegle);
        let phase: "read" | "write" = "read";
        try {
          // A card saved after the workitem was created is linked through the ticket's own Meegle link.
          if (!detail!.card.meegle?.workitemId) {
            const bug = (await store.findTicketMeegleLinks(input.ticket))
              .map((link) => ({ link, ...parseMeegleWorkitemLink(link) }))
              .find((item) => item.typeKey && isMeegleProductionBugType(item.typeKey));
            if (!bug?.projectKey || !bug.typeKey || !bug.workitemId) return { status: "skipped" as const, reason: "no_workitem" as const };
            await store.linkMeegle(cardId, {
              projectKey: bug.projectKey, typeKey: toMeegleWorkitemTypeKey(bug.typeKey), workitemId: bug.workitemId, link: bug.link,
            }, now());
            detail = await store.getByTicket(input.ticket) ?? detail;
          }
          // Re-read inside the lock: an earlier queued sync may already have written this revision.
          const fresh = (await store.getByTicket(input.ticket)) ?? detail!;
          const meegle = fresh.card.meegle;
          target = linkedWorkitem(meegle);
          if (!meegle || !target) return { status: "skipped" as const, reason: "no_workitem" as const };
          const revision = fresh.card.currentRevision;
          if (!input.force && meegle.syncStatus === "synced" && (meegle.syncedRevision ?? 0) >= revision) {
            return { status: "skipped" as const, reason: "up_to_date" as const };
          }
          // Checked again here: the card may have been saved before a rule existed, and a retry would send it out.
          const sensitive = findBugCardSensitiveContent(fresh.current.content);
          if (sensitive.length) throw new BugCardSyncError("BUG_CARD_SENSITIVE_CONTENT", sensitive);
          const { projectKey, workitemId } = target;
          // Cards linked before this was fixed may hold the URL name.
          const typeKey = toMeegleWorkitemTypeKey(target.typeKey);
          const fieldKey = fieldKeyFor(typeKey);
          if (!fieldKey) throw new BugCardSyncError("DEV_DESCRIPTION_NOT_CONFIGURED");
          const client = await createClient(input.masterUserId);
          const readWorkitem = async () => {
            const [workitem] = await client.getWorkitemsWithRichText(projectKey, typeKey, [workitemId]);
            if (!workitem) throw new BugCardSyncError("MEEGLE_WORKITEM_NOT_FOUND");
            return workitem;
          };
          const workitem = await readWorkitem();
          // The review queue is dated by the workitem. A missing date is no reason not to write the card.
          const createdAt = workitem.createdAt && !Number.isNaN(Date.parse(workitem.createdAt)) ? new Date(workitem.createdAt).toISOString() : undefined;
          if (createdAt && createdAt !== meegle.createdAt) {
            await store.setMeegleCreatedAt(cardId, workitemId, createdAt).catch((error: unknown) => {
              log.warn({ actionRunId, cardId, message: errorMessage(error) }, "BUG_CARD_CREATED_AT_FAILED");
            });
          }
          const current = readFieldMarkdown(workitem.fields, fieldKey);
          const priority = await store.findTicketPriority(input.ticket);
          const segment = renderBugCardSegment({
            content: fresh.current.content, revision, ...(fresh.card.ticketNo ? { ticketNo: fresh.card.ticketNo } : {}), ...(priority ? { priority } : {}),
            savedByName: fresh.current.savedByName, savedAt: fresh.current.savedAt,
            ...(buildBugCardWorkbenchUrl(input.ticket) ? { workbenchUrl: buildBugCardWorkbenchUrl(input.ticket)! } : {}),
          });
          const markdown = replaceBugCardSegment(current, segment);
          phase = "write";
          const { confirmed } = await client.updateWorkitem(projectKey, typeKey, workitemId, [{ fieldKey, markdown }]);
          phase = "read";
          // Without an explicit success code, only this revision's marker in the field proves that it was written.
          if (!confirmed && !fieldContains((await readWorkitem()).fields, fieldKey, bugCardSegmentStart(revision))) {
            throw new BugCardSyncError("MEEGLE_WRITE_UNCONFIRMED");
          }
          const stored = await store.setMeegleSync(cardId, target, { status: "synced", revision }, now());
          return stored ? { status: "synced" as const, revision } : "moved";
        } catch (error) {
          const errorCode = syncErrorCode(error, phase);
          const hits = error instanceof BugCardSyncError ? error.hits : [];
          log.error({
            actionRunId, cardId, recordId: input.ticket.recordId, errorCode, ...(hits.length ? { hits } : {}), message: errorMessage(error),
            statusCode: getErrorStatusCode(error), response: getErrorResponseSummary(error),
          }, "BUG_CARD_SYNC_FAILED");
          // Without a workitem there is nothing to mark as "未同步".
          const stored = !target || await store.setMeegleSync(cardId, target, { status: "failed", errorCode, ...(hits.length ? { hits } : {}) }, now()).catch((storeError: unknown) => {
            log.error({ actionRunId, cardId, message: errorMessage(storeError) }, "BUG_CARD_SYNC_STATUS_FAILED");
            return true;
          });
          return stored ? failedSync(errorCode, hits) : "moved";
        }
      };
      return serialize(cardId, async () => {
        for (let attempt = 1; attempt <= MAX_TARGETS; attempt += 1) {
          const result = await writeOnce();
          if (result !== "moved") return result;
          log.warn({ actionRunId, cardId, attempt }, "BUG_CARD_SYNC_TARGET_MOVED");
        }
        return failedSync("MEEGLE_WORKITEM_CHANGED");
      });
    },
  };
}
