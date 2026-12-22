import { testAccess } from "../lark-auth/workspace-fixtures.test-support.js";
import type { PlatformSyncStore } from "../../adapters/postgres/platform-sync-store.js";
import { PlatformDataService } from "../../application/services/platform-data.service.js";
import { createWebMeegleWorkitemPreviewController } from "./platform-data.controller.js";

const ref = { projectKey: "demo", workItemTypeKey: "story", workItemId: "1200034000500060007" };
const base = { ...ref, title: "Returns", syncedAt: "2026-12-17T00:00:00.000Z" };
const session = { ok: true, workspaceAccess: testAccess({ ticket: 1, github: 1, meegle: 1 }), masterUserId: "current-user", user: {} };
const live = { id: ref.workItemId, type: "story", name: "Returns", key: "K", status: "Open" };
const document = "https://abc.larksuite.com/docx/Story";
const ticket = "https://abc.larksuite.com/base/APP?table=T&record=R";
const input = { cookieHeader: "octo_web_session=opaque", query: ref };

function setup(snapshot: Record<string, unknown> = base) {
  const store = {
    getMeegleWorkitemsForCleaning: vi.fn().mockResolvedValue([snapshot]),
    listGitHubPullRequestLinks: vi.fn().mockResolvedValue([{
      meegleId: ref.workItemId, owner: "org", repo: "repo", pullNumber: 2,
      htmlUrl: "https://github.com/org/repo/pull/2", isDraft: false, state: "open", title: "PR", diff: "secret",
    }]),
    listMeegleWorkitemRoleMembers: vi.fn().mockResolvedValue([]),
  };
  const client = {
    getWorkitemDetails: vi.fn().mockResolvedValue([]),
    getFields: vi.fn().mockResolvedValue([]),
    getCommentPage: vi.fn().mockResolvedValue({ items: [], hasMore: false }),
  };
  const clientFor = vi.fn().mockResolvedValue(client);
  const readRelated = vi.fn().mockResolvedValue({});
  const service = new PlatformDataService(store as unknown as PlatformSyncStore, undefined, {}, { clientFor, readRelated });
  const ensureSession = vi.fn().mockResolvedValue(session);
  const controller = createWebMeegleWorkitemPreviewController({ service, ensureSession });
  return { store, client, clientFor, readRelated, ensureSession, controller };
}

describe("Meegle work item preview", () => {
  it("requires a current session and platformLists, rejects arbitrary URLs, unknown options and ambiguous refs", async () => {
    const { controller, ensureSession, store } = setup();
    ensureSession.mockResolvedValueOnce({ ok: false, errorCode: "UNAUTHENTICATED" });
    expect((await controller(input)).statusCode).toBe(401);
    ensureSession.mockResolvedValueOnce({ ...session, workspaceAccess: testAccess({}) });
    expect((await controller(input)).statusCode).toBe(403);
    for (const extra of [{ projectKey: "" }, { workItemTypeKey: "../other" }, { workItemId: "x" }, { url: document }, { comments: "yes" }, { attachments: "true" }]) {
      expect((await controller({ ...input, query: { ...ref, ...extra } })).statusCode).toBe(400);
    }
    expect(store.getMeegleWorkitemsForCleaning).not.toHaveBeenCalled();
  });

  it("will not query an untracked work item, a mismatched project or a Sprint", async () => {
    const { controller, store, clientFor } = setup({ ...base, projectKey: "other" });
    store.getMeegleWorkitemsForCleaning.mockResolvedValueOnce([]);
    expect((await controller(input)).statusCode).toBe(404);
    expect((await controller(input)).statusCode).toBe(404);
    expect((await controller({ ...input, query: { ...ref, workItemTypeKey: "sprint1" } })).statusCode).toBe(404);
    expect(store.getMeegleWorkitemsForCleaning).toHaveBeenCalledTimes(2);
    expect(clientFor).not.toHaveBeenCalled();
  });

  it("does an exact lookup, retains multi-region labels and resolves field metadata without unsolicited sources", async () => {
    const { controller, store, client, clientFor, readRelated } = setup();
    client.getFields.mockResolvedValue([{ field_key: "custom", field_name: "验收标准" }]);
    client.getWorkitemDetails.mockResolvedValue([{ ...live, fields: {
      description: [{ text: "UK refund" }, { type: "image", text: "secret" }, { type: "attachment", href: "https://example.com/secret" }],
      private: "secret",
      fields: [
        { field_key: "field_e67b43", field_value: "[PRD](" + document + "?token=secret)" },
        { field_key: "field_44d048", field_value: { text: "Check inventory" } },
        { field_key: "custom", field_value: "Refund only once" },
        { field_key: "actual_result", field_value: "secret" },
        { field_key: "field_0dba3a", field_value: [{ label: "Odoo UK/EU" }, { label: "Portal US" }] },
        { field_key: "field_00f541", field_value: { label: "EU" } },
      ],
    } }]);
    const result = await controller(input);
    expect(store.getMeegleWorkitemsForCleaning).toHaveBeenCalledWith([ref]);
    expect(clientFor).toHaveBeenCalledWith(session.masterUserId);
    expect(client.getWorkitemDetails).toHaveBeenCalledWith("demo", "story", [ref.workItemId]);
    expect(client.getCommentPage).not.toHaveBeenCalled();
    expect(readRelated).not.toHaveBeenCalled();
    expect(result).toMatchObject({ statusCode: 200, body: { ok: true, data: {
      ...base, githubPullRequests: [{ title: "PR" }], detail: {
        source: "live", description: "UK refund", storySummary: "[PRD](" + document + ")",
        linkOnly: ["storySummary"], acceptanceCriteria: "Refund only once", techSummary: "Check inventory",
        systemLabels: ["Odoo UK/EU", "Portal US", "EU"], regions: ["uk", "eu", "us"],
        url: "https://project.larksuite.com/demo/story/detail/" + ref.workItemId,
      },
    } } });
    expect(JSON.stringify(result)).not.toMatch(/secret|sourcePayload|actualResult|odooSh|diff|masterUserId/);
  });

  it("clearly marks snapshot data, missing fields and unverified comments without dropping known labels", async () => {
    const { controller, clientFor } = setup({ ...base, sourcePayload: { ...live, fields: { work_item_fields: [
      { key: "field_0dba3a", value: [{ label: "Odoo EU" }, { label: "Odoo UK" }] },
      { key: "description", value: "x".repeat(12001) },
      { key: "field_e67b43", value: "" },
    ] } } });
    clientFor.mockRejectedValue(new Error("secret"));
    const result = await controller({ ...input, query: { ...ref, comments: "true" } });
    expect(result).toMatchObject({ statusCode: 200, body: { data: { detail: {
      source: "snapshot", regions: ["eu", "uk"], unavailable: ["acceptanceCriteria", "techSummary", "comments"],
      truncated: ["description"], description: "x".repeat(12000),
    } } } });
    expect(JSON.stringify(result)).not.toMatch(/sourcePayload|secret/);
  });

  it("only uses authenticated, selected related sources from this work item and preserves partial failures", async () => {
    const { controller, client, readRelated } = setup();
    client.getWorkitemDetails.mockResolvedValue([{ ...live, fields: {
      description: [{ text: "PRD", href: document }], field_e8ad0a: { url: ticket },
    } }]);
    readRelated.mockResolvedValue({ tickets: [], unavailable: ["tickets"], documents: [{ url: document, text: "Linked" }], truncated: ["documents"] });
    client.getCommentPage.mockResolvedValue({ items: Array.from({ length: 15 }, (_, i) => ({
      text: "secret", content: i === 0 ? "确认只改 UK" : "Comment " + i,
      author: "Alice", created_at: String(1700000000 + i),
    })), hasMore: false });
    const result = await controller({ ...input, query: { ...ref, comments: "true", tickets: "true", documents: "true" } });
    expect(client.getCommentPage).toHaveBeenCalledWith("demo", "story", ref.workItemId);
    expect(readRelated).toHaveBeenCalledWith({
      masterUserId: session.masterUserId, actionRunId: expect.any(String), texts: expect.arrayContaining([ticket, "PRD " + document]),
      tickets: true, documents: true,
    });
    expect(result).toMatchObject({ statusCode: 200, body: { data: { detail: {
      comments: expect.arrayContaining([expect.objectContaining({ text: "确认只改 UK" }), expect.objectContaining({ text: "Comment 14" })]),
      unavailable: expect.arrayContaining(["tickets"]), truncated: expect.arrayContaining(["comments", "documents"]), documents: [{ url: document, text: "Linked" }],
    } } } });
    expect(JSON.stringify(result)).not.toContain("secret");
  });

  it("returns only the bug's text fields and marks an explicit empty comment result", async () => {
    const bug = { ...ref, workItemTypeKey: "production_bug" };
    const { controller, client } = setup({ ...base, ...bug });
    client.getWorkitemDetails.mockResolvedValue([{ ...live, type: bug.workItemTypeKey, fields: { fields: { fields: [
      { field_key: "x", field_alias: "reproduction_steps", field_value: "Open" },
      { field_key: "y", field_name: "预期结果", field_value: "OK" },
      { field_key: "actual_result", field_value: "Broken" },
      { field_key: "acceptance_criteria", field_value: "Open twice without an error" },
      { field_key: "field_e67b43", field_value: "secret" },
      { field_key: "description", field_value: "Check ![secret](https://a.b/media) data:image/png;base64,c2VjcmV0 https://abc.larksuite.com/file/secret，复核" },
    ] } } }]);
    const result = await controller({ ...input, query: { ...bug, comments: "true" } });
    expect(result).toMatchObject({ statusCode: 200, body: { data: { detail: {
      source: "live", comments: [], stepsToReproduce: "Open", expectedResult: "OK", actualResult: "Broken", description: expect.stringContaining("复核"),
      acceptanceCriteria: "Open twice without an error",
    } } } });
    expect(JSON.stringify(result)).not.toMatch(/secret|base64|storySummary/);
  });

  it("resolves option IDs and Chinese tags, and marks incomplete upstream comment pages", async () => {
    const { controller, client } = setup();
    client.getFields.mockResolvedValue([{ field_key: "field_0dba3a", option: [
      { option_id: "42", option_name: "欧盟" }, { option_id: 43, option_name: "英国" },
    ] }]);
    client.getWorkitemDetails.mockResolvedValue([{ ...live, fields: {
      field_0dba3a: [42, { option_id: "43" }, "911"],
      field_00f541: { key_label_value_list: [{ label: "美国" }, { label: "Portal EU" }] },
    } }]);
    client.getCommentPage.mockResolvedValue({ items: [{ content: "Confirmed" }], hasMore: true });
    const result = await controller({ ...input, query: { ...ref, comments: "true" } });
    expect(result).toMatchObject({ statusCode: 200, body: { data: { detail: {
      regions: ["eu", "uk", "us"], systemLabels: ["欧盟", "英国", "911", "美国", "Portal EU"],
      comments: [{ text: "Confirmed" }], truncated: ["comments"],
    } } } });
  });

  it("does not fall back to a saved body after an explicit refusal, deletion, or live identity mismatch", async () => {
    const { client, controller, readRelated } = setup({ ...base, sourcePayload: { ...live, fields: { description: "private" } } });
    client.getWorkitemDetails.mockRejectedValueOnce({ statusCode: 403 }).mockRejectedValueOnce({ statusCode: 404 })
      .mockResolvedValueOnce([{ ...live, type: "other" }]).mockResolvedValueOnce([]);
    for (let i = 0; i < 4; i++) {
      const result = await controller({ ...input, query: { ...ref, documents: "true", comments: "true" } });
      expect(result).toMatchObject({ statusCode: 404, body: { ok: false, error: { errorCode: "MEEGLE_WORKITEM_NOT_FOUND" } } });
      expect(JSON.stringify(result)).not.toContain("private");
    }
    expect(readRelated).not.toHaveBeenCalled();
    expect(client.getCommentPage).not.toHaveBeenCalled();
  });

  it("marks unavailable sources when the account timed out and the snapshot lacks a payload", async () => {
    const { client, controller, readRelated } = setup();
    client.getWorkitemDetails.mockRejectedValue({ statusCode: 408 });
    const result = await controller({ ...input, query: { ...ref, documents: "true", tickets: "true", comments: "true" } });
    expect(result).toMatchObject({ statusCode: 200, body: { data: { detail: {
      source: "snapshot", unavailable: expect.arrayContaining(["tickets", "documents", "comments", "description", "systemLabels"]),
    } } } });
    expect(readRelated).not.toHaveBeenCalled();
  });
});
