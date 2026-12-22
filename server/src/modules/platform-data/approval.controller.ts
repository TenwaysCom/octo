import { randomUUID } from "node:crypto";
import type { Express, RequestHandler } from "express";
import { ZodError } from "zod";
import { getSharedDatabase } from "../../adapters/postgres/database.js";
import { createLarkApprovalClient } from "../../adapters/lark/approval-client.js";
import { ApprovalQueryError, createApprovalQueryService } from "../../application/services/approval-query.service.js";
import { DEFAULT_PLATFORM_SYNC_CONFIG_PATH, readPlatformSyncConfig, resolveLarkApprovalTask, type LarkApprovalTask } from "../../config/platform-sync-config.js";
import { logger } from "../../logger.js";
import { readCookie, WEB_SESSION_COOKIE_NAME } from "../lark-auth/lark-auth.controller.js";
import { resolveLarkWebSessionIdentity } from "../lark-auth/lark-auth.service.js";
import { modulesFor } from "../lark-auth/web-workspace-access.js";
import { approvalListQuery, approvalQuery, fileParams, fileQuery, instanceParams, relatedObjectsBody } from "./approval.dto.js";

type ServiceDeps = Parameters<typeof createApprovalQueryService>[0];
type RouteDeps = {
  session?: typeof resolveLarkWebSessionIdentity;
  task?: () => Promise<LarkApprovalTask | undefined>;
  database?: typeof getSharedDatabase;
  download?: ServiceDeps["download"];
};

async function configuredTask() {
  const config = await readPlatformSyncConfig(process.env.PLATFORM_SYNC_CONFIG_PATH || DEFAULT_PLATFORM_SYNC_CONFIG_PATH);
  return resolveLarkApprovalTask(config.scheduler);
}

function inlineType(bytes: Buffer, type: string) {
  if (type === "image/png" && bytes.subarray(0, 8).toString("hex") === "89504e470d0a1a0a") return type;
  if (type === "image/jpeg" && bytes.subarray(0, 3).toString("hex") === "ffd8ff") return type;
  return undefined;
}

export function registerApprovalRoutes(app: Express, deps: RouteDeps = {}) {
  const handler = (operation: "list" | "detail" | "attachment" | "related"): RequestHandler => async (req, res) => {
    let actionRunId: string = randomUUID();
    const stage = "server.approval." + operation;
    res.set({ "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" });
    try {
      const identity = await (deps.session ?? resolveLarkWebSessionIdentity)(readCookie(req.headers.cookie, WEB_SESSION_COOKIE_NAME));
      if (!identity.ok) throw new ApprovalQueryError(401, "UNAUTHENTICATED", "请先登录。");
      const modules = modulesFor(identity);
      if (operation === "related" ? !(modules.ticket || modules.meegle || modules.approval) : !modules.approval) {
        throw new ApprovalQueryError(403, "WORKSPACE_ACCESS_DENIED", "无权读取平台数据。");
      }
      const task = await (deps.task ?? configuredTask)();
      if (!task) throw new ApprovalQueryError(503, "SOURCE_UNAVAILABLE", "审批来源尚未接入。");
      const reader: ServiceDeps["reader"] = {
        sources: [],
        ...(identity.approvalScope ?? { fields: [], attachments: [], aiAllowedFields: [] }),
      };
      if (modules.ticket) reader.sources.push("lark-ticket");
      if (modules.meegle) reader.sources.push("meegle-workitem");
      if (modules.approval) reader.sources.push("lark-approval");
      if (identity.tenantKey !== task.tenantKey) {
        throw new ApprovalQueryError(403, "WORKSPACE_ACCESS_DENIED", "无权读取此来源。");
      }
      const service = createApprovalQueryService({
        db: (deps.database ?? getSharedDatabase)(), task, reader,
        download: deps.download ?? ((ref, file) => createLarkApprovalClient({ actionRunId }).download(ref, file)),
      });
      let data;
      if (operation === "list") {
        const query = approvalListQuery.parse(req.query);
        actionRunId = query.actionRunId ?? actionRunId;
        data = await service.list(query);
      } else if (operation === "related") {
        const body = relatedObjectsBody.parse(req.body);
        actionRunId = body.actionRunId ?? actionRunId;
        data = await service.related(body.ref);
      } else {
        const query = operation === "detail" ? approvalQuery.parse(req.query) : fileQuery.parse(req.query);
        actionRunId = query.actionRunId ?? actionRunId;
        const params = operation === "detail" ? instanceParams.parse(req.params) : fileParams.parse(req.params);
        const ref = { kind: "lark-approval" as const, tenantKey: query.tenantKey, approvalCode: query.approvalCode, instanceCode: params.instanceCode };
        if ("attachmentId" in params && "disposition" in query) {
          const file = await service.attachment(ref, String(params.attachmentId));
          const safeType = inlineType(file.bytes, file.mimeType);
          const disposition = query.disposition === "inline" && safeType ? "inline" : "attachment";
          const type = safeType ?? (/^(application\/(pdf|zip|octet-stream)|video\/mp4|audio\/mpeg)$/.test(file.mimeType)
            ? file.mimeType : "application/octet-stream");
          const name = encodeURIComponent(file.name.replace(/[\x00-\x1f\x7f/\\]/g, "_")).replace(/'/g, "%27");
          res.set({
            "Content-Type": type, "Content-Disposition": disposition + "; filename*=UTF-8''" + name,
            "Content-Security-Policy": "default-src 'none'; sandbox", "X-Action-Run-Id": actionRunId,
          });
          res.send(file.bytes);
          return;
        }
        data = await service.detail(ref);
      }
      res.json({ ok: true, data, actionRunId });
    } catch (cause) {
      const error = cause instanceof ApprovalQueryError ? cause
        : cause instanceof ZodError ? new ApprovalQueryError(400, "INVALID_REQUEST", "请求参数无效。")
        : new ApprovalQueryError(503, "SOURCE_UNAVAILABLE", "来源暂不可用。");
      const context = { actionRunId, layer: "server", module: "lark-approval", stage, errorCode: error.code };
      if (error.status >= 500) logger.warn(context, "APPROVAL_READ_FAILED");
      res.status(error.status).json({ ok: false, error: { ...context, code: error.code, message: error.message, errorMessage: error.message } });
    }
  };
  const root = "/api/web/platform-data/lark-approvals";
  app.get(root, handler("list"));
  app.get(root + "/:instanceCode", handler("detail"));
  app.get(root + "/:instanceCode/attachments/:attachmentId", handler("attachment"));
  app.post("/api/web/platform-data/related-objects/query", handler("related"));
}
