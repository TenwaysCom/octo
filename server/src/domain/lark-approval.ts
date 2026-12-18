export type ApprovalScope = { tenantKey: string; approvalCode: string };
export interface ApprovalEvent {
  eventId: string;
  instanceCode: string;
  eventType: "approval_instance" | "approval_task";
  eventTime: string;
  status: string;
  taskId: string | null;
}
export type ApprovalRef = ApprovalScope & { kind: "lark-approval"; instanceCode: string };
export type TicketRef = { kind: "lark-ticket"; baseId: string; tableId: string; recordId: string };
export type MeegleRef = { kind: "meegle-workitem"; projectKey: string; workItemTypeKey: string; workItemId: string };
export type ObjectRef = ApprovalRef | TicketRef | MeegleRef;

export interface ObjectSummary {
  ref: ObjectRef;
  displayNo: string;
  title: string;
  status: string | null;
  sourceUrl: string | null;
  updatedAt: string | null;
}

export interface ApprovalLinkInput {
  ref: ApprovalRef;
  serialNumber: string | null;
  startedAt: string;
  supportLink: string | null;
}

export interface ApprovalAttachment {
  attachmentId: string;
  name: string;
  mimeType: string | null;
  size: number | null;
  ownerType: "form" | "timeline" | "comment";
  ownerId: string;
}

export interface ApprovalSummary extends ApprovalLinkInput {
  title: string;
  status: string;
  sourceUrl: string | null;
  updatedAt: string | null;
  flowUpdatedAt?: string;
  requestType: "feature" | "configuration" | null;
  system: string | null;
  applicant: string | null;
  requester: string | null;
  department: string | null;
  currentNodes: string[];
  endedAt: string | null;
  syncedAt: string;
}

export interface ApprovalSnapshot extends ApprovalSummary {
  form: Record<string, string | null>;
  tasks: Array<{ taskId: string; node: string | null; handler: string | null; status: string | null; startedAt: string | null; endedAt: string | null }>;
  timeline: Array<{ id: string; action: string | null; handler: string | null; time: string | null; opinion: string | null; taskId: string | null }>;
  comments: Array<{ id: string; author: string | null; time: string | null; content: string | null }>;
  attachments: ApprovalAttachment[];
  raw: unknown;
}

export type ApprovalFlow = Pick<ApprovalSnapshot,
  "ref" | "serialNumber" | "status" | "startedAt" | "endedAt" | "tasks" | "timeline">;
