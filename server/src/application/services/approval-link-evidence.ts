import type { ApprovalLinkInput, ApprovalRef, MeegleRef, ObjectRef, TicketRef } from "../../domain/lark-approval.js";
import { LARK_TICKET_DESCRIPTION_FIELD_CANDIDATES, LARK_TICKET_MESSAGE_LINK_FIELD_CANDIDATES } from "../../domain/lark-ticket-fields.js";
import type { LarkBaseWorkflowConfig } from "../../modules/lark-base/lark-base-workflow-config.js";

export type Evidence = "approval_number" | "ticket_meegle_link" | "support_topic" | "ticket_description_topic" | "meegle_record_link" | "meegle_topic";
export type Edge = { ticket: TicketRef; target: ApprovalRef | MeegleRef; evidence: Evidence; reason?: string };
export type Ticket = { ref: TicketRef; serials: string[]; forward: unknown; fields?: Record<string, unknown>; sharedUrl?: string | null };
export type WorkItem = { ref: MeegleRef; slug: string; fields?: Record<string, unknown> };

export function key(ref: ObjectRef) {
  switch (ref.kind) {
    case "lark-approval": return JSON.stringify([ref.kind, ref.tenantKey, ref.approvalCode, ref.instanceCode]);
    case "lark-ticket": return JSON.stringify([ref.kind, ref.baseId, ref.tableId, ref.recordId]);
    case "meegle-workitem": return JSON.stringify([ref.kind, ref.projectKey, ref.workItemTypeKey, ref.workItemId]);
  }
}

export function fieldValues(value: unknown): string[] {
  if (typeof value === "string" || typeof value === "number") return [String(value).trim()].filter(Boolean);
  if (Array.isArray(value)) return value.flatMap(fieldValues);
  if (!value || typeof value !== "object") return [];
  const field = value as Record<string, unknown>;
  return fieldValues(field.link ?? field.url ?? field.text ?? field.string_value ?? field.value);
}

function links(values: unknown): URL[] {
  return fieldValues(values).flatMap(value => (value.match(/https:\/\/[^\s"'<>()[\]，；、。]+/gi) ?? []).flatMap(raw => {
    if (!URL.canParse(raw)) return [];
    const url = new URL(raw);
    return url.username || url.password || url.port ? [] : [url];
  }));
}

function topic(url: URL): string[] {
  if (!["applink.larksuite.com", "applink.feishu.cn"].includes(url.hostname)
    || !/^\/client\/(?:thread|chat)\/open\/?$/.test(url.pathname)) return [];
  const params = new URLSearchParams([...url.searchParams].map(([name, value]) => [name.toLowerCase().replaceAll("_", ""), value]));
  const chat = params.get("chatid");
  const thread = params.get("threadid");
  const openChat = params.get("openchatid");
  const openThread = params.get("openthreadid");
  // Never infer an Open API identity from a client numeric ID.
  if (chat && thread) return [JSON.stringify(["client", chat, thread])];
  if (openChat && openThread) return [JSON.stringify(["open", openChat, openThread])];
  return [];
}

export function reverseFields(workflow: LarkBaseWorkflowConfig | undefined, type: string) {
  const mappings = workflow?.issueTypeMappings.filter(item => item.workitemTypeKey === type) ?? [];
  const records = new Set(["Lark Record Link"]);
  const messages = new Set(["Lark Message Link"]);
  for (const mapping of mappings.flatMap(item => item.fieldMappings)) {
    const source = mapping.source;
    if (source?.sourceType === "record_url" || source?.sourceType === "shared_record_url") records.add(mapping.meegleField);
    if (source?.sourceType === "field" && LARK_TICKET_MESSAGE_LINK_FIELD_CANDIDATES.includes(source.sourceField)) messages.add(mapping.meegleField);
  }
  const slug = mappings[0]?.urlSlug ?? type;
  const usableSlug = /^[\w-]+$/.test(slug) && !/^[a-f\d]{24}$/i.test(slug);
  return { records, messages, slug: usableSlug ? slug : type, usableSlug };
}

export function mappedValues(fields: Record<string, unknown>, names: Set<string>) {
  const values = [...names].filter(name => Object.hasOwn(fields, name)).map(name => fields[name]);
  for (const group of [fields.work_item_fields, fields.fields]) {
    if (!Array.isArray(group)) continue;
    for (const field of group) {
      if (names.has(field?.key ?? field?.field_key) || names.has(field?.name ?? field?.field_name)) {
        if (Object.hasOwn(field, "value")) values.push(field.value);
        else if (Object.hasOwn(field, "field_value")) values.push(field.field_value);
      }
    }
  }
  return values;
}

function recordIdentity(url: URL) {
  const path = url.pathname.match(/^\/base\/([^/]+)\/table\/([^/]+)\/record\/([^/]+)\/?$/);
  const baseId = path?.[1] ?? url.pathname.match(/^\/base\/([^/]+)\/?$/)?.[1];
  const tableId = path?.[2] ?? url.searchParams.get("table");
  const recordId = path?.[3] ?? url.searchParams.get("record");
  if (baseId && tableId && recordId) return key({ kind: "lark-ticket", baseId, tableId, recordId });
}

export function currentEvidence(approvals: ApprovalLinkInput[], tickets: Ticket[], workItems: WorkItem[], origin: string,
  workItemPaths: Set<string>) {
  const edges: Edge[] = [];
  const unresolved = new Set<string>();
  const bySerial = new Map<string, ApprovalRef[]>();
  for (const { ref, serialNumber } of approvals) {
    if (serialNumber) bySerial.set(serialNumber, [...(bySerial.get(serialNumber) ?? []), ref]);
  }
  const byPath = new Map<string, MeegleRef[]>();
  for (const { ref, slug } of workItems) {
    for (const type of new Set([slug, ref.workItemTypeKey])) {
      const path = "/" + ref.projectKey + "/" + type + "/detail/" + ref.workItemId;
      byPath.set(path, [...(byPath.get(path) ?? []), ref]);
    }
  }
  for (const ticket of tickets) {
    for (const serial of ticket.serials) {
      const matches = bySerial.get(serial) ?? [];
      for (const target of matches) edges.push({ ticket: ticket.ref, target, evidence: "approval_number",
        ...(matches.length > 1 ? { reason: "ambiguous_approval_number" } : {}) });
    }
    for (const url of links(ticket.forward)) {
      if (url.origin !== origin) continue;
      const path = url.pathname.replace(/\/$/, "");
      const matches = byPath.get(path) ?? [];
      if (!matches.length && workItemPaths.has(path.slice(0, path.lastIndexOf("/")))) unresolved.add(key(ticket.ref));
      for (const target of matches) edges.push({ ticket: ticket.ref, target, evidence: "ticket_meegle_link",
        ...(matches.length > 1 ? { reason: "ambiguous_workitem_type" } : {}) });
    }
  }
  return { edges, unresolved };
}

export function historicalEvidence(approvals: ApprovalLinkInput[], tickets: Ticket[], workItems: WorkItem[], workflow?: LarkBaseWorkflowConfig) {
  const edges: Edge[] = [];
  const byTopic = new Map<string, Map<TicketRef, Evidence>>();
  const designated = new Set(tickets.flatMap(ticket => ticket.serials));
  const records = new Map(tickets.map(ticket => [key(ticket.ref), ticket]));
  const shares = new Map<string, TicketRef[]>();
  for (const ticket of tickets) {
    const fields = ticket.fields ?? {};
    const direct = links(LARK_TICKET_MESSAGE_LINK_FIELD_CANDIDATES.map(name => fields[name])).flatMap(topic);
    const topics = direct.length ? direct : links(LARK_TICKET_DESCRIPTION_FIELD_CANDIDATES.map(name => fields[name])).flatMap(topic);
    for (const id of topics) {
      const matches = byTopic.get(id) ?? new Map();
      matches.set(ticket.ref, direct.length ? "support_topic" : "ticket_description_topic");
      byTopic.set(id, matches);
    }
    if (ticket.sharedUrl) shares.set(ticket.sharedUrl, [...(shares.get(ticket.sharedUrl) ?? []), ticket.ref]);
  }
  for (const approval of approvals) {
    const matches = new Map(links(approval.supportLink).flatMap(topic).flatMap(id => [...(byTopic.get(id) ?? [])]));
    for (const [ticket, evidence] of matches) {
      const serial = approval.serialNumber;
      const conflict = serial && designated.has(serial) && !records.get(key(ticket))?.serials.includes(serial);
      const reason = matches.size > 1 ? "ambiguous_topic" : conflict ? "conflicting_approval_number" : undefined;
      edges.push({ ticket, target: approval.ref, evidence, reason });
    }
  }
  for (const { ref, fields = {} } of workItems) {
    const names = reverseFields(workflow, ref.workItemTypeKey);
    const urls = links(mappedValues(fields, names.records));
    for (const url of urls) {
      if (!/(^|\.)(larksuite\.com|feishu\.cn)$/.test(url.hostname)) continue;
      const identity = recordIdentity(url);
      const ticket = identity && records.get(identity)?.ref;
      const matches = identity ? (ticket ? [ticket] : []) : shares.get(url.href) ?? [];
      for (const ticket of matches) edges.push({ ticket, target: ref, evidence: "meegle_record_link",
        ...(matches.length > 1 ? { reason: "ambiguous_record_link" } : {}) });
    }
    if (urls.length) continue;
    const matches = new Set(links(mappedValues(fields, names.messages)).flatMap(topic).flatMap(id => [...(byTopic.get(id)?.keys() ?? [])]));
    for (const ticket of matches) edges.push({ ticket, target: ref, evidence: "meegle_topic",
      ...(matches.size > 1 ? { reason: "ambiguous_topic" } : {}) });
  }
  return edges;
}
