import type { Express } from "express";
import { z, ZodError } from "zod";
import { PostgresBugCardStore, type BugCardDetail } from "../../adapters/postgres/bug-card-store.js";
import { readTicketTables } from "../../config/platform-sync-config.js";
import { createDevDescriptionSync, type DevDescriptionSyncResult } from "../../application/services/bug-card-meegle.service.js";
import {
  assertNoSensitiveContent,
  BugCardError,
  bugCardListQuerySchema,
  bugCardMeegleQuerySchema,
  bugCardTicketQuerySchema,
  createBugCardReviewSchema,
  hashBugCardContent,
  isBugIssueType,
  parseBugCardContent,
  saveBugCardSchema,
} from "../../domain/bug-card.js";
import { resolveLarkWebSessionIdentity } from "../lark-auth/lark-auth.service.js";
import { WEB_SESSION_COOKIE_NAME } from "../lark-auth/lark-auth.controller.js";
import { modulesFor, type Modules } from "../lark-auth/web-workspace-access.js";
import { logger } from "../../logger.js";

type WebIdentity = Awaited<ReturnType<typeof resolveLarkWebSessionIdentity>>;
type BugCardStore = Pick<PostgresBugCardStore, "getByTicket" | "getSummary" | "findTicketIssueType" | "getByMeegleWorkitem" | "getRevision" | "save" | "addReview" | "list">;

type Access = "read" | "write" | "review";

/**
 * Creating follows Lark Ticket and reviewing follows Meegle (decision log C44): saving a card needs the same grant as any
 * other ticket edit; whoever sees Meegle may review. Either module may read, because the card is also written to Meegle.
 */
const allows: Record<Access, (modules: Modules) => boolean> = {
  read: (modules) => modules.ticket >= 1 || modules.meegle >= 1,
  write: (modules) => modules.ticket === 2,
  review: (modules) => modules.meegle >= 1,
};
const denied: Record<Access, string> = {
  read: "当前角色无权查看 Bug 卡片。", write: "当前角色无权修改 Bug 卡片。", review: "当前角色无权评价 Bug 卡片。",
};

interface ControllerResult {
  statusCode: number;
  body: unknown;
}

const MODULE = "bug-card";
const cardLogger = logger.child({ module: MODULE });
const revisionParamSchema = z.coerce.number().int().min(1);

function readCookie(cookieHeader: string | undefined, name: string): string | undefined {
  const prefix = `${name}=`;
  const value = cookieHeader?.split(";").map((part) => part.trim()).find((part) => part.startsWith(prefix));
  if (!value) return undefined;
  try { return decodeURIComponent(value.slice(prefix.length)); } catch { return undefined; }
}

function readActionRunId(input: unknown): { actionRunId?: string } {
  const parsed = z.object({ actionRunId: z.string().trim().min(1).max(128) }).safeParse(input);
  return parsed.success ? { actionRunId: parsed.data.actionRunId } : {};
}

function failure(statusCode: number, stage: string, errorCode: string, errorMessage: string, extra: Record<string, unknown> = {}): ControllerResult {
  return { statusCode, body: { ok: false as const, error: { layer: "server", module: MODULE, stage, errorCode, errorMessage, ...extra } } };
}

function errorResult(error: unknown, stage: string, input?: unknown): ControllerResult {
  const diagnostics = readActionRunId(input);
  if (error instanceof ZodError) return failure(400, stage, "INVALID_REQUEST", error.message, diagnostics);
  if (error instanceof BugCardError) {
    return failure(error.statusCode, stage, error.code, error.message, { ...diagnostics, ...(error.details ? { details: error.details } : {}) });
  }
  return failure(500, stage, "BUG_CARD_REQUEST_FAILED", "Bug 卡片暂时无法处理，请稍后重试。", diagnostics);
}

/** The card as read before the Meegle write, with the result of that write filled in. */
function withSyncResult(detail: BugCardDetail, sync: DevDescriptionSyncResult): BugCardDetail {
  const meegle = detail.card.meegle;
  if (!meegle?.workitemId || sync.status === "skipped") return detail;
  const { syncErrorCode: _code, syncError: _error, ...rest } = meegle;
  return { ...detail, card: { ...detail.card, meegle: sync.status === "synced"
    ? { ...rest, syncStatus: "synced", syncedRevision: sync.revision }
    : { ...rest, syncStatus: "failed", syncErrorCode: sync.errorCode, syncError: sync.error } } };
}

export function createBugCardController(deps: {
  store?: BugCardStore;
  resolveSession?: (sessionToken: string | undefined) => Promise<WebIdentity>;
  now?: () => string;
  /** The team's Ticket tables, read for every request so a removed table takes effect at once. */
  ticketTables?: () => Promise<Array<{ baseId: string; tableId: string }>>;
  /** Writes the card into the Meegle field Description2; never throws (see bug-card-meegle.service). */
  syncDevDescription?: (input: { ticket: { baseId: string; tableId: string; recordId: string }; masterUserId: string; force?: boolean; actionRunId?: string }) => Promise<DevDescriptionSyncResult>;
} = {}) {
  const syncDevDescription = deps.syncDevDescription ?? ((input) => createDevDescriptionSync().syncTicket(input));
  const getStore = () => deps.store ?? new PostgresBugCardStore();
  const resolveSession = deps.resolveSession ?? resolveLarkWebSessionIdentity;
  const now = deps.now ?? (() => new Date().toISOString());

  const authorize = async (cookieHeader: string | undefined, access: Access, stage: string, input?: unknown) => {
    const session = await resolveSession(readCookie(cookieHeader, WEB_SESSION_COOKIE_NAME));
    if (!session.ok) return { ok: false as const, response: failure(401, stage, session.errorCode, session.errorMessage, readActionRunId(input)) };
    const modules = modulesFor(session);
    if (!allows[access](modules)) return { ok: false as const, response: failure(403, stage, "WORKSPACE_ACCESS_DENIED", denied[access], readActionRunId(input)) };
    // Role names are only recorded with a review for later reading; they decide nothing.
    return { ok: true as const, modules, role: session.workspaceAccess?.roles.join(", ").slice(0, 200) || undefined, actor: { id: session.masterUserId, name: session.user.larkName || "未命名用户" } };
  };

  const readTables = async () => {
    try {
      return await (deps.ticketTables ?? readTicketTables)();
    } catch (error) {
      cardLogger.error({ message: error instanceof Error ? error.message : String(error) }, "BUG_CARD_SCOPE_UNAVAILABLE");
      throw new BugCardError("BUG_CARD_SCOPE_UNAVAILABLE", "暂时无法确认团队的工单表范围，请联系管理员检查同步配置。");
    }
  };
  const isTeamTicket = async (ticket: { baseId: string; tableId: string }) =>
    (await readTables()).some((table) => table.baseId === ticket.baseId && table.tableId === ticket.tableId);
  /** 404, not 403: a card outside the team's tables looks the same as one that does not exist. */
  const requireTeamTicket = async (ticket: { baseId: string; tableId: string }) => {
    if (!(await isTeamTicket(ticket))) throw new BugCardError("BUG_CARD_NOT_FOUND", "卡片不存在，或不在团队的工单范围内。");
  };
  /** The Ticket comes from the stored card, never from the request. */
  const requireTeamCard = async (cardId: string) => {
    const card = await getStore().getSummary(cardId);
    if (!card) throw new BugCardError("BUG_CARD_NOT_FOUND", "卡片不存在。");
    await requireTeamTicket(card.ticket);
    return card;
  };

  const withViewer = <T extends { card: { createdByUserId: string } }>(detail: T, auth: { actor: { id: string }; modules: Modules }) => {
    const isCreator = detail.card.createdByUserId === auth.actor.id;
    return { ...detail, viewer: { isCreator, canReview: !isCreator && allows.review(auth.modules) } };
  };

  /** The save or the write is already done, so a failed read must not turn it into an error; the workbench re-reads the card by itself. */
  const readAfterSync = async (ticket: { baseId: string; tableId: string; recordId: string }, before: BugCardDetail, sync: DevDescriptionSyncResult, actionRunId: string) => {
    try {
      return (await getStore().getByTicket(ticket)) ?? before;
    } catch (error) {
      cardLogger.warn({ actionRunId, recordId: ticket.recordId, message: error instanceof Error ? error.message : String(error) }, "BUG_CARD_REREAD_FAILED");
      return withSyncResult(before, sync);
    }
  };

  return {
    async loadCard(input: { cookieHeader: string | undefined; recordId: string; query: unknown }): Promise<ControllerResult> {
      const stage = "server.bug-card.load";
      const auth = await authorize(input.cookieHeader, "read", stage);
      if (!auth.ok) return auth.response;
      try {
        const query = bugCardTicketQuerySchema.parse(input.query);
        const store = getStore();
        const ticket = { ...query, recordId: input.recordId };
        await requireTeamTicket(ticket);
        const detail = await store.getByTicket(ticket);
        // The workbench decides who may create a card from the Issue type; null means Octo does not know it.
        const ticketIssueType = (await store.findTicketIssueType(ticket).catch(() => undefined)) ?? null;
        if (!detail) return { statusCode: 200, body: { ok: true as const, data: { card: null, ticketIssueType } } };
        return { statusCode: 200, body: { ok: true as const, data: { ...withViewer(detail, auth), ticketIssueType } } };
      } catch (error) {
        return errorResult(error, stage);
      }
    },

    /** Which Ticket a card belongs to, so the workbench can check its own scope before it sends a review. */
    async loadSummary(input: { cookieHeader: string | undefined; cardId: string }): Promise<ControllerResult> {
      const stage = "server.bug-card.summary";
      const auth = await authorize(input.cookieHeader, "read", stage);
      if (!auth.ok) return auth.response;
      try {
        return { statusCode: 200, body: { ok: true as const, data: { card: await requireTeamCard(input.cardId) } } };
      } catch (error) {
        return errorResult(error, stage);
      }
    },

    /** The card linked to a Meegle workitem, for the "Bug 卡片" block in the workbench's Meegle detail. */
    async loadCardByMeegle(input: { cookieHeader: string | undefined; query: unknown }): Promise<ControllerResult> {
      const stage = "server.bug-card.by-meegle";
      const auth = await authorize(input.cookieHeader, "read", stage);
      if (!auth.ok) return auth.response;
      try {
        const query = bugCardMeegleQuerySchema.parse(input.query);
        const detail = await getStore().getByMeegleWorkitem(query);
        if (!detail || !(await isTeamTicket(detail.card.ticket))) return { statusCode: 200, body: { ok: true as const, data: { card: null } } };
        return { statusCode: 200, body: { ok: true as const, data: withViewer(detail, auth) } };
      } catch (error) {
        return errorResult(error, stage);
      }
    },

    async saveCard(input: { cookieHeader: string | undefined; recordId: string; body: unknown }): Promise<ControllerResult> {
      const stage = "server.bug-card.save";
      const auth = await authorize(input.cookieHeader, "write", stage, input.body);
      if (!auth.ok) return auth.response;
      try {
        const body = saveBugCardSchema.parse(input.body);
        const content = parseBugCardContent(body.content);
        assertNoSensitiveContent(content);
        const ticket = { baseId: body.baseId, tableId: body.tableId, recordId: input.recordId };
        await requireTeamTicket(ticket);
        // A failed lookup throws, so nothing is saved for a ticket Octo cannot vouch for.
        if (!isBugIssueType(await getStore().findTicketIssueType(ticket))) {
          throw new BugCardError("BUG_CARD_NOT_APPLICABLE", "只有已同步到 Octo、且 Issue 类型为 Bug 的工单能保存 Bug 卡片。");
        }
        const result = await getStore().save({
          ticket,
          ...(body.ticketNo ? { ticketNo: body.ticketNo } : {}),
          expectedRevision: body.expectedRevision, content, contentHash: hashBugCardContent(content),
          ...(body.sourceSessionId ? { sourceSessionId: body.sourceSessionId } : {}),
          actor: auth.actor, now: now(),
        });
        // The card is saved either way; Meegle only learns about it afterwards and a failure is shown on the card.
        const meegleSync = await syncDevDescription({ ticket, masterUserId: auth.actor.id, actionRunId: body.actionRunId });
        const detail = meegleSync.status === "skipped" ? result.detail : await readAfterSync(ticket, result.detail, meegleSync, body.actionRunId);
        return { statusCode: 200, body: { ok: true as const, data: { ...detail, changed: result.changed, meegleSync, actionRunId: body.actionRunId } } };
      } catch (error) {
        return errorResult(error, stage, input.body);
      }
    },

    /** Manual retry of "未同步到 Meegle": writes the current revision again, whatever was written before. */
    async retryMeegleSync(input: { cookieHeader: string | undefined; recordId: string; body: unknown }): Promise<ControllerResult> {
      const stage = "server.bug-card.meegle-sync";
      const auth = await authorize(input.cookieHeader, "write", stage, input.body);
      if (!auth.ok) return auth.response;
      try {
        const body = bugCardTicketQuerySchema.extend({ actionRunId: z.string().trim().min(1).max(128) }).parse(input.body);
        const ticket = { baseId: body.baseId, tableId: body.tableId, recordId: input.recordId };
        await requireTeamTicket(ticket);
        const detail = await getStore().getByTicket(ticket);
        if (!detail) throw new BugCardError("BUG_CARD_NOT_FOUND", "卡片不存在。");
        const meegleSync = await syncDevDescription({ ticket, masterUserId: auth.actor.id, force: true, actionRunId: body.actionRunId });
        const fresh = await readAfterSync(ticket, detail, meegleSync, body.actionRunId);
        return { statusCode: 200, body: { ok: true as const, data: { ...withViewer(fresh, auth), meegleSync, actionRunId: body.actionRunId } } };
      } catch (error) {
        return errorResult(error, stage, input.body);
      }
    },

    async loadRevision(input: { cookieHeader: string | undefined; recordId: string; revision: string; query: unknown }): Promise<ControllerResult> {
      const stage = "server.bug-card.revision";
      const auth = await authorize(input.cookieHeader, "read", stage);
      if (!auth.ok) return auth.response;
      try {
        const query = bugCardTicketQuerySchema.parse(input.query);
        await requireTeamTicket(query);
        const result = await getStore().getRevision({ ...query, recordId: input.recordId }, revisionParamSchema.parse(input.revision));
        if (!result) throw new BugCardError("BUG_CARD_NOT_FOUND", "卡片或该版本不存在。");
        return { statusCode: 200, body: { ok: true as const, data: result } };
      } catch (error) {
        return errorResult(error, stage);
      }
    },

    async createReview(input: { cookieHeader: string | undefined; cardId: string; body: unknown }): Promise<ControllerResult> {
      const stage = "server.bug-card.review";
      const auth = await authorize(input.cookieHeader, "review", stage, input.body);
      if (!auth.ok) return auth.response;
      try {
        const review = createBugCardReviewSchema.parse(input.body);
        // A page opened earlier may still hold the ID of a card whose table the team no longer has.
        await requireTeamCard(input.cardId);
        const result = await getStore().addReview(input.cardId, review, { ...auth.actor, ...(auth.role ? { role: auth.role } : {}) }, now());
        return { statusCode: 200, body: { ok: true as const, data: { ...result, actionRunId: review.actionRunId } } };
      } catch (error) {
        return errorResult(error, stage, input.body);
      }
    },

    async listCards(input: { cookieHeader: string | undefined; query: unknown }): Promise<ControllerResult> {
      const stage = "server.bug-card.list";
      const auth = await authorize(input.cookieHeader, "read", stage);
      if (!auth.ok) return auth.response;
      try {
        const query = bugCardListQuerySchema.parse(input.query);
        // The requested scope can only narrow the team's tables.
        const scope = (await readTables()).map((table) => `${table.baseId}/${table.tableId}`).filter((table) => !query.scope || query.scope.includes(table));
        const data = scope.length ? await getStore().list({ ...query, scope })
          : { items: [], total: 0, counts: { pending: 0, reviewed: 0, accurate: 0, partial: 0, wrong: 0 } };
        return { statusCode: 200, body: { ok: true as const, data } };
      } catch (error) {
        return errorResult(error, stage);
      }
    },

  };
}

export function registerWebBugCardRoutes(app: Express) {
  const controller = createBugCardController();
  const send = (res: Parameters<Parameters<Express["get"]>[1]>[1], result: ControllerResult) => {
    res.status(result.statusCode).json(result.body);
  };
  app.get("/api/web/lark-tickets/:recordId/bug-card", async (req, res) => {
    send(res, await controller.loadCard({ cookieHeader: req.headers.cookie, recordId: req.params.recordId, query: req.query }));
  });
  app.put("/api/web/lark-tickets/:recordId/bug-card", async (req, res) => {
    send(res, await controller.saveCard({ cookieHeader: req.headers.cookie, recordId: req.params.recordId, body: req.body }));
  });
  app.post("/api/web/lark-tickets/:recordId/bug-card/meegle-sync", async (req, res) => {
    send(res, await controller.retryMeegleSync({ cookieHeader: req.headers.cookie, recordId: req.params.recordId, body: req.body }));
  });
  app.get("/api/web/lark-tickets/:recordId/bug-card/revisions/:revision", async (req, res) => {
    send(res, await controller.loadRevision({ cookieHeader: req.headers.cookie, recordId: req.params.recordId, revision: req.params.revision, query: req.query }));
  });
  app.get("/api/web/bug-cards/by-meegle", async (req, res) => {
    send(res, await controller.loadCardByMeegle({ cookieHeader: req.headers.cookie, query: req.query }));
  });
  app.get("/api/web/bug-cards/:cardId", async (req, res) => {
    send(res, await controller.loadSummary({ cookieHeader: req.headers.cookie, cardId: req.params.cardId }));
  });
  app.post("/api/web/bug-cards/:cardId/reviews", async (req, res) => {
    send(res, await controller.createReview({ cookieHeader: req.headers.cookie, cardId: req.params.cardId, body: req.body }));
  });
  app.get("/api/web/bug-cards", async (req, res) => {
    send(res, await controller.listCards({ cookieHeader: req.headers.cookie, query: req.query }));
  });
}
