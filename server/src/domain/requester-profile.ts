import { z } from "zod";

export const requesterProfileAnalysisModeSchema = z.enum(["incremental", "full"]);
export type RequesterProfileAnalysisMode = z.infer<typeof requesterProfileAnalysisModeSchema>;
export const REQUESTER_PROFILE_DEFAULT_MODE: RequesterProfileAnalysisMode = "incremental";
export const REQUESTER_PROFILE_ANALYSIS_POLICY = {
  incremental: { mode: "incremental", windowPolicy: "recent-created-tickets-30/whole-ticket-prompt-120000/v1", maxTickets: 30, maxPromptChars: 120_000 },
  full: { mode: "full", windowPolicy: "all-recorded-history-at-readonly-snapshot", maxTickets: 30, maxChunkChars: 60_000, maxFinalChars: 180_000 },
} as const;

export const REQUESTER_PROFILE_DEFAULT_TOP = 20;
export const REQUESTER_PROFILE_MAX_TOP = 49;
export const requesterProfileTopSchema = z.number().int().min(1).max(REQUESTER_PROFILE_MAX_TOP);

const text = z.string().trim().min(1);
const timestamp = z.iso.datetime({ offset: true });
export const requesterProfileRefSchema = z.strictObject({ baseId: text, tableId: text, recordId: text });
export const requesterProfileScopeSchema = z.strictObject({ scopeKey: text, baseId: text, tableId: text });
export type RequesterProfileScope = z.infer<typeof requesterProfileScopeSchema>;
const evidenceBase = {
  id: text, ref: requesterProfileRefSchema, ticketNumber: text.optional(), ticketTitle: text,
  role: z.enum(["requester", "other", "unknown"]), excerpt: text,
  createdAt: timestamp.optional(), version: text, eventKey: text,
};
export const requesterProfileEvidenceSchema = z.discriminatedUnion("kind", [
  z.strictObject({ ...evidenceBase, kind: z.literal("message"), messageId: text }),
  z.strictObject({ ...evidenceBase, kind: z.literal("ticket_field"), fieldPath: text }),
]);
export const requesterProfileClaimSchema = z.strictObject({
  id: text, kind: z.enum(["communication", "needs", "behavior"]), statement: text,
  scope: text.optional(), basis: z.enum(["explicit", "repeated"]), status: z.enum(["supported", "conflicting"]),
  evidenceIds: z.array(text).min(1), counterEvidenceIds: z.array(text),
});
const key = (ref: z.infer<typeof requesterProfileRefSchema>) => JSON.stringify([ref.baseId, ref.tableId, ref.recordId]);
export const requesterProfileResultSchema = z.strictObject({
  schemaVersion: z.literal(1), claims: z.array(requesterProfileClaimSchema).max(20),
  evidence: z.array(requesterProfileEvidenceSchema).max(100_000), limitations: z.array(text).default([]),
}).superRefine((result, context) => {
  const invalid = (message: string) => context.addIssue({ code: "custom", message });
  const evidence = new Map(result.evidence.map(item => [item.id, item]));
  if (evidence.size !== result.evidence.length || new Set(result.claims.map(claim => claim.id)).size !== result.claims.length) invalid("Duplicate profile identities");
  const events = new Map<string, string>();
  for (const item of result.evidence) {
    const ref = key(item.ref), event = events.get(ref);
    if (event !== undefined && event !== item.eventKey) invalid("Conflicting event identities");
    events.set(ref, item.eventKey);
  }
  for (const claim of result.claims) {
    const ids = [...claim.evidenceIds, ...claim.counterEvidenceIds];
    if (new Set(ids).size !== ids.length || ids.some(id => !evidence.has(id))) { invalid("Invalid claim reference"); continue; }
    const support = claim.evidenceIds.flatMap(id => { const item = evidence.get(id); return item ? [item] : []; });
    const primary = support.filter(item => item.kind === "ticket_field" || item.role === "requester");
    if ((claim.status === "conflicting") !== (claim.counterEvidenceIds.length > 0)) invalid("Conflict requires counter evidence");
    if (claim.kind !== "needs" && ids.some(id => { const item = evidence.get(id); return item?.kind !== "message" || item.role !== "requester"; })) invalid("Requester message required");
    if (!primary.length) invalid("Original request evidence required");
    if (claim.basis === "repeated" && (new Set(primary.map(item => key(item.ref))).size < 2 || new Set(primary.map(item => item.eventKey)).size < 2)) invalid("Independent events required");
  }
});
export type RequesterProfileResult = z.infer<typeof requesterProfileResultSchema>;
export const requesterProfileCoverageSchema = z.strictObject({
  ticketCount: z.number().int().nonnegative(), evidenceCount: z.number().int().nonnegative(), requesterMessageCount: z.number().int().nonnegative(),
});
export const requesterProfileLastUpdateSchema = z.strictObject({
  status: z.enum(["succeeded", "failed"]), attemptedAt: timestamp, errorCode: text.nullable(),
});
export type RequesterProfileLastUpdate = z.infer<typeof requesterProfileLastUpdateSchema>;
export const requesterProfileSourceManifestSchema = z.array(z.strictObject({
  ref: requesterProfileRefSchema, fingerprint: text, threadVersion: z.string().optional(),
})).max(10_000);
export const requesterProfileCurrentSchema = z.strictObject({
  requesterId: text, sourceScope: z.strictObject({ baseId: text, tableId: text }),
  generatedAt: timestamp, sourceObservedAt: timestamp, model: text, methodVersion: text,
  coverage: requesterProfileCoverageSchema, lastUpdate: requesterProfileLastUpdateSchema,
  schemaVersion: z.literal(1), claims: z.array(requesterProfileClaimSchema).max(20),
  evidence: z.array(requesterProfileEvidenceSchema).max(100_000), limitations: z.array(text).default([]),
}).superRefine((value, context) => {
  const result = requesterProfileResultSchema.safeParse({ schemaVersion: value.schemaVersion, claims: value.claims, evidence: value.evidence, limitations: value.limitations });
  if (!result.success) context.addIssue({ code: "custom", message: "Invalid profile evidence" });
  if (value.evidence.some(item => item.ref.baseId !== value.sourceScope.baseId || item.ref.tableId !== value.sourceScope.tableId)) context.addIssue({ code: "custom", message: "Evidence outside configured source" });
});
export type RequesterProfileCurrent = z.infer<typeof requesterProfileCurrentSchema>;
