import type { MeegleWorkitemSyncRef } from "../../adapters/postgres/platform-sync-store.js";
import { redactSupportText } from "../../domain/support-ticket-analysis.js";
import { getErrorStatusCode } from "../action-error-envelope.js";
import { richText } from "../../adapters/meegle/meegle-rich-text.js";
import { logger } from "../../logger.js";
import { documentFields } from "./meegle-preview-fields.js";
import { clientFor, type MeeglePreviewDeps } from "./meegle-preview.service.js";

type Source = "description" | "prd" | "comment";
type Link = { url: string; label: string; sources: Source[] };
const record = (value: unknown) => value && typeof value === "object" && !Array.isArray(value)
  ? value as Record<string, unknown> : undefined;

function safeUrl(text: string) {
  if (!/^https?:\/\//i.test(text) || text.length > 4096 || /[\\\s\u0000-\u001f\u007f]/.test(text)) return;
  const raw = text.replace(/&amp;/gi, "&");
  if (!URL.canParse(raw)) return;
  const url = new URL(raw);
  if (url.username || url.password || url.href.length > 4096) return;
  if (/^(applink|www)\.(larksuite\.com|feishu\.cn)$/.test(url.hostname) && /^\/client\//.test(url.pathname)) return;
  if (/(^|\.)(larksuite\.com|feishu\.cn)$/.test(url.hostname) && /^\/base\//.test(url.pathname) && url.searchParams.has("record")) return;
  const hash = url.hash.slice(1);
  for (const params of [url.searchParams, new URLSearchParams(hash), new URLSearchParams(hash.slice(hash.indexOf("?") + 1))]) {
    for (const key of params.keys()) {
      if (/^(?:(?:access|refresh|id)[_-]?token|token|auth|password|api[_-]?key|signature|sig|x-amz-signature|x-goog-signature)$/i.test(key)) return;
    }
  }
  return url.href;
}

class DocumentLinks {
  readonly links = new Map<string, Link>();
  partial = false;
  truncated = false;

  private add(source: Source, raw: string, title?: unknown) {
    const url = safeUrl(raw);
    if (!url) return;
    const label = typeof title === "string" && !/https?:\/\//i.test(title)
      ? redactSupportText(title.replace(/<[^>]+>/g, "").replace(/&amp;/gi, "&").replace(/\0/g, "").replace(/\s+/g, " ").trim()).slice(0, 160).replace(/[\uD800-\uDBFF]$/, "") : "";
    const found = this.links.get(url);
    if (found) {
      if (!found.sources.includes(source)) found.sources.push(source);
      found.label ||= label;
    } else if (this.links.size < 50) this.links.set(url, { url, label, sources: [source] });
    else this.truncated = true;
  }

  collect(source: Source, value: unknown, depth = 0): void {
    if (value == null) return;
    if (depth > 16) { this.partial = true; return; }
    const visit = (entry: unknown) => this.collect(source, entry, depth + 1);
    if (Array.isArray(value)) { value.forEach(visit); return; }
    if (typeof value === "string") {
      if (/^\s*[[{]/.test(value)) {
        try { const json = JSON.parse(value); visit(json); return; } catch { /* Markdown or plain text */ }
      }
      const prose = value
        .replace(/<(https?:\/\/[^\s<>]+)>/gi, (_all, href) => {
          this.add(source, href); return " ";
        })
        .replace(/<a\b[^>]*?\bhref\s*=\s*(["'])(.*?)\1[^>]*>([\s\S]*?)<\/a>/gi, (_all, _q, href, label) => {
          this.add(source, href, label); return " ";
        })
        .replace(/<[^>]+>|!\[[^\]\n]*\]\([^)]*\)/g, " ");
      for (const match of prose.matchAll(/(?:\[([^\]\r\n]{1,160})\]\(\s*)?(https?:\/\/[^\s<>"'\x60\]【】「」《》，。；：！？、（）“”‘’]+)/gi)) {
        let depth = 0;
        let raw = match[2].replace(/[.,;:!?]+$/g, "");
        for (let i = 0; i < raw.length; i++) {
          if (raw[i] === "(") depth++;
          if (raw[i] === ")" && --depth < 0) { raw = raw.slice(0, i); break; }
        }
        this.add(source, raw, match[1]);
      }
      return;
    }
    const node = record(value);
    if (!node || /image|file|attachment|video|picture/i.test(String(node.type ?? node.tag ?? ""))) return;
    const marks = Array.isArray(node.marks) ? node.marks.map(record) : [];
    const target = node.href ?? node.link ?? node.url ?? record(node.attrs)?.href ?? record(node.attributes)?.link
      ?? marks.map(mark => record(mark?.attrs)?.href).find(Boolean);
    if (typeof target === "string") this.add(source, target, node.text ?? node.title ?? node.name ?? node.insert ?? richText(node.content ?? node.children));
    else if (target) visit(target);
    for (const key of ["content", "children", "value", "doc", "doc_html", "doc_text", "ops", "elements", "rich_text", "doc_rich_text"]) visit(node[key]);
    if (!target) { visit(node.text); visit(node.insert); }
  }
}

export class DocumentAccessError extends Error {
  constructor(readonly code: "MEEGLE_BINDING_REQUIRED" | "MEEGLE_AUTH_EXPIRED" | "MEEGLE_ACCESS_DENIED" | "MEEGLE_ACCESS_UNCONFIRMED") {
    super(code);
  }
}

export async function readDocumentLinks(ref: MeegleWorkitemSyncRef, mode: "scan" | "access", user: string, actionRunId: string, deps: MeeglePreviewDeps) {
  const { projectKey, workItemTypeKey, workItemId } = ref;
  const links = new DocumentLinks();
  const reportPartial = (stage: string, error: unknown) => {
    const status = getErrorStatusCode(error);
    if (status === 401) throw new DocumentAccessError("MEEGLE_AUTH_EXPIRED");
    if (status === 403) throw new DocumentAccessError("MEEGLE_ACCESS_DENIED");
    if (status === 400) throw new DocumentAccessError("MEEGLE_ACCESS_UNCONFIRMED");
    if (status === 404) throw error;
    logger.warn({ actionRunId, layer: "adapter", module: "meegle-document-links", stage,
      errorCode: "MEEGLE_DOCUMENT_SOURCE_UNAVAILABLE", status }, "Incomplete Meegle document scan");
    links.partial = true;
  };
  try {
    const client = await (deps.clientFor ?? clientFor)(user);
    if (!client) throw new DocumentAccessError("MEEGLE_BINDING_REQUIRED");
    if (mode === "access") return { ...ref, mode };
    const items = await client.getWorkitemDetails(projectKey, workItemTypeKey, [workItemId]);
    const item = items.find(row => row.id === workItemId && row.type === workItemTypeKey);
    if (!item) return;
    const metadata = await client.getFields(projectKey).catch(error => { reportPartial("adapter.fields", error); return []; });
    for (const field of documentFields(item, metadata)) links.collect(field.source, field.value);
    // Avoid unbounded requests on a repeated page or an inconsistent total.
    const seen = new Set<string>();
    for (let page = 1; page <= 20; page++) {
      const result = await client.getCommentSourcePage(projectKey, workItemTypeKey, workItemId, page);
      let added = false;
      for (const comment of result.items) {
        if ((comment.workItemId != null && comment.workItemId !== workItemId)
          || (comment.workItemTypeKey != null && comment.workItemTypeKey !== workItemTypeKey)) {
          links.partial = true;
          continue;
        }
        if (comment.id != null && seen.has(comment.id)) continue;
        if (comment.id != null) seen.add(comment.id);
        added = true;
        links.collect("comment", comment.richText);
        links.collect("comment", comment.content);
      }
      if (!result.hasMore) break;
      if (!added) { links.partial = true; break; }
      if (page === 20 || links.links.size >= 50) { links.truncated = true; break; }
    }
  } catch (error) {
    if (error instanceof DocumentAccessError) throw error;
    if (getErrorStatusCode(error) === 404) return;
    reportPartial("adapter.scan", error);
    if (!links.links.size) throw error;
  }
  return { ...ref, mode, links: [...links.links.values()], partial: links.partial || links.truncated,
    ...(links.truncated && !links.partial ? { truncated: true as const } : {}) };
}
