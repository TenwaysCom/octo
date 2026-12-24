import { vi } from "vitest";
import { buildBugCardWorkbenchUrl, createDevDescriptionSync, parseMeegleWorkitemLink } from "./bug-card-meegle.service.js";
import { BUG_CARD_SEGMENT_END } from "../../domain/bug-card-render.js";
import { parseBugCardContent } from "../../domain/bug-card.js";
import { sampleBugCard } from "../../domain/bug-card-fixtures.js";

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
const BUG_TYPE = "6932e40429d1cd8aac635c82";

function fixture(options: { revision?: number; meegle?: Record<string, unknown> | null; field?: unknown; fields?: Record<string, unknown>; ticketLinks?: string[]; workitemCreatedAt?: string } = {}) {
  let card = {
    card: { id: "card-1", ticketNo: "TK-1", currentRevision: options.revision ?? 1,
      ...(options.meegle === null ? {} : { meegle: { projectKey: "p1", typeKey: "6932e40429d1cd8aac635c82", workitemId: "w1", ...options.meegle } }) },
    current: { content, savedByName: "小王", savedAt: "2026-12-21T02:30:00.000Z" },
  };
  const store = {
    getByTicket: vi.fn(async () => card),
    findTicketMeegleLinks: vi.fn(async () => options.ticketLinks ?? []),
    findTicketPriority: vi.fn(async () => "P1"),
    linkMeegle: vi.fn(async (_id: string, link: { projectKey: string; typeKey: string; workitemId: string }) => {
      card = { ...card, card: { ...card.card, meegle: { ...link } } } as typeof card;
    }),
    setMeegleSync: vi.fn(async () => undefined),
    setMeegleCreatedAt: vi.fn(async () => undefined),
  };
  const client = {
    getWorkitemDetails: vi.fn(async () => [{ id: "w1", ...(options.workitemCreatedAt ? { createdAt: options.workitemCreatedAt } : {}), fields: options.fields ?? { fields: [{ field_key: "dev_description", field_value: "field" in options ? options.field : "" }] } }]),
    updateWorkitem: vi.fn(async () => ({ confirmed: true })),
  };
  const sync = createDevDescriptionSync({ store: store as never, createClient: async () => client as never, fieldKeyForType: () => "dev_description", now: () => "2026-12-21T03:00:00.000Z" });
  return { store, client, sync };
}
const written = (client: ReturnType<typeof fixture>["client"]) => (client.updateWorkitem.mock.calls[0] as unknown[])[3] as Array<{ fieldKey: string; fieldValue: string }>;

describe("Dev Description sync", () => {
  it("writes the card into an empty Dev Description and records the revision", async () => {
    const { store, client, sync } = fixture();
    expect(await sync.syncTicket({ ticket, masterUserId: "u1" })).toEqual({ status: "synced", revision: 1 });
    expect(client.updateWorkitem).toHaveBeenCalledWith("p1", "6932e40429d1cd8aac635c82", "w1", expect.any(Array));
    expect(written(client)[0]!.fieldKey).toBe("dev_description");
    expect(written(client)[0]!.fieldValue).toContain("—— Bug 卡片 r1");
    expect(written(client)[0]!.fieldValue).toContain("紧急度：P1");
    expect(store.setMeegleSync).toHaveBeenCalledWith("card-1", { status: "synced", revision: 1 }, "2026-12-21T03:00:00.000Z");
  });

  it("keeps what the developers wrote around the old segment", async () => {
    const old = `开头笔记\n\n—— Bug 卡片 r1（Octo 自动生成，请在工作台修改）——\n旧内容\n${BUG_CARD_SEGMENT_END}\n\n结尾结论`;
    const { client, sync } = fixture({ revision: 2, meegle: { syncStatus: "synced", syncedRevision: 1 }, field: old });
    expect((await sync.syncTicket({ ticket, masterUserId: "u1" })).status).toBe("synced");
    const text = written(client)[0]!.fieldValue;
    expect(text.startsWith("开头笔记\n\n—— Bug 卡片 r2")).toBe(true);
    expect(text.endsWith(`${BUG_CARD_SEGMENT_END}\n\n结尾结论`)).toBe(true);
    expect(text).not.toContain("旧内容");
  });

  it("reads a field value wrapped as { value }", async () => {
    const { client, sync } = fixture({ field: { value: "研发笔记" } });
    await sync.syncTicket({ ticket, masterUserId: "u1" });
    expect(written(client)[0]!.fieldValue.startsWith("研发笔记\n\n—— Bug 卡片 r1")).toBe(true);
  });

  it.each([
    ["a rich text object", { doc: "[]", doc_text: "研发自己写的", doc_html: "<p>研发自己写的</p>", is_empty: false }],
    ["a serialized document", JSON.stringify([{ type: "paragraph", children: [{ text: "研发自己写的" }] }])],
    ["our card plus a developer's line", { doc_text: `—— Bug 卡片 r1（Octo 自动生成，请在工作台修改）——\n旧\n${BUG_CARD_SEGMENT_END}\n研发补充`, is_empty: false }],
    ["our card plus a picture", { doc_text: `—— Bug 卡片 r1（Octo 自动生成，请在工作台修改）——\n旧\n${BUG_CARD_SEGMENT_END}`, doc_html: "<p>x</p><img src='a.png'>", is_empty: false }],
  ])("writes nothing over %s and says why", async (_label, field) => {
    const { store, client, sync } = fixture({ field });
    expect(await sync.syncTicket({ ticket, masterUserId: "u1" })).toMatchObject({ status: "failed", error: expect.stringContaining("为避免覆盖") });
    expect(client.updateWorkitem).not.toHaveBeenCalled();
    expect(store.setMeegleSync).toHaveBeenCalledWith("card-1", expect.objectContaining({ status: "failed" }), expect.any(String));
  });

  it.each([
    ["an empty rich text object", { doc: "[]", doc_text: "", doc_html: "", is_empty: true }],
    ["null", null],
    ["a rich text object holding only our card", { doc: "[{}]", doc_text: `—— Bug 卡片 r1（Octo 自动生成，请在工作台修改）——\n旧内容\n${BUG_CARD_SEGMENT_END}`, is_empty: false }],
  ])("writes the card over %s", async (_label, field) => {
    const { client, sync } = fixture({ revision: 2, field });
    expect((await sync.syncTicket({ ticket, masterUserId: "u1" })).status).toBe("synced");
    expect(written(client)[0]!.fieldValue.startsWith("—— Bug 卡片 r2")).toBe(true);
  });

  it.each([
    ["a field map", { dev_description: "研发笔记" }],
    ["a nested field map", { fields: { dev_description: "研发笔记" } }],
    ["a nested pair array", { fields: { fields: [{ field_key: "dev_description", field_value: "研发笔记" }] } }],
    ["key / value pairs", { work_item_fields: [{ key: "dev_description", value: "研发笔记" }] }],
  ])("keeps the developers' notes when Meegle returns %s", async (_label, fields) => {
    const { client, sync } = fixture({ fields });
    expect((await sync.syncTicket({ ticket, masterUserId: "u1" })).status).toBe("synced");
    expect(written(client)[0]!.fieldValue.startsWith("研发笔记\n\n—— Bug 卡片 r1")).toBe(true);
  });

  it.each([
    ["the field is not in the pair array", { fields: [{ field_key: "other", field_value: "x" }] }],
    ["the field is not in the map", { other: "x" }],
    ["there are no fields at all", {}],
    ["the pair has no value", { fields: [{ field_key: "dev_description" }] }],
    ["the map entry is undefined", { dev_description: undefined }],
    ["the value is a number", { dev_description: 5 }],
    ["the value is an object of an unknown shape", { dev_description: {} }],
    ["the rich text has no words but is not empty", { dev_description: { doc_text: "", is_empty: false } }],
    ["the rich text says empty but has words", { dev_description: { doc_text: "研发笔记", is_empty: true } }],
  ])("writes nothing when %s, and can be retried", async (_label, fields) => {
    const { store, client, sync } = fixture({ fields });
    expect(await sync.syncTicket({ ticket, masterUserId: "u1" })).toMatchObject({ status: "failed", error: expect.stringContaining("为避免覆盖") });
    expect(client.updateWorkitem).not.toHaveBeenCalled();
    expect(store.setMeegleSync).toHaveBeenCalledWith("card-1", expect.objectContaining({ status: "failed" }), expect.any(String));
    client.getWorkitemDetails.mockResolvedValueOnce([{ id: "w1", fields: { dev_description: "研发笔记" } }]);
    expect((await sync.syncTicket({ ticket, masterUserId: "u1", force: true })).status).toBe("synced");
    expect(written(client)[0]!.fieldValue.startsWith("研发笔记\n\n")).toBe(true);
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
    client.updateWorkitem.mockRejectedValueOnce(new Error("MEEGLE 500"));
    expect(await sync.syncTicket({ ticket, masterUserId: "u1" })).toEqual({ status: "failed", error: "MEEGLE 500" });
    expect(store.setMeegleSync).toHaveBeenCalledWith("card-1", { status: "failed", error: "MEEGLE 500" }, expect.any(String));
  });

  it("does not read the field again when Meegle confirmed the write", async () => {
    const { client, sync } = fixture();
    await sync.syncTicket({ ticket, masterUserId: "u1" });
    expect(client.getWorkitemDetails).toHaveBeenCalledTimes(1);
  });

  it("reads the field back when the answer is incomplete, and trusts only the revision found there", async () => {
    const back = (text: unknown) => [{ id: "w1", fields: { fields: [{ field_key: "dev_description", field_value: text }] } }];
    const run = async (after: unknown) => {
      const f = fixture({ revision: 2 });
      f.client.updateWorkitem.mockResolvedValueOnce({ confirmed: false });
      f.client.getWorkitemDetails.mockResolvedValueOnce(back("")).mockResolvedValueOnce(back(after));
      return { ...f, result: await f.sync.syncTicket({ ticket, masterUserId: "u1" }) };
    };
    expect((await run({ doc_text: "—— Bug 卡片 r2（Octo 自动生成，请在工作台修改）——\n内容", is_empty: false })).result).toEqual({ status: "synced", revision: 2 });
    for (const after of ["", "—— Bug 卡片 r1（Octo 自动生成，请在工作台修改）——"]) {
      const { store, result } = await run(after);
      expect(result).toMatchObject({ status: "failed", error: expect.stringContaining("没有确认") });
      expect(store.setMeegleSync).not.toHaveBeenCalledWith("card-1", expect.objectContaining({ status: "synced" }), expect.any(String));
    }
  });

  it.each([
    ["no Meegle auth", async () => { throw new Error("MEEGLE_AUTH_REQUIRED"); }],
  ])("reports %s as a failure", async (_label, createClient) => {
    const { store } = fixture();
    const sync = createDevDescriptionSync({ store: store as never, createClient: createClient as never, fieldKeyForType: () => "dev_description" });
    expect(await sync.syncTicket({ ticket, masterUserId: "u1" })).toMatchObject({ status: "failed", error: "MEEGLE_AUTH_REQUIRED" });
  });

  it("fails with a clear reason when the field key is not configured", async () => {
    const { store, client } = fixture();
    const sync = createDevDescriptionSync({ store: store as never, createClient: async () => client as never, fieldKeyForType: () => undefined });
    expect(await sync.syncTicket({ ticket, masterUserId: "u1" })).toMatchObject({ status: "failed", error: expect.stringContaining("Dev Description") });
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
    expect(client.getWorkitemDetails).toHaveBeenCalledWith("p9", BUG_TYPE, ["77"]);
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

  it("runs two syncs of one card one after the other", async () => {
    const { client, sync } = fixture({ revision: 2 });
    const order: string[] = [];
    client.updateWorkitem.mockImplementation((async () => { order.push("start"); await new Promise((resolve) => setTimeout(resolve, 20)); order.push("end"); return { confirmed: true }; }) as never);
    await Promise.all([sync.syncTicket({ ticket, masterUserId: "u1", force: true }), sync.syncTicket({ ticket, masterUserId: "u1", force: true })]);
    expect(order).toEqual(["start", "end", "start", "end"]);
  });
});
