import type { Express } from "express";
import { registerTicketFieldSubmissionRoutes } from "./lark-ticket-field-submission.controller.js";
import { z, ZodError } from "zod";
import {
  createLarkTicketService,
  LarkTicketError,
} from "../../application/services/lark-ticket.service.js";
import { resolveLarkWebSessionIdentity } from "../lark-auth/lark-auth.service.js";
import { WEB_SESSION_COOKIE_NAME } from "../lark-auth/lark-auth.controller.js";
import {
  createSupportTicketAnalysisService,
  SupportTicketAnalysisError,
} from "../../application/services/support-ticket-analysis.service.js";
import { supportAnalysisPayloadSchema } from "../../domain/support-ticket-analysis-update.js";
import { createLarkTicketEvalSampleSchema, updateLarkTicketEvalSampleSchema, createShadowEvalSampleSchema } from "../../domain/lark-ticket-eval-sample.js";
import { createLarkTicketEvalDatasetService, LarkTicketEvalDatasetError } from "../../application/services/lark-ticket-eval-dataset.service.js";
import {
  createLarkTicketMeegleWorkitem,
  type LarkTicketFieldUpdateDeps,
  getLarkTicketFieldOptions,
  LarkTicketFieldUpdateError,
  updateLarkTicketField,
} from "../../application/services/lark-ticket-field-update.service.js";
import { executeLarkBaseWorkflow } from "../lark-base/lark-base-workflow.service.js";
import { modulesFor } from "../lark-auth/web-workspace-access.js";
import { PostgresLarkTicketThreadSyncStore, type LarkTicketThreadSyncStore } from "../../adapters/postgres/lark-ticket-thread-sync-store.js";

import { threadImages } from "../../domain/ticket-images.js";
import { getSharedDatabase } from "../../adapters/postgres/database.js";
import { imageDirectory } from "../../adapters/ticket-image-cache.js";
import { listTicketImages, readTicketImage } from "../../application/services/ticket-images.js";

const ticketSharedUrlQuerySchema = z.object({
  baseId: z.string().trim().min(1),
  tableId: z.string().trim().min(1),
  actionRunId: z.string().trim().min(1).max(128).optional(),
});
const ticketFieldOptionsQuerySchema = z.object({
  baseId: z.string().trim().min(1),
  tableId: z.string().trim().min(1),
});
const ticketFieldUpdateSchema = z.object({
  baseId: z.string().trim().min(1),
  tableId: z.string().trim().min(1),
  field: z.enum(["status", "responsible", "requester", "priority", "issueType", "businessLine", "solution"]),
  value: z.string().trim(),
  optionUserId: z.string().trim().min(1).max(128).optional(),
  actionRunId: z.string().trim().min(1).max(128),
}).strict().superRefine(({ field, value }, ctx) => {
  const max = field === "solution" ? 20_000 : 512;
  if ((field !== "solution" && value.length === 0) || value.length > max) {
    ctx.addIssue({ code: "custom", path: ["value"], message: field === "solution"
      ? "解决方案最多 20,000 字符。" : "字段值不能为空，且最多 512 字符。" });
  }
});
const ticketCreateMeegleSchema = z.object({
  baseId: z.string().trim().min(1),
  tableId: z.string().trim().min(1),
  actionRunId: z.string().trim().min(1).max(128),
}).strict();
const evalListQuerySchema = z.object({
  mine: z.enum(["true", "false"]).optional(),
  baseId: z.string().trim().min(1).max(240).optional(),
  tableId: z.string().trim().min(1).max(240).optional(),
  recordId: z.string().trim().min(1).max(240).optional(),
}).strict().refine((value) => ![value.baseId, value.tableId, value.recordId].some(Boolean)
  || [value.baseId, value.tableId, value.recordId].every(Boolean), "Ticket reference must be complete.");
const ticketSupportAnalysisUpdateSchema = z.object({
  baseId: z.string().trim().min(1),
  tableId: z.string().trim().min(1),
  snapshotVersion: z.number().int().positive(),
  actionRunId: z.string().trim().min(1).max(128),
  reviewStatus: z.enum(["reviewed", "approved"]).default("reviewed"),
  ...supportAnalysisPayloadSchema.shape,
}).strict();

type WebIdentity = Awaited<ReturnType<typeof resolveLarkWebSessionIdentity>>;

function readCookie(cookieHeader: string | undefined, name: string): string | undefined {
  const prefix = `${name}=`;
  const value = cookieHeader?.split(";").map((part) => part.trim()).find((part) => part.startsWith(prefix));
  if (!value) return undefined;
  try {
    return decodeURIComponent(value.slice(prefix.length));
  } catch {
    return undefined;
  }
}

export function createWebLarkTicketController(deps: {
  service?: ReturnType<typeof createLarkTicketService>;
  analysisService?: ReturnType<typeof createSupportTicketAnalysisService>;
  evalDatasetService?: ReturnType<typeof createLarkTicketEvalDatasetService>;
  threadStore?: Pick<LarkTicketThreadSyncStore, "get">;
  resolveSession?: (sessionToken: string | undefined) => Promise<WebIdentity>;
  fieldUpdateService?: {
    update: typeof updateLarkTicketField;
    loadOptions: typeof getLarkTicketFieldOptions;
  };
  createMeegleWorkflow?: typeof executeLarkBaseWorkflow;
  syncLarkBaseTicket?: LarkTicketFieldUpdateDeps["syncLarkBaseTicket"];
} = {}) {
  const service = deps.service ?? createLarkTicketService();
  const getAnalysisService = () => deps.analysisService ?? createSupportTicketAnalysisService();
  const getEvalDatasetService = () => deps.evalDatasetService ?? createLarkTicketEvalDatasetService();
  const getThreadStore = () => deps.threadStore ?? new PostgresLarkTicketThreadSyncStore();
  const resolveSession = deps.resolveSession ?? resolveLarkWebSessionIdentity;
  const getFieldUpdateService = () => deps.fieldUpdateService ?? {
    update: updateLarkTicketField,
    loadOptions: getLarkTicketFieldOptions,
  };

  const resolveTicketWriteSession = async (cookieHeader: string | undefined) => {
    const session = await resolveSession(readCookie(cookieHeader, WEB_SESSION_COOKIE_NAME));
    if (!session.ok) {
      return { ok: false as const, response: { statusCode: 401 as const, body: { ok: false as const, error: { errorCode: session.errorCode, errorMessage: session.errorMessage } } } };
    }
    if (modulesFor(session).ticket !== 2) {
      return { ok: false as const, response: { statusCode: 403 as const, body: { ok: false as const, error: { errorCode: "WORKSPACE_ACCESS_DENIED", errorMessage: "当前角色无权操作平台数据。" } } } };
    }
    return { ok: true as const, session };
  };

  const resolveEvalSession = async (cookieHeader: string | undefined, body?: unknown, write = false) => {
    const parsedRun = z.object({ actionRunId: z.string().trim().min(1).max(128) }).safeParse(body);
    const diagnostics = parsedRun.success ? { actionRunId: parsedRun.data.actionRunId } : {};
    const session = await resolveSession(readCookie(cookieHeader, WEB_SESSION_COOKIE_NAME));
    if (!session.ok) return { ok: false as const, response: { statusCode: 401, body: { ok: false as const, error: {
      ...diagnostics, layer: "server", module: "lark-ticket-eval-dataset", stage: "server.eval-dataset.auth", errorCode: session.errorCode, errorMessage: session.errorMessage,
    } } } };
    if (modulesFor(session).ticket < (write ? 2 : 1)) return { ok: false as const, response: { statusCode: 403, body: { ok: false as const, error: {
      ...diagnostics, layer: "server", module: "lark-ticket-eval-dataset", stage: "server.eval-dataset.auth", errorCode: "WORKSPACE_ACCESS_DENIED", errorMessage: "当前角色无权访问 Ticket 评测。",
    } } } };
    return { ok: true as const, session };
  };

  return {
    async loadSharedUrl(input: { cookieHeader: string | undefined; recordId: string; query: unknown }) {
      const diagnostics = ticketDiagnostics(input.query, "server.ticket.shared-url");
      const session = await resolveSession(readCookie(input.cookieHeader, WEB_SESSION_COOKIE_NAME));
      if (!session.ok) {
        return { statusCode: 401, body: { ok: false as const, error: { ...diagnostics, errorCode: session.errorCode, errorMessage: session.errorMessage } } };
      }
      if (!modulesFor(session).ticket) return { statusCode: 403, body: { ok: false as const, error: { errorCode: "WORKSPACE_ACCESS_DENIED", errorMessage: "无权执行该操作。" } } };
      try {
        const query = ticketSharedUrlQuerySchema.parse(input.query);
        const data = await service.loadSharedUrl({
          masterUserId: session.masterUserId,
          larkBaseUrl: session.baseUrl,
          ticket: { baseId: query.baseId, tableId: query.tableId, recordId: input.recordId },
          ...(query.actionRunId ? { actionRunId: query.actionRunId } : {}),
        });
        return { statusCode: 200, body: { ok: true as const, data } };
      } catch (error) {
        if (error instanceof ZodError) {
          return { statusCode: 400, body: { ok: false as const, error: { ...diagnostics, errorCode: "INVALID_REQUEST", errorMessage: error.message } } };
        }
        if (error instanceof LarkTicketError) {
          return { statusCode: error.statusCode, body: { ok: false as const, error: {
            ...diagnostics, errorCode: error.code, errorMessage: error.message,
          } } };
        }
        return { statusCode: 500, body: { ok: false as const, error: { ...diagnostics, errorCode: "LARK_TICKET_SHARED_URL_LOAD_FAILED", errorMessage: "无法获取 Lark Ticket 详情链接，请检查 Lark 授权及记录访问权限后重试。" } } };
      }
    },

    async markDeleted(input: { cookieHeader: string | undefined; recordId: string; body: unknown }) {
      const diagnostics = ticketDiagnostics(input.body, "server.ticket.mark-deleted");
      const auth = await resolveTicketWriteSession(input.cookieHeader);
      if (!auth.ok) return { ...auth.response, body: { ok: false as const, error: { ...diagnostics, ...auth.response.body.error } } };
      try {
        const body = ticketCreateMeegleSchema.parse(input.body);
        const recordId = z.string().trim().min(1).max(240).parse(input.recordId);
        const result = await service.markDeleted({
          ticket: { baseId: body.baseId, tableId: body.tableId, recordId }, masterUserId: auth.session.masterUserId, actionRunId: body.actionRunId,
        });
        return { statusCode: 200, body: { ok: true as const, data: { ...diagnostics, deletedAt: result.deletedAt } } };
      } catch (error) {
        const statusCode = error instanceof ZodError ? 400 : error instanceof LarkTicketError ? error.statusCode : 500;
        return { statusCode, body: { ok: false as const, error: { ...diagnostics,
          errorCode: error instanceof ZodError ? "INVALID_REQUEST" : error instanceof LarkTicketError ? error.code : "LARK_TICKET_MARK_DELETED_FAILED",
          errorMessage: error instanceof LarkTicketError ? error.message : "无法标记删除此 Ticket，请刷新后重试。",
        } } };
      }
    },

    async updateSupportAnalysis(input: { cookieHeader: string | undefined; recordId: string; body: unknown }) {
      const session = await resolveSession(readCookie(input.cookieHeader, WEB_SESSION_COOKIE_NAME));
      if (!session.ok) {
        return { statusCode: 401, body: { ok: false as const, error: { errorCode: session.errorCode, errorMessage: session.errorMessage } } };
      }
      if (modulesFor(session).ticket !== 2) return { statusCode: 403, body: { ok: false as const, error: { errorCode: "WORKSPACE_ACCESS_DENIED", errorMessage: "无权执行该操作。" } } };
      try {
        const body = ticketSupportAnalysisUpdateSchema.parse(input.body);
        const data = await getAnalysisService().update({
          ticket: { baseId: body.baseId, tableId: body.tableId, recordId: input.recordId },
          snapshotVersion: body.snapshotVersion,
          actionRunId: body.actionRunId,
          sourceName: "server_ticket_api",
          reviewStatus: body.reviewStatus,
          reviewerKind: "human",
          analysis: {
            segmentKey: body.segmentKey,
            intent: body.intent,
            result: body.result,
            quality: body.quality,
          },
        });
        return { statusCode: 200, body: { ok: true as const, data } };
      } catch (error) {
        if (error instanceof ZodError) {
          return { statusCode: 400, body: { ok: false as const, error: { errorCode: "INVALID_REQUEST", errorMessage: error.message } } };
        }
        if (error instanceof SupportTicketAnalysisError) {
          const statusCode = error.code === "LARK_TICKET_NOT_FOUND" || error.code === "THREAD_SNAPSHOT_NOT_FOUND"
            ? 404
            : 409;
          return {
            statusCode,
            body: {
              ok: false as const,
              error: {
                layer: "server",
                module: "support-ticket-analysis",
                stage: "server.analysis.validate",
                errorCode: error.code,
                errorMessage: error.message,
                actionRunId: error.actionRunId,
              },
            },
          };
        }
        return { statusCode: 500, body: { ok: false as const, error: { errorCode: "SUPPORT_ANALYSIS_UPDATE_FAILED", errorMessage: "Ticket 分析结果暂时无法保存。" } } };
      }
    },

    async listEvalSamples(input: { cookieHeader: string | undefined; query?: unknown }) {
      const auth = await resolveEvalSession(input.cookieHeader);
      if (!auth.ok) return auth.response;
      const { session } = auth;
      try {
        const query = evalListQuerySchema.parse(input.query ?? {});
        const ticket = query.baseId && query.tableId && query.recordId ? { baseId: query.baseId, tableId: query.tableId, recordId: query.recordId } : undefined;
        const samples = ticket ? await getEvalDatasetService().list(session.masterUserId, query.mine === "true", ticket)
          : await getEvalDatasetService().list(session.masterUserId, query.mine === "true");
        return { statusCode: 200, body: { ok: true as const, data: { samples } } };
      } catch (error) {
        if (error instanceof ZodError) return { statusCode: 400, body: { ok: false as const, error: { errorCode: "INVALID_REQUEST", errorMessage: error.message } } };
        return { statusCode: 500, body: { ok: false as const, error: { errorCode: "EVAL_SAMPLE_LIST_FAILED", errorMessage: "Eval 数据集暂时无法读取。" } } };
      }
    },

    async loadTicketImage(input: { cookieHeader: string | undefined; recordId: string; body: unknown }) {
      const session = await resolveSession(readCookie(input.cookieHeader, WEB_SESSION_COOKIE_NAME));
      if (!session.ok) return { statusCode: 401, body: { ok: false, error: { errorCode: session.errorCode } } };
      if (!modulesFor(session).ticket || !imageDirectory()) return { statusCode: 403, body: { ok: false, error: { errorCode: "WORKSPACE_ACCESS_DENIED" } } };
      const parsed = ticketSharedUrlQuerySchema.pick({ baseId: true, tableId: true }).extend({
        expectedTeamId: z.string().min(1), expectedUserId: z.string().min(1),
        id: z.string().regex(/^[a-f0-9]{64}$/), version: z.number().int().nonnegative(),
        operation: z.enum(["original", "cached-text", "recognize"]),
      }).strict().safeParse(input.body);
      if (!parsed.success) return { statusCode: 400, body: { ok: false, error: { errorCode: "INVALID_REQUEST" } } };
      try {
        const { expectedTeamId, expectedUserId, ...ref } = parsed.data;
        if (expectedUserId !== session.masterUserId || expectedTeamId !== session.workspaceAccess?.teamId) {
          return { statusCode: 403, body: { ok: false, error: { errorCode: "WORKSPACE_ACCESS_DENIED" } } };
        }
        const data = await readTicketImage(getSharedDatabase(), { ...ref, recordId: input.recordId });
        if (!data) return { statusCode: 409, body: { ok: false, error: { errorCode: "TICKET_IMAGE_CHANGED" } } };
        return { statusCode: 200, body: { ok: true, data } };
      } catch {
        return { statusCode: 502, body: { ok: false, error: { errorCode: "TICKET_IMAGE_UNAVAILABLE" } } };
      }
    },

    async loadPreparedMessages(input: { cookieHeader: string | undefined; recordId: string; query: unknown }) {
      const session = await resolveSession(readCookie(input.cookieHeader, WEB_SESSION_COOKIE_NAME));
      if (!session.ok) return { statusCode: 401, body: { ok: false as const, error: { errorCode: session.errorCode, errorMessage: session.errorMessage } } };
      if (!modulesFor(session).ticket) return { statusCode: 403, body: { ok: false as const, error: { errorCode: "WORKSPACE_ACCESS_DENIED", errorMessage: "无权执行该操作。" } } };
      try {
        const query = ticketSharedUrlQuerySchema.parse(input.query);
        const snapshot = await getThreadStore().get({ baseId: query.baseId, tableId: query.tableId, recordId: input.recordId });
        if (!snapshot) return { statusCode: 404, body: { ok: false as const, error: { errorCode: "THREAD_SNAPSHOT_NOT_FOUND", errorMessage: "Ticket 尚未准备线程消息。" } } };
        const hasImages = !!imageDirectory() && threadImages(snapshot).length > 0;
        const images = hasImages ? await listTicketImages(getSharedDatabase(), snapshot, snapshot.snapshotVersion).catch(() => undefined) : undefined;
        const imagesUnavailable = hasImages && !images?.length;
        return { statusCode: 200, body: { ok: true as const, data: { ...(imagesUnavailable ? { imagesUnavailable } : {}), ...(images ? { images } : {}), threadId: snapshot.threadId, messageLink: snapshot.messageLink, snapshotVersion: snapshot.snapshotVersion, historyComplete: snapshot.historyComplete, messages: snapshot.preparedMessages } } };
      } catch (error) {
        if (error instanceof ZodError) return { statusCode: 400, body: { ok: false as const, error: { errorCode: "INVALID_REQUEST", errorMessage: error.message } } };
        return { statusCode: 500, body: { ok: false as const, error: { errorCode: "PREPARED_MESSAGES_LOAD_FAILED", errorMessage: "Prepared messages 暂时无法读取。" } } };
      }
    },

    async createEvalSample(input: { cookieHeader: string | undefined; recordId: string; body: unknown }) {
      const auth = await resolveEvalSession(input.cookieHeader, input.body, true);
      if (!auth.ok) return auth.response;
      const { session } = auth;
      try {
        const body = createLarkTicketEvalSampleSchema.parse(input.body);
        const sample = await getEvalDatasetService().create({ ticket: { baseId: body.baseId, tableId: body.tableId, recordId: input.recordId }, actionRunId: body.actionRunId, reviewer: { id: session.masterUserId, name: session.user.larkName || "未命名用户" } });
        return { statusCode: 200, body: { ok: true as const, data: { sample, actionRunId: body.actionRunId,
          layer: "server", module: "lark-ticket-eval-dataset", stage: "server.eval-dataset.saved" } } };
      } catch (error) { return evalDatasetErrorResponse(error, input.body); }
    },

    async updateEvalSample(input: { cookieHeader: string | undefined; sampleId: string; body: unknown }) {
      const auth = await resolveEvalSession(input.cookieHeader, input.body, true);
      if (!auth.ok) return auth.response;
      const { session } = auth;
      try {
        const update = updateLarkTicketEvalSampleSchema.parse(input.body);
        const sample = await getEvalDatasetService().update({ id: input.sampleId, update, reviewer: { id: session.masterUserId, name: session.user.larkName || "未命名用户" } });
        return { statusCode: 200, body: { ok: true as const, data: { sample, actionRunId: update.actionRunId,
          layer: "server", module: "lark-ticket-eval-dataset", stage: "server.eval-dataset.saved" } } };
      } catch (error) { return evalDatasetErrorResponse(error, input.body); }
    },

    async createShadowEvalSample(input: { cookieHeader: string | undefined; recordId: string; body: unknown }) {
      const auth = await resolveEvalSession(input.cookieHeader, input.body, true);
      if (!auth.ok) return auth.response;
      try {
        const request = createShadowEvalSampleSchema.parse(input.body);
        const recordId = z.string().trim().min(1).max(240).parse(input.recordId);
        const sample = await getEvalDatasetService().createShadow({
          ticket: { baseId: request.baseId, tableId: request.tableId, recordId }, request,
          reviewer: { id: auth.session.masterUserId, name: auth.session.user.larkName || "未命名用户" },
        });
        return { statusCode: 200, body: { ok: true as const, data: { sample, actionRunId: request.actionRunId,
          layer: "server", module: "lark-ticket-eval-dataset", stage: "server.eval-dataset.saved" } } };
      } catch (error) { return evalDatasetErrorResponse(error, input.body); }
    },

    async loadShadowEvalSample(input: { cookieHeader: string | undefined; recordId: string; query: unknown }) {
      const auth = await resolveEvalSession(input.cookieHeader, input.query);
      if (!auth.ok) return auth.response;
      try {
        const query = ticketSharedUrlQuerySchema.extend({ actionRunId: z.string().trim().min(1).max(128) }).strict().parse(input.query);
        const recordId = z.string().trim().min(1).max(240).parse(input.recordId);
        const data = await getEvalDatasetService().loadShadow({
          ticket: { baseId: query.baseId, tableId: query.tableId, recordId }, reviewerId: auth.session.masterUserId, actionRunId: query.actionRunId,
        });
        return { statusCode: 200, body: { ok: true as const, data: { ...data, actionRunId: query.actionRunId,
          layer: "server", module: "lark-ticket-eval-dataset", stage: "server.eval-dataset.loaded" } } };
      } catch (error) { return evalDatasetErrorResponse(error, input.query); }
    },

    async updateTicketField(input: { cookieHeader: string | undefined; recordId: string; body: unknown }) {
      const auth = await resolveTicketWriteSession(input.cookieHeader);
      if (!auth.ok) return auth.response;
      const session = auth.session;
      try {
        const body = ticketFieldUpdateSchema.parse(input.body);
        const result = await getFieldUpdateService().update({
          masterUserId: session.masterUserId,
          larkBaseUrl: session.baseUrl,
          baseId: body.baseId,
          tableId: body.tableId,
          recordId: input.recordId,
          field: body.field,
          value: body.value,
          optionUserId: body.optionUserId,
          actionRunId: body.actionRunId,
        });
        if (!result.ok) {
          return { statusCode: fieldUpdateErrorStatusCode(result.error.errorCode), body: { ok: false as const, error: result.error } };
        }
        return { statusCode: 200, body: { ok: true as const, data: result } };
      } catch (error) {
        if (error instanceof ZodError) return { statusCode: 400, body: { ok: false as const, error: { errorCode: "INVALID_REQUEST", errorMessage: error.message } } };
        return { statusCode: 500, body: { ok: false as const, error: { errorCode: "LARK_TICKET_FIELD_UPDATE_FAILED", errorMessage: "Ticket 字段更新失败，请稍后重试。" } } };
      }
    },

    async createTicketMeegleWorkitem(input: { cookieHeader: string | undefined; recordId: string; body: unknown }) {
      const auth = await resolveTicketWriteSession(input.cookieHeader);
      if (!auth.ok) return auth.response;
      const session = auth.session;
      if (!modulesFor(session).meegle) return { statusCode: 403, body: { ok: false as const, error: { errorCode: "WORKSPACE_ACCESS_DENIED", errorMessage: "无权执行该操作。" } } };
      try {
        const body = ticketCreateMeegleSchema.parse(input.body);
        const result = await createLarkTicketMeegleWorkitem({
          larkBaseUrl: session.baseUrl,
          cleanAfterSync: true,
          recordId: input.recordId,
          masterUserId: session.masterUserId,
          baseId: body.baseId,
          tableId: body.tableId,
          actionRunId: body.actionRunId,
        }, deps);
        if (!result.ok) {
          return { statusCode: createMeegleErrorStatusCode(result.error.errorCode), body: { ok: false as const, error: result.error } };
        }
        return { statusCode: 200, body: { ok: true as const, data: {
          actionRunId: body.actionRunId,
          workitemId: result.workitemId,
          meegleLink: result.meegleLink,
          workitems: result.workitems,
          syncFailed: result.syncFailed,
        } } };
      } catch (error) {
        if (error instanceof ZodError) return { statusCode: 400, body: { ok: false as const, error: { errorCode: "INVALID_REQUEST", errorMessage: error.message } } };
        return { statusCode: 500, body: { ok: false as const, error: { errorCode: "LARK_TICKET_CREATE_MEEGLE_FAILED", errorMessage: "创建 Meegle 工作项失败，请稍后重试。" } } };
      }
    },

    async loadTicketFieldOptions(input: { cookieHeader: string | undefined; query: unknown }) {
      const auth = await resolveTicketWriteSession(input.cookieHeader);
      if (!auth.ok) return auth.response;
      const session = auth.session;
      try {
        const query = ticketFieldOptionsQuerySchema.parse(input.query);
        const data = await getFieldUpdateService().loadOptions({
          masterUserId: session.masterUserId,
          larkBaseUrl: session.baseUrl,
          baseId: query.baseId,
          tableId: query.tableId,
        });
        return { statusCode: 200, body: { ok: true as const, data } };
      } catch (error) {
        if (error instanceof ZodError) return { statusCode: 400, body: { ok: false as const, error: { errorCode: "INVALID_REQUEST", errorMessage: error.message } } };
        if (error instanceof LarkTicketFieldUpdateError) {
          return { statusCode: 502, body: { ok: false as const, error: { errorCode: error.code, errorMessage: error.message } } };
        }
        return { statusCode: 500, body: { ok: false as const, error: { errorCode: "LARK_TICKET_FIELD_OPTIONS_FAILED", errorMessage: "Ticket 字段选项暂时无法读取。" } } };
      }
    },
  };
}

function fieldUpdateErrorStatusCode(errorCode: string): number {
  if (errorCode === "LARK_TICKET_SOURCE_NOT_FOUND" || errorCode === "LARK_TICKET_SOURCE_RESOURCE_NOT_FOUND") return 404;
  if (errorCode === "LARK_TICKET_SOURCE_FORBIDDEN") return 403;
  if (errorCode === "LARK_TICKET_DELETED") return 409;
  if (errorCode === "LARK_TICKET_FIELD_NOT_FOUND") return 404;
  if (errorCode === "LARK_TICKET_USER_ID_REQUIRED") return 400;
  if (errorCode === "LARK_AUTH_REQUIRED") return 401;
  return 502;
}

function ticketDiagnostics(input: unknown, stage: string) {
  const parsed = z.object({ actionRunId: z.string().trim().min(1).max(128) }).safeParse(input);
  return { layer: "server", module: "lark-ticket", stage, ...(parsed.success ? { actionRunId: parsed.data.actionRunId } : {}) };
}

function createMeegleErrorStatusCode(errorCode: string): number {
  if (errorCode === "LARK_TICKET_CREATE_RUNNING") return 409;
  if (errorCode === "MEEGLE_LINK_ALREADY_EXISTS") return 409;
  if (errorCode === "INVALID_REQUEST" || errorCode === "UNKNOWN_ISSUE_TYPE") return 400;
  return 502;
}

function evalDatasetErrorResponse(error: unknown, body?: unknown) {
  const actionRunId = z.object({ actionRunId: z.string().trim().min(1).max(128) }).safeParse(body);
  const diagnostics = { layer: "server", module: "lark-ticket-eval-dataset", stage: "server.eval-dataset.save",
    ...(actionRunId.success ? { actionRunId: actionRunId.data.actionRunId } : {}) };
  if (error instanceof ZodError) return { statusCode: 400, body: { ok: false as const, error: { ...diagnostics, errorCode: "INVALID_REQUEST", errorMessage: error.message } } };
  if (error instanceof LarkTicketEvalDatasetError) {
    const statusCode = error.code === "BADCASE_REASON_REQUIRED" ? 400
      : error.code === "EVAL_SAMPLE_NOT_FOUND" || error.code === "LARK_TICKET_NOT_FOUND" || error.code === "THREAD_SNAPSHOT_NOT_FOUND" ? 404 : 409;
    return { statusCode, body: { ok: false as const, error: { layer: "server", module: "lark-ticket-eval-dataset", stage: "server.eval-dataset.validate", errorCode: error.code, errorMessage: error.message, actionRunId: error.actionRunId } } };
  }
  return { statusCode: 500, body: { ok: false as const, error: { ...diagnostics, errorCode: "LARK_TICKET_EVAL_SAMPLE_FAILED", errorMessage: "Eval 样本暂时无法保存。" } } };
}

export function registerWebLarkTicketRoutes(app: Express) {
  registerTicketFieldSubmissionRoutes(app);
  const controller = createWebLarkTicketController();
  app.post("/api/web/lark-tickets/:recordId/mark-deleted", async (req, res) => {
    const result = await controller.markDeleted({ cookieHeader: req.headers.cookie, recordId: req.params.recordId, body: req.body });
    res.status(result.statusCode).json(result.body);
  });
  app.get("/api/web/lark-tickets/field-options", async (req, res) => {
    const result = await controller.loadTicketFieldOptions({ cookieHeader: req.headers.cookie, query: req.query });
    res.status(result.statusCode).json(result.body);
  });
  app.post("/api/web/lark-tickets/:recordId/fields", async (req, res) => {
    const result = await controller.updateTicketField({ cookieHeader: req.headers.cookie, recordId: req.params.recordId, body: req.body });
    res.status(result.statusCode).json(result.body);
  });
  app.post("/api/web/lark-tickets/:recordId/create-meegle-workitem", async (req, res) => {
    const result = await controller.createTicketMeegleWorkitem({ cookieHeader: req.headers.cookie, recordId: req.params.recordId, body: req.body });
    res.status(result.statusCode).json(result.body);
  });
  app.get("/api/web/lark-tickets/:recordId/shared-url", async (req, res) => {
    const result = await controller.loadSharedUrl({ cookieHeader: req.headers.cookie, recordId: req.params.recordId, query: req.query });
    res.status(result.statusCode).json(result.body);
  });
  app.put("/api/web/lark-tickets/:recordId/support-analysis", async (req, res) => {
    const result = await controller.updateSupportAnalysis({ cookieHeader: req.headers.cookie, recordId: req.params.recordId, body: req.body });
    res.status(result.statusCode).json(result.body);
  });
  app.get("/api/web/lark-ticket-eval-samples", async (req, res) => {
    const result = await controller.listEvalSamples({ cookieHeader: req.headers.cookie, query: req.query });
    res.status(result.statusCode).json(result.body);
  });
  app.post("/api/web/lark-tickets/:recordId/image", async (req, res) => {
    if (!req.is("application/json")) { res.sendStatus(415); return; }
    const result = await controller.loadTicketImage({ cookieHeader: req.headers.cookie, recordId: req.params.recordId, body: req.body });
    res.set("Cache-Control", "private, no-store").status(result.statusCode).json(result.body);
  });
  app.get("/api/web/lark-tickets/:recordId/prepared-messages", async (req, res) => {
    const result = await controller.loadPreparedMessages({ cookieHeader: req.headers.cookie, recordId: req.params.recordId, query: req.query });
    res.status(result.statusCode).json(result.body);
  });
  app.post("/api/web/lark-tickets/:recordId/eval-sample", async (req, res) => {
    const result = await controller.createEvalSample({ cookieHeader: req.headers.cookie, recordId: req.params.recordId, body: req.body });
    res.status(result.statusCode).json(result.body);
  });
  app.post("/api/web/lark-tickets/:recordId/shadow-eval-sample", async (req, res) => {
    const result = await controller.createShadowEvalSample({ cookieHeader: req.headers.cookie, recordId: req.params.recordId, body: req.body });
    res.status(result.statusCode).json(result.body);
  });
  app.get("/api/web/lark-tickets/:recordId/shadow-eval-sample", async (req, res) => {
    const result = await controller.loadShadowEvalSample({ cookieHeader: req.headers.cookie, recordId: req.params.recordId, query: req.query });
    res.status(result.statusCode).json(result.body);
  });
  app.put("/api/web/lark-ticket-eval-samples/:sampleId", async (req, res) => {
    const result = await controller.updateEvalSample({ cookieHeader: req.headers.cookie, sampleId: req.params.sampleId, body: req.body });
    res.status(result.statusCode).json(result.body);
  });
}
