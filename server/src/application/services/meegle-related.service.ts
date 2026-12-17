import type { LarkClient } from "../../adapters/lark/lark-client.js";
import {
  PostgresPlatformSyncStore,
  type LarkBaseTicketSyncRef,
  type PlatformSyncStore,
} from "../../adapters/postgres/platform-sync-store.js";
import { redactSupportText } from "../../domain/support-ticket-analysis.js";
import { DEFAULT_LARK_AUTH_BASE_URL } from "../../platform-url.js";
import { buildAuthenticatedLarkClient } from "./lark-auth-client.factory.js";
import { previewText } from "./meegle-preview-fields.js";

interface RelatedInput {
  masterUserId: string;
  actionRunId?: string;
  /** Extracted on the server from this Meegle work item, never from the request. */
  texts: string[];
  tickets: boolean;
  documents: boolean;
}

interface RelatedDeps {
  store?: Pick<PlatformSyncStore, "getLarkBaseTicketsForCleaning" | "findLarkBaseTicketByRecordId">;
  clientFor?: (userId: string, actionRunId?: string) => Promise<Pick<LarkClient, "readDocumentText">>;
}

interface RelatedResult {
  tickets?: (LarkBaseTicketSyncRef & {
    ticketNumber?: string;
    title: string;
    status?: string;
    description?: string;
    syncedAt: string;
  })[];
  documents?: { url: string; text: string }[];
  unavailable?: string[];
  truncated?: string[];
}

type TicketLink = Omit<LarkBaseTicketSyncRef, "tableId"> & { tableId?: string };

// Same Base routes and aliases as the extension. Conflicting identifiers are not a verified link.
function ticketLink(url: URL): TicketLink | undefined {
  const hash = url.hash.slice(1);
  const route = url.pathname === "/" && hash.startsWith("/base/") ? hash.split("?")[0] : url.pathname;
  const path = /^\/base(?:\/([\w-]+)(?:\/table\/([\w-]+))?(?:\/record\/([\w-]+))?)?\/?$/.exec(route);
  if (!path) return;
  const params = new URLSearchParams(url.search);
  if (hash.includes("?")) {
    for (const [key, value] of new URLSearchParams(hash.slice(hash.indexOf("?") + 1))) params.append(key, value);
  }
  function id(segment: string | undefined, names: string[]) {
    const values = new Set(names.flatMap(name => params.getAll(name)));
    if (segment) values.add(segment);
    if (!values.size) return undefined;
    const [value] = values;
    return values.size === 1 && /^[\w-]{1,128}$/.test(value) ? value : "";
  }
  const baseId = id(path[1], ["baseId", "appId", "app", "base"]);
  const tableId = id(path[2], ["tableId", "table", "tbl", "table_id"]);
  const recordId = id(path[3], ["recordId", "record", "record_id"]);
  if (!baseId || !recordId || tableId === "") return;
  return { baseId, tableId, recordId };
}

function* linkedSources(texts: string[]) {
  for (const text of texts) {
    for (const match of text.matchAll(/https?:\/\/[^\s"'<>）)、，。；！\]]+/giu)) {
      let url: URL;
      try {
        url = new URL(match[0].replace(/&amp;/g, "&").replace(/[.,;]+$/, ""));
      } catch { continue; }
      if (url.protocol !== "https:" || url.username || url.password || url.port
        || !/(^|\.)(larksuite\.com|feishu\.cn)$/.test(url.hostname)
        || url.hostname.startsWith("project.")) continue;
      const doc = /^\/(docx|wiki|doc|docs)\/([a-zA-Z0-9_-]{1,128})\/?$/.exec(url.pathname);
      if (doc) {
        yield { kind: "document" as const, type: doc[1], token: doc[2], url: url.origin + url.pathname };
        continue;
      }
      if (url.pathname.startsWith("/base") || url.hash.startsWith("#/base/")) {
        yield { kind: "ticket" as const, ref: ticketLink(url) };
      }
    }
  }
}

const ticketKey = ({ baseId, tableId, recordId }: TicketLink) => JSON.stringify([baseId, tableId, recordId]);

async function clientFor(userId: string, actionRunId?: string) {
  return (await buildAuthenticatedLarkClient(userId, DEFAULT_LARK_AUTH_BASE_URL, { actionRunId })).client;
}

export async function readMeegleRelated(input: RelatedInput, deps: RelatedDeps = {}): Promise<RelatedResult> {
  if (!input.tickets && !input.documents) return {};
  const result: RelatedResult = {};
  const unavailable = new Set<string>();
  const truncated = new Set<string>();
  const tickets = new Map<string, TicketLink>();
  const documents = new Map<string, { type: "docx" | "wiki"; token: string; url: string }>();
  for (const link of linkedSources(input.texts)) {
    if (input.tickets && link.kind === "ticket") {
      if (!link.ref) unavailable.add("tickets");
      else tickets.set(ticketKey(link.ref), link.ref);
    }
    if (input.documents && link.kind === "document") {
      const { type, token, url } = link;
      if (type === "docx" || type === "wiki") documents.set(type + "/" + token, { type, token, url });
      else unavailable.add("documents");
    }
  }

  function plain(value: string | undefined, key: string, limit: number) {
    const text = redactSupportText(previewText(value));
    if (text.length <= limit) return text;
    truncated.add(key);
    return text.slice(0, limit).replace(/[\uD800-\uDBFF]$/, "");
  }

  if (input.tickets) {
    result.tickets = [];
    if (tickets.size > 5) truncated.add("tickets");
    if (tickets.size) {
      try {
        const store = deps.store ?? new PostgresPlatformSyncStore();
        const refs = new Map<string, LarkBaseTicketSyncRef>();
        for (const { baseId, tableId, recordId } of [...tickets.values()].slice(0, 5)) {
          // A shared link may omit the table. Resolve it only for a unique record in this Base.
          const ref = tableId ? { baseId, tableId, recordId } : await store.findLarkBaseTicketByRecordId(recordId);
          if (!ref || ref.baseId !== baseId || ref.recordId !== recordId) unavailable.add("tickets");
          else refs.set(ticketKey(ref), { baseId, tableId: ref.tableId, recordId });
        }
        const rows = refs.size ? await store.getLarkBaseTicketsForCleaning([...refs.values()]) : [];
        for (const ref of refs.values()) {
          const row = rows.find(item => !item.deletedAt && ticketKey(item) === ticketKey(ref));
          if (!row) {
            unavailable.add("tickets");
            continue;
          }
          result.tickets.push({
            ...ref,
            title: plain(row.title, "tickets", 400),
            ticketNumber: plain(row.ticketNumber, "tickets", 100) || undefined,
            status: plain(row.ticketStatus, "tickets", 100) || undefined,
            description: plain(row.detailDescription, "tickets", 2000) || undefined,
            syncedAt: row.syncedAt,
          });
        }
      } catch { unavailable.add("tickets"); }
    }
  }

  if (input.documents) {
    result.documents = [];
    if (documents.size > 3) truncated.add("documents");
    if (documents.size) {
      // One shared budget includes user-token lookup, Wiki resolution and all document reads.
      let timer: ReturnType<typeof setTimeout> | undefined;
      const deadline = new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), 4500); });
      try {
        const client = await Promise.race([(deps.clientFor ?? clientFor)(input.masterUserId, input.actionRunId), deadline]);
        if (!client) throw new Error("LARK_DOCUMENT_TIMEOUT");
        const reads = await Promise.allSettled([...documents.values()].slice(0, 3).map(async ({ type, token, url }) => ({
          url, text: plain(await Promise.race([client.readDocumentText(type, token), deadline]), "documents", 8000),
        })));
        for (const read of reads) {
          if (read.status === "fulfilled" && read.value.text) result.documents.push(read.value);
          else unavailable.add("documents");
        }
      } catch { unavailable.add("documents"); }
      finally { clearTimeout(timer); }
    }
  }

  if (unavailable.size) result.unavailable = [...unavailable];
  if (truncated.size) result.truncated = [...truncated];
  return result;
}
