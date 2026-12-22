import type { Kysely } from "kysely";
import type { DatabaseSchema } from "../../adapters/postgres/schema.js";
import type { MeegleShellClient } from "../../adapters/meegle/meegle-shell-client.js";
import { ApprovalLinksStore } from "../../adapters/postgres/approval-links-store.js";
import type { LarkApprovalTask } from "../../config/platform-sync-config.js";
import type { ApprovalLinkInput, ApprovalRef, MeegleRef, ObjectRef, ObjectSummary, TicketRef } from "../../domain/lark-approval.js";
import { loadLarkBaseWorkflowConfig, type LarkBaseWorkflowConfig } from "../../modules/lark-base/lark-base-workflow-config.js";
import { parseMeegleSourceTimestamp } from "../../utils/meegle-source-time.js";
import { forwardEvidence, fieldValues, topicEvidence, key, mappedValues, reverseFields,
  type Edge, type Evidence, type Ticket, type WorkItem } from "./approval-link-evidence.js";

type Input = {
  db: Kysely<DatabaseSchema>;
  config: Pick<LarkApprovalTask, "tenantKey" | "approvalCode" | "historyBefore" | "tickets" | "meegle">;
  approvals: ApprovalLinkInput[];
  workflow?: LarkBaseWorkflowConfig;
};

export type LinkPath = { via: TicketRef[]; evidence: Evidence[]; historical: boolean };
type Target = { ref: ObjectRef; paths: LinkPath[] };
type Candidate = Target & { reason: string };

function indexLinks(edges: Edge[], historicalApprovals: Set<string>) {
  // Coalesce corroborating evidence for a single pair. Ambiguous paths never
  // propagate, even if only one of their endpoints remains visible later.
  const pairs = new Map<string, { ticket: TicketRef; target: ApprovalRef | MeegleRef; evidence: Set<Evidence>; reason?: string }>();
  for (const edge of edges) {
    const pairKey = JSON.stringify([key(edge.target), key(edge.ticket)]);
    const { reason } = edge;
    const pair = pairs.get(pairKey);
    if (pair && !pair.reason && reason) continue;
    if (!pair || (pair.reason && !reason)) {
      pairs.set(pairKey, { ticket: edge.ticket, target: edge.target, evidence: new Set([edge.evidence]), reason });
    } else {
      pair.evidence.add(edge.evidence);
    }
  }

  const confirmed = new Map<string, Map<string, Target>>();
  const candidates = new Map<string, Candidate[]>();
  const byTicket = new Map<string, { approval: ApprovalRef; path: LinkPath }[]>();
  function connect(a: ObjectRef, b: ObjectRef, path: LinkPath, reason?: string) {
    for (const [from, ref] of [[a, b], [b, a]]) {
      const id = key(from);
      if (reason) {
        const targets = candidates.get(id) ?? [];
        targets.push({ ref, paths: [path], reason });
        candidates.set(id, targets);
      } else {
        const targets = confirmed.get(id) ?? new Map<string, Target>();
        const item = targets.get(key(ref)) ?? { ref, paths: [] };
        item.paths.push(path);
        targets.set(key(ref), item);
        confirmed.set(id, targets);
      }
    }
  }

  const historicalTickets = new Set<string>();
  for (const { ticket, target, evidence, reason } of pairs.values()) {
    if (target.kind !== "lark-approval") continue;
    const path = { via: [], evidence: [...evidence], historical: evidence.has("ticket_description_topic") };
    connect(ticket, target, path, reason);
    if (!reason) {
      if (historicalApprovals.has(key(target))) historicalTickets.add(key(ticket));
      const entries = byTicket.get(key(ticket)) ?? [];
      entries.push({ approval: target, path });
      byTicket.set(key(ticket), entries);
    }
  }
  for (const { ticket, target, evidence, reason } of pairs.values()) {
    if (target.kind !== "meegle-workitem") continue;
    const forward = [...evidence].filter(e => e === "ticket_meegle_link");
    const direct = historicalTickets.has(key(ticket)) ? [...evidence] : forward;
    if (!direct.length) continue;
    connect(ticket, target, { via: [], evidence: direct, historical: !forward.length }, reason);
    if (reason) continue;
    for (const { approval, path } of byTicket.get(key(ticket)) ?? []) {
      const allowed = historicalApprovals.has(key(approval)) ? direct : forward;
      if (!allowed.length) continue;
      connect(approval, target, { via: [ticket], evidence: [...path.evidence, ...allowed],
        historical: path.historical || !allowed.includes("ticket_meegle_link") });
    }
  }

  return {
    related(ref: ObjectRef) {
      const id = key(ref);
      return { confirmed: [...(confirmed.get(id)?.values() ?? [])], candidates: candidates.get(id) ?? [] };
    },
    linkState(ref: ApprovalRef): "linked" | "unlinked" | "needs_review" {
      const id = key(ref);
      if (candidates.has(id)) return "needs_review";
      return confirmed.has(id) ? "linked" : "unlinked";
    },
  };
}

const asIso = (value: number | undefined) => value === undefined || !Number.isFinite(new Date(value).valueOf()) ? null : new Date(value).toISOString();

async function readSources(input: Input, client?: Pick<MeegleShellClient, "getWorkitemDetails">) {
  const { config } = input;
  const store = new ApprovalLinksStore(input.db);
  const source = config.tickets;
  const base = process.env.LARK_BASE_URL?.includes("feishu") ? "https://base.feishu.cn" : "https://base.larksuite.com";
  const workflow = input.workflow ?? (config.meegle.length ? loadLarkBaseWorkflowConfig() : undefined);
  const baseUrl = process.env.MEEGLE_BASE_URL || "https://project.larksuite.com";
  const origin = URL.canParse(baseUrl) && new URL(baseUrl).protocol === "https:" ? new URL(baseUrl).origin : "";
  const approvals = input.approvals.filter(({ ref }) => ref.tenantKey === config.tenantKey && ref.approvalCode === config.approvalCode);
  const historicalApprovals = new Set(approvals
    .filter(item => config.historyBefore && Date.parse(item.startedAt) < Date.parse(config.historyBefore))
    .map(item => key(item.ref)));
  const history = !!source && historicalApprovals.size > 0;
  const summaries = new Map<string, ObjectSummary>();
  const tickets: Ticket[] = [];
  const workItems: WorkItem[] = [];
  const workItemPaths = new Set<string>();
  const health = { partial: !!config.meegle.length && !origin, stale: false, ticketsAvailable: false, meegleAvailable: false };
  const unavailableTypes = new Set<string>();
  const markPartial = () => { health.partial = true; return undefined; };

  const readTickets = async () => {
    if (!source) return;
    const [rows, checkpoint] = await Promise.all([
      store.tickets(source), store.checkpoint("lark", source.baseId + "/" + source.tableId).catch(markPartial),
    ]);
    health.partial ||= !!checkpoint?.last_error;
    for (const row of rows) {
      const ref: TicketRef = { kind: "lark-ticket", baseId: source.baseId, tableId: source.tableId, recordId: row.record_id };
      // The cleaned URL can be inferred from a description. Check the original
      // message fields so only historical applications can use that fallback.
      const fields: Record<string, unknown> = JSON.parse(row.fields_json);
      const forward = [fields["meegle链接"], fields["Meegle Link"], fields.meegleLink].find(value => fieldValues(value).length);
      tickets.push({ ref, forward, fields, sharedUrl: row.octo_url ?? row.shared_url });
      if (row.deleted_at) continue;
      const time = row.source_updated_at;
      summaries.set(key(ref), { ref, displayNo: row.ticket_number || row.record_id, title: row.title, status: row.ticket_status,
        updatedAt: time ? asIso(/^\d+$/.test(time) ? Number(time) : Date.parse(time)) : null,
        sourceUrl: base + "/base/" + encodeURIComponent(ref.baseId) + "/table/" + encodeURIComponent(ref.tableId)
          + "/record/" + encodeURIComponent(ref.recordId) });
      health.stale ||= row.stale;
    }
    health.ticketsAvailable = !!rows.length || !!checkpoint?.last_success_at;
    health.partial ||= !health.ticketsAvailable;
  };

  const readType = async (projectKey: string, workItemTypeKey: string) => {
    const [rows, checkpoint] = await Promise.all([
      store.workItems(projectKey, workItemTypeKey, history && !client),
      store.checkpoint("meegle", projectKey + "/" + workItemTypeKey).catch(markPartial),
    ]);
    if (!rows.length && !checkpoint?.last_success_at) throw new Error("WORKITEM_SOURCE_EMPTY");
    health.meegleAvailable = true;
    health.partial ||= !!checkpoint?.last_error;
    const { slug, records, messages, usableSlug } = reverseFields(workflow, workItemTypeKey);
    health.partial ||= !usableSlug;
    for (const type of [slug, workItemTypeKey]) workItemPaths.add("/" + projectKey + "/" + type + "/detail");
    const detail = new Map<string, Record<string, unknown>>();
    if (history && client) {
      const fields = [...records, ...messages].filter(name => !["Lark Record Link", "Lark Message Link"].includes(name));
      if (!fields.length) health.partial = true;
      for (let start = 0; fields.length && start < rows.length; start += 50) {
        const ids = rows.slice(start, start + 50).map(row => row.work_item_id);
        // The CLI fans out per ID and can return a successful batch with missing rows.
        let pending = ids;
        for (let attempt = 0; pending.length && attempt < 2; attempt++) {
          const items = await client.getWorkitemDetails(projectKey, workItemTypeKey, pending, fields).catch(markPartial);
          if (!items) break;
          for (const item of items) if (item.type === workItemTypeKey && pending.includes(item.id)) detail.set(item.id, item.fields);
          pending = pending.filter(id => !items.some(item => item.id === id));
        }
        if (ids.some(id => !detail.has(id))) health.partial = true;
      }
    }
    const reverseKeys = new Set([...records, ...messages]);
    let projected = false;
    for (const row of rows) {
      const ref: MeegleRef = { kind: "meegle-workitem", projectKey, workItemTypeKey, workItemId: row.work_item_id };
      let fields = detail.get(row.work_item_id);
      if (row.payload_json) {
        try { fields = JSON.parse(row.payload_json)?.fields ?? undefined; }
        catch { health.partial = true; }
        if (fields && mappedValues(fields, reverseKeys).length) projected = true;
      }
      workItems.push({ ref, slug, fields });
      summaries.set(key(ref), { ref, displayNo: ref.workItemId, title: row.title, status: row.status,
        updatedAt: asIso(parseMeegleSourceTimestamp(row.source_updated_at)),
        sourceUrl: origin && usableSlug ? origin + "/" + encodeURIComponent(projectKey) + "/" + encodeURIComponent(slug)
          + "/detail/" + encodeURIComponent(ref.workItemId) : null });
      health.stale ||= row.stale;
    }
    // An omitted reverse projection cannot establish that no historical link exists.
    if (history && rows.length && !client && !projected) health.partial = true;
  };

  const scopes = new Map(config.meegle.flatMap(({ projectKey, workItemTypeKeys }) => workItemTypeKeys.map(type =>
    [JSON.stringify([projectKey, type]), { projectKey, type }] as const)));
  const readScope = async ([id, scope]: [string, { projectKey: string; type: string }]) => {
    await readType(scope.projectKey, scope.type).catch(() => { unavailableTypes.add(id); markPartial(); });
  };
  const ticketsFailed = () => {
    // A partially parsed table cannot establish uniqueness.
    tickets.length = 0;
    summaries.forEach(({ ref }, id) => { if (ref.kind === "lark-ticket") summaries.delete(id); });
    markPartial();
  };
  if (client) {
    await readTickets().catch(ticketsFailed);
    for (const entry of scopes) await readScope(entry);
  } else {
    await Promise.all([readTickets().catch(ticketsFailed), ...[...scopes].map(readScope)]);
  }
  workItems.sort((a, b) => key(a.ref).localeCompare(key(b.ref)));
  const visible = tickets.filter(ticket => summaries.has(key(ticket.ref)));
  const { edges, unresolved } = forwardEvidence(visible, workItems, origin, workItemPaths);
  if (health.ticketsAvailable) {
    for (const edge of topicEvidence(approvals, tickets, workItems, historicalApprovals, workflow)) {
      if (summaries.has(key(edge.ticket))) edges.push(edge);
    }
  }
  return { health, summaries, approvals, graph: indexLinks(edges, historicalApprovals), unresolved,
    typeAvailable: (ref: MeegleRef) => !unavailableTypes.has(JSON.stringify([ref.projectKey, ref.workItemTypeKey])) };
}

export async function loadApprovalLinks(input: Input) {
  const { health, summaries, graph, unresolved, typeAvailable } = await readSources(input);
  return { ...graph, ...health, typeAvailable,
    hasUnresolvedLink(ref: ObjectRef) {
      if (ref.kind === "lark-ticket") return unresolved.has(key(ref));
      return ref.kind === "lark-approval" && graph.related(ref).confirmed.some(t => unresolved.has(key(t.ref)));
    },
    summary: (ref: ObjectRef) => summaries.get(key(ref)) };
}

export async function previewApprovalLinks(input: Input & { meegleClient?: Pick<MeegleShellClient, "getWorkitemDetails"> }) {
  if (!input.config.tickets) throw new Error("HISTORY_SCOPE_REQUIRED");
  const { health, approvals, graph, unresolved } = await readSources(input, input.meegleClient);
  const rows = approvals.map(({ ref }) => ({ ref, ...graph.related(ref) }));
  const ticketIds = new Set<string>(), itemIds = new Set<string>();
  const totals = { approvals: rows.length, linked: 0, tickets: 0, withMeegle: 0, workItems: 0, needsReview: 0,
    byTopic: 0, byDescription: 0, reverseOnly: 0 };
  for (const row of rows) {
    const evidence = row.confirmed.flatMap(target => target.paths.flatMap(path => path.evidence));
    if (row.candidates.length) totals.needsReview++;
    if (evidence.includes("support_topic")) totals.byTopic++;
    else if (evidence.includes("ticket_description_topic")) totals.byDescription++;
    if (!row.confirmed.length) continue;
    totals.linked++;
    const linkedItems = row.confirmed.filter(target => target.ref.kind === "meegle-workitem");
    if (linkedItems.length) {
      totals.withMeegle++;
      if (!evidence.includes("ticket_meegle_link")) totals.reverseOnly++;
    }
    for (const { ref } of row.confirmed) (ref.kind === "meegle-workitem" ? itemIds : ticketIds).add(key(ref));
  }
  totals.tickets = ticketIds.size;
  totals.workItems = itemIds.size;
  const unresolvedTickets = [...ticketIds].filter(id => unresolved.has(id)).length;
  return { totals, rows, unresolvedTickets, partial: health.partial, stale: health.stale };
}
