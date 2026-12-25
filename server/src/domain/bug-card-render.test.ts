import { bugCardSegmentStart, BUG_CARD_SEGMENT_END, isOnlyBugCardSegment, renderBugCardSegment, replaceBugCardSegment, type RenderBugCardInput } from "./bug-card-render.js";
import { parseBugCardContent } from "./bug-card.js";
import { bugCardWith, leanBugCard, minimalBugCard, sampleBugCard } from "./bug-card-fixtures.js";

const card = parseBugCardContent(sampleBugCard);
const input = (content = card, extra: Partial<RenderBugCardInput> = {}): RenderBugCardInput => ({
  content, revision: 2, ticketNo: "TK-1001", savedByName: "小王", savedAt: "2026-12-21T02:30:00.000Z", workbenchUrl: "https://dsh.example/w?r=1", ...extra });

describe("bug card Dev Description rendering (C20)", () => {
  it("renders the header and the three groups of modules in order, between the two markers", () => {
    const text = renderBugCardSegment(input(card, { priority: "P2" }));
    expect(text.startsWith(bugCardSegmentStart(2))).toBe(true);
    expect(text.endsWith(BUG_CARD_SEGMENT_END)).toBe(true);
    const order = ["在工作台查看和评审", `# ${sampleBugCard.summary}`, "区域：EU ｜ 紧急度：P2 ｜ ⚠ 1 项待确认",
      "## 一、问题", "### 1 定位信息", "### 2 问题现象", "### 3 复现步骤\n1. 新建出库单",
      "## 二、原因", "### 4 原因分析", "- 根因：", "（把握程度：中）", "- 依据：", "### 5 代码定位",
      "## 三、处理", "### 6 修复方案", "### 7 待确认事项（1 项待确认）", "来源：TK-1001 · r2 · 小王 · 2026-12-21 10:30"];
    const positions = order.map((part) => text.indexOf(part));
    expect(positions.every((at) => at >= 0)).toBe(true);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
  });

  it("writes states as 【】 text, lists instead of tables, and SQL as an indented block", () => {
    const text = renderBugCardSegment(input());
    expect(text).toContain("- 相关单据：出库单 WH/OUT/01234（stock.picking #88120）");
    expect(text).toContain("1. 新建出库单\n2. 选 EMTC 仓库");
    expect(text).toContain("  - EMTC 连接器的 shipment method，self pickup 的 is_default=true（查库 EU）");
    expect(text).toContain("\n        SELECT id, is_default FROM delivery_carrier_shipment_method WHERE carrier_id = 37\n");
    expect(text).toContain("- 根因：self pickup 最早录入，被自动设为默认（把握程度：中）\n- 依据：\n");
    expect(text).toContain("### 5 代码定位\n- tw_sales_extra/models/delivery_carrier.py · _get_default_shipment_method · 第 25 行（定制）\n  决定带出哪条配置\n");
    expect(text).toContain("### 6 修复方案\n- 先确认：把正确方式设为默认后重做\n- 临时方案：建单后手工改回\n");
    expect(text).toContain("- EMTC 正确的默认承运方式 — 确定预期结果（找 仓库运营）");
    expect(text).not.toContain("未尝试");
    expect(text).not.toContain("|");
    expect(text).not.toMatch(/\n{3,}/);
  });

  it("writes the fix of a new card as plain sentences, with nothing titled (C39)", () => {
    const text = renderBugCardSegment(input(parseBugCardContent(leanBugCard)));
    expect(text).toContain(`### 6 修复方案\n- ${leanBugCard.fix.items.join("\n- ")}\n`);
    for (const gone of ["支持证据", "如何确认根因", "已验证事实", "代码修改", "验收"]) expect(text).not.toContain(gone);
  });

  it("leaves out empty fields and modules, and says when there is no document number", () => {
    const text = renderBugCardSegment(input(parseBugCardContent(bugCardWith((c) => { delete (c.rootCause as Record<string, unknown>).verify; }, minimalBugCard)), { workbenchUrl: undefined }));
    expect(text).toContain("- 相关单据：暂无（见待确认事项）");
    expect(text).not.toContain("代码定位");
    expect(text).not.toContain("复现步骤");
    expect(text).not.toContain("修复方案");
    expect(text).not.toContain("菜单路径");
    expect(text).not.toContain("影响范围");
    expect(text).not.toContain("在工作台查看");
    expect(text).toContain("### 4 原因分析\n- 根因：暂无法确定（把握程度：低）\n- 依据：\n  - 工单原文，近两天 2 次，批次产品（工单，未验证）\n");
  });

  it("leaves out what a one-sentence fact, a gap or a partly known code location does not have", () => {
    const text = renderBugCardSegment(input(parseBugCardContent(bugCardWith((c) => {
      c.facts[0] = { source: "code", result: "单价由 _compute_price_unit 计算。" } as never;
      c.missing[0] = { what: "需要获取价格表，判断单价是否正确。", owner: "Support", status: "open" } as never;
      c.codeLocations[0] = { kind: "standard", method: "_compute_price_unit", note: "计算单价。" } as never;
    }))));
    expect(text).toContain("  - 单价由 _compute_price_unit 计算。（查代码）\n");
    expect(text).toContain("- 需要获取价格表，判断单价是否正确。（找 Support）");
    expect(text).toContain("- _compute_price_unit（Odoo 标准）\n  计算单价。");
    expect(text).not.toContain("undefined");
  });

  it("marks documents by region when the card covers several, and lists the other issues", () => {
    const content = parseBugCardContent(bugCardWith((c) => {
      c.scope.regions = ["eu", "uk"];
      c.location.records.push({ region: "uk", docType: "出库单", number: "UK/OUT/9" } as never);
      c.location.records[0]!.region = "eu" as never;
      c.otherIssues = [{ text: "发票抬头错", handled: "已由财务处理" }] as never;
      c.missing[0]!.status = "done";
    }));
    const text = renderBugCardSegment(input(content));
    expect(text).toContain("- 相关单据：\n  - EU｜出库单 WH/OUT/01234（stock.picking #88120）\n  - UK｜出库单 UK/OUT/9");
    expect(text).toContain("本工单另有 1 个问题：\n- 发票抬头错（已由财务处理）");
    expect(text).toContain("区域：EU / UK\n");
    expect(text).toContain("### 7 待确认事项\n- 【已确认】");
  });
});

describe("replacing the Octo segment", () => {
  const r2 = renderBugCardSegment(input());
  const r3 = renderBugCardSegment(input(card, { revision: 3 }));

  it("fills an empty field", () => {
    expect(replaceBugCardSegment("", r2)).toBe(r2);
  });

  it("appends after the developers' text when there is no segment yet", () => {
    expect(replaceBugCardSegment("研发笔记：先看库存\n", r2)).toBe(`研发笔记：先看库存\n\n${r2}`);
  });

  it("replaces only the segment and keeps the text before and after it", () => {
    const field = `前面的笔记\n\n${r2}\n\n后面的结论：已修复`;
    const next = replaceBugCardSegment(field, r3);
    expect(next).toBe(`前面的笔记\n\n${r3}\n\n后面的结论：已修复`);
    expect(next).not.toContain("r2（");
  });

  it("is stable when the same revision is written again", () => {
    const once = replaceBugCardSegment("笔记", r2);
    expect(replaceBugCardSegment(once, r2)).toBe(once);
  });

  it("appends a fresh segment, and keeps everything else, when a marker was deleted", () => {
    const broken = `笔记\n${r2.replace(BUG_CARD_SEGMENT_END, "")}`;
    const next = replaceBugCardSegment(broken, r3);
    expect(next.startsWith(broken.replace(/\s+$/, ""))).toBe(true);
    expect(next.endsWith(r3)).toBe(true);
  });

  it("keeps the developers' notes over repeated syncs after an end marker was lost", () => {
    const broken = `${bugCardSegmentStart(1)}\n旧卡片\n研发笔记：不能删`;
    const once = replaceBugCardSegment(broken, r2);
    expect(once).toBe(`${broken}\n\n${r2}`);
    expect(replaceBugCardSegment(once, r3)).toBe(`${broken}\n\n${r3}`);
    expect(replaceBugCardSegment(`${once}\n\n后面的结论`, r3)).toBe(`${broken}\n\n${r3}\n\n后面的结论`);
  });

  it("does not take a broken segment, notes and a complete segment for our card alone", () => {
    expect(isOnlyBugCardSegment(r2)).toBe(true);
    expect(isOnlyBugCardSegment(`${bugCardSegmentStart(1)}\n旧卡片\n研发笔记：不能删\n\n${r2}`)).toBe(false);
  });
});
