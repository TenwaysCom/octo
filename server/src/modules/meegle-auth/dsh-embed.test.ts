import { createTestPostgresDatabase } from "../../adapters/postgres/test-db.js";
import { PostgresWebSessionStore } from "../../adapters/postgres/web-session-store.js";
import { PostgresLarkContactStore } from "../../adapters/postgres/lark-contact-store.js";
import { PostgresResolvedUserStore, bindDirectoryIdentity } from "../../adapters/postgres/resolved-user-store.js";
import { PostgresLarkTokenStore } from "../../adapters/postgres/lark-token-store.js";
import { testPolicy } from "../lark-auth/workspace-fixtures.test-support.js";
import { getLarkWebProfile, resolveLarkWebSessionIdentity } from "../lark-auth/lark-auth.service.js";
import type { Request, Response as ExpressResponse } from "express";
import { createEmbedBinding } from "./dsh-bind.js";
import { bindingHash, meegleEmbedLogin } from "./dsh-embed.js";
import type { ResolvedUserRecord } from "../../adapters/postgres/resolved-user-store.js";

const config = { secret: "x".repeat(32), pluginId: "plugin", pluginSecret: "fixture", baseUrl: "https://example.test",
  tenant: "meegle", larkTenant: "lark", larkBaseUrl: "https://lark.test" };
const user = { id: "alice", status: "active", larkTenantKey: "lark", larkId: "open",
  meegleUserKey: "user", meegleBaseUrl: config.baseUrl } as ResolvedUserRecord;

function fixture(bound?: ResolvedUserRecord, tenant = "meegle") {
  const create = vi.fn();
  const lookup = vi.fn(async () => bound);
  const request = vi.fn(async (url: URL | string | RequestInfo) => Response.json({ error: { code: 0 },
    data: { expire_time: 3600, token: "private", ...(String(url).endsWith("user_plugin_token") ? { saas_tenant_key: tenant, user_key: "user" } : {}) } }));
  const handler = meegleEmbedLogin(config, { request, lookup, create });
  const res = { status: vi.fn().mockReturnThis(), set: vi.fn(), json: vi.fn(), end: vi.fn() };
  const run = (body: object = { code: "one-time" }, authorization = "Bearer " + config.secret) =>
    handler({ headers: { authorization }, body } as Request, res as unknown as ExpressResponse, vi.fn());
  return { create, request, lookup, run, res };
}

it("uses only the verified tenant and existing binding, stores a digest and caps the lease", async () => {
  const f = fixture(user);
  await f.run();
  expect(f.lookup).toHaveBeenCalledWith(config.baseUrl, "user");
  expect(f.request).toHaveBeenCalledTimes(2);
  const result = f.res.json.mock.calls[0][0];
  expect(result).toEqual({ session: expect.stringMatching(/^embed\.[\w-]{43}\.[\w-]{43}$/), ttl: 1800 });
  expect(result.session.split(".")[1]).toEqual(bindingHash(user));
  expect(bindingHash({ ...user, meegleUserKey: null })).not.toBe(bindingHash(user));
  expect(f.create.mock.calls[0][0].sessionTokenHash).not.toBe(result.session);
  expect(f.create.mock.calls[0][0].masterUserId).toBe("alice");
});

it("rejects missing service authorization and browser-supplied identity before contacting Meegle", async () => {
  const f = fixture(user);
  await f.run({}, "invalid");
  expect(f.res.status).toHaveBeenCalledWith(403);
  await f.run({ code: "code", user_key: "admin" });
  expect(f.res.status).toHaveBeenCalledWith(400);
  expect(f.request).not.toHaveBeenCalled();
});

it("fails closed on tenant mismatch, missing binding or inactive identity", async () => {
  const unbound = fixture();
  for (const f of [fixture(user, "other"), unbound, fixture({ ...user, status: "conflict" }), fixture({ ...user, larkTenantKey: "other" })]) {
    await f.run();
    expect(f.res.status).toHaveBeenCalledWith(f === unbound ? 409 : 403);
    expect(f.create).not.toHaveBeenCalled();
  }
});

it("requires a matching pending request, first-party origin and explicit confirmation exactly once", async () => {
  const origin = "https://octo.test";
  const pair = { id: "alice", openId: "open", userKey: "user" };
  const bind = vi.fn(async () => true);
  const flow = createEmbedBinding(origin, "tenant", config.baseUrl, { findPair: async () => pair, bind });
  const submit = async (method: string, from = origin) => {
    const response = { set: vi.fn(), status: vi.fn().mockReturnThis(), type: vi.fn().mockReturnThis(), send: vi.fn() };
    await flow.page({ method, headers: { origin: from } } as Request, response as unknown as ExpressResponse, vi.fn());
    return response.status.mock.calls[0][0];
  };
  flow.start("someone-else");
  expect(await submit("POST")).toBe(409);
  flow.start("user");
  expect(await submit("GET")).toBe(200);
  expect(await submit("HEAD")).toBe(200);
  expect(await submit("POST", "https://other.test")).toBe(403);
  expect(bind).not.toHaveBeenCalled();
  expect(await submit("POST")).toBe(200);
  expect(await submit("POST")).toBe(409);
  expect(bind).toHaveBeenCalledExactlyOnceWith({ ...pair, tenant: "tenant", baseUrl: config.baseUrl });
});

it("checks the real Octo session lookup again after the bound identity changes", async () => {
  const { db } = await createTestPostgresDatabase();
  try {
    const webSessionStore = new PostgresWebSessionStore(db);
    const resolvedUserStore = new PostgresResolvedUserStore(db);
    const unbound = await resolvedUserStore.create({ status: "active", larkId: "open", larkTenantKey: config.larkTenant });
    const pair = { id: unbound.id, tenant: config.larkTenant, openId: "open", userKey: "user", baseUrl: config.baseUrl };
    expect(await bindDirectoryIdentity(pair, db)).toBe(false);
    await new PostgresLarkContactStore(db).upsert({ openId: "open", meegleUserKey: "user" });
    expect(await bindDirectoryIdentity(pair, db)).toBe(true);
    expect(await bindDirectoryIdentity(pair, db)).toBe(false);
    const current = (await resolvedUserStore.getByMeegleIdentity(config.baseUrl, "user"))!;
    expect(current.id).toBe(unbound.id);
    const f = fixture(current);
    f.create.mockImplementation(value => webSessionStore.create(value));
    await f.run();
    const { session } = f.res.json.mock.calls[0][0];
    const deps = { webSessionStore, resolvedUserStore, tokenStore: new PostgresLarkTokenStore(db), appId: "fixture", appSecret: "fixture" };
    const read = () => resolveLarkWebSessionIdentity(session, deps);
    const profile = () => getLarkWebProfile(session, deps);
    resolvedUserStore.workspacePolicy = async () => testPolicy(current.id, { meegle: 1, data: 1 });
    await expect(profile()).resolves.toMatchObject({ ok: true, profile: { workspaceAccess: { dataQuery: true, dataQueryRequiresVerification: false } } });
    resolvedUserStore.workspacePolicy = async () => testPolicy(current.id, { meegle: 1 });
    await expect(profile()).resolves.toMatchObject({ ok: true, profile: { workspaceAccess: { dataQuery: false, dataQueryRequiresVerification: false } } });
    await expect(read()).resolves.toMatchObject({ ok: true, masterUserId: current.id, identityVerified: false });
    await resolvedUserStore.update({ ...current, meegleUserKey: null });
    await expect(profile()).resolves.toMatchObject({ ok: false, errorCode: "UNAUTHENTICATED" });
    await expect(read()).resolves.toMatchObject({ ok: false, errorCode: "UNAUTHENTICATED" });
  } finally {
    await db.destroy();
  }
});
