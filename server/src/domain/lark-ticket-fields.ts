// Canonical Lark Base ticket fields by semantic key. The ticket sync projection
// (lark-ticket-cleaning.ts), the platform-sync service and the field-update
// workflow all resolve the same physical Base fields through these candidates.
export type LarkTicketSemanticField =
  | "status"
  | "issueType"
  | "requester"
  | "responsible"
  | "priority"
  | "solution"
  | "businessLine";

export const LARK_TICKET_FIELD_CANDIDATES: Record<LarkTicketSemanticField, string[]> = {
  status: ["Status", "状态", "Ticket Status", "ticket_status"],
  issueType: ["Issue 类型", "Issue Type", "issue_type"],
  requester: ["需求人", "Requester", "Requestor"],
  responsible: ["Responsible", "负责人", "责任人", "Owner", "Assignee"],
  priority: ["紧急度"],
  businessLine: ["Business line"],
  solution: ["解决方案"],
};

export const LARK_TICKET_SEMANTIC_FIELDS = Object.keys(
  LARK_TICKET_FIELD_CANDIDATES,
) as LarkTicketSemanticField[];

export const LARK_TICKET_CLOSED_AT_FIELD = "关闭时间";
export const LARK_TICKET_DESCRIPTION_FIELD_CANDIDATES = ["Details Description", "Issue Description"];
export const LARK_TICKET_MESSAGE_LINK_FIELD_CANDIDATES = ["Lark Message Link", "Message Link", "Thread Link", "Chat Link", "lark_message_link"];
export const LARK_TICKET_MEEGLE_LINK_FIELD_CANDIDATES = ["meegle链接", "Meegle Link", "meegleLink"];

/** Every link in the ticket's Meegle link field, in order; one ticket may have a Story and a Bug. */
export function readLarkTicketMeegleLinks(fields: Record<string, unknown>): string[] {
  const collect = (value: unknown): string[] => {
    if (typeof value === "string") return value.match(/https?:\/\/[^\s"'<>)\],，]+/gi) ?? [];
    if (Array.isArray(value)) return value.flatMap(collect);
    if (!value || typeof value !== "object") return [];
    const item = value as Record<string, unknown>;
    return collect(item.link ?? item.url ?? item.text ?? item.value);
  };
  return [...new Set(LARK_TICKET_MEEGLE_LINK_FIELD_CANDIDATES.flatMap((name) => collect(fields[name])))];
}

// Title candidates shared by the sync upsert and the field-update projection.
export const LARK_TICKET_TITLE_FIELD_CANDIDATES = [
  "Title", "标题", "名称", "name", "Issue Description", "问题描述", "问题",
];

export function isLarkTicketSemanticField(value: string): value is LarkTicketSemanticField {
  return Object.prototype.hasOwnProperty.call(LARK_TICKET_FIELD_CANDIDATES, value);
}
