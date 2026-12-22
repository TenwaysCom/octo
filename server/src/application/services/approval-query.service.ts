import { createHash } from "node:crypto";
import type { Kysely } from "kysely";
import type { DatabaseSchema } from "../../adapters/postgres/schema.js";
import { PostgresLarkApprovalStore, type StoredApproval } from "../../adapters/postgres/lark-approval-store.js";
import { PostgresPlatformSyncCheckpointStore } from "../../adapters/postgres/platform-sync-checkpoint-store.js";
import type { LarkApprovalTask } from "../../config/platform-sync-config.js";
import type { ApprovalAttachment, ApprovalRef, ApprovalSummary, ObjectRef } from "../../domain/lark-approval.js";
import type { ApprovalListQuery } from "../../modules/platform-data/approval.dto.js";
import { approvalScopeKey } from "./lark-approval-sync.service.js";
import { approvalSourceHealth, createApprovalEventHealth } from "./approval-event-health.js";
import { loadApprovalLinks } from "./approval-links.js";

type Reader = import("../../modules/lark-auth/web-workspace-access.js").ApprovalScope & { sources: ObjectRef["kind"][] };
type Links = Awaited<ReturnType<typeof loadApprovalLinks>>;
type Sync = { state: "ready" | "stale" | "partial" | "unavailable"; lastSuccessAt: string | null; reason: string | null };

export class ApprovalQueryError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message); }
}

function missing(): never {
  throw new ApprovalQueryError(404, "NOT_FOUND", "单据或附件不存在或不可见。");
}

function unavailable(): never {
  throw new ApprovalQueryError(503, "SOURCE_UNAVAILABLE", "来源暂不可用，无法确认该记录。");
}

function canDownload(reader: Reader, file: ApprovalAttachment) {
  const required = { form: "form", timeline: "opinions", comment: "comments" } as const;
  return reader.attachments.includes(file.ownerType) && reader.fields.includes(required[file.ownerType]);
}

function stateOf(row: ApprovalSummary, links: Links, historyBefore?: string) {
  if (!links.ticketsAvailable) return null;
  const state = links.linkState(row.ref);
  if (state === "unlinked" && !links.historyAvailable && historyBefore && Date.parse(row.startedAt) < Date.parse(historyBefore)) return null;
  return state;
}

function linkCoverage(sync: Sync, incomplete: boolean): Sync {
  return incomplete && sync.state !== "partial" ? { ...sync, state: "partial", reason: "links_incomplete" } : sync;
}

function summary(row: ApprovalSummary, reader: Reader, links: Links, historyBefore?: string) {
  const people = reader.fields.includes("people");
  const { confirmed } = links.related(row.ref);
  return {
    ref: row.ref, displayNo: row.serialNumber ?? row.ref.instanceCode, serialNumber: row.serialNumber,
    title: reader.fields.includes("form") ? row.title : row.serialNumber ?? row.ref.instanceCode,
    status: row.status, sourceUrl: row.sourceUrl,
    // Older summaries have no separate flow timestamp. Never expose hidden comment activity.
    updatedAt: reader.fields.includes("comments") ? row.updatedAt : row.flowUpdatedAt ?? row.endedAt ?? row.startedAt,
    requestType: row.requestType, system: row.system, applicant: people ? row.applicant : null,
    requester: people ? row.requester : null, department: people ? row.department : null,
    currentNodes: row.currentNodes, startedAt: row.startedAt, endedAt: row.endedAt,
    linkState: stateOf(row, links, historyBefore),
    ticketCount: confirmed.filter(t => t.ref.kind === "lark-ticket").length,
    workItemCount: confirmed.filter(t => t.ref.kind === "meegle-workitem").length,
  };
}

function projectDetail(row: StoredApproval, reader: Reader, links: Links, historyBefore?: string) {
  const fields = reader.fields;
  const people = fields.includes("people");
  const form = fields.includes("form") ? row.form : {};
  const allowed = new Set(["requestType", "system", "status", "startedAt", "endedAt",
    ...Object.keys(form).map(k => "form." + k)]);
  const data = {
    ...summary(row, reader, links, historyBefore), form,
    // Keep manual verification separate from the form keys eligible for AI.
    ...(fields.includes("form") ? { supportLink: row.supportLink ?? null } : {}),
    tasks: row.tasks.map(t => ({ ...t, handler: people ? t.handler : null })),
    timeline: row.timeline.map(t => ({ ...t, handler: people ? t.handler : null, opinion: fields.includes("opinions") ? t.opinion : null })),
    comments: fields.includes("comments") ? row.comments.map(c => ({ ...c, author: people ? c.author : null })) : [],
    attachments: row.attachments.filter(f => canDownload(reader, f)),
    aiAllowedFields: reader.aiAllowedFields.filter(name => allowed.has(name)),
  };
  const revision = createHash("sha256").update(JSON.stringify(data)).digest("hex");
  return { ...data, revision };
}

export function createApprovalQueryService(deps: {
  db: Kysely<DatabaseSchema>;
  task: LarkApprovalTask;
  reader: Reader;
  download: (ref: ApprovalRef, file: ApprovalAttachment) => Promise<{ bytes: Buffer; mimeType: string }>;
}) {
  const { db, task, reader } = deps;
  const store = new PostgresLarkApprovalStore(db);
  const checkpoints = new PostgresPlatformSyncCheckpointStore(db);
  const canRead = (kind: ObjectRef["kind"]) => reader.sources.includes(kind);
  const config = {
    tenantKey: task.tenantKey, approvalCode: task.approvalCode, historyBefore: task.historyBefore,
    tickets: canRead("lark-ticket") ? task.tickets : undefined,
    meegle: canRead("meegle-workitem") ? task.meegle : [],
  };

  function verify(ref: ObjectRef) {
    if (!canRead(ref.kind)) missing();
    switch (ref.kind) {
      case "lark-approval":
        if (ref.tenantKey !== task.tenantKey || ref.approvalCode !== task.approvalCode) missing();
        break;
      case "lark-ticket":
        if (ref.baseId !== config.tickets?.baseId || ref.tableId !== config.tickets?.tableId) missing();
        break;
      case "meegle-workitem":
        if (!config.meegle.some(m => m.projectKey === ref.projectKey && m.workItemTypeKeys.includes(ref.workItemTypeKey))) missing();
        break;
    }
  }

  async function coverage() {
    const [checkpoint, events] = await Promise.all([
      checkpoints.get("lark", approvalScopeKey(task)).catch(() => undefined),
      task.enabled ? createApprovalEventHealth(db, task).read().catch(() => undefined) : undefined,
    ]);
    return { ...approvalSourceHealth(task, checkpoint, events), lastSuccessAt: checkpoint?.lastSuccessAt ?? null };
  }

  async function context(searchForm = false) {
    const readsApprovals = canRead("lark-approval");
    const [rows, health] = readsApprovals ? await Promise.all([
      store.list(task, searchForm).catch(() => undefined), coverage(),
    ]) : [[], undefined] as const;
    const approvals = rows ? [...rows] : [];
    const links = await loadApprovalLinks({ db, config, approvals });
    const partial = readsApprovals && (!rows || !!health?.partial);
    const available = !!rows && (approvals.length > 0 || !partial);
    const sync: Sync = { state: "ready", lastSuccessAt: health?.lastSuccessAt ?? null, reason: null };
    if (partial || links.partial || !config.tickets || !config.meegle.length || !readsApprovals) {
      sync.state = "partial";
      sync.reason = partial ? "approval_incomplete" : links.partial ? "links_incomplete" : "scope_limited";
    } else if (links.stale || health?.stale) {
      sync.state = "stale";
      sync.reason = "refresh_due";
    }
    return { approvals, links, sync, available, partial: partial || (task.enabled && !!health?.stale) };
  }

  async function list(query: ApprovalListQuery) {
    if (!canRead("lark-approval")) throw new ApprovalQueryError(403, "WORKSPACE_ACCESS_DENIED", "无权读取审批列表。");
    if (query.tenantKey !== task.tenantKey || query.approvalCode !== task.approvalCode) missing();
    if (query.applicantId && !reader.fields.includes("people")) {
      throw new ApprovalQueryError(403, "FIELD_DENIED", "无权使用该筛选项。");
    }
    const { approvals, links, sync, available } = await context(!!query.q && reader.fields.includes("form"));
    if (!available) unavailable();
    const needle = query.q?.toLowerCase();
    const matches = approvals.filter(row =>
      (!needle || [row.serialNumber, reader.fields.includes("form") ? row.title : null, row.system, ...Object.values(row.form ?? {})]
        .some(value => value?.toLowerCase().includes(needle))) &&
      (!query.requestType || row.requestType === query.requestType) &&
      (!query.system || row.system?.split(",").some(v => v.trim() === query.system)) &&
      (!query.applicantId || row.applicant === query.applicantId) &&
      (!query.status || row.status === query.status) &&
      (!query.startedFrom || Date.parse(row.startedAt) >= Date.parse(query.startedFrom)) &&
      (!query.startedTo || Date.parse(row.startedAt) < Date.parse(query.startedTo)) &&
      (!query.linkState || stateOf(row, links, task.historyBefore) === query.linkState));
    const items = matches.slice(query.offset, query.offset + query.limit).map(row => summary(row, reader, links, task.historyBefore));
    return { items, total: matches.length, hasMore: query.offset + items.length < matches.length,
      sync: linkCoverage(sync, matches.some(row => links.hasUnresolvedLink(row.ref))) };
  }

  async function detail(ref: ApprovalRef) {
    verify(ref);
    const { links, sync, available, partial } = await context();
    if (!available) unavailable();
    const row = await store.get(ref, task.startAt);
    if (!row) return partial ? unavailable() : missing();
    return { ...projectDetail(row, reader, links, task.historyBefore),
      sync: linkCoverage({ ...sync, lastSuccessAt: row.syncedAt }, links.hasUnresolvedLink(ref)) };
  }

  async function attachment(ref: ApprovalRef, attachmentId: string) {
    verify(ref);
    const row = await store.get(ref, task.startAt);
    if (!row) {
      const health = await coverage();
      return health.partial || (task.enabled && health.stale) ? unavailable() : missing();
    }
    const file = row.attachments.find(f => f.attachmentId === attachmentId && canDownload(reader, f));
    if (!file) missing();
    try {
      return { ...await deps.download(ref, file), name: file.name };
    } catch (error) {
      if (error instanceof Error && "code" in error && ["APPROVAL_NOT_FOUND", "APPROVAL_FORBIDDEN"].includes(String(error.code))) missing();
      throw new ApprovalQueryError(503, "ATTACHMENT_UNAVAILABLE", "附件暂不可用。");
    }
  }

  async function related(ref: ObjectRef) {
    verify(ref);
    const { approvals, links, sync, available, partial } = await context();
    if ((ref.kind === "lark-approval" && !available) || (ref.kind === "lark-ticket" && !links.ticketsAvailable)
      || (ref.kind === "meegle-workitem" && !links.typeAvailable(ref))) unavailable();
    const byCode = new Map(approvals.map(row => [row.ref.instanceCode, row]));
    const lookup = (target: ObjectRef) => {
      if (target.kind !== "lark-approval") return links.summary(target);
      const row = byCode.get(target.instanceCode);
      return row && summary(row, reader, links, task.historyBefore);
    };
    if (!lookup(ref)) return ref.kind === "lark-approval" && partial ? unavailable() : missing();
    const { confirmed, candidates } = links.related(ref);
    return {
      ref, confirmed: confirmed.map(t => ({ target: lookup(t.ref), paths: t.paths })),
      candidates: candidates.map(t => ({ target: lookup(t.ref), paths: t.paths, reason: t.reason })),
      sync: linkCoverage(sync, links.hasUnresolvedLink(ref)),
    };
  }

  return { list, detail, attachment, related };
}
