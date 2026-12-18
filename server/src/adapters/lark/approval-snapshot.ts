import { createHash } from "node:crypto";
import { z } from "zod";
import type { ApprovalAttachment, ApprovalRef, ApprovalSnapshot } from "../../domain/lark-approval.js";
import { normalizeLarkTimestamp } from "./lark-timestamp.js";

const text = z.string().nullish();
const files = z.array(z.object({
  url: text, title: text, file_size: z.number().nonnegative().nullish(),
})).nullish();
const detailSchema = z.object({
  approval_code: z.string(), instance_code: z.string(), serial_number: text,
  approval_name: text, status: z.string().min(1), start_time: z.string(), end_time: text, open_id: text,
  form: z.string(),
  task_list: z.array(z.object({
    id: z.string(), node_name: text, open_id: text, status: text, start_time: text, end_time: text,
  })),
  timeline: z.array(z.object({
    type: text, task_id: text, open_id: text, create_time: text, comment: text, files,
  })),
  comment_list: z.array(z.object({
    id: z.string(), open_id: text, create_time: text, comment: text, files,
  })).nullish(),
});
const formSchema = z.array(z.object({
  id: z.string(), name: z.string(), type: z.string(), value: z.unknown().optional(),
  open_ids: z.array(z.string()).nullish(), ext: z.unknown().optional(),
}));

// Only these business fields are projected. Identity, attachments and the
// internal topic evidence are handled separately from the display form.
const formKeys = new Map([
  ["需求背景/关联场景", "background"], ["当前痛点/业务影响", "painPoints"], ["预期收益", "expectedBenefits"],
  ["目标&预期（需求明细）", "goal"], ["当前方案", "solution"], ["需求原因", "reason"],
  ["配置调整需求描述", "adjustment"], ["需求的影响业务范围", "impact"], ["紧急程度", "urgency"],
  ["是否涉及流程变更", "processChange"], ["是否影响其他业务", "affectsOthers"],
  ["预期交付时间", "expectedDelivery"], ["预期交付时间（产品团队会评估需求后提供预期的上线时间）", "expectedDelivery"],
]);
const timestamp = (s: string | null | undefined) => s && s !== "0" ? normalizeLarkTimestamp(s) ?? null : null;
const digest = (...parts: unknown[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");

function valueText(value: unknown): string | null {
  if (typeof value === "string") return value.trim() || null;
  if (!Array.isArray(value)) return null;
  return value.map(v => typeof v === "string" ? v : v?.name).filter(v => typeof v === "string" && v).join(",") || null;
}

// Lark Approval's public mini-program, distinct from the tenant application.
// https://open.feishu.cn/document/applink-protocol/supported-protocol/open-an-approval-page
function sourceUrl(instanceCode: string) {
  const url = new URL("https://applink.larksuite.com/client/mini_program/open");
  url.searchParams.set("mode", "appCenter");
  url.searchParams.set("appId", "cli_9c7cc8a9a9edd105");
  url.searchParams.set("path", "pc/pages/in-process/index?instanceId=" + encodeURIComponent(instanceCode));
  return url.href;
}

export function parseApprovalSnapshot(ref: ApprovalRef, raw: unknown) {
  const data = detailSchema.parse(raw);
  const startedAt = timestamp(data.start_time);
  if (data.instance_code !== ref.instanceCode || data.approval_code !== ref.approvalCode || !startedAt) {
    throw new Error("APPROVAL_INVALID_DATA");
  }
  const rawForm: unknown = JSON.parse(data.form);
  const fields = formSchema.parse(rawForm);
  const values = new Map<string, string | null>();
  const form: ApprovalSnapshot["form"] = {};
  const urls = new Map<string, URL>();
  const fileLinks = new Set<string>();
  const attachments: ApprovalAttachment[] = [];
  function addFiles(ownerType: ApprovalAttachment["ownerType"], ownerId: string, items: z.infer<typeof files>) {
    for (const [index, item] of (items ?? []).entries()) {
      const url = item.url && URL.canParse(item.url) ? new URL(item.url) : undefined;
      if (item.url) fileLinks.add(item.url);
      const name = item.title?.trim() || url?.pathname.split("/").pop() || "attachment";
      // The CDN delivery host and signature rotate. Object paths distinguish
      // replacement files even when their owner and display name are unchanged.
      const attachmentId = digest(ref.tenantKey, ref.approvalCode, ref.instanceCode, ownerType, ownerId, index, url?.pathname, name);
      attachments.push({ attachmentId, ownerType, ownerId, name, size: item.file_size ?? null, mimeType: null });
      if (url) urls.set(attachmentId, url);
    }
  }
  for (const field of fields) {
    if (field.type === "attachmentV2" || field.type === "image") {
      const names = typeof field.ext === "string" ? field.ext.split(",") : [];
      const links = z.array(z.string()).parse(field.value ?? []);
      addFiles("form", field.id, links.map((url, i) => ({ url, title: names.length === links.length ? names[i] : null })));
      continue;
    }
    const value = valueText(field.value);
    values.set(field.name, value);
    const key = formKeys.get(field.name);
    if (key) form[key] = value;
  }
  const type = values.get("需求类型");
  const tasks = data.task_list.map(t => ({
    taskId: t.id, node: t.node_name ?? null, handler: t.open_id ?? null, status: t.status ?? null,
    startedAt: timestamp(t.start_time), endedAt: timestamp(t.end_time),
  }));
  const timeline = data.timeline.map((t, i) => {
    const id = digest(t.type, t.task_id, t.create_time, i);
    addFiles("timeline", id, t.files);
    return { id, action: t.type ?? null, handler: t.open_id ?? null, time: timestamp(t.create_time),
      opinion: t.comment?.trim() || null, taskId: t.task_id ?? null };
  });
  const comments = (data.comment_list ?? []).map(c => {
    addFiles("comment", c.id, c.files);
    return { id: c.id, author: c.open_id ?? null, time: timestamp(c.create_time), content: c.comment ?? null };
  });
  const endedAt = timestamp(data.end_time);
  const flowTimes = [endedAt, ...timeline.map(t => t.time), ...tasks.flatMap(t => [t.startedAt, t.endedAt])];
  const latest = (previous: string, time: string | null) => time && time > previous ? time : previous;
  const flowUpdatedAt = flowTimes.reduce<string>(latest, startedAt);
  // The form is nested JSON whose query separators may be unicode escapes.
  // Redact its parsed values, then restore the original string representation.
  const redact = (_key: string, value: unknown) => {
    if (typeof value !== "string") return value;
    if (fileLinks.has(value)) return "[attachment]";
    return value.replace(/https:\/\/[\w.-]+\.larksuitecdn\.com\/[^\s"<>\\]+/gi, "[attachment]");
  };
  const source = { ...(raw as Record<string, unknown>), form: JSON.stringify(rawForm, redact) };
  const description = form.goal || form.adjustment || form.background || form.reason;
  const snapshot: ApprovalSnapshot = {
    ref, serialNumber: data.serial_number ?? null,
    title: description?.split(/[\r\n]/, 1)[0].slice(0, 120) || data.serial_number || ref.instanceCode,
    status: data.status, sourceUrl: sourceUrl(ref.instanceCode), startedAt, endedAt,
    flowUpdatedAt, updatedAt: comments.reduce((time, comment) => latest(time, comment.time), flowUpdatedAt),
    syncedAt: new Date().toISOString(),
    requestType: type === "新功能" ? "feature" : type === "配置调整" ? "configuration" : null,
    system: values.get("系统") ?? values.get("System") ?? null, applicant: data.open_id ?? null,
    requester: valueText(fields.find(f => f.name === "需求人")?.open_ids),
    department: values.get("需求部门") ?? null,
    supportLink: values.get("Lark System Support 群组需求单链接") ?? null,
    currentNodes: [...new Set(tasks.flatMap(t => t.status === "PENDING" && t.node ? [t.node] : []))],
    form, tasks, timeline, comments, attachments,
    raw: source,
  };
  return { snapshot: JSON.parse(JSON.stringify(snapshot, redact)) as ApprovalSnapshot, urls };
}
