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
});
