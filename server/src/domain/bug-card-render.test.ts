import { bugCardSegmentStart, BUG_CARD_SEGMENT_END, renderBugCardSegment, replaceBugCardSegment, textOutsideBugCard, type RenderBugCardInput } from "./bug-card-render.js";
import { parseBugCardContent } from "./bug-card.js";
import { bugCardWith, leanBugCard, minimalBugCard, sampleBugCard, structuredBugCard } from "./bug-card-fixtures.js";

const card = parseBugCardContent(sampleBugCard);
const input = (content = card, extra: Partial<RenderBugCardInput> = {}): RenderBugCardInput => ({
  content, revision: 2, ticketNo: "TK-1001", savedByName: "小王", savedAt: "2026-12-21T02:30:00.000Z", workbenchUrl: "https://dsh.example/w?r=1", ...extra });

describe("bug card rendering for Meegle (C20, C52)", () => {
  it("renders the header and the three groups of modules in order, between the two markers", () => {
    const text = renderBugCardSegment(input(card, { priority: "P2" }));
    expect(text.startsWith(bugCardSegmentStart(2))).toBe(true);
    expect(text.endsWith(BUG_CARD_SEGMENT_END)).toBe(true);
    const order = [`# ${sampleBugCard.summary}`, "区域：EU ｜ 紧急度：P2 ｜ 1 项待确认 ｜ [在工作台查看和评审](https://dsh.example/w?r=1)",
      "## 一、问题", "### 1 定位信息", "### 2 问题现象", "### 3 复现步骤\n\n1. 新建出库单",
      "## 二、原因", "### 4 原因分析", "**根因**（把握程度：中）：", "**依据**：", "### 5 代码定位",
      "## 三、处理", "### 6 修复方案", "### 7 待确认事项（1 项待确认）", "来源：TK-1001 · r2 · 小王 · 2026-12-21 10:30"];
    const positions = order.map((part) => text.indexOf(part));
    expect(positions.every((at) => at >= 0)).toBe(true);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
  });

  it("writes lists with one sentence each, and leaves the SQL to the workbench", () => {
    const text = renderBugCardSegment(input());
    expect(text).toContain("- 相关单据：出库单 WH/OUT/01234（stock.picking #88120）");
    expect(text).toContain("1. 新建出库单\n2. 选 EMTC 仓库");
    expect(text).toContain("\n- EMTC 连接器的 shipment method，self pickup 的 is_default=true（查库 EU）");
    expect(text).not.toContain("SELECT");
    expect(text).toContain("**根因**（把握程度：中）：self pickup 最早录入，被自动设为默认\n\n**依据**：\n\n- ");
    expect(text).toContain("### 5 代码定位\n\n- `tw_sales_extra/models/delivery_carrier.py` · `_get_default_shipment_method` · 第 25 行（定制）  \n    决定带出哪条配置\n");
    expect(text).toContain("### 6 修复方案\n\n- 先确认：把正确方式设为默认后重做\n- 临时方案：建单后手工改回\n");
    expect(text).toContain("- EMTC 正确的默认承运方式 — 确定预期结果（找 仓库运营）");
    expect(text).not.toContain("未尝试");
    expect(text).not.toContain("|");
    expect(text).not.toMatch(/\n{3,}/);
  });

  it("writes the fix of a new card as plain sentences, with nothing titled (C39)", () => {
    const text = renderBugCardSegment(input(parseBugCardContent(leanBugCard)));
    expect(text).toContain(`### 6 修复方案\n\n- ${leanBugCard.fix.items.join("\n- ")}\n`);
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
    expect(text).toContain("### 4 原因分析\n\n**根因**（把握程度：低）：暂无法确定\n\n**依据**：\n\n- 工单原文，近两天 2 次，批次产品（工单，未验证）\n");
  });

  it("leaves out what a one-sentence fact, a gap or a partly known code location does not have", () => {
    const text = renderBugCardSegment(input(parseBugCardContent(bugCardWith((c) => {
      c.facts[0] = { source: "code", result: "单价由 _compute_price_unit 计算。" } as never;
      c.missing[0] = { what: "需要获取价格表，判断单价是否正确。", owner: "Support", status: "open" } as never;
      c.codeLocations[0] = { kind: "standard", method: "_compute_price_unit", note: "计算单价。" } as never;
    }))));
    expect(text).toContain("\n- 单价由 `_compute_price_unit` 计算。（查代码）\n");
    expect(text).toContain("- 需要获取价格表，判断单价是否正确。（找 Support）");
    expect(text).toContain("- `_compute_price_unit`（Odoo 标准）  \n    计算单价。");
    expect(text).not.toContain("undefined");
  });

  it("shows names and signs as written instead of letting Markdown act on them", () => {
    const text = renderBugCardSegment(input(parseBugCardContent(bugCardWith((c) => {
      c.summary = "ks_dashboard_ninja/__manifest__.py 里的 a*b*c";
      c.symptom.actual = "模板 {{创建者}} 显示 <b>x</b>\n第二行，见 sale_order.py，字段 is_default，已有 `__init__`";
      (c.symptom as Record<string, unknown>).error = "Traceback:\n  File \"a.py\"\n```\n__x__";
    }))));
    expect(text).toContain("# `ks_dashboard_ninja/__manifest__.py` 里的 `a*b*c`\n");
    expect(text).toContain("- 实际结果：模板 `{{`创建者}} 显示 `<b>x</b>`  \n    第二行，见 `sale_order.py`，字段 is_default，已有 `__init__`\n");
    expect(text).toContain("- 报错信息：\n\n```\nTraceback:\n  File \"a.py\"\n'''\n__x__\n```\n");
  });

  it("writes the conclusion, the premise, the code roles and the changes of the fix (C47-C57)", () => {
    const text = renderBugCardSegment(input(parseBugCardContent(structuredBugCard)));
    expect(text).toContain("\n\n**结论**（把握程度：中）：登录时下载了用不到的大型库。建议先改为按需加载。\n\n## 一、问题");
    expect(text).toContain("### 3 复现步骤\n\n前提：较慢的网络，清空浏览器缓存\n\n1. 打开 Odoo 并登录\n");
    expect(text).toContain("- **疑似位置** · `ks_dashboard_ninja/__manifest__.py` · `assets`（第三方）  \n    声明图表库\n- **建议修改处** · ");
    expect(text).toContain([
      "### 6 修复方案", "", "**修复思路**：登录时只加载必需内容，不改厂商源码。", "",
      "**改动 1：Dashboard Ninja**", "", "- 现状：图表库随登录包下载", "- 改法：分开加载：", "",
      "| 内容 | 什么时候加载 | 具体做法 |", "| --- | --- | --- |", "| 图表库 | 进入仪表盘时 | 加载完再创建图表 |", "| 打印库 |  | a｜b |", "",
      "- 注意：先确认导出用的是哪个文件", "- 验证：登录时不再下载图表库", "",
      "**改动 2：x2 审批**", "", "- 改法：LogicFlow 放进独立资源包", "",
      "**实施顺序**：", "", "1. 打印库", "2. 图表库", "",
      "**整体验收**：对比修改前后的 JS 传输量", "", "**暂不处理**：体积较小的模块", "",
    ].join("\n"));
    expect(text).not.toMatch(/\n{3,}/);
  });

  it("calls the place certain only with a certain cause, and says why there is no place", () => {
    const with_ = (change: (c: any) => void) => renderBugCardSegment(input(parseBugCardContent(bugCardWith(change as never, structuredBugCard))));
    expect(with_((c) => { c.rootCause.confidence = "high"; })).toContain("- **问题所在** · ");
    expect(with_((c) => { delete c.codeLocations; c.noCodeLocation = { reason: "not_found", note: "搜过 image_1920" }; })).toContain("### 5 代码定位\n\n- 查了没找到：搜过 image_1920\n");
    expect(with_((c) => { c.noCodeLocation = { reason: "not_found", note: "搜过 image_1920" }; })).not.toContain("查了没找到");
  });

  it("keeps the markers on lines of their own, or Markdown would join them to the text", () => {
    const lines = renderBugCardSegment(input()).split("\n");
    expect([lines[1], lines.at(-2)]).toEqual(["", ""]);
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
    expect(text).toContain("- 相关单据：\n    - EU｜出库单 WH/OUT/01234（stock.picking #88120）\n    - UK｜出库单 UK/OUT/9");
    expect(text).toContain("**本工单的其他问题**：\n\n- 发票抬头错（已由财务处理）");
    expect(text).toContain("区域：EU / UK ｜ ");
    expect(text).toContain("### 7 待确认事项\n\n- 【已确认】");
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

  it("keeps a card whose own text holds markers in one piece", () => {
    const content = parseBugCardContent(bugCardWith((c: any) => { c.fix.approach = `从 Meegle 复制：\n${bugCardSegmentStart(1)}\n旧内容\n${BUG_CARD_SEGMENT_END}`; }, structuredBugCard));
    const pasted = (revision: number) => renderBugCardSegment({
      content,
      revision, savedByName: "支持", savedAt: "2026-12-25T00:00:00.000Z",
    });
    const field = replaceBugCardSegment("研发笔记", pasted(1));
    expect(textOutsideBugCard(field).trim()).toBe("研发笔记");
    expect(replaceBugCardSegment(field, pasted(2))).toBe(`研发笔记\n\n${pasted(2)}`);
    expect(pasted(2)).toContain("旧内容");
  });

  it("tells the developers' text from our card, also after a broken segment", () => {
    expect(textOutsideBugCard(r2).trim()).toBe("");
    expect(textOutsideBugCard(`前\n\n${r2}\n\n后`).split(/\s+/)).toEqual(["前", "后"]);
    expect(textOutsideBugCard(`${bugCardSegmentStart(1)}\n旧卡片\n研发笔记：不能删\n\n${r2}`)).toContain("研发笔记：不能删");
  });
});
