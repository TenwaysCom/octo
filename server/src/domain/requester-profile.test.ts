import { requesterProfileResultSchema, requesterProfileCurrentSchema } from "./requester-profile.js";

function result() {
  return {
    schemaVersion: 1,
    claims: [{ id: "C1", kind: "behavior", statement: "在核对场景多次提供具体差异。", basis: "repeated", status: "supported", evidenceIds: ["E1", "E2"], counterEvidenceIds: [] }],
    evidence: ["a", "b"].map((id, index) => ({ id: `E${index + 1}`, ref: { baseId: "base", tableId: "table", recordId: id }, ticketTitle: "合成核对问题", kind: "message", role: "requester", excerpt: "请检查这笔差异。", messageId: `m-${id}`, version: "1", eventKey: `event-${id}` })),
  };
}

it("current results default limitations to empty and reject improvements or legacy personality", () => {
  expect(requesterProfileResultSchema.parse(result()).limitations).toEqual([]);
  expect(requesterProfileResultSchema.safeParse({ ...result(), improvements: [] }).success).toBe(false);
  const legacy = result(); legacy.claims[0].kind = "personality";
  expect(requesterProfileResultSchema.safeParse(legacy).success).toBe(false);
});

it("requires requester originals, independent events and valid opposing references", () => {
  const unknown = result(); unknown.evidence[0].role = "unknown";
  expect(requesterProfileResultSchema.safeParse(unknown).success).toBe(false);
  const sameEvent = result(); sameEvent.evidence[1].eventKey = sameEvent.evidence[0].eventKey;
  expect(requesterProfileResultSchema.safeParse(sameEvent).success).toBe(false);
  const missing = result(); missing.claims[0].evidenceIds.push("missing");
  expect(requesterProfileResultSchema.safeParse(missing).success).toBe(false);
  const counter = result(); counter.claims[0].status = "conflicting";
  expect(requesterProfileResultSchema.safeParse(counter).success).toBe(false);
});

it("requires self-contained evidence labels and source-specific locators", () => {
  const missingTitle = result(); Reflect.deleteProperty(missingTitle.evidence[0], "ticketTitle");
  expect(requesterProfileResultSchema.safeParse(missingTitle).success).toBe(false);
  const missingMessage = result(); Reflect.deleteProperty(missingMessage.evidence[0], "messageId");
  expect(requesterProfileResultSchema.safeParse(missingMessage).success).toBe(false);
  const fields = { schemaVersion: 1, claims: [{ ...result().claims[0], kind: "needs", basis: "explicit", evidenceIds: ["F1"] }], evidence: [{ id: "F1", ref: { baseId: "base", tableId: "table", recordId: "a" }, ticketTitle: "合成需求", kind: "ticket_field", role: "unknown", excerpt: "需要批量核对。", fieldPath: "detailDescription", version: "1", eventKey: "event-a" }] };
  expect(requesterProfileResultSchema.safeParse(fields).success).toBe(true);
});

it("current responses bind every excerpt to the configured source", () => {
  const value = { ...result(), requesterId: "ou_example", sourceScope: { baseId: "base", tableId: "table" }, generatedAt: "2026-12-01T01:00:00Z", sourceObservedAt: "2026-12-01T00:00:00Z", model: "synthetic", methodVersion: "v1", coverage: { ticketCount: 2, evidenceCount: 2, requesterMessageCount: 2 }, lastUpdate: { status: "succeeded", attemptedAt: "2026-12-01T00:01:00Z", errorCode: null } };
  expect(requesterProfileCurrentSchema.safeParse(value).success).toBe(true);
  expect(requesterProfileCurrentSchema.parse(value).claims[0]).not.toHaveProperty("summary");
  const withSummary = { ...value, claims: [{ ...value.claims[0], summary: "核对时提供具体差异" }] };
  expect(requesterProfileCurrentSchema.parse(withSummary).claims).toEqual(withSummary.claims);
  value.sourceScope.tableId = "different";
  expect(requesterProfileCurrentSchema.safeParse(value).success).toBe(false);
});

it("keeps v1 claims without summaries readable and preserves supplied nonempty summaries", () => {
  const legacy = requesterProfileResultSchema.parse(result());
  expect(legacy.schemaVersion).toBe(1);
  expect(legacy.failedClaims).toEqual([]);
  expect(legacy.claims[0]).not.toHaveProperty("summary");
  const value = { ...result(), claims: [{ ...result().claims[0], summary: "核对时提供具体差异" }] };
  expect(requesterProfileResultSchema.parse(value).claims).toEqual(value.claims);
  for (const summary of ["", "   "]) expect(requesterProfileResultSchema.safeParse({ ...value, claims: [{ ...value.claims[0], summary }] }).success).toBe(false);
});

it("stores quarantined JSON separately without using its references or weakening valid claims", () => {
  const failed = { id: "C2", claim: { kind: "behavior", evidenceIds: ["not-an-evidence-id"], originalExtra: { intact: true } }, errors: [{ stage: "claim_validation", errorCode: "PROFILE_REFERENCE_INVALID", issues: [{ path: "claims.1.evidenceIds.0", code: "custom" }] }] };
  const value = { ...result(), failedClaims: [failed] };
  expect(requesterProfileResultSchema.parse(value).failedClaims).toEqual([failed]);
  expect(requesterProfileResultSchema.parse(value).claims).toEqual(result().claims);
  value.claims[0].evidenceIds.push("not-an-evidence-id");
  expect(requesterProfileResultSchema.safeParse(value).success).toBe(false);
  expect(requesterProfileResultSchema.safeParse({ ...result(), failedClaims: [{ ...failed, claim: () => "not JSON" }] }).success).toBe(false);
});

it("retains prior successful IDs and failures from multiple full-analysis chunks", () => {
  const failed = { id: "C2", claim: null, errors: [{ stage: "output_schema", errorCode: "PROFILE_OUTPUT_SCHEMA_INVALID" }] };
  expect(requesterProfileResultSchema.safeParse({ ...result(), failedClaims: [{ ...failed, id: "C1" }] }).success).toBe(true);
  expect(requesterProfileResultSchema.safeParse({ ...result(), failedClaims: [failed, failed] }).success).toBe(false);
  expect(requesterProfileResultSchema.safeParse({ ...result(), failedClaims: Array.from({ length: 19 }, (_, index) => ({ ...failed, id: `Q${index}` })) }).success).toBe(true);
  expect(requesterProfileResultSchema.safeParse({ ...result(), failedClaims: Array.from({ length: 20 }, (_, index) => ({ ...failed, id: `Q${index}` })) }).success).toBe(true);
  expect(requesterProfileResultSchema.safeParse({ ...result(), failedClaims: Array.from({ length: 21 }, (_, index) => ({ ...failed, id: `chunk-${index + 1}:C2` })) }).success).toBe(true);
});

it("keeps failed claims outside the existing strict current-profile API", () => {
  const value = { ...result(), requesterId: "ou_example", sourceScope: { baseId: "base", tableId: "table" }, generatedAt: "2026-12-01T01:00:00Z", sourceObservedAt: "2026-12-01T00:00:00Z", model: "synthetic", methodVersion: "v1", coverage: { ticketCount: 2, evidenceCount: 2, requesterMessageCount: 2 }, lastUpdate: { status: "succeeded", attemptedAt: "2026-12-01T00:01:00Z", errorCode: null } };
  expect(requesterProfileCurrentSchema.parse(value)).not.toHaveProperty("failedClaims");
  expect(requesterProfileCurrentSchema.safeParse({ ...value, failedClaims: [] }).success).toBe(false);
});
