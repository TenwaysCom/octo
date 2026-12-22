import express, { type Express } from "express";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { getSharedDatabase } from "../../adapters/postgres/database.js";
import { WorkspaceRoles, RoleChangeError } from "../../adapters/postgres/workspace-roles.js";
import { readCookie, WEB_SESSION_COOKIE_NAME } from "./lark-auth.controller.js";
import { resolveLarkWebSessionIdentity } from "./lark-auth.service.js";
import { aiKeys, effectiveAccess, policySchema } from "./web-workspace-access.js";

const update = z.object({ revision: z.number().int().positive(), policy: policySchema }).strict();

const rolesPath = "/api/web/workspace-roles";

// Parse the full role matrix before the default 100 KiB parser. Other routes retain their existing limits.
export function registerWorkspaceRoleBody(app: Express) {
  const parse = express.json({ limit: "1mb" });
  app.put(rolesPath, (req, res, next) => {
    parse(req, res, error => {
      if (error?.type !== "entity.too.large") return next(error);
      res.status(413).json({ ok: false, actionRunId: randomUUID(), error: {
        layer: "server", module: "workspace-roles", stage: "workspace.roles.PUT", errorCode: "ROLE_POLICY_TOO_LARGE",
      } });
    });
  });
}

export function registerWorkspaceRoles(app: Express, deps: {
  session?: typeof resolveLarkWebSessionIdentity; store?: WorkspaceRoles;
} = {}) {
  app.route(rolesPath).all(async (req, res) => {
    res.set("Cache-Control", "private, no-store");
    const actionRunId = randomUUID();
    const fail = (status: number, errorCode: string) => res.status(status).json({ ok: false, actionRunId,
      error: { layer: "server", module: "workspace-roles", stage: "workspace.roles." + req.method, errorCode } });
    try {
      const session = await (deps.session ?? resolveLarkWebSessionIdentity)(readCookie(req.headers.cookie, WEB_SESSION_COOKIE_NAME));
      if (!session.ok) return fail(401, "UNAUTHENTICATED");
      const tenant = session.tenantKey;
      if (!tenant || !session.workspaceAccess?.modules.admin) return fail(403, "ADMIN_REQUIRED");
      const store = deps.store ?? new WorkspaceRoles(getSharedDatabase());
      if (req.method === "GET") {
        const policy = await store.read(tenant);
        if (!policy || !effectiveAccess(policy, session.masterUserId).modules.admin) return fail(403, "ADMIN_REQUIRED");
        const users = (await store.users(tenant)).map(user => {
          const { roles, modules } = effectiveAccess(user.status === "active" ? policy : undefined, user.id);
          return { ...user, roles, modules };
        });
        return res.json({ ok: true, actionRunId, data: { ...policy, users, aiKeys } });
      }
      if (req.method !== "PUT") return fail(405, "METHOD_NOT_ALLOWED");
      if (!req.is("application/json") || req.headers["sec-fetch-site"] === "cross-site") return fail(403, "INVALID_ORIGIN");
      const input = update.safeParse(req.body);
      if (!input.success) return fail(400, "INVALID_ROLE_POLICY");
      const revision = await store.save(tenant, session.masterUserId, input.data.revision, input.data.policy);
      return res.json({ ok: true, actionRunId, data: { revision } });
    } catch (error) {
      if (error instanceof RoleChangeError) return fail(error.message === "ADMIN_REQUIRED" ? 403 : 409, error.message);
      return fail(503, "ROLE_POLICY_UNAVAILABLE");
    }
  });
}
