import { describe, expect, it, vi } from "vitest";
import { createBugCardController, registerWebBugCardRoutes } from "./bug-card.controller.js";
import { BugCardError } from "../../domain/bug-card.js";
import { sampleBugCard } from "../../domain/bug-card-fixtures.js";
import type { Modules } from "../lark-auth/web-workspace-access.js";
import { testAccess } from "../lark-auth/workspace-fixtures.test-support.js";

const pmSession = { ok: true, workspaceAccess: testAccess({ ticket: 2 }), masterUserId: "support-1", baseUrl: "https://open.larksuite.com", user: { larkName: "小王" } };
const devSession = { ...pmSession, workspaceAccess: testAccess({ ticket: 1, meegle: 1 }), masterUserId: "dev-1", user: { larkName: "小李" } };
const cookieHeader = "octo_web_session=s";
const content = sampleBugCard;
const saveBody = { baseId: "app_1", tableId: "tbl_1", ticketNo: "2602", expectedRevision: 0, content, actionRunId: "run-1" };
const detail = { card: { id: "card-1", ticket: { baseId: "app_1", tableId: "tbl_1", recordId: "rec_1" }, status: "open", createdByUserId: "support-1", currentRevision: 1 }, current: {}, revisions: [], reviews: [] };

function setup(session: unknown = pmSession, store: Record<string, unknown> = {}, syncResult: unknown = { status: "synced", revision: 1 },
  ticketTables: () => Promise<Array<{ baseId: string; tableId: string }>> = async () => [{ baseId: "app_1", tableId: "tbl_1" }]) {
  const syncDevDescription = vi.fn().mockResolvedValue(syncResult);
  const fullStore = {
    getByTicket: vi.fn().mockResolvedValue(detail), getRevision: vi.fn(), save: vi.fn().mockResolvedValue({ detail, changed: true }),
    addReview: vi.fn(), getByMeegleWorkitem: vi.fn().mockResolvedValue(detail), findTicketIssueType: vi.fn().mockResolvedValue("Bug"), list: vi.fn(), getSummary: vi.fn().mockResolvedValue(detail.card), ...store,
  };
  const controller = createBugCardController({ store: fullStore as never, resolveSession: vi.fn().mockResolvedValue(session),
    ticketTables, syncDevDescription: syncDevDescription as never, now: () => "2026-12-16T00:00:00.000Z" });
  return { controller, store: fullStore, syncDevDescription };
}

describe("bug card controller", () => {
  it("registers the Web routes, with no statistics or export route", () => {
    const app = { get: vi.fn(), put: vi.fn(), post: vi.fn() };
    registerWebBugCardRoutes(app as never);
    expect(app.get.mock.calls.map((call) => call[0])).toEqual([
      "/api/web/lark-tickets/:recordId/bug-card", "/api/web/lark-tickets/:recordId/bug-card/revisions/:revision",
      "/api/web/bug-cards/by-meegle", "/api/web/bug-cards/:cardId", "/api/web/bug-cards"]);
    expect(app.put).toHaveBeenCalledWith("/api/web/lark-tickets/:recordId/bug-card", expect.any(Function));
    expect(app.post).toHaveBeenCalledWith("/api/web/lark-tickets/:recordId/bug-card/meegle-sync", expect.any(Function));
    expect(app.post).toHaveBeenCalledWith("/api/web/bug-cards/:cardId/reviews", expect.any(Function));
    expect(app.post.mock.calls.map((call) => call[0])).not.toContain("/api/web/bug-cards/:cardId/support-opinions");
  });

  it("saves with the server-resolved actor and a content hash", async () => {
    const { controller, store } = setup();
    const result = await controller.saveCard({ cookieHeader, recordId: "rec_1", body: saveBody });
    expect(result).toMatchObject({ statusCode: 200, body: { ok: true, data: { changed: true, actionRunId: "run-1" } } });
    expect(store.save).toHaveBeenCalledWith(expect.objectContaining({
      ticket: { baseId: "app_1", tableId: "tbl_1", recordId: "rec_1" }, ticketNo: "2602", expectedRevision: 0,
      actor: { id: "support-1", name: "小王" }, contentHash: expect.stringMatching(/^[a-f0-9]{64}$/), now: "2026-12-16T00:00:00.000Z" }));
  });

  it("writes the saved card to Meegle afterwards and reports the result, as the saving user", async () => {
    const { controller, syncDevDescription } = setup();
    const result = await controller.saveCard({ cookieHeader, recordId: "rec_1", body: saveBody });
    expect(syncDevDescription).toHaveBeenCalledWith({ ticket: { baseId: "app_1", tableId: "tbl_1", recordId: "rec_1" }, masterUserId: "support-1", actionRunId: "run-1" });
    expect(result).toMatchObject({ statusCode: 200, body: { data: { meegleSync: { status: "synced", revision: 1 } } } });
  });

  it("still saves when Meegle cannot be written, and says so", async () => {
    const { controller, store } = setup(pmSession, {}, { status: "failed", error: "MEEGLE 500" });
    const result = await controller.saveCard({ cookieHeader, recordId: "rec_1", body: saveBody });
    expect(store.save).toHaveBeenCalled();
    expect(result).toMatchObject({ statusCode: 200, body: { ok: true, data: { meegleSync: { status: "failed", error: "MEEGLE 500" } } } });
  });

  it("reports a saved card as saved even when it cannot be read again afterwards", async () => {
    const { controller } = setup(pmSession, { getByTicket: vi.fn().mockRejectedValue(new Error("db down")) },
      { status: "failed", errorCode: "BUG_CARD_LOOKUP_FAILED", error: "暂时读不到这张卡片" });
    expect(await controller.saveCard({ cookieHeader, recordId: "rec_1", body: saveBody }))
      .toMatchObject({ statusCode: 200, body: { ok: true, data: { card: { id: "card-1" }, meegleSync: { errorCode: "BUG_CARD_LOOKUP_FAILED" } } } });
  });

  it.each(["Bug", "Production Bug", " production bug "])("saves a card for a ticket whose Issue type is %j", async (type) => {
    const { controller, store } = setup(pmSession, { findTicketIssueType: vi.fn().mockResolvedValue(type) });
    expect((await controller.saveCard({ cookieHeader, recordId: "rec_1", body: saveBody })).statusCode).toBe(200);
    expect(store.findTicketIssueType).toHaveBeenCalledWith({ baseId: "app_1", tableId: "tbl_1", recordId: "rec_1" });
  });

  it.each([["is not synced or has no type", undefined], ["is a User Story", "User Story"], ["only mentions Bug", "Bug fix request"]])(
    "refuses to save a card when the ticket %s", async (_label, type) => {
      const { controller, store, syncDevDescription } = setup(pmSession, { findTicketIssueType: vi.fn().mockResolvedValue(type) });
      expect(await controller.saveCard({ cookieHeader, recordId: "rec_1", body: saveBody }))
        .toMatchObject({ statusCode: 409, body: { ok: false, error: { errorCode: "BUG_CARD_NOT_APPLICABLE", actionRunId: "run-1" } } });
      expect(store.save).not.toHaveBeenCalled();
      expect(syncDevDescription).not.toHaveBeenCalled();
    });

  it("refuses to save when the ticket's type cannot be read", async () => {
    const { controller, store } = setup(pmSession, { findTicketIssueType: vi.fn().mockRejectedValue(new Error("db 10.0.0.1")) });
    const result = await controller.saveCard({ cookieHeader, recordId: "rec_1", body: saveBody });
    expect(result).toMatchObject({ statusCode: 500, body: { error: { errorCode: "BUG_CARD_REQUEST_FAILED" } } });
    expect(JSON.stringify(result)).not.toContain("10.0.0.1");
    expect(store.save).not.toHaveBeenCalled();
  });

  describe("when the card cannot be read again after the Meegle write", () => {
    const meegle = { projectKey: "p1", typeKey: "bug", workitemId: "w1", syncStatus: "failed", syncErrorCode: "MEEGLE_UNAVAILABLE", syncError: "旧的失败原因", syncedRevision: 1 };
    const saved = { ...detail, card: { ...detail.card, currentRevision: 2, meegle } };
    const failed = { status: "failed", errorCode: "MEEGLE_ACCESS_DENIED", error: "没有权限" };
    const target = { projectKey: "p1", typeKey: "bug", workitemId: "w1" };
    const outcomes = [
      ["succeeded", { status: "synced", revision: 2 }, { ...target, syncStatus: "synced", syncedRevision: 2 }],
      ["failed", failed, { ...target, syncStatus: "failed", syncErrorCode: "MEEGLE_ACCESS_DENIED", syncError: "没有权限", syncedRevision: 1 }],
    ] as const;

    it.each(outcomes)("a save still succeeds and shows that the write %s", async (_label, syncResult, expected) => {
      const { controller } = setup(pmSession, { save: vi.fn().mockResolvedValue({ detail: saved, changed: true }), getByTicket: vi.fn().mockRejectedValue(new Error("db down")) }, syncResult);
      const result = await controller.saveCard({ cookieHeader, recordId: "rec_1", body: saveBody });
      expect(result).toMatchObject({ statusCode: 200, body: { ok: true, data: { changed: true, meegleSync: syncResult } } });
      expect((result.body as { data: typeof saved }).data.card.meegle).toEqual(expected);
    });

    it.each(outcomes)("a retry still succeeds and shows that the write %s", async (_label, syncResult, expected) => {
      const { controller } = setup(pmSession, { getByTicket: vi.fn().mockResolvedValueOnce(saved).mockRejectedValue(new Error("db down")) }, syncResult);
      const result = await controller.retryMeegleSync({ cookieHeader, recordId: "rec_1", body: { baseId: "app_1", tableId: "tbl_1", actionRunId: "run-sync" } });
      expect(result).toMatchObject({ statusCode: 200, body: { ok: true, data: { meegleSync: syncResult, viewer: { isCreator: true } } } });
      expect((result.body as { data: typeof saved }).data.card.meegle).toEqual(expected);
    });

    it("adds no sync state to a card that had no workitem yet", async () => {
      const { controller } = setup(pmSession, { getByTicket: vi.fn().mockRejectedValue(new Error("db down")) }, { status: "synced", revision: 1 });
      const result = await controller.saveCard({ cookieHeader, recordId: "rec_1", body: saveBody });
      expect(result.statusCode).toBe(200);
      expect((result.body as { data: typeof saved }).data.card).not.toHaveProperty("meegle");
    });
  });

  it("does not touch Meegle when the save is refused", async () => {
    const { controller, syncDevDescription } = setup(pmSession, { save: vi.fn().mockRejectedValue(new BugCardError("BUG_CARD_LOCKED", "locked")) });
    expect((await controller.saveCard({ cookieHeader, recordId: "rec_1", body: saveBody })).statusCode).toBe(409);
    expect(syncDevDescription).not.toHaveBeenCalled();
  });

  it("retries the Meegle write with force, for users who may edit tickets", async () => {
    const { controller, syncDevDescription } = setup(pmSession, {}, { status: "synced", revision: 2 });
    const body = { baseId: "app_1", tableId: "tbl_1", actionRunId: "run-sync" };
    expect(await controller.retryMeegleSync({ cookieHeader, recordId: "rec_1", body }))
      .toMatchObject({ statusCode: 200, body: { data: { meegleSync: { status: "synced" }, actionRunId: "run-sync" } } });
    expect(syncDevDescription).toHaveBeenCalledWith({ ticket: { baseId: "app_1", tableId: "tbl_1", recordId: "rec_1" }, masterUserId: "support-1", force: true, actionRunId: "run-sync" });
    expect(await setup(devSession).controller.retryMeegleSync({ cookieHeader, recordId: "rec_1", body })).toMatchObject({ statusCode: 403 });
    const none = setup(pmSession, { getByTicket: vi.fn().mockResolvedValue(undefined) });
    expect(await none.controller.retryMeegleSync({ cookieHeader, recordId: "rec_1", body })).toMatchObject({ statusCode: 404 });
  });

  it.each([
    [{ ok: false, errorCode: "WEB_SESSION_REQUIRED", errorMessage: "请登录" }, 401, "WEB_SESSION_REQUIRED"],
    [devSession, 403, "WORKSPACE_ACCESS_DENIED"],
  ])("denies saving without login or ticket editing (%#)", async (session, statusCode, errorCode) => {
    const { controller, store } = setup(session);
    expect(await controller.saveCard({ cookieHeader, recordId: "rec_1", body: saveBody })).toMatchObject({ statusCode,
      body: { ok: false, error: { errorCode, actionRunId: "run-1", module: "bug-card" } } });
    expect(store.save).not.toHaveBeenCalled();
  });

  it("lets ticket readers read a card but returns 401 without login", async () => {
    expect(await setup(devSession).controller.loadCard({ cookieHeader, recordId: "rec_1", query: { baseId: "app_1", tableId: "tbl_1" } }))
      .toMatchObject({ statusCode: 200, body: { data: { viewer: { isCreator: false, canReview: true } } } });
    expect(await setup(pmSession).controller.loadCard({ cookieHeader, recordId: "rec_1", query: { baseId: "app_1", tableId: "tbl_1" } }))
      .toMatchObject({ statusCode: 200, body: { data: { viewer: { isCreator: true, canReview: false } } } });
    expect(await setup({ ok: false, errorCode: "WEB_SESSION_REQUIRED", errorMessage: "请登录" }).controller.listCards({ cookieHeader, query: {} }))
      .toMatchObject({ statusCode: 401 });
  });

  it("lets Meegle users without tickets read and review a card, but not save it", async () => {
    const { controller, store } = setup({ ...devSession, workspaceAccess: testAccess({ meegle: 1 }) }, { list: vi.fn().mockResolvedValue({ items: [] }) });
    const query = { baseId: "app_1", tableId: "tbl_1" };
    expect(await controller.loadCardByMeegle({ cookieHeader, query: { projectKey: "p", workitemId: "1" } }))
      .toMatchObject({ statusCode: 200, body: { data: { viewer: { canReview: true } } } });
    expect((await controller.loadCard({ cookieHeader, recordId: "rec_1", query })).statusCode).toBe(200);
    expect((await controller.listCards({ cookieHeader, query: {} })).statusCode).toBe(200);
    expect((await controller.saveCard({ cookieHeader, recordId: "rec_1", body: saveBody })).statusCode).toBe(403);
    expect(store.save).not.toHaveBeenCalled();
  });

  it("shows no card to users with neither Lark Ticket nor Meegle", async () => {
    const { controller, store } = setup({ ...devSession, workspaceAccess: testAccess({ github: 2, general: 1 }) });
    const query = { baseId: "app_1", tableId: "tbl_1" };
    expect((await controller.loadCard({ cookieHeader, recordId: "rec_1", query })).statusCode).toBe(403);
    expect((await controller.loadCardByMeegle({ cookieHeader, query: { projectKey: "p", workitemId: "1" } })).statusCode).toBe(403);
    expect((await controller.listCards({ cookieHeader, query: {} })).statusCode).toBe(403);
    expect(store.getByTicket).not.toHaveBeenCalled();
  });

  it("returns card null when the ticket has no card", async () => {
    const { controller } = setup(pmSession, { getByTicket: vi.fn().mockResolvedValue(undefined) });
    expect(await controller.loadCard({ cookieHeader, recordId: "rec_1", query: { baseId: "app_1", tableId: "tbl_1" } }))
      .toEqual({ statusCode: 200, body: { ok: true, data: { card: null, ticketIssueType: "Bug" } } });
  });

  it("returns 400 BUG_CARD_INVALID for missing required fields", async () => {
    const { controller, store } = setup();
    const result = await controller.saveCard({ cookieHeader, recordId: "rec_1", body: { ...saveBody, content: { ...content, summary: "" } } });
    expect(result).toMatchObject({ statusCode: 400, body: { error: { errorCode: "BUG_CARD_INVALID", details: { fields: ["summary"] } } } });
    expect(store.save).not.toHaveBeenCalled();
  });

  it("returns 400 with the failed system check when a card overstates its confidence", async () => {
    const { controller, store } = setup();
    const overstated = { ...content, rootCause: { ...content.rootCause, evidence: [1] }, facts: [{ ...content.facts[0]!, source: "ticket" }] };
    const result = await controller.saveCard({ cookieHeader, recordId: "rec_1", body: { ...saveBody, content: overstated } });
    expect(result).toMatchObject({ statusCode: 400, body: { error: { errorCode: "BUG_CARD_INVALID",
      details: { fields: ["rootCause.confidence"], checks: ["confidence_too_high"] } } } });
    expect(store.save).not.toHaveBeenCalled();
  });

  it("returns 422 BUG_CARD_SENSITIVE_CONTENT with the hit fields", async () => {
    const { controller, store } = setup();
    const result = await controller.saveCard({ cookieHeader, recordId: "rec_1", body: { ...saveBody,
      content: { ...content, symptom: { ...content.symptom, error: "连 postgres://odoo:s3cret@db:5432/prod" } } } });
    expect(result).toMatchObject({ statusCode: 422, body: { error: { errorCode: "BUG_CARD_SENSITIVE_CONTENT",
      details: { hits: [{ field: "symptom", rule: "connection_string" }] } } } });
    expect(store.save).not.toHaveBeenCalled();
  });

  it.each(["密码：Hunter2Secret", '{"password": "Hunter2Secret"}'])("refuses %s on save without repeating the value", async (error) => {
    const { controller, store } = setup();
    const result = await controller.saveCard({ cookieHeader, recordId: "rec_1", body: { ...saveBody, content: { ...content, symptom: { ...content.symptom, error } } } });
    expect(result).toMatchObject({ statusCode: 422, body: { error: { details: { hits: [{ field: "symptom", rule: "password_assignment" }] } } } });
    expect(JSON.stringify(result)).not.toContain("Hunter2Secret");
    expect(store.save).not.toHaveBeenCalled();
  });

  it.each([
    ["BUG_CARD_REVISION_CONFLICT", 409], ["BUG_CARD_SELF_REVIEW_FORBIDDEN", 403], ["BUG_CARD_REVISION_STALE", 409],
    ["BUG_CARD_NOT_FOUND", 404],
  ] as const)("maps %s to HTTP %i", async (code, statusCode) => {
    const { controller } = setup(devSession, { addReview: vi.fn().mockRejectedValue(new BugCardError(code, "msg", { currentRevision: 2 })) });
    expect(await controller.createReview({ cookieHeader, cardId: "card-1", body: { revision: 1, verdict: "accurate", actionRunId: "run-2" } }))
      .toMatchObject({ statusCode, body: { error: { errorCode: code, actionRunId: "run-2", details: { currentRevision: 2 } } } });
  });

  it.each<[Partial<Modules>, boolean]>([
    [{ meegle: 1 }, true], [{ ticket: 2, meegle: 1 }, true], [{ admin: 1 }, true],
    [{ ticket: 2 }, false], [{ ticket: 1, github: 2 }, false], [{}, false],
  ])("lets %j review a card: %s", async (modules, allowed) => {
      const { controller, store } = setup({ ...devSession, workspaceAccess: testAccess(modules) }, { addReview: vi.fn().mockResolvedValue({ review: {}, card: {}, replayed: false }) });
      const result = await controller.createReview({ cookieHeader, cardId: "card-1", body: { revision: 1, verdict: "accurate", actionRunId: "run-3" } });
      if (allowed) {
        expect(result.statusCode).toBe(200);
        expect(store.addReview).toHaveBeenCalledWith("card-1", expect.anything(), { id: "dev-1", name: "小李", role: "Sample" }, "2026-12-16T00:00:00.000Z");
      } else {
        expect(result).toMatchObject({ statusCode: 403, body: { error: { errorCode: "WORKSPACE_ACCESS_DENIED", actionRunId: "run-3" } } });
        expect(store.addReview).not.toHaveBeenCalled();
      }
    });

  it("never lets a PM reviewer see the review as available, even when someone else created the card", async () => {
    const { controller } = setup({ ...pmSession, masterUserId: "support-2" });
    expect(await controller.loadCard({ cookieHeader, recordId: "rec_1", query: { baseId: "app_1", tableId: "tbl_1" } }))
      .toMatchObject({ body: { data: { viewer: { isCreator: false, canReview: false } } } });
  });

  it("returns the ticket's Issue type with the card, or with no card, and null when it is unknown", async () => {
    const query = { baseId: "app_1", tableId: "tbl_1" };
    expect(await setup(devSession).controller.loadCard({ cookieHeader, recordId: "rec_1", query }))
      .toMatchObject({ body: { data: { ticketIssueType: "Bug" } } });
    expect(await setup(devSession, { getByTicket: vi.fn().mockResolvedValue(undefined) }).controller.loadCard({ cookieHeader, recordId: "rec_1", query }))
      .toMatchObject({ body: { data: { card: null, ticketIssueType: "Bug" } } });
    expect(await setup(devSession, { getByTicket: vi.fn().mockResolvedValue(undefined), findTicketIssueType: vi.fn().mockRejectedValue(new Error("db")) })
      .controller.loadCard({ cookieHeader, recordId: "rec_1", query })).toMatchObject({ body: { data: { card: null, ticketIssueType: null } } });
  });

  it("reads the card linked to a Meegle workitem, or null when there is none", async () => {
    const { controller, store } = setup(devSession);
    expect(await controller.loadCardByMeegle({ cookieHeader, query: { projectKey: "p1", workitemId: "w1" } }))
      .toMatchObject({ statusCode: 200, body: { data: { card: { id: "card-1" }, viewer: { canReview: true } } } });
    expect(store.getByMeegleWorkitem).toHaveBeenCalledWith({ projectKey: "p1", workitemId: "w1" });
    store.getByMeegleWorkitem.mockResolvedValueOnce(undefined);
    expect(await controller.loadCardByMeegle({ cookieHeader, query: { projectKey: "p1", workitemId: "w2" } }))
      .toMatchObject({ statusCode: 200, body: { data: { card: null } } });
    expect(await controller.loadCardByMeegle({ cookieHeader, query: { projectKey: "p1" } })).toMatchObject({ statusCode: 400 });
  });

  it("refuses to save a reviewed card with 409 BUG_CARD_LOCKED", async () => {
    const { controller } = setup(pmSession, { save: vi.fn().mockRejectedValue(new BugCardError("BUG_CARD_LOCKED", "locked")) });
    expect(await controller.saveCard({ cookieHeader, recordId: "rec_1", body: saveBody }))
      .toMatchObject({ statusCode: 409, body: { error: { errorCode: "BUG_CARD_LOCKED", actionRunId: "run-1" } } });
  });

  it("hides unexpected errors behind a generic 500", async () => {
    const { controller } = setup(pmSession, { list: vi.fn().mockRejectedValue(new Error("connection refused 10.0.0.1")) });
    const result = await controller.listCards({ cookieHeader, query: {} });
    expect(result).toMatchObject({ statusCode: 500, body: { error: { errorCode: "BUG_CARD_REQUEST_FAILED" } } });
    expect(JSON.stringify(result)).not.toContain("10.0.0.1");
  });

  describe("when the card's table is no longer one of the team's Ticket tables", () => {
    const meegleOnly = { ...devSession, workspaceAccess: testAccess({ meegle: 1 }) };
    const removed = async () => [{ baseId: "app_1", tableId: "tbl_other" }];
    const query = { baseId: "app_1", tableId: "tbl_1" };
    const review = { revision: 1, verdict: "accurate", actionRunId: "run-8" };
    const notFound = { statusCode: 404, body: { ok: false, error: { errorCode: "BUG_CARD_NOT_FOUND" } } };

    it("refuses a review sent from a page opened before", async () => {
      const { controller, store } = setup(meegleOnly, {}, undefined, removed);
      expect(await controller.createReview({ cookieHeader, cardId: "card-1", body: review })).toMatchObject(notFound);
      expect(store.getSummary).toHaveBeenCalledWith("card-1");
      expect(store.addReview).not.toHaveBeenCalled();
    });

    it("neither reads, saves nor syncs the card", async () => {
      const { controller, store, syncDevDescription } = setup({ ...pmSession, workspaceAccess: testAccess({ ticket: 2, meegle: 1 }) }, {}, undefined, removed);
      expect(await controller.loadCard({ cookieHeader, recordId: "rec_1", query })).toMatchObject(notFound);
      expect(await controller.loadSummary({ cookieHeader, cardId: "card-1" })).toMatchObject(notFound);
      expect(await controller.loadRevision({ cookieHeader, recordId: "rec_1", revision: "1", query })).toMatchObject(notFound);
      expect(await controller.loadCardByMeegle({ cookieHeader, query: { projectKey: "p1", workitemId: "w1" } })).toEqual({ statusCode: 200, body: { ok: true, data: { card: null } } });
      expect(await controller.saveCard({ cookieHeader, recordId: "rec_1", body: saveBody })).toMatchObject(notFound);
      expect(await controller.retryMeegleSync({ cookieHeader, recordId: "rec_1", body: { ...query, actionRunId: "run-8" } })).toMatchObject(notFound);
      expect(store.save).not.toHaveBeenCalled();
      expect(syncDevDescription).not.toHaveBeenCalled();
    });

    it("keeps reviews of the team's own cards open to someone with Meegle only", async () => {
      const { controller, store } = setup(meegleOnly, { addReview: vi.fn().mockResolvedValue({ review: {}, card: {}, replayed: false }) });
      expect((await controller.createReview({ cookieHeader, cardId: "card-1", body: review })).statusCode).toBe(200);
      expect(store.addReview).toHaveBeenCalled();
    });

    it("answers 404 for a card that does not exist", async () => {
      const { controller, store } = setup(meegleOnly, { getSummary: vi.fn().mockResolvedValue(undefined) });
      expect(await controller.createReview({ cookieHeader, cardId: "nope", body: review })).toMatchObject(notFound);
      expect(store.addReview).not.toHaveBeenCalled();
    });

    it("refuses everything, without exposing the reason, when the team's tables cannot be read", async () => {
      const { controller, store } = setup(meegleOnly, {}, undefined, async () => { throw new Error("Unable to read /srv/secret.json"); });
      const result = await controller.createReview({ cookieHeader, cardId: "card-1", body: review });
      expect(result).toMatchObject({ statusCode: 503, body: { error: { errorCode: "BUG_CARD_SCOPE_UNAVAILABLE", actionRunId: "run-8" } } });
      expect(JSON.stringify(result)).not.toContain("secret.json");
      expect(await controller.listCards({ cookieHeader, query: {} })).toMatchObject({ statusCode: 503 });
      expect(store.addReview).not.toHaveBeenCalled();
      expect(store.list).not.toHaveBeenCalled();
    });

    it.each([
      ["no scope means the team's tables, not every table", undefined, ["app_1/tbl_1", "app_2/tbl_2"]],
      ["a requested scope can only narrow them", ["app_2/tbl_2", "app_9/tbl_9"], ["app_2/tbl_2"]],
    ])("counts the queue within the team's tables: %s", async (_label, scope, expected) => {
      const { controller, store } = setup(meegleOnly, { list: vi.fn().mockResolvedValue({ items: [] }) }, undefined,
        async () => [{ baseId: "app_1", tableId: "tbl_1" }, { baseId: "app_2", tableId: "tbl_2" }]);
      await controller.listCards({ cookieHeader, query: scope ? { scope } : {} });
      expect(store.list).toHaveBeenCalledWith(expect.objectContaining({ scope: expected }));
    });

    it("shows an empty queue when none of the requested tables is the team's", async () => {
      const { controller, store } = setup(meegleOnly, {}, undefined, removed);
      expect(await controller.listCards({ cookieHeader, query: { scope: "app_1/tbl_1" } })).toEqual({ statusCode: 200, body: { ok: true,
        data: { items: [], total: 0, counts: { pending: 0, reviewed: 0, accurate: 0, partial: 0, wrong: 0 } } } });
      expect(store.list).not.toHaveBeenCalled();
    });
  });

  it("validates list filters", async () => {
    const { controller, store } = setup(pmSession, { list: vi.fn().mockResolvedValue({ items: [], total: 0, counts: {} }) });
    expect(await controller.listCards({ cookieHeader, query: { verdict: "maybe" } })).toMatchObject({ statusCode: 400 });
    await controller.listCards({ cookieHeader, query: { reviewStatus: "pending", region: "eu", limit: "10" } });
    expect(store.list).toHaveBeenCalledWith(expect.objectContaining({ reviewStatus: "pending", region: "eu", limit: 10, offset: 0 }));
  });
});
