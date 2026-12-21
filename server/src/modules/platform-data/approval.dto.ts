import { z } from "zod";

const id = z.string().trim().min(1).max(200).regex(/^[^/\\\s\x00-\x1f]+$/);
const scope = { tenantKey: id, approvalCode: id };
const actionRunId = z.string().regex(/^[a-zA-Z0-9_.:-]{1,128}$/).optional();
export const approvalQuery = z.object({ ...scope, actionRunId }).strict();
export const instanceParams = z.object({ instanceCode: id }).strict();
export const fileParams = instanceParams.extend({ attachmentId: id });
export const fileQuery = approvalQuery.extend({ disposition: z.enum(["inline", "attachment"]).default("attachment") });
export const approvalListQuery = approvalQuery.extend({
  q: z.string().trim().min(1).max(200).optional(),
  requestType: z.enum(["feature", "configuration"]).optional(),
  system: z.string().trim().min(1).max(200).optional(),
  applicantId: id.optional(),
  status: id.optional(),
  startedFrom: z.iso.datetime({ offset: true }).optional(),
  startedTo: z.iso.datetime({ offset: true }).optional(),
  linkState: z.enum(["linked", "unlinked", "needs_review"]).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  offset: z.coerce.number().int().min(0).max(1_000_000).default(0),
}).refine(q => !q.startedFrom || !q.startedTo || Date.parse(q.startedFrom) < Date.parse(q.startedTo));

export const relatedObjectsBody = z.object({
  ref: z.discriminatedUnion("kind", [
    instanceParams.extend({ kind: z.literal("lark-approval"), ...scope }),
    z.object({ kind: z.literal("lark-ticket"), baseId: id, tableId: id, recordId: id }).strict(),
    z.object({ kind: z.literal("meegle-workitem"), projectKey: id, workItemTypeKey: id, workItemId: id }).strict(),
  ]),
  actionRunId,
}).strict();
export type ApprovalListQuery = z.infer<typeof approvalListQuery>;
