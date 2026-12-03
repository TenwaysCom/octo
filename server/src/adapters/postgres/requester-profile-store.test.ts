import { createTestPostgresDatabase } from "./test-db.js";
import { PostgresRequesterProfileStore, saveRequesterProfileSchema } from "./requester-profile-store.js";

function success() {
  const ref = { baseId: "base", tableId: "table", recordId: "record" };
  return saveRequesterProfileSchema.parse({
    scopeKey: "lark-app-tenant-base-table", requesterId: "ou_requester", sourceScope: { baseId: "base", tableId: "table" },
    result: { schemaVersion: 1, claims: [{ id: "C1", kind: "needs", statement: "明确希望核对差异时提供明细。", basis: "explicit", status: "supported", evidenceIds: ["E1"], counterEvidenceIds: [] }], evidence: [{ id: "E1", ref, ticketNumber: "100", ticketTitle: "合成核对需求", kind: "message", role: "requester", excerpt: "以后核对差异时，请提供明细。", messageId: "m-1", version: "1", eventKey: "event-1" }] },
    coverage: { ticketCount: 1, evidenceCount: 1, requesterMessageCount: 1 }, sourceManifest: [{ ref, fingerprint: "a".repeat(64), threadVersion: "1" }], inputFingerprint: "b".repeat(64),
    generatedAt: "2026-12-01T01:05:00+08:00", sourceObservedAt: "2026-12-01T01:00:00+08:00", model: "synthetic-model", methodVersion: "v1", attemptedAt: "2026-12-01T01:00:00+08:00",
  });
}
async function setup() {
  const { db, pool } = await createTestPostgresDatabase();
  onTestFinished(async () => { await db.destroy(); await pool.end(); });
  return { db, store: new PostgresRequesterProfileStore(db) };
}

it("upserts one current result and preserves its actual metadata on refresh", async () => {
  const { db, store } = await setup(), first = success();
  expect(await store.saveSuccess(first)).toBe(true);
  const next = { ...first, model: "updated-model", attemptedAt: "2026-12-02T00:00:00Z" };
  expect(await store.saveSuccess(next)).toBe(true);
  expect(await db.selectFrom("requester_profiles").selectAll().execute()).toHaveLength(1);
  expect(await store.getCurrent(first.scopeKey, first.requesterId)).toMatchObject({ model: "updated-model", generatedAt: first.generatedAt, limitations: [] });
  expect(await store.getInputFingerprint(first.scopeKey, first.requesterId)).toBe(first.inputFingerprint);
});

it("only changes latest error metadata when generation fails", async () => {
  const { store } = await setup(), first = success();
  await store.saveSuccess(first);
  const before = await store.getCurrent(first.scopeKey, first.requesterId);
  await store.saveFailure({ scopeKey: first.scopeKey, requesterId: first.requesterId, sourceScope: first.sourceScope, attemptedAt: "2026-12-02T00:00:00Z", errorCode: "MODEL_TIMEOUT" });
  const after = await store.getCurrent(first.scopeKey, first.requesterId);
  expect(after).toEqual({ ...before, lastUpdate: { status: "failed", attemptedAt: "2026-12-02T00:00:00.000Z", errorCode: "MODEL_TIMEOUT" } });
});

it("tracks an initial failure without inventing a successful result", async () => {
  const { store } = await setup(), first = success();
  await store.saveFailure({ scopeKey: first.scopeKey, requesterId: first.requesterId, sourceScope: first.sourceScope, attemptedAt: first.attemptedAt, errorCode: "MODEL_FAILED" });
  expect(await store.getCurrent(first.scopeKey, first.requesterId)).toBeUndefined();
  expect(await store.getLatestUpdate(first.scopeKey, first.requesterId)).toMatchObject({ status: "failed", errorCode: "MODEL_FAILED" });
});

it("isolates source namespaces and exact requester identities", async () => {
  const { store } = await setup(), first = success();
  await store.saveSuccess(first);
  await store.saveSuccess({ ...first, scopeKey: "another-tenant", model: "other-tenant-model" });
  expect(await store.getCurrent(first.scopeKey, "unknown-person")).toBeUndefined();
  expect((await store.getCurrent(first.scopeKey, first.requesterId))?.model).toBe("synthetic-model");
  expect((await store.getCurrent("another-tenant", first.requesterId))?.model).toBe("other-tenant-model");
});

it("validates complete source membership before any write", async () => {
  const { db, store } = await setup(), first = success();
  await expect(store.saveSuccess({ ...first, sourceManifest: [] })).rejects.toThrow();
  expect(await db.selectFrom("requester_profiles").selectAll().execute()).toHaveLength(0);
});


it("stores mixed claims internally without changing the accepted public profile validation", async () => {
  const { store } = await setup(), first = success();
  const failedClaims = [{ id: "C2", claim: { statement: "private invalid model claim", evidenceIds: ["unknown"] }, errors: [{ stage: "claim_validation" as const, errorCode: "PROFILE_REFERENCE_INVALID" }] }];
  await store.saveSuccess({ ...first, result: { ...first.result, failedClaims } });
  expect(await store.getCurrent(first.scopeKey, first.requesterId)).toMatchObject({ claims: first.result.claims, failedClaims, model: first.model });
  expect(await store.listCurrentRequesterIds(first.scopeKey)).toEqual([first.requesterId]);
});
