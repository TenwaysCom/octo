import type { MeegleClient } from "../../adapters/meegle/meegle-client.js";
import { richText } from "../../adapters/meegle/meegle-rich-text.js";
import { PostgresBugCardStore } from "../../adapters/postgres/bug-card-store.js";
import { bugCardSegmentStart, isOnlyBugCardSegment, renderBugCardSegment, replaceBugCardSegment } from "../../domain/bug-card-render.js";
import { isMeegleProductionBugType, toMeegleWorkitemTypeKey } from "../../domain/meegle-workitem-types.js";
import { logger } from "../../logger.js";
import { getDevDescriptionFieldKey } from "../../modules/lark-base/lark-base-workflow-config.js";
import { createMeegleClientForMasterUser } from "./meegle-apply.service.js";

const syncLogger = logger.child({ module: "bug-card-meegle" });
/**
 * Links from Meegle back to the workbench. The card text itself is written to the Meegle
 * "Dev Description" field by the Dev Description sync (progress list step 5.7 ⑩);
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
// Dev Description sync (Issue #43, step 5.7 ⑩)
// ---------------------------------------------------------------------------

export type DevDescriptionSyncResult =
  | { status: "synced"; revision: number }
  | { status: "skipped"; reason: "no_card" | "no_workitem" | "up_to_date" }
  | { status: "failed"; error: string; revision?: number };

type SyncStore = Pick<PostgresBugCardStore, "getByTicket" | "setMeegleSync" | "setMeegleCreatedAt" | "linkMeegle" | "findTicketMeegleLinks" | "findTicketPriority">;
type SyncClient = Pick<MeegleClient, "getWorkitemDetails" | "updateWorkitem">;

export interface DevDescriptionSyncDeps {
  store?: SyncStore;
  createClient?: (masterUserId: string) => Promise<SyncClient>;
  fieldKeyForType?: (workitemTypeKey: string) => string | undefined;
  now?: () => string;
}

/**
 * How the text goes into the field. Meegle's rich-text "Dev Description" may need its own document format;
 * until that is checked against a real workitem (decision log Q3) the plain text is written as it is.
 */
export function toDevDescriptionFieldValue(text: string): unknown {
  return text;
}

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

const UNREAD_FIELD = "没有读到 Meegle 里 Dev Description 的现有内容，为避免覆盖研发写的内容，这次没有写入。可以稍后重试；一直这样，请检查字段配置和权限。";

/** A string that is really a serialized rich-text document: text cannot simply be added to it. */
function isSerializedDocument(value: string): boolean {
  if (!/^\s*[[{]/.test(value)) return false;
  try { return typeof JSON.parse(value) === "object"; } catch { return false; }
}

/**
 * The developers' own text in the field. Writing replaces the whole field, so when the value was not read, or a
 * formatted value cannot be put back exactly as it was, this throws and nothing is written.
 */
function readFieldText(value: unknown): string {
  if (typeof value === "string" && !isSerializedDocument(value)) return value;
  if (value === undefined) throw new Error(UNREAD_FIELD);
  if (isEmptyFieldValue(value)) return "";
  const wrapped = (value as { value?: unknown }).value;
  if (typeof wrapped === "string" && Object.keys(value as object).length === 1 && !isSerializedDocument(wrapped)) return wrapped;
  const plain = (value as { doc_text?: unknown }).doc_text;
  const text = typeof plain === "string" ? plain : richText(value);
  // Only our own card in there, with no picture or file added: safe to write the new one over it.
  if (isOnlyBugCardSegment(text) && !/<img|image|picture|video|attachment/i.test(JSON.stringify(value))) return "";
  if (!text.trim()) throw new Error(UNREAD_FIELD);
  throw new Error("Dev Description 里已有带格式的内容，为避免覆盖研发写的内容，这次没有写入。请手动把卡片内容贴进去。");
}

/** "https://meegle.example/<project>/<type slug>/detail/<id>" → its three parts. */
export function parseMeegleWorkitemLink(link: string): { projectKey: string; typeKey: string; workitemId: string } | undefined {
  const match = /\/([^/?#]+)\/([^/?#]+)\/detail\/(\d+)/.exec(link);
  return match ? { projectKey: match[1]!, typeKey: match[2]!, workitemId: match[3]! } : undefined;
}

const chains = new Map<string, Promise<unknown>>();

/** One sync at a time per card, so two quick saves cannot write their revisions out of order. */
function serialize<T>(key: string, work: () => Promise<T>): Promise<T> {
  const run = (chains.get(key) ?? Promise.resolve()).catch(() => undefined).then(work);
  chains.set(key, run);
  void run.finally(() => { if (chains.get(key) === run) chains.delete(key); }).catch(() => undefined);
  return run;
}

/**
 * Writes the ticket's card into the Dev Description of its Meegle workitem. Only the Octo segment is replaced;
 * the developers' own text stays. Never throws: a failure is stored on the card ("未同步到 Meegle") so the
 * workbench can show it and retry, and saving the card or creating the workitem is never blocked by it.
 * Only a revision higher than the one already written is sent, unless `force` (the manual retry) is set.
 */
export function createDevDescriptionSync(deps: DevDescriptionSyncDeps = {}) {
  const getStore = () => deps.store ?? new PostgresBugCardStore();
  const now = deps.now ?? (() => new Date().toISOString());
  const fieldKeyFor = deps.fieldKeyForType ?? ((typeKey: string) => getDevDescriptionFieldKey(typeKey));
  const createClient = deps.createClient ?? ((masterUserId: string) => createMeegleClientForMasterUser(masterUserId));

  return {
    async syncTicket(input: { ticket: BugCardTicket; masterUserId: string; force?: boolean }): Promise<DevDescriptionSyncResult> {
      const store = getStore();
      let detail = await store.getByTicket(input.ticket).catch((error: unknown) => {
        syncLogger.error({ message: error instanceof Error ? error.message : String(error) }, "BUG_CARD_SYNC_LOOKUP_FAILED");
        return undefined;
      });
      if (!detail) return { status: "skipped", reason: "no_card" };
      return serialize(detail.card.id, async () => {
        const cardId = detail!.card.id;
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
          if (!meegle?.workitemId || !meegle.projectKey || !meegle.typeKey) return { status: "skipped" as const, reason: "no_workitem" as const };
          const revision = fresh.card.currentRevision;
          if (!input.force && meegle.syncStatus === "synced" && (meegle.syncedRevision ?? 0) >= revision) {
            return { status: "skipped" as const, reason: "up_to_date" as const };
          }
          const { projectKey, workitemId } = meegle;
          // Cards linked before this was fixed may hold the URL name.
          const typeKey = toMeegleWorkitemTypeKey(meegle.typeKey);
          const fieldKey = fieldKeyFor(typeKey);
          if (!fieldKey) throw new Error("没有配置 Dev Description 字段（devDescriptionField 或 MEEGLE_DEV_DESCRIPTION_FIELD_KEY）。");
          const client = await createClient(input.masterUserId);
          const readWorkitem = async () => {
            const [workitem] = await client.getWorkitemDetails(projectKey, typeKey, [workitemId]);
            if (!workitem) throw new Error("在 Meegle 找不到这个工作项。");
            return workitem;
          };
          const workitem = await readWorkitem();
          // The review queue is dated by the workitem. A missing date is no reason not to write the card.
          const createdAt = workitem.createdAt && !Number.isNaN(Date.parse(workitem.createdAt)) ? new Date(workitem.createdAt).toISOString() : undefined;
          if (createdAt && createdAt !== meegle.createdAt) {
            await store.setMeegleCreatedAt(cardId, workitemId, createdAt).catch((error: unknown) => {
              syncLogger.warn({ cardId, message: error instanceof Error ? error.message : String(error) }, "BUG_CARD_CREATED_AT_FAILED");
            });
          }
          const developersText = readFieldText(findFieldValue(workitem.fields, fieldKey));
          const priority = await store.findTicketPriority(input.ticket);
          const segment = renderBugCardSegment({
            content: fresh.current.content, revision, ...(fresh.card.ticketNo ? { ticketNo: fresh.card.ticketNo } : {}), ...(priority ? { priority } : {}),
            savedByName: fresh.current.savedByName, savedAt: fresh.current.savedAt,
            ...(buildBugCardWorkbenchUrl(input.ticket) ? { workbenchUrl: buildBugCardWorkbenchUrl(input.ticket)! } : {}),
          });
          const text = replaceBugCardSegment(developersText, segment);
          const { confirmed } = await client.updateWorkitem(projectKey, typeKey, workitemId, [{ fieldKey, fieldValue: toDevDescriptionFieldValue(text) }]);
          // Without an explicit success code, only this revision's marker in the field proves that it was written.
          if (!confirmed && !JSON.stringify(findFieldValue((await readWorkitem()).fields, fieldKey) ?? "").includes(bugCardSegmentStart(revision))) {
            throw new Error("Meegle 没有确认写入成功，Dev Description 里也没有读到这一版卡片。请稍后重试。");
          }
          await store.setMeegleSync(cardId, { status: "synced", revision }, now());
          return { status: "synced" as const, revision };
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          syncLogger.error({ cardId, message }, "BUG_CARD_SYNC_FAILED");
          await store.setMeegleSync(cardId, { status: "failed", error: message }, now()).catch(() => undefined);
          return { status: "failed" as const, error: message.slice(0, 500) };
        }
      });
    },
  };
}
