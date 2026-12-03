import { z } from "zod";
import { RequesterProfileError, profileClaimError, requesterProfileDiagnosticSchema } from "./requester-profile-error.js";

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
  summary: text.optional(),
  scope: text.optional(), basis: z.enum(["explicit", "repeated"]), status: z.enum(["supported", "conflicting"]),
  evidenceIds: z.array(text).min(1), counterEvidenceIds: z.array(text),
});
/** Quarantined model JSON is retained for diagnosis and is never validated evidence. */
export const requesterProfileFailedClaimSchema = z.strictObject({
  id: text, claim: z.json(), errors: z.array(requesterProfileDiagnosticSchema.omit({ actionRunId: true })).min(1),
});
export type RequesterProfileFailedClaim = z.infer<typeof requesterProfileFailedClaimSchema>;
export function validateRequesterProfileClaimPartition(
  claims: ReadonlyArray<{ id: string }>, failedClaims: ReadonlyArray<{ id: string }>,
): void {
  if (claims.length + failedClaims.length > 20) throw profileClaimError("PROFILE_OUTPUT_SCHEMA_INVALID", "claims");
  const ids = [...claims, ...failedClaims].map(claim => claim.id);
  if (new Set(ids).size !== ids.length) throw profileClaimError("PROFILE_DUPLICATE_CLAIM", "claims");
}
/** One evidence rule set for generated, offline and current canonical claims. */
export function validateRequesterProfileClaims(
  claims: readonly z.infer<typeof requesterProfileClaimSchema>[],
  evidence: ReadonlyArray<{ id: string; ticketKey: string; kind: "ticket_field" | "message" | "shadow"; role: "requester" | "other" | "unknown"; eventKey?: string; messageId?: string }>,
  options: { requireEvents?: boolean; requireMessageId?: boolean } = {},
): void {
  const refs = new Map(evidence.map(item => [item.id, item]));
  if (refs.size !== evidence.length) throw profileClaimError("PROFILE_INPUT_INVALID", "evidence");
  if (new Set(claims.map(claim => claim.id)).size !== claims.length) throw profileClaimError("PROFILE_DUPLICATE_CLAIM", "claims");
  const events = new Map<string, string>();
  for (const [index, item] of evidence.entries()) {
    const event = events.get(item.ticketKey);
    if (event !== undefined && item.eventKey !== undefined && event !== item.eventKey) throw profileClaimError("SOURCE_EVENT_CONFLICT", `evidence.${index}.eventKey`);
    if (item.eventKey !== undefined) events.set(item.ticketKey, item.eventKey);
  }
  for (const [claimIndex, claim] of claims.entries()) {
    const ids = [...claim.evidenceIds, ...claim.counterEvidenceIds];
    const invalid = (code: string, field: string): never => { throw profileClaimError(code, `claims.${claimIndex}.${field}`); };
    for (const field of ["evidenceIds", "counterEvidenceIds"] as const) {
      const missing = claim[field].findIndex(id => !refs.has(id));
      if (missing !== -1) invalid("PROFILE_REFERENCE_INVALID", `${field}.${missing}`);
    }
    if (new Set(ids).size !== ids.length) invalid("PROFILE_DUPLICATE_EVIDENCE", "evidenceIds");
    if (claim.kind !== "needs") {
      for (const field of ["evidenceIds", "counterEvidenceIds"] as const) {
        const invalidRole = claim[field].findIndex(id => {
          const item = refs.get(id);
          return !item || item.kind !== "message" || item.role !== "requester" || options.requireMessageId === true && !item.messageId;
        });
        if (invalidRole !== -1) invalid("PROFILE_ROLE_UNVERIFIED", `${field}.${invalidRole}`);
      }
    }
    const primary = claim.evidenceIds.flatMap(id => {
      const item = refs.get(id);
      return item && (item.kind === "ticket_field" || item.kind === "message" && item.role === "requester") ? [item] : [];
    });
    if (!primary.length) invalid("PROFILE_PRIMARY_EVIDENCE_REQUIRED", "evidenceIds");
    if (claim.basis === "repeated") {
      const keys = new Set(primary.map(item => item.ticketKey));
      if (keys.size < 2) invalid("PROFILE_REPETITION_UNSUPPORTED", "basis");
      if (options.requireEvents) {
        if ([...keys].some(key => !events.has(key))) invalid("PROFILE_EVENT_IDENTITY_REQUIRED", "evidenceIds");
        if (new Set([...keys].map(key => events.get(key))).size < 2) invalid("PROFILE_EVENTS_NOT_INDEPENDENT", "basis");
      }
    }
    if ((claim.status === "conflicting") !== (claim.counterEvidenceIds.length > 0)) invalid("PROFILE_CONFLICT_INVALID", "counterEvidenceIds");
  }
}
const key = (ref: z.infer<typeof requesterProfileRefSchema>) => JSON.stringify([ref.baseId, ref.tableId, ref.recordId]);
export const requesterProfileResultSchema = z.strictObject({
  schemaVersion: z.literal(1), claims: z.array(requesterProfileClaimSchema).max(20),
  failedClaims: z.array(requesterProfileFailedClaimSchema).max(100_000).default([]),
  evidence: z.array(requesterProfileEvidenceSchema).max(100_000), limitations: z.array(text).default([]),
}).superRefine((result, context) => {
  try {
    // Stored failures may belong to a later all-rejected attempt than the retained successful claims.
    if (new Set(result.failedClaims.map(claim => claim.id)).size !== result.failedClaims.length) throw profileClaimError("PROFILE_DUPLICATE_CLAIM", "claims");
    validateRequesterProfileClaims(result.claims, result.evidence.map(item => ({ ...item, ticketKey: key(item.ref) })), { requireEvents: true, requireMessageId: true });
  } catch (error) {
    if (!(error instanceof RequesterProfileError)) throw error;
    const path = error.diagnostic.issues?.[0]?.path.split(".").map(part => /^\d+$/.test(part) ? Number(part) : part) ?? [];
    context.addIssue({ code: "custom", message: error.code, path });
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
