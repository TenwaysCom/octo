import { randomUUID } from "node:crypto";
import { ZodError } from "zod";
import { PlatformDataService, type PlatformDataKind } from "../../application/services/platform-data.service.js";
import { DocumentAccessError } from "../../application/services/meegle-document-links.js";
import {
  MeeglePullRequestLinkError,
  MeeglePullRequestLinkService,
} from "../../application/services/meegle-pull-request-link.service.js";
import { createActionErrorEnvelopeFromError, getActionRunId } from "../../application/action-error-envelope.js";
import { logger } from "../../logger.js";
import { resolveLarkWebSessionIdentity } from "../lark-auth/lark-auth.service.js";
import { WEB_SESSION_COOKIE_NAME } from "../lark-auth/lark-auth.controller.js";
import { modulesFor, searchModules } from "../lark-auth/web-workspace-access.js";
import {
  githubPullRequestPreviewQuerySchema,
  githubPullRequestPreviewResponseSchema,
  linkMeeglePullRequestBodySchema,
  linkMeeglePullRequestResponseSchema,
  meeglePullRequestCandidatesQuerySchema,
  meeglePullRequestCandidatesResponseSchema,
  meegleSprintHistoryResponseSchema,
  meegleDocumentQuerySchema,
  meegleDocumentResponseSchema,
  meegleWorkitemPreviewQuerySchema,
  meegleWorkitemPreviewResponseSchema,
  parsePlatformDataListResponse,
  platformDataListQuerySchema,
} from "./platform-data.dto.js";

type WebSessionResult = Awaited<ReturnType<typeof resolveLarkWebSessionIdentity>>;
const controllerLogger = logger.child({ module: "meegle-pull-request-link" });

function omitUndefined<T extends Record<string, unknown>>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, field]) => field !== undefined)) as T;
}

function readCookie(cookieHeader: string | undefined, name: string): string | undefined {
  const prefix = `${name}=`;
  const value = cookieHeader?.split(";").map((part) => part.trim()).find((part) => part.startsWith(prefix));
  if (!value) {
    return undefined;
  }

  try {
    return decodeURIComponent(value.slice(prefix.length));
  } catch {
    return undefined;
  }
}

export function createWebPlatformDataController(deps: {
  service?: Pick<PlatformDataService, "list">;
  ensureSession?: (sessionToken: string | undefined) => Promise<WebSessionResult>;
} = {}) {
  const service = deps.service ?? new PlatformDataService();
  const ensureSession = deps.ensureSession ?? resolveLarkWebSessionIdentity;

  return async function listWebPlatformDataController(input: {
    kind: PlatformDataKind;
    cookieHeader: string | undefined;
    query: unknown;
  }) {
    const session = await ensureSession(readCookie(input.cookieHeader, WEB_SESSION_COOKIE_NAME));
    if (!session.ok) {
      return {
        statusCode: 401,
        body: { ok: false as const, error: { errorCode: session.errorCode, errorMessage: session.errorMessage } },
      };
    }
    if (!modulesFor(session)[searchModules[input.kind]]) {
      return {
        statusCode: 403,
        body: { ok: false as const, error: { errorCode: "WORKSPACE_ACCESS_DENIED", errorMessage: "当前角色无权查看平台列表。" } },
      };
    }

    let query;
    try {
      query = platformDataListQuerySchema.parse(input.query);
    } catch (error) {
      if (error instanceof ZodError) {
        return {
          statusCode: 400,
          body: { ok: false as const, error: { errorCode: "INVALID_REQUEST", errorMessage: error.message } },
        };
      }
      throw error;
    }

    const hasMeegleWorkitemFilters = query.sprint || query.project || query.workitemType || query.relatedPerson || query.subscribed || query.withoutSprint;
    if (input.kind !== "meegle-workitems" && hasMeegleWorkitemFilters) {
      return {
        statusCode: 400,
        body: { ok: false as const, error: { errorCode: "INVALID_REQUEST", errorMessage: "Meegle 工作项筛选仅适用于 Meegle 工作项列表。" } },
      };
    }

    const hasLarkTicketFilters = query.q || query.createdAfter || query.createdBefore || query.issueType || query.responsible || query.requester || query.quickFilter || query.hasAiOutput;
    if (input.kind !== "lark-tickets" && hasLarkTicketFilters) {
      return {
        statusCode: 400,
        body: { ok: false as const, error: { errorCode: "INVALID_REQUEST", errorMessage: "Lark Ticket 筛选仅适用于 Lark Ticket 列表。" } },
      };
    }
    const hasGitHubPullRequestFilters = query.repo || query.label || query.reviewer;
    if (input.kind !== "github-pull-requests" && hasGitHubPullRequestFilters) {
      return {
        statusCode: 400,
        body: { ok: false as const, error: { errorCode: "INVALID_REQUEST", errorMessage: "GitHub PR 筛选仅适用于 GitHub PR 列表。" } },
      };
    }
    if (input.kind === "github-pull-requests" && query.priority) {
      return {
        statusCode: 400,
        body: { ok: false as const, error: { errorCode: "INVALID_REQUEST", errorMessage: "优先级筛选不适用于 GitHub PR 列表。" } },
      };
    }
    if (input.kind === "meegle-workitems" && query.subscribed && !session.meegleUserKey) {
      return {
        statusCode: 409,
        body: { ok: false as const, error: { errorCode: "MEEGLE_BINDING_REQUIRED", errorMessage: "请先绑定 Meegle 账号。" } },
      };
    }

    try {
      const filters = input.kind === "lark-tickets"
        ? { larkTickets: omitUndefined({
          query: query.q,
          createdAfter: query.createdAfter,
          createdBefore: query.createdBefore,
          sourceUpdatedAtAfter: query.sourceUpdatedAtAfter,
          sourceUpdatedAtBefore: query.sourceUpdatedAtBefore,
          issueTypes: query.issueType,
          statuses: query.status,
          priorities: query.priority,
          responsibles: query.responsible,
          requesters: query.requester,
          quickFilter: query.quickFilter,
          evalReviewerId: query.quickFilter === "my-evals" ? session.masterUserId : undefined,
          hasAiOutput: query.hasAiOutput || undefined,
          offset: query.offset || undefined,
        }) }
        : input.kind === "meegle-workitems" ? { meegleWorkitems: omitUndefined({
          sprints: query.sprint,
          statuses: query.status,
          projects: query.project,
          priorities: query.priority,
          workitemTypes: query.workitemType,
          relatedPersonMemberKeys: query.relatedPerson,
          subscribedMemberKey: query.subscribed ? session.meegleUserKey : undefined,
          withoutSprint: query.withoutSprint || undefined,
          sourceUpdatedAtAfter: query.sourceUpdatedAtAfter,
          sourceUpdatedAtBefore: query.sourceUpdatedAtBefore,
          offset: query.offset || undefined,
        }) } : { githubPullRequests: omitUndefined({
          statuses: query.status,
          repositories: query.repo,
          labels: query.label,
          reviewers: query.reviewer,
          sourceUpdatedAtAfter: query.sourceUpdatedAtAfter,
          sourceUpdatedAtBefore: query.sourceUpdatedAtBefore,
          offset: query.offset || undefined,
        }) };
      const result = await service.list(input.kind, query.limit, filters);
      const hasMore = result.items.length > 0 && query.offset + result.items.length < result.total;
      const data = parsePlatformDataListResponse(input.kind, {
        ...result,
        pager: {
          offset: query.offset,
          limit: query.limit,
          total: result.total,
          hasMore,
          ...(hasMore ? { nextOffset: query.offset + result.items.length } : {}),
        },
      });
      const modules = modulesFor(session);
      for (const item of data.items) {
        if (!item || typeof item !== "object") continue;
        if (!modules.meegle && "meegleLink" in item) delete item.meegleLink;
        if (!modules.meegle && "meegleIds" in item) item.meegleIds = [];
        if (!modules.github && "githubPullRequests" in item) item.githubPullRequests = [];
      }
      return { statusCode: 200, body: { ok: true as const, data } };
    } catch {
      return {
        statusCode: 500,
        body: { ok: false as const, error: { errorCode: "PLATFORM_DATA_READ_FAILED", errorMessage: "无法读取同步数据。" } },
      };
    }
  };
}

export function createWebMeegleSprintHistoryController(deps: {
  service?: Pick<PlatformDataService, "listMeegleSprintHistory">;
  ensureSession?: (sessionToken: string | undefined) => Promise<WebSessionResult>;
} = {}) {
  const service = deps.service ?? new PlatformDataService();
  const ensureSession = deps.ensureSession ?? resolveLarkWebSessionIdentity;

  return async function listWebMeegleSprintHistoryController(input: { cookieHeader: string | undefined }) {
    const session = await ensureSession(readCookie(input.cookieHeader, WEB_SESSION_COOKIE_NAME));
    if (!session.ok) {
      return {
        statusCode: 401,
        body: { ok: false as const, error: { errorCode: session.errorCode, errorMessage: session.errorMessage } },
      };
    }
    if (!modulesFor(session).meegle) {
      return {
        statusCode: 403,
        body: { ok: false as const, error: { errorCode: "WORKSPACE_ACCESS_DENIED", errorMessage: "当前角色无权查看平台列表。" } },
      };
    }

    try {
      const data = meegleSprintHistoryResponseSchema.parse(await service.listMeegleSprintHistory());
      if (!modulesFor(session).github) for (const item of data.sprintWorkitems) item.githubPullRequests = [];
      return { statusCode: 200, body: { ok: true as const, data } };
    } catch {
      return {
        statusCode: 500,
        body: { ok: false as const, error: { errorCode: "MEEGLE_SPRINT_HISTORY_READ_FAILED", errorMessage: "无法读取 Sprint 历史。" } },
      };
    }
  };
}

export function createWebMeegleDocumentLinksController(deps: {
  service: Pick<PlatformDataService, "getMeegleDocumentLinks">;
  ensureSession?: (sessionToken: string | undefined) => Promise<WebSessionResult>;
}) {
  const ensureSession = deps.ensureSession ?? resolveLarkWebSessionIdentity;
  return async (input: { cookieHeader: string | undefined; query: unknown }) => {
    const actionRunId = randomUUID();
    const failure = (statusCode: number, stage: string, errorCode: string, errorMessage: string) => ({
      statusCode, body: { ok: false as const, error: {
        layer: "server", module: "meegle-document-links", stage, errorCode, errorMessage, actionRunId,
      } },
    });
    const session = await ensureSession(readCookie(input.cookieHeader, WEB_SESSION_COOKIE_NAME));
    if (!session.ok) return failure(401, "server.auth", session.errorCode, session.errorMessage);
    if (!modulesFor(session).meegle) return failure(403, "server.auth", "WORKSPACE_ACCESS_DENIED", "无权查看工作项。");
    const query = meegleDocumentQuerySchema.safeParse(input.query);
    if (!query.success) return failure(400, "server.validation", "INVALID_REQUEST", "无效的工作项参数。");
    try {
      const result = await deps.service.getMeegleDocumentLinks(query.data, session.masterUserId, actionRunId);
      if (!result) return failure(404, "server.lookup", "MEEGLE_WORKITEM_NOT_FOUND", "工作项不可用。");
      const data = meegleDocumentResponseSchema.parse(result);
      return { statusCode: 200, body: { ok: true as const, actionRunId, data } };
    } catch (error) {
      if (error instanceof DocumentAccessError) return failure(403, "server.auth", error.code, "无法确认 Meegle 读取授权。");
      return failure(502, "server.workflow", "MEEGLE_DOCUMENT_LINKS_FAILED", "无法读取关联文档。");
    }
  };
}

export function createWebMeegleWorkitemPreviewController(deps: {
  service?: Pick<PlatformDataService, "getMeegleWorkitemPreview">;
  ensureSession?: (sessionToken: string | undefined) => Promise<WebSessionResult>;
} = {}) {
  const service = deps.service ?? new PlatformDataService();
  const ensureSession = deps.ensureSession ?? resolveLarkWebSessionIdentity;

  return async function getWebMeegleWorkitemPreview(input: { cookieHeader: string | undefined; query: unknown }) {
    const actionRunId = randomUUID();
    const failure = (statusCode: number, stage: string, errorCode: string, errorMessage: string) => ({
      statusCode, body: { ok: false as const, error: {
        layer: "server", module: "meegle-workitem-preview", stage, errorCode, errorMessage, actionRunId,
      } },
    });
    const session = await ensureSession(readCookie(input.cookieHeader, WEB_SESSION_COOKIE_NAME));
    if (!session.ok) return failure(401, "server.auth", session.errorCode, session.errorMessage);
    if (!modulesFor(session).meegle) {
      return failure(403, "server.auth", "WORKSPACE_ACCESS_DENIED", "当前角色无权查看平台列表。");
    }
    const query = meegleWorkitemPreviewQuerySchema.safeParse(input.query);
    if (!query.success) return failure(400, "server.validation", "INVALID_REQUEST", "无效的 Meegle 工作项参数。");
    try {
      if (query.data.tickets && !modulesFor(session).ticket) return failure(403, "server.auth", "WORKSPACE_ACCESS_DENIED", "无权引用工单。");
      const preview = await service.getMeegleWorkitemPreview(query.data, session.masterUserId, actionRunId);
      if (!preview) return failure(404, "server.lookup", "MEEGLE_WORKITEM_NOT_FOUND", "未找到 Meegle 工作项。");
      const data = meegleWorkitemPreviewResponseSchema.parse(preview);
      if (!modulesFor(session).github) data.githubPullRequests = [];
      if (!modulesFor(session).ticket) delete data.detail.tickets;
      return { statusCode: 200, body: { ok: true as const, actionRunId, data } };
    } catch {
      return failure(500, "server.workflow", "MEEGLE_WORKITEM_PREVIEW_FAILED", "无法读取 Meegle 工作项。");
    }
  };
}

export function createWebGitHubPullRequestPreviewController(deps: {
  service?: Pick<PlatformDataService, "getGitHubPullRequestPreview">;
  ensureSession?: (sessionToken: string | undefined) => Promise<WebSessionResult>;
} = {}) {
  const service = deps.service ?? new PlatformDataService();
  const ensureSession = deps.ensureSession ?? resolveLarkWebSessionIdentity;

  return async function getWebGitHubPullRequestPreviewController(input: {
    cookieHeader: string | undefined;
    query: unknown;
  }) {
    const session = await ensureSession(readCookie(input.cookieHeader, WEB_SESSION_COOKIE_NAME));
    if (!session.ok) {
      return {
        statusCode: 401,
        body: { ok: false as const, error: { errorCode: session.errorCode, errorMessage: session.errorMessage } },
      };
    }
    if (!modulesFor(session).github) {
      return {
        statusCode: 403,
        body: { ok: false as const, error: { errorCode: "WORKSPACE_ACCESS_DENIED", errorMessage: "当前角色无权查看平台列表。" } },
      };
    }

    const query = githubPullRequestPreviewQuerySchema.safeParse(input.query);
    if (!query.success) {
      return {
        statusCode: 400,
        body: { ok: false as const, error: { errorCode: "INVALID_REQUEST", errorMessage: query.error.message } },
      };
    }

    try {
      const preview = await service.getGitHubPullRequestPreview(query.data);
      if (!preview) {
        return {
          statusCode: 404,
          body: { ok: false as const, error: { errorCode: "GITHUB_PULL_REQUEST_NOT_FOUND", errorMessage: "未找到 GitHub PR 同步快照。" } },
        };
      }
      return {
        statusCode: 200,
        body: { ok: true as const, data: githubPullRequestPreviewResponseSchema.parse(modulesFor(session).meegle ? preview : { ...preview, meegleIds: [], meegleWorkitems: [] }) },
      };
    } catch {
      return {
        statusCode: 500,
        body: { ok: false as const, error: { errorCode: "GITHUB_PULL_REQUEST_PREVIEW_FAILED", errorMessage: "无法读取 GitHub PR 预览。" } },
      };
    }
  };
}

export function createWebMeeglePullRequestLinkController(deps: {
  service?: Pick<MeeglePullRequestLinkService, "listCandidates" | "link">;
  ensureSession?: (sessionToken: string | undefined) => Promise<WebSessionResult>;
} = {}) {
  const service = deps.service ?? new MeeglePullRequestLinkService();
  const ensureSession = deps.ensureSession ?? resolveLarkWebSessionIdentity;

  async function authorize(cookieHeader: string | undefined, write = false) {
    const session = await ensureSession(readCookie(cookieHeader, WEB_SESSION_COOKIE_NAME));
    if (!session.ok) {
      return {
        statusCode: 401,
        body: { ok: false as const, error: { errorCode: session.errorCode, errorMessage: session.errorMessage } },
      };
    }
    if (!modulesFor(session).github || !modulesFor(session).meegle || (write && modulesFor(session).github !== 2)) {
      return {
        statusCode: 403,
        body: { ok: false as const, error: { errorCode: "WORKSPACE_ACCESS_DENIED", errorMessage: "当前角色无权操作平台列表。" } },
      };
    }
    return undefined;
  }

  return {
    async listCandidates(input: { cookieHeader: string | undefined; query: unknown }) {
      const unauthorized = await authorize(input.cookieHeader);
      if (unauthorized) return unauthorized;
      const query = meeglePullRequestCandidatesQuerySchema.safeParse(input.query);
      if (!query.success) {
        return {
          statusCode: 400,
          body: { ok: false as const, error: { errorCode: "INVALID_REQUEST", errorMessage: query.error.message } },
        };
      }
      try {
        const data = meeglePullRequestCandidatesResponseSchema.parse(await service.listCandidates(query.data));
        return { statusCode: 200, body: { ok: true as const, data } };
      } catch (error) {
        if (error instanceof MeeglePullRequestLinkError) {
          return {
            statusCode: error.statusCode,
            body: { ok: false as const, error: { errorCode: error.code, errorMessage: error.message } },
          };
        }
        return {
          statusCode: 500,
          body: { ok: false as const, error: { errorCode: "MEEGLE_PULL_REQUEST_CANDIDATES_FAILED", errorMessage: "无法读取候选 GitHub PR。" } },
        };
      }
    },

    async link(input: { cookieHeader: string | undefined; body: unknown }) {
      const unauthorized = await authorize(input.cookieHeader, true);
      if (unauthorized) return unauthorized;
      const request = linkMeeglePullRequestBodySchema.safeParse(input.body);
      if (!request.success) {
        return {
          statusCode: 400,
          body: {
            ok: false as const,
            error: createActionErrorEnvelopeFromError(request.error, {
              module: "meegle-pull-request-link",
              stage: "server.action.received",
              errorCode: "INVALID_REQUEST",
              actionRunId: getActionRunId(input.body),
            }),
          },
        };
      }
      try {
        const data = linkMeeglePullRequestResponseSchema.parse(await service.link(request.data));
        return { statusCode: 200, body: { ok: true as const, data } };
      } catch (error) {
        const typed = error instanceof MeeglePullRequestLinkError ? error : undefined;
        const statusCode = typed?.statusCode ?? 500;
        const errorEnvelope = createActionErrorEnvelopeFromError(error, {
          layer: typed?.layer,
          module: "meegle-pull-request-link",
          stage: typed?.stage ?? "server.workflow.failed",
          errorCode: typed?.code ?? "MEEGLE_PULL_REQUEST_LINK_FAILED",
          errorMessage: typed?.message ?? "无法关联 GitHub PR。",
          actionRunId: request.data.actionRunId,
        });
        controllerLogger.warn({ ...errorEnvelope, operation: "meegle_workitem.link_pull_request" }, "MEEGLE_PULL_REQUEST_LINK_FAILED");
        return { statusCode, body: { ok: false as const, error: errorEnvelope } };
      }
    },
  };
}
