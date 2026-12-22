import { testAccess } from "../lark-auth/workspace-fixtures.test-support.js";
import { createWebRequesterProfileController } from "./requester-profile.controller.js";
import { requesterProfileCurrentSchema } from "../../domain/requester-profile.js";

const scope = { scopeKey: "configured-app-tenant", baseId: "base", tableId: "table" };
function fixture() {
  return requesterProfileCurrentSchema.parse({ requesterId: "ou_person", sourceScope: { baseId: scope.baseId, tableId: scope.tableId }, generatedAt: "2026-12-01T01:05:00Z", sourceObservedAt: "2026-12-01T01:00:00Z", model: "synthetic", methodVersion: "v1", coverage: { ticketCount: 1, evidenceCount: 0, requesterMessageCount: 0 }, schemaVersion: 1, claims: [], evidence: [], lastUpdate: { status: "succeeded", attemptedAt: "2026-12-01T01:00:00Z", errorCode: null } });
}
function setup() {
  const store = { getCurrent: vi.fn().mockResolvedValue(fixture()) };
  const ensureSession = vi.fn().mockResolvedValue({ ok: true, workspaceAccess: testAccess({ ticket: 1 }) });
  const getScope = vi.fn().mockResolvedValue(scope);
  const controller = createWebRequesterProfileController({ store, ensureSession, getScope });
  const request = { cookieHeader: "octo_web_session=opaque-session", requesterId: "ou_person", query: {} };
  return { store, ensureSession, getScope, controller, request };
}

it("reads only the configured current row by requester ID without triggering history or generation", async () => {
  const value = setup();
  const result = await value.controller(value.request);
  expect(result).toEqual({ statusCode: 200, body: { ok: true, data: fixture() } });
  expect(value.ensureSession).toHaveBeenCalledWith("opaque-session");
  expect(value.store.getCurrent).toHaveBeenCalledExactlyOnceWith(scope.scopeKey, "ou_person");
});

it("rejects missing sessions and platform-list access before touching configuration or data", async () => {
  const value = setup();
  value.ensureSession.mockResolvedValue({ ok: false, errorCode: "UNAUTHENTICATED", errorMessage: "Sign in required" });
  expect((await value.controller(value.request)).statusCode).toBe(401);
  value.ensureSession.mockResolvedValue({ ok: true, workspaceAccess: testAccess({}) });
  expect((await value.controller(value.request)).statusCode).toBe(403);
  expect(value.getScope).not.toHaveBeenCalled();
  expect(value.store.getCurrent).not.toHaveBeenCalled();
});

it("refuses caller-supplied record, scope, history filters and malformed identifiers", async () => {
  for (const query of [{ recordId: "record" }, { scopeKey: "other" }, { baseId: "base", tableId: "table" }, { limit: 20 }, { requesterId: "other" }]) {
    const value = setup();
    expect((await value.controller({ ...value.request, query })).statusCode).toBe(400);
    expect(value.store.getCurrent).not.toHaveBeenCalled();
  }
  const value = setup();
  expect((await value.controller({ ...value.request, requesterId: "../other" })).statusCode).toBe(400);
});

it("requires a configured shared source even for authenticated callers", async () => {
  const value = setup(); value.getScope.mockResolvedValue(undefined);
  expect(await value.controller(value.request)).toMatchObject({ statusCode: 403, body: { error: { errorCode: "PROFILE_SOURCE_UNAVAILABLE" } } });
  expect(value.store.getCurrent).not.toHaveBeenCalled();
});

it("returns structured not-found and refuses changed source scope or mismatched identity", async () => {
  const value = setup(); value.store.getCurrent.mockResolvedValue(undefined);
  expect(await value.controller(value.request)).toMatchObject({ statusCode: 404, body: { error: { errorCode: "PROFILE_NOT_FOUND" } } });
  value.store.getCurrent.mockResolvedValue({ ...fixture(), sourceScope: { ...fixture().sourceScope, tableId: "outside" } });
  expect((await value.controller(value.request)).statusCode).toBe(403);
  value.store.getCurrent.mockResolvedValue({ ...fixture(), requesterId: "someone-else" });
  expect((await value.controller(value.request)).statusCode).toBe(500);
});

it("never exposes corrupt stored output, raw errors or internal manifests", async () => {
  const value = setup(); value.store.getCurrent.mockResolvedValue({ ...fixture(), sourceManifest: [{ secret: "internal" }] });
  expect((await value.controller(value.request)).statusCode).toBe(500);
  value.store.getCurrent.mockRejectedValue(new Error("private database or source details"));
  const result = await value.controller(value.request);
  expect(result).toMatchObject({ statusCode: 500, body: { error: { errorCode: "PROFILE_READ_FAILED" } } });
  expect(JSON.stringify(result)).not.toContain("private database");
});


it("keeps quarantined claims private while returning the unchanged public profile shape", async () => {
  const value = setup();
  value.store.getCurrent.mockResolvedValue({ ...fixture(), failedClaims: [{ id: "C2", claim: { statement: "private rejected model output" }, errors: [{ stage: "claim_validation", errorCode: "PROFILE_ROLE_UNVERIFIED" }] }] });
  const result = await value.controller(value.request);
  expect(result).toEqual({ statusCode: 200, body: { ok: true, data: fixture() } });
  expect(JSON.stringify(result)).not.toContain("failedClaims");
  expect(JSON.stringify(result)).not.toContain("private rejected");
});
