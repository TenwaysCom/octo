/** Opt-in real PostgreSQL checks for guarded upsert semantics pg-mem cannot emulate. */
import { randomUUID } from "node:crypto";
import { createPostgresDatabase, ensureRequesterProfileSchema } from "./database.js";
import { PostgresRequesterProfileStore, saveRequesterProfileSchema } from "./requester-profile-store.js";

const uri = process.env.OCTO_REQUESTER_PROFILE_TEST_POSTGRES_URI?.trim();
function localTestUri(value: string): string {
  const parsed = new URL(value), host = parsed.searchParams.get("host") ?? parsed.hostname;
  if (!["postgres:", "postgresql:"].includes(parsed.protocol) || !["localhost", "127.0.0.1", "[::1]", "::1"].includes(host) && !host.startsWith("/") || !/^ten183_current_[a-z0-9_]+$/.test(decodeURIComponent(parsed.pathname.slice(1)))) throw new Error("REQUESTER_PROFILE_NATIVE_TEST_REQUIRES_ISOLATED_LOCAL_DATABASE");
  return value;
}

describe.skipIf(!uri)("current profile native PostgreSQL", () => {
  const scopes: string[] = [];
  let db: ReturnType<typeof createPostgresDatabase>;
  let store: PostgresRequesterProfileStore;
  beforeAll(async () => {
    if (!uri) throw new Error("REQUESTER_PROFILE_NATIVE_TEST_DATABASE_MISSING");
    db = createPostgresDatabase(localTestUri(uri));
    await ensureRequesterProfileSchema(db);
    store = new PostgresRequesterProfileStore(db);
  });
  afterAll(async () => {
    if (!db) return;
    if (scopes.length) await db.deleteFrom("requester_profiles").where("scope_key", "in", scopes).execute();
    await db.destroy();
  });
  function success() {
    const scopeKey = `native-test-${randomUUID()}`; scopes.push(scopeKey);
    const ref = { baseId: "synthetic-base", tableId: "synthetic-table", recordId: "synthetic-record" };
    return saveRequesterProfileSchema.parse({
      scopeKey, requesterId: "ou_synthetic", sourceScope: { baseId: ref.baseId, tableId: ref.tableId },
      result: { schemaVersion: 1, claims: [], evidence: [], limitations: [] },
      coverage: { ticketCount: 1, evidenceCount: 0, requesterMessageCount: 0 }, sourceManifest: [{ ref, fingerprint: "a".repeat(64), threadVersion: "1" }], inputFingerprint: "b".repeat(64),
      generatedAt: "2026-12-01T01:05:00Z", sourceObservedAt: "2026-12-01T01:00:00Z", model: "synthetic-old", methodVersion: "v1", attemptedAt: "2026-12-01T01:00:00Z",
    });
  }

  it("schema creation can run repeatedly without changing current records", async () => {
    const input = success(); await store.saveSuccess(input);
    await ensureRequesterProfileSchema(db); await ensureRequesterProfileSchema(db);
    expect((await store.getCurrent(input.scopeKey, input.requesterId))?.model).toBe(input.model);
  });

  it("rejects older successful and failed completions without replacing current bytes or metadata", async () => {
    const input = success(), attemptedAt = "2026-12-03T00:00:00Z";
    expect(await store.saveSuccess({ ...input, model: "synthetic-new", attemptedAt })).toBe(true);
    const before = await store.getCurrent(input.scopeKey, input.requesterId);
    expect(await store.saveSuccess(input)).toBe(false);
    expect(await store.saveFailure({ scopeKey: input.scopeKey, requesterId: input.requesterId, sourceScope: input.sourceScope, attemptedAt: input.attemptedAt, errorCode: "OLD_ERROR" })).toBe(false);
    expect(await store.getCurrent(input.scopeKey, input.requesterId)).toEqual(before);
    expect(await db.selectFrom("requester_profiles").selectAll().where("scope_key", "=", input.scopeKey).execute()).toHaveLength(1);
  });

  it("freezes selected identities on current rows without inventing results or changing existing update metadata", async () => {
    const input = success();
    await store.saveSuccess(input);
    const before = await store.getLatestUpdate(input.scopeKey, input.requesterId);
    await store.markSelectedPeriod({ scopeKey: input.scopeKey, sourceScope: input.sourceScope, requesterIds: [input.requesterId, "ou_first_selected"], period: "2026-12", attemptedAt: "2026-12-02T00:00:00Z" });
    expect(await store.getSelectedRequesterIds(input.scopeKey, "2026-12")).toEqual(["ou_first_selected", input.requesterId]);
    expect(await store.getLatestUpdate(input.scopeKey, input.requesterId)).toEqual(before);
    expect(await store.getCurrent(input.scopeKey, "ou_first_selected")).toBeUndefined();
    expect(await store.getLatestUpdate(input.scopeKey, "ou_first_selected")).toBeUndefined();
    await store.saveSuccess({ ...input, attemptedAt: "2026-12-03T00:00:00Z" });
    await store.saveFailure({ scopeKey: input.scopeKey, requesterId: "ou_first_selected", sourceScope: input.sourceScope, attemptedAt: "2026-12-03T00:00:00Z", errorCode: "MODEL_FAILED" });
    await store.invalidate({ scopeKey: input.scopeKey, requesterId: input.requesterId, sourceScope: input.sourceScope, attemptedAt: "2026-12-04T00:00:00Z", errorCode: "SOURCE_CHANGED" });
    expect(await store.getSelectedRequesterIds(input.scopeKey, "2026-12")).toEqual(["ou_first_selected", input.requesterId]);
    expect(await db.selectFrom("requester_profiles").selectAll().where("scope_key", "=", input.scopeKey).execute()).toHaveLength(2);
  });

  it("preserves only the latest completed scheduled month through failures, invalidation and manual refresh", async () => {
    const input = success();
    await store.saveSuccess({ ...input, scheduledPeriod: "2026-12" });
    expect(await store.getLastScheduledPeriod(input.scopeKey, input.requesterId)).toBe("2026-12");
    await store.saveFailure({ scopeKey: input.scopeKey, requesterId: input.requesterId, sourceScope: input.sourceScope, attemptedAt: "2026-12-02T00:00:00Z", errorCode: "MODEL_FAILED" });
    expect(await store.getLastScheduledPeriod(input.scopeKey, input.requesterId)).toBe("2026-12");
    await store.invalidate({ scopeKey: input.scopeKey, requesterId: input.requesterId, sourceScope: input.sourceScope, attemptedAt: "2026-12-03T00:00:00Z", errorCode: "SOURCE_CHANGED" });
    expect(await store.getLastScheduledPeriod(input.scopeKey, input.requesterId)).toBe("2026-12");
    expect(await store.getCurrent(input.scopeKey, input.requesterId)).toBeUndefined();
    await store.saveSuccess({ ...input, attemptedAt: "2026-12-04T00:00:00Z" });
    expect(await store.getLastScheduledPeriod(input.scopeKey, input.requesterId)).toBe("2026-12");
    await store.saveSuccess({ ...input, attemptedAt: "2027-01-01T00:00:00Z", scheduledPeriod: "2027-01" });
    expect(await store.getLastScheduledPeriod(input.scopeKey, input.requesterId)).toBe("2027-01");
    expect(await db.selectFrom("requester_profiles").selectAll().where("scope_key", "=", input.scopeKey).execute()).toHaveLength(1);
  });

  it("source invalidation prevents a prior completion restoring revoked evidence", async () => {
    const input = success(); await store.saveSuccess(input);
    expect(await store.getSourceManifest(input.scopeKey, input.requesterId)).toEqual(input.sourceManifest);
    expect(await store.invalidate({ scopeKey: input.scopeKey, requesterId: input.requesterId, sourceScope: input.sourceScope, attemptedAt: "2026-12-02T00:00:00Z", errorCode: "SOURCE_REVOKED" })).toBe(true);
    expect(await store.getCurrent(input.scopeKey, input.requesterId)).toBeUndefined();
    expect(await store.saveSuccess(input)).toBe(false);
    expect(await store.getCurrent(input.scopeKey, input.requesterId)).toBeUndefined();
    expect(await store.getLatestUpdate(input.scopeKey, input.requesterId)).toMatchObject({ status: "failed", errorCode: "SOURCE_REVOKED" });
  });

  function rejection(input: ReturnType<typeof success>, attemptedAt = "2026-12-02T00:00:00Z") {
    return { scopeKey: input.scopeKey, requesterId: input.requesterId, sourceScope: input.sourceScope, attemptedAt,
      failedClaims: [{ id: "C1", claim: { statement: "private rejected claim", evidenceIds: ["unknown"] }, errors: [{ stage: "claim_validation" as const, errorCode: "PROFILE_REFERENCE_INVALID" }] }] };
  }

  it("atomically quarantines a new all-rejected attempt while preserving accepted data and generation metadata", async () => {
    const input = success();
    const ref = { baseId: "synthetic-base", tableId: "synthetic-table", recordId: "synthetic-record" };
    input.result.claims = [{ id: "C1", kind: "needs", statement: "需要核对明细。", basis: "explicit", status: "supported", evidenceIds: ["E1"], counterEvidenceIds: [] }];
    input.result.evidence = [{ id: "E1", ref, ticketTitle: "Synthetic", kind: "ticket_field", fieldPath: "request", role: "unknown", excerpt: "需要明细", version: "1", eventKey: "event-1" }];
    input.coverage.evidenceCount = 1;
    await store.saveSuccess(input);
    const before = await db.selectFrom("requester_profiles").selectAll().where("scope_key", "=", input.scopeKey).executeTakeFirstOrThrow();
    const rejected = rejection(input);
    expect(await store.saveRejectedClaims({ ...rejected, scheduledPeriod: "2026-12" })).toBe(true);
    const after = await db.selectFrom("requester_profiles").selectAll().where("scope_key", "=", input.scopeKey).executeTakeFirstOrThrow();
    expect(after).toEqual({ ...before, result_json: { ...input.result, failedClaims: rejected.failedClaims }, last_update_status: "failed", last_attempted_at: "2026-12-02T00:00:00.000Z", last_error_code: "PROFILE_CLAIM_VALIDATION_FAILED", updated_at: "2026-12-02T00:00:00.000Z", last_scheduled_period: "2026-12" });
    expect(await store.getCurrent(input.scopeKey, input.requesterId)).toMatchObject({ claims: input.result.claims, failedClaims: rejected.failedClaims, model: input.model });
    expect(await store.listCurrentRequesterIds(input.scopeKey)).toEqual([input.requesterId]);
  });

  it("stores diagnostics-only attempts privately and keeps invalidated old evidence hidden", async () => {
    const initial = success();
    expect(await store.saveRejectedClaims(rejection(initial))).toBe(true);
    expect(await store.getCurrent(initial.scopeKey, initial.requesterId)).toBeUndefined();
    expect(await store.listCurrentRequesterIds(initial.scopeKey)).toEqual([]);
    const firstRow = await db.selectFrom("requester_profiles").selectAll().where("scope_key", "=", initial.scopeKey).executeTakeFirstOrThrow();
    expect(firstRow.result_json).toMatchObject({ schemaVersion: 1, claims: [], evidence: [], limitations: [], failedClaims: rejection(initial).failedClaims });
    expect(firstRow.generated_at).toBeNull();
    const prior = success(); await store.saveSuccess(prior);
    await store.invalidate({ scopeKey: prior.scopeKey, requesterId: prior.requesterId, sourceScope: prior.sourceScope, attemptedAt: "2026-12-02T00:00:00Z", errorCode: "PROFILE_SOURCE_CHANGED" });
    await store.saveRejectedClaims(rejection(prior, "2026-12-03T00:00:00Z"));
    expect(await store.getCurrent(prior.scopeKey, prior.requesterId)).toBeUndefined();
    expect(await store.getSourceManifest(prior.scopeKey, prior.requesterId)).toBeUndefined();
    expect(await store.getInputFingerprint(prior.scopeKey, prior.requesterId)).toBeUndefined();
    expect(await store.listCurrentRequesterIds(prior.scopeKey)).toEqual([]);
  });

  it("rejects stale quarantine updates without changing diagnostics, latest metadata, or month markers", async () => {
    const input = success();
    await store.saveSuccess({ ...input, attemptedAt: "2026-12-03T00:00:00Z" });
    const before = await db.selectFrom("requester_profiles").selectAll().where("scope_key", "=", input.scopeKey).executeTakeFirstOrThrow();
    expect(await store.saveRejectedClaims({ ...rejection(input), scheduledPeriod: "2026-12" })).toBe(false);
    expect(await db.selectFrom("requester_profiles").selectAll().where("scope_key", "=", input.scopeKey).executeTakeFirstOrThrow()).toEqual(before);
  });

});
