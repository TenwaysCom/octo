import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { RequestHandler } from "express";
import { z } from "zod";
import { getResolvedUserStore, type ResolvedUserRecord } from "../../adapters/postgres/resolved-user-store.js";
import { getSharedWebSessionStore } from "../../adapters/postgres/web-session-store.js";

const hash = (s: string) => createHash("sha256").update(s).digest();
export function bindingHash(user: ResolvedUserRecord) {
  return hash(JSON.stringify([user.id, user.larkTenantKey, user.larkId, user.meegleBaseUrl, user.meegleUserKey])).toString("base64url");
}

const token = z.object({ error: z.object({ code: z.literal(0) }), data: z.object({ token: z.string().min(1), expire_time: z.number().int().positive() }) });
const identity = token.extend({ data: token.shape.data.extend({ saas_tenant_key: z.string().min(1), user_key: z.string().min(1) }) });
const input = z.object({ code: z.string().trim().min(1).max(1024) }).strict();
type Config = { startBinding?: (key: string) => void; secret: string; pluginId: string; pluginSecret: string; baseUrl: string; tenant: string; larkTenant: string; larkBaseUrl: string };
type Dependencies = {
  request: typeof fetch;
  lookup: (baseUrl: string, key: string) => Promise<ResolvedUserRecord | undefined>;
  create: ReturnType<typeof getSharedWebSessionStore>["create"];
};

// Internal only. DSH keeps the upstream session off the browser and issues a separate partitioned handle.
export function meegleEmbedLogin(config: Config, deps: Dependencies = {
  request: fetch,
  lookup: (url, key) => getResolvedUserStore().getByMeegleIdentity(url, key),
  create: (session) => getSharedWebSessionStore().create(session),
}): RequestHandler {
  if (config.secret.length < 32 || Object.values(config).some(value => typeof value === "string" && !value.trim()) || !config.baseUrl.startsWith("https://")) {
    throw new Error("Incomplete Meegle embed configuration");
  }
  return async (req, res) => {
    res.set("Cache-Control", "no-store");
    if (req.headers.origin || !timingSafeEqual(hash(req.headers.authorization ?? ""), hash("Bearer " + config.secret))) {
      res.status(403).end();
      return;
    }
    const body = input.safeParse(req.body);
    if (!body.success) { res.status(400).end(); return; }
    const signal = AbortSignal.timeout(10000);
    async function exchange(path: string, data: object, plugin?: string) {
      const response = await deps.request(new URL("/open_api/authen/" + path, config.baseUrl), {
        method: "POST", redirect: "error", signal, body: JSON.stringify(data),
        headers: { "Content-Type": "application/json", ...(plugin ? { "X-Plugin-Token": plugin } : {}) },
      });
      if (!response.ok) throw new Error("Meegle unavailable");
      return response.json();
    }
    try {
      const plugin = token.parse(await exchange("plugin_token", { plugin_id: config.pluginId, plugin_secret: config.pluginSecret, type: 0 }));
      const verified = identity.safeParse(await exchange("user_plugin_token", { code: body.data.code, grant_type: "authorization_code" }, plugin.data.token));
      if (!verified.success || verified.data.data.saas_tenant_key !== config.tenant) { res.status(403).end(); return; }
      const { user_key, expire_time } = verified.data.data;
      const user = await deps.lookup(config.baseUrl, user_key);
      if (!user) { config.startBinding?.(user_key); res.status(409).end(); return; }
      if (user.status !== "active" || !user.larkId || user.larkTenantKey !== config.larkTenant ||
          user.meegleBaseUrl !== config.baseUrl || user.meegleUserKey !== user_key) { res.status(403).end(); return; }
      const session = "embed." + bindingHash(user) + "." + randomBytes(32).toString("base64url");
      const ttl = Math.min(1800, expire_time);
      await deps.create({ sessionTokenHash: hash(session).toString("base64url"), masterUserId: user.id,
        baseUrl: config.larkBaseUrl, expiresAt: new Date(Date.now() + ttl * 1000).toISOString() });
      res.json({ session, ttl });
    } catch {
      res.status(502).end();
    }
  };
}
