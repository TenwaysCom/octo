/** Bug card content v2 samples shared by Octo's tests (decision log C9-C22); the plugin keeps the same pair. */

/** A complete card in the older shape (cited facts, titled fix parts), still readable and saveable: every check passes, with a database fact behind a medium confidence. */
export const sampleBugCard = {
  summary: "出库单选 EMTC 仓库后，Delivery Methods 自动带出 self pickup",
  scope: { regions: ["eu"] },
  location: {
    records: [{ docType: "出库单", number: "WH/OUT/01234", model: "stock.picking", recordId: "88120" }] as Array<{ region?: string; docType?: string; number: string; model?: string; recordId?: string }>,
    menuPath: "库存 → 出库单 → 新建",
  },
  symptom: { actual: "Delivery Methods = self pickup", expected: "带出 EMTC 实际使用的承运方式" },
  repro: { status: "not_tried", steps: ["新建出库单", "选 EMTC 仓库", "看 Delivery Methods"] },
  facts: [
    { source: "code", checked: "_get_default_shipment_method", result: "取连接器下 is_default=True 的配置" },
    { source: "db", region: "eu", checked: "EMTC 连接器的 shipment method", result: "self pickup 的 is_default=true", sql: "SELECT id, is_default FROM delivery_carrier_shipment_method WHERE carrier_id = 37" },
  ],
  rootCause: { hypothesis: "self pickup 最早录入，被自动设为默认", confidence: "medium", evidence: [1, 2], verify: "把正确方式设为默认后重做" },
  codeLocations: [{ kind: "custom", module: "tw_sales_extra", path: "models/delivery_carrier.py", method: "_get_default_shipment_method", line: 25, note: "决定带出哪条配置" }],
  fix: { workaround: "建单后手工改回" },
  missing: [{ what: "EMTC 正确的默认承运方式", why: "确定预期结果", owner: "仓库运营", status: "open" }],
};

/** The same problem as written since C37-C40: steps alone, a cause sentence with its facts, and a fix of short sentences. */
export const leanBugCard = {
  summary: sampleBugCard.summary, scope: sampleBugCard.scope, location: sampleBugCard.location, symptom: sampleBugCard.symptom,
  repro: { steps: sampleBugCard.repro.steps },
  facts: [
    { source: "code", result: "_get_default_shipment_method 取连接器下 is_default=True 的配置" },
    { source: "db", region: "eu", result: "EMTC 连接器里 self pickup 的 is_default=true", sql: "SELECT id, is_default FROM delivery_carrier_shipment_method WHERE carrier_id = 37" },
  ],
  rootCause: { hypothesis: "选 EMTC 仓库 → _get_default_shipment_method 取默认配置 → 带出 self pickup", confidence: "medium" },
  codeLocations: [{ kind: "custom", path: "tw_sales_extra/models/delivery_carrier.py", method: "_get_default_shipment_method", line: 25, note: "决定带出哪条配置" }],
  fix: { items: ["`_get_default_shipment_method` 里，仓库指定了承运方式时，从取默认配置改成取仓库的承运方式。", "修好之前，建单后手工改回。"] },
  missing: [{ what: "需要确认 EMTC 正确的默认承运方式，用来确定预期结果。", owner: "仓库运营", status: "open" }],
}

/** The shape since C47-C57: a conclusion, a premise, code roles, and a fix made of changes with a table. */
export const structuredBugCard = {
  ...leanBugCard,
  conclusion: "登录时下载了用不到的大型库。建议先改为按需加载。",
  repro: { preconditions: "较慢的网络，清空浏览器缓存", steps: ["打开 Odoo 并登录", "页面一直空白"] },
  codeLocations: [
    { role: "cause", kind: "third_party", path: "ks_dashboard_ninja/__manifest__.py", method: "assets", note: "声明图表库" },
    { role: "change", kind: "custom", path: "tw_assets_lazy/__manifest__.py", note: "在这里移出登录包" },
  ],
  fix: {
    approach: "登录时只加载必需内容，不改厂商源码。",
    changes: [
      { title: "Dashboard Ninja", current: "图表库随登录包下载", how: "分开加载：", table: { columns: ["内容", "什么时候加载", "具体做法"], rows: [["图表库", "进入仪表盘时", "加载完再创建图表"], ["打印库", "", "a|b"]] }, caution: "先确认导出用的是哪个文件", verify: "登录时不再下载图表库" },
      { title: "x2 审批", how: "LogicFlow 放进独立资源包" },
    ],
    order: ["打印库", "图表库"], acceptance: "对比修改前后的 JS 传输量", later: "体积较小的模块",
  },
};

/** The smallest card that saves: only the Ticket text, a low confidence, and the gaps listed. */
export const minimalBugCard = {
  summary: "发货单数量比订单少 1",
  scope: { regions: ["eu"] },
  location: { records: [] },
  symptom: { actual: "发货 9", expected: "应为 10" },
  facts: [{ source: "ticket", checked: "工单原文", result: "近两天 2 次，批次产品" }],
  rootCause: { hypothesis: "暂无法确定", confidence: "low", evidence: [1], verify: "拿到单号后查预留记录" },
  missing: [{ what: "销售订单号", why: "查预留记录", owner: "Support", status: "open" }],
};

/** A deep copy with one change, for tests of a single rule. */
export function bugCardWith(change: (content: typeof sampleBugCard & Record<string, unknown>) => void, from: object = sampleBugCard) {
  const copy = structuredClone(from) as typeof sampleBugCard & Record<string, unknown>;
  change(copy);
  return copy;
}
