import type { RequestHandler } from "express";
import { getLarkContactStore } from "../../adapters/postgres/lark-contact-store.js";
import { bindDirectoryIdentity, getResolvedUserStore } from "../../adapters/postgres/resolved-user-store.js";
import { readCookie, WEB_SESSION_COOKIE_NAME } from "../lark-auth/lark-auth.controller.js";
import { resolveLarkWebSessionIdentity } from "../lark-auth/lark-auth.service.js";

async function findPair(sessionToken: string | undefined, tenant: string) {
  const session = await resolveLarkWebSessionIdentity(sessionToken);
  if (!session.ok || !session.identityVerified || session.tenantKey !== tenant) return;
  const user = await getResolvedUserStore().getById(session.masterUserId);
  if (!user?.larkId || user.status !== "active" || user.larkTenantKey !== tenant || user.meegleUserKey || user.meegleBaseUrl) return;
  const contact = await getLarkContactStore().getByOpenId(user.larkId);
  return { id: user.id, openId: user.larkId, userKey: contact?.meegleUserKey };
}

export function createEmbedBinding(origin: string, tenant: string, baseUrl: string, deps = { findPair, bind: bindDirectoryIdentity }) {
  const pending = new Map<string, number>();
  const start = (key: string) => {
    const now = Date.now();
    for (const [id, until] of pending) if (until <= now) pending.delete(id);
    if (pending.size < 2000) pending.set(key, now + 300000);
  };
  const page: RequestHandler = async (req, res) => {
    res.set({ "Cache-Control": "no-store", "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'; form-action 'self'", "Referrer-Policy": "same-origin" });
    const html = (status: number, message: string) => {
      res.status(status).type("html").send('<!doctype html><html lang="zh"><meta charset="utf-8"><title>Octo 账号绑定</title><h1>Octo 账号绑定</h1>' + message + '</html>');
    };
    if (req.method === "POST" && req.headers.origin !== origin) { html(403, "来源无效。"); return; }
    try {
      const pair = await deps.findPair(readCookie(req.headers.cookie, WEB_SESSION_COOKIE_NAME), tenant);
      if (!pair) {
        html(401, '<p>请先确认 Lark 账号。登录后回到此页刷新。已绑定账号请直接返回 Meegle。</p><a href="/api/lark/auth/web/start" target="_blank" rel="noopener">登录 Lark</a>');
        return;
      }
      const key = pair.userKey;
      if (!key || (pending.get(key) ?? 0) <= Date.now()) {
        html(409, "没有匹配的绑定请求。请重新打开 Meegle 工作项。若仍无法匹配，请核对组织通讯录中的账号关联。");
        return;
      }
      if (req.method !== "POST") {
        html(200, '<p>确认将当前 Lark 账号与通讯录中匹配的 Meegle 账号绑定，允许在工作项中使用 DSH。</p><form method="post"><button>确认绑定</button></form>');
        return;
      }
      pending.delete(key);
      if (!await deps.bind({ ...pair, tenant, baseUrl, userKey: key })) { html(409, "账号信息已变更，请重新验证。"); return; }
      html(200, "已绑定。请返回 Meegle 工作项继续。");
    } catch {
      html(409, "无法完成绑定，请核对账号或稍后重试。");
    }
  };
  return { page, start };
}
