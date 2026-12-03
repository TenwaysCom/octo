import { z } from "zod";
import { PostgresRequesterProfileStore } from "../../adapters/postgres/requester-profile-store.js";
import { requesterProfileCurrentSchema, requesterProfileScopeSchema, type RequesterProfileScope } from "../../domain/requester-profile.js";
import { DEFAULT_PLATFORM_SYNC_CONFIG_PATH, readPlatformSyncConfig } from "../../config/platform-sync-config.js";
import { resolveLarkWebSessionIdentity } from "../lark-auth/lark-auth.service.js";
import { WEB_SESSION_COOKIE_NAME } from "../lark-auth/lark-auth.controller.js";
import { getWebWorkspaceAccess } from "../lark-auth/web-workspace-access.js";

const requestSchema = z.strictObject({ requesterId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,199}$/), query: z.strictObject({}) });
type SessionResult = Awaited<ReturnType<typeof resolveLarkWebSessionIdentity>>;
function cookie(header: string | undefined): string | undefined {
  const prefix = `${WEB_SESSION_COOKIE_NAME}=`;
  const value = header?.split(";").map(part => part.trim()).find(part => part.startsWith(prefix));
  if (!value) return undefined;
  try { return decodeURIComponent(value.slice(prefix.length)); } catch { return undefined; }
}
function failure(statusCode: number, errorCode: string, errorMessage: string) {
  return { statusCode, body: { ok: false as const, error: { errorCode, errorMessage } } };
}

/** Scope is owned by deployment configuration, including when monthly scheduling is disabled. */
export async function readRequesterProfileScope(): Promise<RequesterProfileScope | undefined> {
  const config = await readPlatformSyncConfig(process.env.PLATFORM_SYNC_CONFIG_PATH || DEFAULT_PLATFORM_SYNC_CONFIG_PATH);
  const task = config.scheduler.tasks.requesterProfiles;
  if (!task || !config.larkBase.some(target => target.baseId === task.baseId && target.tableId === task.tableId)) return undefined;
  return requesterProfileScopeSchema.parse({ scopeKey: task.scopeKey, baseId: task.baseId, tableId: task.tableId });
}

export function createWebRequesterProfileController(deps: {
  store?: Pick<PostgresRequesterProfileStore, "getCurrent">;
  ensureSession?: (token: string | undefined) => Promise<SessionResult>;
  getScope?: () => Promise<RequesterProfileScope | undefined>;
} = {}) {
  const ensureSession = deps.ensureSession ?? resolveLarkWebSessionIdentity;
  const getScope = deps.getScope ?? readRequesterProfileScope;
  return async (input: { cookieHeader: string | undefined; requesterId: unknown; query: unknown }) => {
    const session = await ensureSession(cookie(input.cookieHeader));
    if (!session.ok) return failure(401, session.errorCode, session.errorMessage);
    if (!getWebWorkspaceAccess(session.role).platformLists) return failure(403, "WORKSPACE_ACCESS_DENIED", "当前角色无权查看提问人画像。");
    const request = requestSchema.safeParse({ requesterId: input.requesterId, query: input.query });
    if (!request.success) return failure(400, "INVALID_REQUEST", "仅支持按 requester-id 查询当前画像。");
    let scope: RequesterProfileScope | undefined;
    try { scope = await getScope(); } catch { return failure(403, "PROFILE_SOURCE_UNAVAILABLE", "未配置获准的画像来源。"); }
    if (!scope) return failure(403, "PROFILE_SOURCE_UNAVAILABLE", "未配置获准的画像来源。");
    try {
      const current = await (deps.store ?? new PostgresRequesterProfileStore()).getCurrent(scope.scopeKey, request.data.requesterId);
      if (!current) return failure(404, "PROFILE_NOT_FOUND", "尚无当前有效画像。");
      if (current.sourceScope.baseId !== scope.baseId || current.sourceScope.tableId !== scope.tableId) return failure(403, "PROFILE_SOURCE_UNAVAILABLE", "画像来源与当前获准范围不一致。");
      const { failedClaims: _failedClaims, ...publicCurrent } = current;
      const result = requesterProfileCurrentSchema.safeParse(publicCurrent);
      if (!result.success || current.requesterId !== request.data.requesterId) return failure(500, "PROFILE_READ_FAILED", "当前画像资料不可用。");
      return { statusCode: 200, body: { ok: true as const, data: result.data } };
    } catch { return failure(500, "PROFILE_READ_FAILED", "当前画像资料不可用。"); }
  };
}
