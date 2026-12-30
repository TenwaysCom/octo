import { vi } from "vitest";
import { buildBugCardWorkbenchUrl, createDevDescriptionSync, parseMeegleWorkitemLink } from "./bug-card-meegle.service.js";
import { BUG_CARD_SEGMENT_END } from "../../domain/bug-card-render.js";
import { parseBugCardContent } from "../../domain/bug-card.js";
import { sampleBugCard } from "../../domain/bug-card-fixtures.js";
import { MeegleAPIError, MeegleAuthenticationError } from "../../adapters/meegle/meegle-client.js";
import { MeegleApplyError } from "./meegle-apply.service.js";
import { logger } from "../../logger.js";

const ticket = { baseId: "app 1", tableId: "tbl_1", recordId: "rec_1" };

describe("bug card workbench link", () => {
  it("fills the workbench URL template with encoded ticket ids", () => {
    expect(buildBugCardWorkbenchUrl(ticket, "https://dsh.example.com/w?b={baseId}&t={tableId}&r={recordId}"))
      .toBe("https://dsh.example.com/w?b=app%201&t=tbl_1&r=rec_1");
    expect(buildBugCardWorkbenchUrl(ticket, "")).toBeUndefined();
  });

  it("splits a Meegle workitem link into project, type and id", () => {
    expect(parseMeegleWorkitemLink("https://meegle.example/4c3fv6/production_bug/detail/123456?x=1"))
      .toEqual({ projectKey: "4c3fv6", typeKey: "production_bug", workitemId: "123456" });
    expect(parseMeegleWorkitemLink("https://meegle.example/nothing")).toBeUndefined();
  });
});

const content = parseBugCardContent(sampleBugCard);
/** A workitem's fields as Meegle returns them with the formatting: plain words, and the Markdown they are written in. */
const richFields = (markdown: string, plain = markdown, doc: Record<string, unknown> = {}) => ({
  fields: [{ field_key: "dev_description", field_value: plain }],
  multi_texts: [{ field_key: "dev_description", field_value: { doc: "{}", doc_text: plain, doc_html: "", is_empty: !plain, ...doc }, field_value_markdown: { markdown } }],
});
const CARD = `—— Bug 卡片 r1（Octo 自动生成，请在工作台修改）——\n\n# 旧标题\n\n- **旧内容**\n\n${BUG_CARD_SEGMENT_END}`;
const CARD_PLAIN = `—— Bug 卡片 r1（Octo 自动生成，请在工作台修改）——\n旧标题\n旧内容\n${BUG_CARD_SEGMENT_END}`;
const BUG_TYPE = "6932e40429d1cd8aac635c82";

function fixture(options: { revision?: number; meegle?: Record<string, unknown> | null; field?: unknown; fields?: Record<string, unknown>; ticketLinks?: string[]; workitemCreatedAt?: string; content?: typeof content } = {}) {
  let card = {
    card: { id: "card-1", ticketNo: "TK-1", currentRevision: options.revision ?? 1,
      ...(options.meegle === null ? {} : { meegle: { projectKey: "p1", typeKey: "6932e40429d1cd8aac635c82", workitemId: "w1", ...options.meegle } }) },
    current: { content: options.content ?? content, savedByName: "小王", savedAt: "2026-12-21T02:30:00.000Z" },
  };
  const store = {
    getByTicket: vi.fn(async () => card),
    findTicketMeegleLinks: vi.fn(async () => options.ticketLinks ?? []),
    findTicketPriority: vi.fn(async () => "P1"),
    linkMeegle: vi.fn(async (_id: string, link: { projectKey: string; typeKey: string; workitemId: string }) => {
      card = { ...card, card: { ...card.card, meegle: { ...link } } } as typeof card;
    }),
    // Like the real store: a result only counts for the workitem the card is linked to now.
    setMeegleSync: vi.fn(async (_id: string, target: { workitemId: string }) =>
      (card.card as { meegle?: { workitemId: string } }).meegle?.workitemId === target.workitemId),
    setMeegleCreatedAt: vi.fn(async () => undefined),
  };
  const client = {
    getWorkitemsWithRichText: vi.fn(async () => [{ id: "w1", ...(options.workitemCreatedAt ? { createdAt: options.workitemCreatedAt } : {}), fields: options.fields ?? { fields: [{ field_key: "dev_description", field_value: "field" in options ? options.field : "" }] } }]),
    updateWorkitem: vi.fn(async () => ({ confirmed: true })),
  };
  const sync = createDevDescriptionSync({ store: store as never, createClient: async () => client as never, fieldKeyForType: () => "dev_description", now: () => "2026-12-21T03:00:00.000Z" });
  return { store, client, sync };
}
const written = (client: ReturnType<typeof fixture>["client"]) => (client.updateWorkitem.mock.calls[0] as unknown[])[3] as Array<{ fieldKey: string; markdown: string }>;

describe("Description2 sync", () => {
  it("writes the card into an empty field as Markdown and records the revision", async () => {
    const { store, client, sync } = fixture();
    expect(await sync.syncTicket({ ticket, masterUserId: "u1" })).toEqual({ status: "synced", revision: 1 });
    expect(client.updateWorkitem).toHaveBeenCalledWith("p1", "6932e40429d1cd8aac635c82", "w1", expect.any(Array));
    expect(written(client)[0]!.fieldKey).toBe("dev_description");
    expect(written(client)[0]!.markdown).toContain("—— Bug 卡片 r1");
    expect(written(client)[0]!.markdown).toContain("紧急度：P1");
    expect(store.setMeegleSync).toHaveBeenCalledWith("card-1", expect.objectContaining({ projectKey: "p1", workitemId: "w1" }), { status: "synced", revision: 1 }, "2026-12-21T03:00:00.000Z");
  });

  it("keeps the developers' plain text around the old card, whose own formatting does not count", async () => {
    const { client, sync } = fixture({ revision: 2, meegle: { syncStatus: "synced", syncedRevision: 1 },
      fields: richFields(`开头笔记 stock_picking\n\n${CARD}\n\n结尾结论`, `开头笔记 stock_picking\n${CARD_PLAIN}\n结尾结论`) });
    expect((await sync.syncTicket({ ticket, masterUserId: "u1" })).status).toBe("synced");
    const text = written(client)[0]!.markdown;
    expect(text.startsWith("开头笔记 stock_picking\n\n—— Bug 卡片 r2")).toBe(true);
    expect(text.endsWith(`${BUG_CARD_SEGMENT_END}\n\n结尾结论`)).toBe(true);
    expect(text).not.toContain("旧内容");
  });

  it("adds the card after plain text, with Meegle's own escapes kept", async () => {
    const { client, sync } = fixture({ fields: richFields("周四上线 \\# 待定", "周四上线 # 待定") });
    expect((await sync.syncTicket({ ticket, masterUserId: "u1" })).status).toBe("synced");
    expect(written(client)[0]!.markdown.startsWith("周四上线 \\# 待定\n\n—— Bug 卡片 r1")).toBe(true);
  });

  const image = { doc: JSON.stringify({ 0: { ops: [{ insert: "*", attributes: { image: "{}" } }] } }) };
  it.each([
    ["bold text", richFields("**已定位**", "已定位")],
    ["a heading", richFields("# 修复方案", "修复方案")],
    ["a list", richFields("- 第一步\n- 第二步", "第一步\n第二步")],
    ["a table", richFields("| 内容 | 做法 |\n| --- | --- |\n| a | b |", "内容做法ab")],
    ["a link", richFields("[方案](https://example.com/a)", "方案")],
    ["coloured text", richFields('<span style="color: rgb(1,2,3)">重点</span>', "重点")],
    ["signs that would turn into formatting when written back", richFields("1. 先看库存", "1. 先看库存")],
    ["formatting the Markdown lost", richFields("已定位", "已定位（附件）")],
    ["a picture", richFields("![](https://example.com/a.png)", "")],
    ["a picture only the document shows", richFields("已定位", "已定位", image)],
    ["our card plus a developer's bold line", richFields(`${CARD}\n\n**研发补充**`, `${CARD_PLAIN}\n研发补充`)],
    ["our card plus a picture", richFields(CARD, CARD_PLAIN, { doc_html: "<p>x</p><img src='a.png'>" })],
    ["our card with a picture pasted into it", richFields(CARD.replace("**旧内容**", "![](https://example.com/a.png)"), CARD_PLAIN)],
    ["our card with a picture in it that only the document shows", richFields(CARD, CARD_PLAIN, image)],
    ["our card plus a line that names a file", richFields(`${CARD}\n\n{"file": "a.py"}`, `${CARD_PLAIN}\n{"file": "a.py"}`)],
    ["a card that lost its end marker", richFields(CARD.replace(BUG_CARD_SEGMENT_END, "研发笔记"), CARD_PLAIN.replace(BUG_CARD_SEGMENT_END, "研发笔记"))],
  ])("writes nothing over %s and says why", async (_label, fields) => {
    const { store, client, sync } = fixture({ fields });
    expect(await sync.syncTicket({ ticket, masterUserId: "u1" })).toMatchObject({ status: "failed", errorCode: "DEV_DESCRIPTION_FORMATTED", error: expect.stringContaining("为避免覆盖") });
    expect(client.updateWorkitem).not.toHaveBeenCalled();
    expect(store.setMeegleSync).toHaveBeenCalledWith("card-1", expect.objectContaining({ projectKey: "p1", workitemId: "w1" }), expect.objectContaining({ status: "failed" }), expect.any(String));
  });

  it.each([
    ["an empty rich text", richFields("", "", { doc: "[]" })],
    ["an empty value without a rich text entry", { fields: [{ field_key: "dev_description", field_value: "" }], multi_texts: [] }],
    ["null", { fields: [{ field_key: "dev_description", field_value: null }] }],
    ["an empty value in a map", { fields: { dev_description: "" } }],
    ["only our own card", richFields(CARD, CARD_PLAIN)],
  ])("writes the card over %s", async (_label, fields) => {
    const { client, sync } = fixture({ revision: 2, fields });
    expect((await sync.syncTicket({ ticket, masterUserId: "u1" })).status).toBe("synced");
    expect(written(client)[0]!.markdown.startsWith("—— Bug 卡片 r2")).toBe(true);
    expect(written(client)[0]!.markdown).not.toContain("旧内容");
  });

  it.each(['{"error": {"file": "x.py"}}', '{"image": false, "type": "file"}', 'near <img t-att-src="x"/>', "![x](y)"])("updates a card whose own text says %s", async (error) => {
    const card = CARD.replace("**旧内容**", `\`\`\`\n${error}\n\`\`\``), plain = CARD_PLAIN.replace("旧内容", error);
    const { sync } = fixture({ revision: 2, fields: richFields(card, plain, { doc: JSON.stringify({ 0: { ops: [{ insert: plain }] } }) }) });
    expect((await sync.syncTicket({ ticket, masterUserId: "u1" })).status).toBe("synced");
  });

  it.each([
    ["Meegle gives words but not their formatting", { fields: [{ field_key: "dev_description", field_value: "研发笔记" }] }],
    ["Meegle gives the document but no Markdown", { multi_texts: [{ field_key: "dev_description", field_value: { doc_text: "研发笔记", is_empty: false } }] }],
    ["the two answers contradict each other", { fields: [{ field_key: "dev_description", field_value: "研发笔记" }], multi_texts: richFields("").multi_texts }],
    ["the field is not in the pair array", { fields: [{ field_key: "other", field_value: "x" }] }],
    ["there are no fields at all", {}],
    ["the pair has no value", { fields: [{ field_key: "dev_description" }] }],
    ["the value is a number", { dev_description: 5 }],
    ["the value is an object of an unknown shape", { dev_description: {} }],
    ["the rich text has no words but is not empty", richFields("", "", { is_empty: false })],
    ["the rich text says empty but has words", richFields("", "研发笔记", { is_empty: true })],
  ])("writes nothing when %s, and can be retried", async (_label, fields) => {
    const { store, client, sync } = fixture({ fields });
    expect(await sync.syncTicket({ ticket, masterUserId: "u1" })).toMatchObject({ status: "failed", error: expect.stringContaining("为避免覆盖") });
    expect(client.updateWorkitem).not.toHaveBeenCalled();
    expect(store.setMeegleSync).toHaveBeenCalledWith("card-1", expect.objectContaining({ projectKey: "p1", workitemId: "w1" }), expect.objectContaining({ status: "failed" }), expect.any(String));
    client.getWorkitemsWithRichText.mockResolvedValueOnce([{ id: "w1", fields: richFields("研发笔记") }]);
    expect((await sync.syncTicket({ ticket, masterUserId: "u1", force: true })).status).toBe("synced");
    expect(written(client)[0]!.markdown.startsWith("研发笔记\n\n")).toBe(true);
  });

  it.each([
    ["an automatic sync", false, "密码：Hunter2Secret", "password_assignment", "Hunter2Secret"],
    ["a manual retry of a card that was already written", true, "客户邮箱：jan@example.com", "customer_email", "jan@example.com"],
  ])("does not send an older card with sensitive content on %s", async (_label, force, text, rule, secret) => {
    const old = { ...content, symptom: { ...content.symptom, error: text } };
    const { store, client, sync } = fixture({ content: old, ...(force ? { meegle: { syncStatus: "synced", syncedRevision: 1 } } : {}) });
    const result = await sync.syncTicket({ ticket, masterUserId: "u1", force });
    expect(result).toMatchObject({ status: "failed", errorCode: "BUG_CARD_SENSITIVE_CONTENT", error: expect.stringContaining(`问题现象 ${rule}`) });
    expect(client.getWorkitemsWithRichText).not.toHaveBeenCalled();
    expect(client.updateWorkitem).not.toHaveBeenCalled();
    expect(store.setMeegleSync).toHaveBeenCalledWith("card-1", expect.objectContaining({ workitemId: "w1" }),
      { status: "failed", errorCode: "BUG_CARD_SENSITIVE_CONTENT", hits: [{ field: "symptom", rule }] }, expect.any(String));
    expect(JSON.stringify([result, store.setMeegleSync.mock.calls])).not.toContain(secret);
  });

  it("writes only a higher revision, and writes again on a manual retry", async () => {
    const { client, sync } = fixture({ revision: 2, meegle: { syncStatus: "synced", syncedRevision: 2 } });
    expect(await sync.syncTicket({ ticket, masterUserId: "u1" })).toEqual({ status: "skipped", reason: "up_to_date" });
    expect(client.updateWorkitem).not.toHaveBeenCalled();
    expect((await sync.syncTicket({ ticket, masterUserId: "u1", force: true })).status).toBe("synced");
    expect(client.updateWorkitem).toHaveBeenCalledTimes(1);
  });

  it("retries a failed sync on the next save even though the revision is unchanged", async () => {
    const { sync, client } = fixture({ meegle: { syncStatus: "failed", syncedRevision: 1 } });
    expect((await sync.syncTicket({ ticket, masterUserId: "u1" })).status).toBe("synced");
    expect(client.updateWorkitem).toHaveBeenCalledTimes(1);
  });

  it("marks the card 未同步 instead of throwing when Meegle fails", async () => {
    const { store, client, sync } = fixture();
    client.updateWorkitem.mockRejectedValueOnce(new MeegleAPIError("MEEGLE 500", 500));
    expect(await sync.syncTicket({ ticket, masterUserId: "u1" }))
      .toEqual({ status: "failed", errorCode: "MEEGLE_UNAVAILABLE", error: "暂时连不上 Meegle（MEEGLE_UNAVAILABLE）" });
    expect(store.setMeegleSync).toHaveBeenCalledWith("card-1", expect.objectContaining({ projectKey: "p1", workitemId: "w1" }), { status: "failed", errorCode: "MEEGLE_UNAVAILABLE" }, expect.any(String));
  });

  it.each([
    ["not bound", "client", new MeegleApplyError("MEEGLE_BINDING_REQUIRED", "Resolved user is missing SECRET"), "MEEGLE_BINDING_REQUIRED"],
    ["unknown user", "client", new MeegleApplyError("IDENTITY_NOT_FOUND", "SECRET"), "MEEGLE_BINDING_REQUIRED"],
    ["login expired", "client", new MeegleApplyError("MEEGLE_AUTH_REQUIRED", "SECRET"), "MEEGLE_AUTH_REQUIRED"],
    ["token refused", "read", new MeegleAuthenticationError("SECRET"), "MEEGLE_AUTH_REQUIRED"],
    ["no permission", "read", new MeegleAPIError("SECRET", 403), "MEEGLE_ACCESS_DENIED"],
    ["gone", "read", new MeegleAPIError("SECRET", 404), "MEEGLE_WORKITEM_NOT_FOUND"],
    ["too many requests", "write", new MeegleAPIError("SECRET", 429), "MEEGLE_RATE_LIMITED"],
    ["timeout", "read", new MeegleAPIError("SECRET", 408), "MEEGLE_UNAVAILABLE"],
    ["no network", "read", new TypeError("fetch failed"), "MEEGLE_UNAVAILABLE"],
    ["read refused", "read", new MeegleAPIError("SECRET", 400), "MEEGLE_READ_FAILED"],
    ["write refused", "write", new MeegleAPIError("SECRET", 400, { err_msg: "SECRET" }), "MEEGLE_WRITE_REFUSED"],
    ["anything else", "write", new Error("SECRET"), "BUG_CARD_SYNC_FAILED"],
  ])("shows a fixed text for %s, and keeps the original only in the log", async (_label, phase, error, errorCode) => {
    const { store, client } = fixture();
    if (phase === "read") client.getWorkitemsWithRichText.mockRejectedValueOnce(error);
    if (phase === "write") client.updateWorkitem.mockRejectedValueOnce(error);
    const log = vi.fn();
    const sync = createDevDescriptionSync({ store: store as never, fieldKeyForType: () => "dev_description", log: { ...logger, error: log } as never,
      createClient: async () => { if (phase === "client") throw error; return client as never; } });
    const result = await sync.syncTicket({ ticket, masterUserId: "u1", actionRunId: "run-7" });
    expect(result).toMatchObject({ status: "failed", errorCode });
    expect(JSON.stringify([result, store.setMeegleSync.mock.calls])).not.toMatch(/SECRET|fetch failed/);
    expect(log).toHaveBeenCalledWith(expect.objectContaining({ actionRunId: "run-7", cardId: "card-1", errorCode, message: error.message }), "BUG_CARD_SYNC_FAILED");
  });

  it("does not take a failed lookup for a ticket without a card", async () => {
    const { store, client } = fixture();
    store.getByTicket.mockRejectedValueOnce(new Error("db SECRET"));
    const log = vi.fn();
    const sync = createDevDescriptionSync({ store: store as never, createClient: async () => client as never, fieldKeyForType: () => "dev_description", log: { ...logger, error: log } as never });
    const result = await sync.syncTicket({ ticket, masterUserId: "u1", actionRunId: "run-8" });
    expect(result).toEqual({ status: "failed", errorCode: "BUG_CARD_LOOKUP_FAILED", error: expect.not.stringContaining("SECRET") });
    expect(log).toHaveBeenCalledWith(expect.objectContaining({ actionRunId: "run-8", message: "db SECRET" }), "BUG_CARD_SYNC_LOOKUP_FAILED");
    expect(client.updateWorkitem).not.toHaveBeenCalled();
  });

  it("does not read the field again when Meegle confirmed the write", async () => {
    const { client, sync } = fixture();
    await sync.syncTicket({ ticket, masterUserId: "u1" });
    expect(client.getWorkitemsWithRichText).toHaveBeenCalledTimes(1);
  });

  it("reads the field back when the answer is incomplete, and trusts only the revision found there", async () => {
    const back = (text: unknown) => [{ id: "w1", fields: { fields: [{ field_key: "dev_description", field_value: text }] } }];
    const run = async (after: unknown) => {
      const f = fixture({ revision: 2 });
      f.client.updateWorkitem.mockResolvedValueOnce({ confirmed: false });
      f.client.getWorkitemsWithRichText.mockResolvedValueOnce(back("")).mockResolvedValueOnce(back(after));
      return { ...f, result: await f.sync.syncTicket({ ticket, masterUserId: "u1" }) };
    };
    expect((await run({ doc_text: "—— Bug 卡片 r2（Octo 自动生成，请在工作台修改）——\n内容", is_empty: false })).result).toEqual({ status: "synced", revision: 2 });
    for (const after of ["", "—— Bug 卡片 r1（Octo 自动生成，请在工作台修改）——"]) {
      const { store, result } = await run(after);
      expect(result).toMatchObject({ status: "failed", error: expect.stringContaining("没有确认") });
      expect(store.setMeegleSync).not.toHaveBeenCalledWith("card-1", expect.anything(), expect.objectContaining({ status: "synced" }), expect.any(String));
    }
  });

  it.each([
    ["no Meegle auth", async () => { throw new MeegleApplyError("MEEGLE_AUTH_REQUIRED", "x"); }],
  ])("reports %s as a failure", async (_label, createClient) => {
    const { store } = fixture();
    const sync = createDevDescriptionSync({ store: store as never, createClient: createClient as never, fieldKeyForType: () => "dev_description" });
    expect(await sync.syncTicket({ ticket, masterUserId: "u1" })).toMatchObject({ status: "failed", errorCode: "MEEGLE_AUTH_REQUIRED" });
  });

  it("fails with a clear reason when the field key is not configured", async () => {
    const { store, client } = fixture();
    const sync = createDevDescriptionSync({ store: store as never, createClient: async () => client as never, fieldKeyForType: () => undefined });
    expect(await sync.syncTicket({ ticket, masterUserId: "u1" })).toMatchObject({ status: "failed", error: expect.stringContaining("Description2") });
    expect(client.updateWorkitem).not.toHaveBeenCalled();
  });

  it("skips quietly when there is no card or no workitem to write to", async () => {
    const none = fixture();
    none.store.getByTicket.mockResolvedValueOnce(undefined as never);
    expect(await none.sync.syncTicket({ ticket, masterUserId: "u1" })).toEqual({ status: "skipped", reason: "no_card" });
    const unlinked = fixture({ meegle: null });
    expect(await unlinked.sync.syncTicket({ ticket, masterUserId: "u1" })).toEqual({ status: "skipped", reason: "no_workitem" });
    expect(unlinked.client.updateWorkitem).not.toHaveBeenCalled();
  });

  it("links a card saved after the workitem was created through the ticket's Meegle link, then writes", async () => {
    const { store, client, sync } = fixture({ meegle: null, ticketLinks: ["https://meegle.example/p9/production_bug/detail/77"] });
    expect((await sync.syncTicket({ ticket, masterUserId: "u1" })).status).toBe("synced");
    expect(store.linkMeegle).toHaveBeenCalledWith("card-1", expect.objectContaining({ projectKey: "p9", typeKey: BUG_TYPE, workitemId: "77" }), expect.any(String));
    expect(client.getWorkitemsWithRichText).toHaveBeenCalledWith("p9", BUG_TYPE, ["77"]);
    expect(client.updateWorkitem).toHaveBeenCalledWith("p9", BUG_TYPE, "77", expect.any(Array));
  });

  it("finds the Production Bug among several Meegle links", async () => {
    const { store, client, sync } = fixture({ meegle: null, ticketLinks: [
      "https://meegle.example/p9/story/detail/76", `https://meegle.example/p9/${BUG_TYPE}/detail/77`] });
    expect((await sync.syncTicket({ ticket, masterUserId: "u1" })).status).toBe("synced");
    expect(store.linkMeegle).toHaveBeenCalledWith("card-1",
      expect.objectContaining({ workitemId: "77", link: `https://meegle.example/p9/${BUG_TYPE}/detail/77` }), expect.any(String));
    expect(client.updateWorkitem).toHaveBeenCalledWith("p9", BUG_TYPE, "77", expect.any(Array));
  });

  it("records when Meegle created the workitem, not when the card was linked", async () => {
    const { store, sync } = fixture({ meegle: null, ticketLinks: ["https://meegle.example/p9/production_bug/detail/77"], workitemCreatedAt: "2026-12-16T16:30:00.000Z" });
    expect((await sync.syncTicket({ ticket, masterUserId: "u1" })).status).toBe("synced");
    expect((store.linkMeegle.mock.calls[0]![1] as { createdAt?: string }).createdAt).toBeUndefined();
    expect(store.setMeegleCreatedAt).toHaveBeenCalledWith("card-1", "77", "2026-12-16T16:30:00.000Z");
  });

  it("corrects a date recorded wrongly before, and leaves a right one alone", async () => {
    const wrong = fixture({ meegle: { createdAt: "2026-12-21T03:00:00.000Z" }, workitemCreatedAt: "2026-12-16T16:30:00.000Z" });
    await wrong.sync.syncTicket({ ticket, masterUserId: "u1" });
    expect(wrong.store.setMeegleCreatedAt).toHaveBeenCalledWith("card-1", "w1", "2026-12-16T16:30:00.000Z");
    const right = fixture({ meegle: { createdAt: "2026-12-16T16:30:00.000Z" }, workitemCreatedAt: "2026-12-16T16:30:00.000Z" });
    await right.sync.syncTicket({ ticket, masterUserId: "u1" });
    expect(right.store.setMeegleCreatedAt).not.toHaveBeenCalled();
  });

  it.each([["missing", undefined], ["unreadable", "昨天"]])("still writes the card when the creation time is %s", async (_label, workitemCreatedAt) => {
    const { store, sync } = fixture({ ...(workitemCreatedAt ? { workitemCreatedAt } : {}) });
    expect((await sync.syncTicket({ ticket, masterUserId: "u1" })).status).toBe("synced");
    expect(store.setMeegleCreatedAt).not.toHaveBeenCalled();
  });

  it("still writes the card when the creation time cannot be stored", async () => {
    const { store, sync } = fixture({ workitemCreatedAt: "2026-12-16T16:30:00.000Z" });
    store.setMeegleCreatedAt.mockRejectedValueOnce(new Error("db"));
    expect((await sync.syncTicket({ ticket, masterUserId: "u1" })).status).toBe("synced");
  });

  it("uses the type id for a card linked earlier under the URL name", async () => {
    const { store, client } = fixture({ meegle: { typeKey: "production_bug" } });
    const fieldKeyForType = vi.fn((typeKey: string) => typeKey === BUG_TYPE ? "dev_description" : undefined);
    const sync = createDevDescriptionSync({ store: store as never, createClient: async () => client as never, fieldKeyForType });
    expect((await sync.syncTicket({ ticket, masterUserId: "u1" })).status).toBe("synced");
    expect(client.updateWorkitem).toHaveBeenCalledWith("p1", BUG_TYPE, "w1", expect.any(Array));
  });

  it("does not link a ticket whose Meegle link is not a Production Bug", async () => {
    const { store, sync } = fixture({ meegle: null, ticketLinks: ["https://meegle.example/p9/story/detail/77"] });
    expect(await sync.syncTicket({ ticket, masterUserId: "u1" })).toEqual({ status: "skipped", reason: "no_workitem" });
    expect(store.linkMeegle).not.toHaveBeenCalled();
  });

  it.each(["succeeds", "fails"])("writes the new workitem when the card is relinked while the old write is under way and %s", async (outcome) => {
    const { store, client, sync } = fixture();
    client.updateWorkitem.mockImplementationOnce(async () => {
      await store.linkMeegle("card-1", { projectKey: "p1", typeKey: BUG_TYPE, workitemId: "w2" });
      if (outcome === "fails") throw new MeegleAPIError("x", 500);
      return { confirmed: true };
    });
    expect(await sync.syncTicket({ ticket, masterUserId: "u1" })).toEqual({ status: "synced", revision: 1 });
    expect(client.updateWorkitem.mock.calls.map((call) => (call as unknown[])[2])).toEqual(["w1", "w2"]);
    expect(store.setMeegleSync).toHaveBeenLastCalledWith("card-1", expect.objectContaining({ workitemId: "w2" }), { status: "synced", revision: 1 }, expect.any(String));
  });

  it("stops after a few tries when the card keeps being relinked", async () => {
    const { store, client, sync } = fixture();
    store.setMeegleSync.mockResolvedValue(false);
    expect(await sync.syncTicket({ ticket, masterUserId: "u1" })).toMatchObject({ status: "failed", errorCode: "MEEGLE_WORKITEM_CHANGED" });
    expect(client.updateWorkitem.mock.calls.length).toBeLessThanOrEqual(3);
  });

  it("runs two syncs of one card one after the other", async () => {
    const { client, sync } = fixture({ revision: 2 });
    const order: string[] = [];
    client.updateWorkitem.mockImplementation((async () => { order.push("start"); await new Promise((resolve) => setTimeout(resolve, 20)); order.push("end"); return { confirmed: true }; }) as never);
    await Promise.all([sync.syncTicket({ ticket, masterUserId: "u1", force: true }), sync.syncTicket({ ticket, masterUserId: "u1", force: true })]);
    expect(order).toEqual(["start", "end", "start", "end"]);
  });
});
