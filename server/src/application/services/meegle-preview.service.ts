import { getErrorStatusCode } from "../action-error-envelope.js";
import type { MeegleClient, MeegleComment, MeegleWorkitem } from "../../adapters/meegle/meegle-client.js";
import type { MeegleWorkitemSyncRef } from "../../adapters/postgres/platform-sync-store.js";
import { getResolvedUserStore } from "../../adapters/postgres/resolved-user-store.js";
import { isMeegleProductionBugType } from "../../domain/meegle-workitem-types.js";
import { redactSupportText } from "../../domain/support-ticket-analysis.js";
import { DEFAULT_MEEGLE_AUTH_BASE_URL } from "../../platform-url.js";
import { normalizeTimestamp } from "../../utils/normalize-timestamp.js";
import { createMeegleClient } from "./meegle-client.factory.js";
import { previewText, projectMeegleFields } from "./meegle-preview-fields.js";
import { readMeegleRelated } from "./meegle-related.service.js";

export interface MeeglePreviewQuery extends MeegleWorkitemSyncRef {
  comments: boolean;
  tickets: boolean;
  documents: boolean;
}
type PreviewClient = Pick<MeegleClient, "getWorkitemDetails" | "getFields" | "getCommentPage" | "getCommentSourcePage">;
export interface MeeglePreviewDeps {
  clientFor?: (masterUserId: string) => Promise<PreviewClient | undefined>;
  readRelated?: typeof readMeegleRelated;
}

export async function clientFor(masterUserId: string) {
  const user = await getResolvedUserStore().getById(masterUserId);
  if (!user?.meegleUserKey || !user.meegleBaseUrl) return undefined;
  return createMeegleClient(
    { masterUserId, meegleUserKey: user.meegleUserKey, baseUrl: user.meegleBaseUrl },
    { timeoutMs: 2000, maxRateLimitRetries: 0 },
  );
}

function recentComments(rows: MeegleComment[], truncated: string[]) {
  const texts = rows.map((row) => ({
    text: redactSupportText(previewText(row.content)),
    createdAt: normalizeTimestamp(row.created_at),
    author: redactSupportText(previewText(row.author)) || undefined,
  })).filter((row) => row.text).sort((a, b) => (b.createdAt ?? "").localeCompare(a.createdAt ?? ""));
  // Keep the latest discussion alongside older confirmations and requirement changes.
  const selected = texts.slice(0, 5);
  const decisions = texts.slice(5).filter(({ text }) => /确认|变更|决定|调整|取消|改为|验收|confirmed?|agreed|decision|changed?/i.test(text));
  selected.push(...decisions.slice(0, 5));
  for (const row of texts.slice(5)) {
    if (selected.length === 10) break;
    if (!selected.includes(row)) selected.push(row);
  }
  if (selected.length < texts.length || selected.some(({ text }) => text.length > 1200)) truncated.push("comments");
  return selected.sort((a, b) => (b.createdAt ?? "").localeCompare(a.createdAt ?? ""))
    .map((row) => ({ ...row, text: row.text.slice(0, 1200).replace(/[\uD800-\uDBFF]$/, "") }));
}

export async function readMeeglePreview(
  query: MeeglePreviewQuery,
  snapshot: MeegleWorkitem | undefined,
  masterUserId: string,
  actionRunId: string,
  deps: MeeglePreviewDeps,
) {
  const { projectKey, workItemTypeKey: type, workItemId: id, tickets, documents } = query;
  const matches = (item: MeegleWorkitem) => item.id === id && item.type === type;
  const client = await (deps.clientFor ?? clientFor)(masterUserId).catch(() => undefined);
  let live: MeegleWorkitem | undefined;
  if (client) {
    try {
      const rows = await client.getWorkitemDetails(projectKey, type, [id]);
      live = rows.find(matches);
      if (!live) return undefined;
    } catch (error) {
      const status = getErrorStatusCode(error);
      if (status && status < 500 && ![401, 408, 429].includes(status)) return undefined;
    }
  }
  const [metadata, page] = live && client ? await Promise.all([
    client.getFields(projectKey).catch(() => []),
    query.comments ? client.getCommentPage(projectKey, type, id).catch(() => undefined) : undefined,
  ]) : [];
  const payload = live ?? (snapshot && matches(snapshot) ? snapshot : undefined);
  const fields = projectMeegleFields(type, payload, metadata);
  const { unavailable, truncated } = fields;
  const slug = isMeegleProductionBugType(type) ? "production_bug" : type === "66700acbf297a8f821b4b860" ? "techtask" : type;
  const url = DEFAULT_MEEGLE_AUTH_BASE_URL + "/" + [projectKey, slug, "detail", id].map(encodeURIComponent).join("/");
  if (query.comments && !page) unavailable.push("comments");
  if (page?.hasMore) truncated.push("comments");
  const related = payload && (tickets || documents)
    ? await (deps.readRelated ?? readMeegleRelated)({ masterUserId, texts: fields.links, tickets, documents, actionRunId })
    : {};
  if (!live && tickets && !related.tickets?.length) unavailable.push("tickets");
  if (!live && documents && !related.documents?.length) unavailable.push("documents");
  unavailable.push(...related.unavailable ?? []);
  truncated.push(...related.truncated ?? []);
  return {
    source: live ? "live" as const : "snapshot" as const, url,
    systemLabels: fields.systemLabels, regions: fields.regions,
    ...fields.content,
    ...(page ? { comments: recentComments(page.items, truncated) } : {}),
    ...(related.tickets ? { tickets: related.tickets } : {}),
    ...(related.documents ? { documents: related.documents } : {}),
    unavailable: [...new Set(unavailable)], truncated: [...new Set(truncated)], linkOnly: fields.linkOnly,
  };
}
