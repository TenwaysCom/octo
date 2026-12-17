import { vi } from "vitest";
import { readMeegleRelated } from "./meegle-related.service.js";

const input = { masterUserId: "owner", actionRunId: "request-id", tickets: false, documents: false };
const ticketLink = "https://base.larksuite.com/base/app_1/table/tbl_1/record/rec_1";
const docLink = "https://team.larksuite.com/docx/abc";
const ref = { baseId: "app_1", tableId: "tbl_1", recordId: "rec_1" };
const syncedAt = "2026-12-17T04:20:00Z";

describe("Meegle linked Lark sources", () => {
  it("does not read either source by default or follow URLs from other domains, credentials or ports", async () => {
    const clientFor = vi.fn();
    const store = { findLarkBaseTicketByRecordId: vi.fn(), getLarkBaseTicketsForCleaning: vi.fn() };
    await expect(readMeegleRelated({ ...input, texts: [ticketLink, docLink] }, { clientFor, store })).resolves.toEqual({});
    const texts = [
      "http://team.larksuite.com/docx/a",
      "https://team.larksuite.com.other.example/docx/a",
      "https://user:private@team.larksuite.com/docx/a",
      "https://team.larksuite.com:5000/docx/a",
      "https://host.invalid/base/app_1?table=t&record=r",
      "https://host.invalid/link?ref=" + docLink,
      "https://team.larksuite.com/docx/abc%2Fanything",
      "https://team.larksuite.com/file/file_token",
      "https://team.larksuite.com/image/secret",
    ];
    await expect(readMeegleRelated({ ...input, texts, tickets: true, documents: true }, { clientFor, store }))
      .resolves.toEqual({ tickets: [], documents: [] });
    expect(clientFor).not.toHaveBeenCalled();
    expect(store.getLarkBaseTicketsForCleaning).not.toHaveBeenCalled();
  });

  it("deduplicates complete ticket refs and excludes deleted, mismatched and unrelated fields", async () => {
    const clientFor = vi.fn();
    const ticket = {
      ...ref, title: "Refund", ticketNumber: "113", ticketStatus: "Open", detailDescription: "Support a@example.com",
      syncedAt, sourceFields: { attachments: [{ token: "raw-token" }] }, requester: "private", shadowAi: {},
    };
    const store = { findLarkBaseTicketByRecordId: vi.fn(), getLarkBaseTicketsForCleaning: vi.fn().mockResolvedValue([
      { ...ticket, tableId: "other", title: "Wrong table" },
      { ...ticket, recordId: "deleted", deletedAt: syncedAt },
      ticket,
    ]) };
    const texts = [
      docLink, ticketLink, "https://tenant.larksuite.com/base/app_1?table=tbl_1&amp;record=rec_1",
      "https://tenant.larksuite.com/base/app_1?table=tbl_1&record=deleted",
      "https://tenant.larksuite.com/base/app_1?record=ambiguous",
    ];
    const result = await readMeegleRelated({ ...input, tickets: true, texts }, { clientFor, store });
    expect(clientFor).not.toHaveBeenCalled();
    expect(store.getLarkBaseTicketsForCleaning).toHaveBeenCalledWith([ref, { ...ref, recordId: "deleted" }]);
    expect(result).toEqual({
      tickets: [{ ...ref, title: "Refund", ticketNumber: "113", status: "Open", description: "Support [EMAIL]", syncedAt }],
      unavailable: ["tickets"],
    });
  });

  it("uses the current user for linked docx and Wiki text only and isolates partial failures", async () => {
    const readDocumentText = vi.fn()
      .mockResolvedValueOnce("Accept ![photo](https://host/image.png) orders")
      .mockResolvedValueOnce("UK wiki")
      .mockRejectedValueOnce(new Error("private SDK error"));
    const clientFor = vi.fn().mockResolvedValue({ readDocumentText });
    const store = { findLarkBaseTicketByRecordId: vi.fn(), getLarkBaseTicketsForCleaning: vi.fn() };
    const texts = [
      ticketLink, docLink + "?token=signed", "[doc](" + docLink + "#fragment)",
      "参考 https://tenant.feishu.cn/wiki/node。", "https://tenant.larksuite.com/docx/restricted",
    ];
    const result = await readMeegleRelated({ ...input, documents: true, texts }, { clientFor, store });
    expect(clientFor).toHaveBeenCalledWith("owner", "request-id");
    expect(readDocumentText.mock.calls).toEqual([["docx", "abc"], ["wiki", "node"], ["docx", "restricted"]]);
    expect(store.getLarkBaseTicketsForCleaning).not.toHaveBeenCalled();
    expect(result).toEqual({
      documents: [
        { url: docLink, text: expect.stringMatching(/^Accept.*orders$/) },
        { url: "https://tenant.feishu.cn/wiki/node", text: "UK wiki" },
      ],
      unavailable: ["documents"],
    });
    expect(JSON.stringify(result)).not.toMatch(/signed|image\.png|private|fragment/);
  });

  it("accepts Base link aliases and resolves a missing table only for a unique matching record", async () => {
    const store = {
      findLarkBaseTicketByRecordId: vi.fn()
        .mockResolvedValueOnce(ref)
        .mockResolvedValueOnce({ ...ref, baseId: "wrong", recordId: "rec_2" })
        .mockResolvedValueOnce(undefined),
      getLarkBaseTicketsForCleaning: vi.fn().mockResolvedValue([{ ...ref, title: "Returned", syncedAt }]),
    };
    const texts = [
      "https://tenant.sg.larksuite.com/base/app_1?record=rec_1",
      "https://tenant.sg.larksuite.com/base/app_1?record=rec_2",
      "https://tenant.sg.larksuite.com/base/app_1?record=ambiguous",
      "https://tenant.sg.larksuite.com/base/app_1/table/tbl_1?recordId=rec_1",
      "https://tenant.sg.larksuite.com/base/app_1?tableId=tbl_1&record_id=rec_1",
      "https://tenant.sg.larksuite.com/#/base/app_1?tbl=tbl_1&record=rec_1",
      "https://tenant.sg.larksuite.com/base?appId=app_1&table_id=tbl_1&recordId=rec_1",
      "https://tenant.sg.larksuite.com/base/app_1?table=tbl_1&tableId=other&record=rec_1",
      "https://tenant.sg.larksuite.com/record/wiki_id?appId=app_1&table=tbl_1&record=wrong",
    ];
    const result = await readMeegleRelated({ ...input, tickets: true, texts }, { store });
    expect(store.findLarkBaseTicketByRecordId.mock.calls).toEqual([["rec_1"], ["rec_2"], ["ambiguous"]]);
    expect(store.getLarkBaseTicketsForCleaning).toHaveBeenCalledWith([ref]);
    expect(result).toEqual({ tickets: [{ ...ref, title: "Returned", syncedAt }], unavailable: ["tickets"] });
  });

  it("shares a single timeout across credentials and document reads while keeping completed text", async () => {
    vi.useFakeTimers();
    try {
      const readDocumentText = vi.fn()
        .mockResolvedValueOnce("Ready")
        .mockReturnValueOnce(new Promise(() => {}));
      const clientFor = vi.fn().mockImplementation(() => new Promise(resolve =>
        setTimeout(() => resolve({ readDocumentText }), 3000)));
      const result = readMeegleRelated({ ...input, documents: true, texts: [docLink, docLink + "2"] }, { clientFor });
      await vi.advanceTimersByTimeAsync(4500);
      await expect(result).resolves.toEqual({ documents: [{ url: docLink, text: "Ready" }], unavailable: ["documents"] });
      const lateClient = vi.fn().mockImplementation(() => new Promise(resolve =>
        setTimeout(() => resolve({ readDocumentText }), 6000)));
      const blocked = readMeegleRelated({ ...input, documents: true, texts: [docLink] }, { clientFor: lateClient });
      await vi.advanceTimersByTimeAsync(4500);
      await expect(blocked).resolves.toEqual({ documents: [], unavailable: ["documents"] });
      await vi.advanceTimersByTimeAsync(1500);
      expect(readDocumentText).toHaveBeenCalledTimes(2);
    } finally { vi.useRealTimers(); }
  });

  it("reports missing permission and store errors without leaking details or claiming no links", async () => {
    const clientFor = vi.fn().mockRejectedValue(new Error("secret"));
    const store = { findLarkBaseTicketByRecordId: vi.fn(), getLarkBaseTicketsForCleaning: vi.fn().mockRejectedValue(new Error("sensitive")) };
    await expect(readMeegleRelated({ ...input, tickets: true, documents: true, texts: [ticketLink, docLink] }, { clientFor, store }))
      .resolves.toEqual({ tickets: [], documents: [], unavailable: ["tickets", "documents"] });
  });

  it("reports unsupported legacy links and never falls back to external fetch", async () => {
    const clientFor = vi.fn();
    const texts = ["https://team.larksuite.com/doc/legacy"];
    await expect(readMeegleRelated({ ...input, documents: true, texts }, { clientFor }))
      .resolves.toEqual({ documents: [], unavailable: ["documents"] });
    expect(clientFor).not.toHaveBeenCalled();
  });

  it("bounds source count and text length and marks both sections as incomplete", async () => {
    const readDocumentText = vi.fn().mockResolvedValue("x".repeat(7999) + "🙂");
    const clientFor = vi.fn().mockResolvedValue({ readDocumentText });
    const store = {
      findLarkBaseTicketByRecordId: vi.fn(),
      getLarkBaseTicketsForCleaning: vi.fn().mockImplementation((refs: typeof ref[]) =>
        refs.map(item => ({ ...item, title: "Help", detailDescription: "z".repeat(5000), syncedAt }))),
    };
    const texts = Array.from({ length: 6 }, (_, i) => ticketLink + i + "\n" + docLink + i);
    const result = await readMeegleRelated({ ...input, tickets: true, documents: true, texts }, { clientFor, store });
    expect(result.tickets).toHaveLength(5);
    expect(result.tickets?.[0].description).toHaveLength(2000);
    expect(readDocumentText).toHaveBeenCalledTimes(3);
    expect(result.documents?.[0].text).toBe("x".repeat(7999));
    expect(result.truncated).toEqual(["tickets", "documents"]);
  });
});
