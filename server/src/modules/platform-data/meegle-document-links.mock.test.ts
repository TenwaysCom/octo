import { testAccess } from "../lark-auth/workspace-fixtures.test-support.js";
import type { PlatformSyncStore } from "../../adapters/postgres/platform-sync-store.js";
import { MeegleClient } from "../../adapters/meegle/meegle-client.js";
import { PlatformDataService } from "../../application/services/platform-data.service.js";
import { createWebMeegleDocumentLinksController } from "./platform-data.controller.js";

const ref = { projectKey: "demo", workItemTypeKey: "story", workItemId: "123" };
const input = { cookieHeader: "octo_web_session=opaque", query: { ...ref, mode: "scan" } };
const doc = "https://example.invalid/docx/D?lang=en#position";
const session = { ok: true, workspaceAccess: testAccess({ meegle: 1 }), masterUserId: "viewer", user: {} };

function setup() {
  const store = { hasMeegleWorkitem: vi.fn().mockResolvedValue(true) };
  const client = {
    getWorkitemDetails: vi.fn().mockResolvedValue([{ id: "123", type: "story", fields: {} }]),
    getFields: vi.fn().mockRejectedValue({ statusCode: 401 }),
    getCommentSourcePage: vi.fn().mockResolvedValue({ items: [], hasMore: false }),
  };
  const clientFor = vi.fn().mockResolvedValue(client);
  const service = new PlatformDataService(store as unknown as PlatformSyncStore, undefined, {}, { clientFor });
  const ensureSession = vi.fn().mockResolvedValue(session);
  return { controller: createWebMeegleDocumentLinksController({ service, ensureSession }), store, client, clientFor, ensureSession };
}

describe("Meegle document links", () => {
  it("uses the web identity and exact tracked ref, never calls Meegle on access checks", async () => {
    const { controller, ensureSession, store, client, clientFor } = setup();
    ensureSession.mockResolvedValueOnce({ ok: false }).mockResolvedValueOnce({ ...session, workspaceAccess: testAccess({}) });
    expect((await controller(input)).statusCode).toBe(401);
    expect((await controller(input)).statusCode).toBe(403);
    for (const bad of [{ workItemId: "id" }, { url: doc }, { mode: "write" }, { projectKey: "../a" }]) {
      expect((await controller({ ...input, query: { ...input.query, ...bad } })).statusCode).toBe(400);
    }
    expect(store.hasMeegleWorkitem).not.toHaveBeenCalled();
    store.hasMeegleWorkitem.mockResolvedValueOnce(false);
    expect((await controller(input)).statusCode).toBe(404);
    expect(clientFor).not.toHaveBeenCalled();
    expect(store.hasMeegleWorkitem).toHaveBeenCalledWith(ref);
    const visible = { ...input, query: { ...ref, mode: "visible" } };
    expect((await controller(visible)).body).toMatchObject({ data: { ...ref, mode: "visible" } });
    store.hasMeegleWorkitem.mockResolvedValueOnce(false);
    expect((await controller(visible)).statusCode).toBe(404);
    expect(clientFor).not.toHaveBeenCalled();
    expect((await controller({ ...input, query: { ...ref, mode: "access" } })).body).toMatchObject({ data: { ...ref, mode: "access" } });
    expect(ensureSession).toHaveBeenCalledWith("opaque");
    expect(clientFor).toHaveBeenCalledWith("viewer");
    expect(client.getWorkitemDetails).not.toHaveBeenCalled();
    expect(client.getFields).not.toHaveBeenCalled();
    expect(client.getCommentSourcePage).not.toHaveBeenCalled();
    clientFor.mockResolvedValueOnce(undefined);
    expect(await controller(input)).toMatchObject({ statusCode: 403, body: { error: { errorCode: "MEEGLE_BINDING_REQUIRED" } } });
    clientFor.mockRejectedValueOnce(new Error("private store failure"));
    const unavailable = await controller(input);
    expect(unavailable.statusCode).toBe(502);
    expect(JSON.stringify(unavailable)).not.toContain("private store failure");
  });

  it("reads Story PRD, nested titles and autolinks without project field permissions", async () => {
    const { client, controller } = setup();
    client.getWorkitemDetails.mockResolvedValueOnce([{ id: "123", type: "story", fields: {
      field_ae7424: { attrs: { href: doc }, content: [{ text: "Design" }] },
      field_e67b43: "https://docs.invalid/summary-only",
      description: "<https://docs.invalid/spec>",
    } }]);
    const { body } = await controller(input);
    expect(client.getFields).not.toHaveBeenCalled();
    expect(client.getCommentSourcePage).toHaveBeenCalledWith("demo", "story", "123", 1);
    expect(body).toMatchObject({ data: { partial: false, links: [
      { url: doc, label: "Design", sources: ["prd"] },
      { url: "https://docs.invalid/spec", label: "", sources: ["description"] },
    ] } });
  });

  it("ignores Story PRD fields on other types and still reads their description and comments", async () => {
    const { client, controller } = setup();
    client.getWorkitemDetails.mockResolvedValueOnce([{ id: "123", type: "bug", fields: {
      description: doc, field_ae7424: "https://docs.invalid/story", prd: "https://docs.invalid/other",
    } }]);
    client.getCommentSourcePage.mockResolvedValueOnce({ items: [{ content: doc }], hasMore: false });
    const { body } = await controller({ ...input, query: { ...input.query, workItemTypeKey: "bug" } });
    expect(body).toMatchObject({ data: { partial: false, links: [
      { url: doc, sources: ["description", "comment"] },
    ] } });
    expect(client.getFields).not.toHaveBeenCalled();
  });

  it("distinguishes a bounded result from an interrupted scan", async () => {
    const { client, controller } = setup();
    client.getWorkitemDetails.mockResolvedValueOnce([{ id: "123", type: "story", fields: {
      description: Array.from({ length: 51 }, (_, i) => "https://docs.invalid/" + i),
    } }]);
    const { body } = await controller(input);
    expect(body).toMatchObject({ data: { partial: true, truncated: true } });
    if (body.ok && body.data.mode === "scan") expect(body.data.links).toHaveLength(50);
  });

  it("rejects expired work item credentials before reading comments", async () => {
    const { client, controller } = setup();
    client.getWorkitemDetails.mockRejectedValueOnce({ statusCode: 401 });
    expect(await controller(input)).toMatchObject({ statusCode: 403, body: { error: {
      errorCode: "MEEGLE_AUTH_EXPIRED", actionRunId: expect.any(String),
    } } });
    expect(client.getCommentSourcePage).not.toHaveBeenCalled();
  });

  it("reads raw PRD, HTML, Markdown, editor marks, delta links and late comments without returning prose", async () => {
    const { client, controller } = setup();
    client.getWorkitemDetails.mockResolvedValueOnce([{ id: "123", type: "story", fields: {
      fields: [
        { field_key: "description", field_value: [{ text: "Intro", marks: [{ attrs: { href: doc } }] },
          { doc_html: '<p>PRIVATE BODY <a href="https://docs.invalid/b">Review</a></p>' }] },
        { field_key: "field_ae7424", field_value: JSON.stringify({ ops: [{ insert: "PRD", attributes: { link: doc } }] }) },
        { field_key: "unrelated", field_value: "https://secret.invalid" },
      ],
    } }]);
    client.getCommentSourcePage.mockResolvedValueOnce({
      items: Array.from({ length: 15 }, (_, i) => ({ id: i, content: "A".repeat(1400) + " [Intro](" + doc + ")" })), hasMore: true,
    }).mockResolvedValueOnce({ items: [
      { id: "20", richText: { doc_html: '<a href="https://docs.invalid/c">Decision</a>' } },
      { id: 21, content: "PRIVATE BODY https://docs.invalid/d https://secret.invalid/?token=hidden https://u:p@secret.invalid" },
      { id: 22, content: { type: "attachment", url: "https://secret.invalid" } },
      { id: 23, content: "https://applink.larksuite.com/client/thread/open?id=1 https://secret.invalid/#/doc?signature=hidden" },
    ], hasMore: false });
    const { body } = await controller(input);
    expect(client.getCommentSourcePage).toHaveBeenLastCalledWith("demo", "story", "123", 2);
    expect(body).toMatchObject({ ok: true, data: { ...ref, partial: false, mode: "scan", links: [
      { url: doc, label: "Intro", sources: ["description", "prd", "comment"] },
      { url: "https://docs.invalid/b", label: "Review", sources: ["description"] },
      { url: "https://docs.invalid/c", label: "Decision", sources: ["comment"] },
      { url: "https://docs.invalid/d", label: "", sources: ["comment"] },
    ] } });
    expect(JSON.stringify(body)).not.toMatch(/secret|PRIVATE BODY|hidden|applink/);
  });

  it("keeps PRD-only results and reports interrupted pagination, never substitutes an empty list on denial", async () => {
    const { client, controller } = setup();
    client.getWorkitemDetails.mockResolvedValue([{ id: "123", type: "story", fields: { field_ae7424: { link: doc } } }]);
    client.getCommentSourcePage.mockRejectedValueOnce(new Error("offline")).mockRejectedValueOnce({ statusCode: 403 });
    expect((await controller(input)).body).toMatchObject({ data: { partial: true, links: [{ url: doc, label: "", sources: ["prd"] }] } });
    expect(await controller(input)).toMatchObject({ statusCode: 403, body: { error: { errorCode: "MEEGLE_ACCESS_DENIED" } } });
    client.getWorkitemDetails.mockResolvedValueOnce([]);
    expect((await controller(input)).statusCode).toBe(404);
  });

  it("uses page_num and page_size and terminates on the final page of the OpenAPI array", async () => {
    const fetch = vi.fn().mockResolvedValue(Response.json({ data: [{ id: "a", doc_rich_text: { doc_text: doc } }],
      pagination: { page_num: 2, page_size: 50, total: 51 } }));
    const client = new MeegleClient({ userToken: "token", userKey: "user" }, { fetch, requestLimiter: { wait: vi.fn() } });
    expect(await client.getCommentSourcePage("demo", "story", "123", 2)).toMatchObject({
      items: [{ id: "a", richText: { doc_text: doc } }], hasMore: false,
    });
    const url = new URL(String(fetch.mock.calls[0][0]));
    expect(url.searchParams.get("page_num")).toBe("2");
    expect(url.searchParams.get("page_size")).toBe("50");
  });
});
