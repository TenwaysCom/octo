import { openMissingCount, upgradeBugCardContent, type BugCardContent } from "./bug-card.js";

/**
 * Markdown rendering of a card for the Meegle rich-text field "Description2" (Issue #43, decision log C20, C37-C40, C52).
 * Same order as the card: header, then three groups of seven blocks (C30). Empty fields are left out, and SQL stays
 * in the workbench. Written for Meegle's own Markdown rules: nested items need four spaces, headings stop at ###,
 * and a bold label ends before its colon, or the bold is not recognised next to Chinese text. The text sits between two marker lines (the "Octo segment"); everything the developers
 * wrote outside the markers is theirs and is never touched.
 */
export const BUG_CARD_SEGMENT_START_PATTERN = /—— Bug 卡片 r\d+（Octo 自动生成[^\n]*?）——/;
export const BUG_CARD_SEGMENT_END = "—— Bug 卡片结束 ——";

const SOURCE_LABEL = { db: "查库", code: "查代码", ticket: "工单", discussion: "讨论", support: "Support 确认", knowledge: "知识库" } as const;
/** Not checked by anyone, so marked as such. */
const REFERENCE_SOURCES = new Set<string>(["ticket", "discussion", "knowledge"]);
const CONFIDENCE_LABEL = { high: "高", medium: "中", low: "低" } as const;
const CODE_KIND_LABEL = { standard: "Odoo 标准", custom: "定制", third_party: "第三方" } as const;

const NO_CODE_LABEL = { not_code: "不涉及代码", not_found: "查了没找到", not_checked: "没能查代码" } as const;

export interface RenderBugCardInput {
  content: BugCardContent;
  revision: number;
  ticketNo?: string;
  /** Ticket urgency (P0-P3) when the caller knows it. */
  priority?: string;
  savedByName: string;
  savedAt: string;
  workbenchUrl?: string;
}

export function bugCardSegmentStart(revision: number): string {
  return `—— Bug 卡片 r${revision}（Octo 自动生成，请在工作台修改）——`;
}

/** Beijing time, minute precision: "2026-12-21 10:30". */
function formatTime(iso: string): string {
  const at = new Date(Date.parse(iso) + 8 * 3_600_000);
  return Number.isNaN(at.getTime()) ? iso : at.toISOString().slice(0, 16).replace("T", " ");
}

const has = (value: string | undefined): value is string => Boolean(value?.trim());
const CODE_SPAN = /(`[^`\n]+`)/;
/** A run of ASCII with signs Markdown would act on (`__manifest__.py`, `a*b`, `{{x}}`) or a file name Meegle would turn into a link. */
const RISKY_RUN = /[!-_a-~]*(?:__|[*<\\[\]|]|~~|\{\{|\.py\b|(?<![\w`])_(?=\w))[!-_a-~]*/g;
/** Someone's text as inline Markdown that shows exactly those words. Meegle shows a code span as ordinary text. */
const plain = (value: string) => value.trim().split(CODE_SPAN).map((part, index) => (index % 2 ? part : part.replace(RISKY_RUN, "`$&`"))).join("");
const codeSpan = (value: string | undefined) => (has(value) ? (value.includes("`") ? value.trim() : `\`${value.trim()}\``) : undefined);
/** The same inside a list item, where further lines stay in the item. */
const inItem = (value: string) => plain(value).split(/\s*\r?\n\s*/).join("  \n    ");
/** A list item `- name：value`, or nothing when the value is empty. */
const item = (name: string, value: string | undefined) => (has(value) ? [`- ${name}：${inItem(value)}`] : []);
/** A labelled paragraph. The bold ends before the colon, see above. */
const paragraph = (name: string, value: string | undefined, aside = "") => (has(value) ? [`**${name}**${aside}：${plain(value).split(/\s*\r?\n\s*/).join("  \n")}`, ""] : []);
/** A table cell is one line, and a bar in it would start the next cell. */
const cell = (value: string | undefined) => plain((value ?? "").replace(/\s*\r?\n\s*/g, " ").replaceAll("|", "｜"));
const table = ({ columns, rows }: { columns: string[]; rows: string[][] }) => [
  "", `| ${columns.map(cell).join(" | ")} |`, `| ${columns.map(() => "---").join(" | ")} |`,
  ...rows.map((row) => `| ${columns.map((_column, index) => cell(row[index])).join(" | ")} |`), "",
];
/** An error message or a stack, kept word for word. */
const codeBlock = (value: string) => ["", "```", ...value.trim().replaceAll("```", "'''").split(/\r?\n/), "```", ""];
const upper = (region: string | undefined) => (region ? region.toUpperCase() : "");

export function renderBugCardSegment(input: RenderBugCardInput): string {
  // Older cards are written in today's shape (C37-C40).
  const content = upgradeBugCardContent(input.content);
  const { location, symptom, repro, rootCause, fix } = content;
  const open = openMissingCount(content);
  const confidence = `（把握程度：${CONFIDENCE_LABEL[rootCause.confidence]}）`;
  const multiRegion = content.scope.regions.length > 1;

  const header = [
    `# ${plain(content.summary)}`,
    "",
    [`区域：${content.scope.regions.map(upper).join(" / ")}`, input.priority ? `紧急度：${input.priority}` : undefined, open ? `${open} 项待确认` : undefined,
      input.workbenchUrl ? `[在工作台查看和评审](${input.workbenchUrl.replaceAll("(", "%28").replaceAll(")", "%29")})` : undefined]
      .filter(Boolean).join(" ｜ "),
    "", ...paragraph("结论", content.conclusion, confidence),
    ...(content.otherIssues?.length ? [
      "", "**本工单的其他问题**：", "",
      ...content.otherIssues.map((issue) => `- ${inItem(issue.text)}${has(issue.handled) ? `（${inItem(issue.handled)}）` : ""}`),
    ] : []),
  ];

  const records = location.records.map((record) => {
    const where = [record.model, record.recordId ? `#${record.recordId}` : undefined].filter(Boolean).join(" ");
    return `${multiRegion && record.region ? `${upper(record.region)}｜` : ""}${plain([record.docType, record.number].filter(has).join(" "))}${where ? `（${plain(where)}）` : ""}`;
  });
  const moduleLocation = [
    "### 1 定位信息",
    records.length === 0 ? "- 相关单据：暂无（见待确认事项）"
      : records.length === 1 ? `- 相关单据：${records[0]}` : ["- 相关单据：", ...records.map((line) => `    - ${line}`)].join("\n"),
    ...item("发生时间", location.occurredAt), ...item("菜单路径", location.menuPath), ...item("操作人", location.operator),
  ];
  const moduleSymptom = [
    "### 2 问题现象",
    ...item("实际结果", symptom.actual), ...item("预期结果", symptom.expected),
    ...(has(symptom.error) ? ["- 报错信息：", ...codeBlock(symptom.error)] : []),
  ];
  const steps = repro?.steps ?? [];
  const premise = has(repro?.preconditions) ? [`前提：${plain(repro.preconditions).split(/\s*\r?\n\s*/).join("  \n")}`, ""] : [];
  const moduleRepro = steps.length || premise.length ? ["### 3 复现步骤", ...premise, ...steps.map((step, index) => `${index + 1}. ${inItem(step)}`)] : [];
  const moduleCause = [
    "### 4 原因分析",
    ...paragraph("根因", rootCause.hypothesis, confidence),
    "**依据**：", "",
    ...content.facts.map((fact) =>
      `- ${inItem([fact.checked, fact.result].filter(has).join("，"))}（${SOURCE_LABEL[fact.source]}${fact.source === "db" && fact.region ? ` ${upper(fact.region)}` : ""}${REFERENCE_SOURCES.has(fact.source) ? "，未验证" : ""}）`),
  ];
  // The place of the problem is only suspected until the cause is certain (C51).
  const role = { cause: rootCause.confidence === "high" ? "问题所在" : "疑似位置", related: "相关代码", change: "建议修改处" };
  const moduleCode = content.codeLocations?.length ? [
    "### 5 代码定位",
    ...content.codeLocations.map((loc) =>
      `- ${loc.role ? `**${role[loc.role]}** · ` : ""}${[codeSpan(loc.module), codeSpan(loc.path), codeSpan(loc.method), loc.line ? `第 ${loc.line} 行` : undefined].filter(has).join(" · ")}（${[CODE_KIND_LABEL[loc.kind], upper(loc.region)].filter(Boolean).join(" ")}）  \n    ${inItem(loc.note)}`),
  ] : content.noCodeLocation ? ["### 5 代码定位", ...item(NO_CODE_LABEL[content.noCodeLocation.reason], content.noCodeLocation.note)] : [];
  const fixLines = [
    ...paragraph("修复思路", fix?.approach),
    ...(fix?.changes ?? []).flatMap((change, index) => [
      `**改动 ${index + 1}：${plain(change.title)}**`, "",
      ...item("现状", change.current),
      ...(change.table ? [`- 改法：${has(change.how) ? inItem(change.how) : ""}`, ...table(change.table)] : item("改法", change.how)),
      ...item("注意", change.caution), ...item("验证", change.verify), "",
    ]),
    ...(fix?.items?.length ? [...fix.items.map((line) => `- ${inItem(line)}`), ""] : []),
    ...(fix?.order?.length ? ["**实施顺序**：", "", ...fix.order.map((line, index) => `${index + 1}. ${inItem(line)}`), ""] : []),
    ...paragraph("整体验收", fix?.acceptance), ...paragraph("暂不处理", fix?.later),
  ];
  const moduleFix = fixLines.length ? ["### 6 修复方案", ...fixLines] : [];
  const moduleMissing = content.missing?.length ? [
    `### 7 待确认事项${open ? `（${open} 项待确认）` : ""}`,
    ...content.missing.map((gap) => `- ${gap.status === "done" ? "【已确认】" : ""}${inItem([gap.what, gap.why].filter(has).join(" — "))}（找 ${plain(gap.owner)}）`),
  ] : [];

  const group = (title: string, modules: string[][]) => {
    const kept = modules.filter((lines) => lines.length);
    return kept.length ? [`## ${title}`, "", ...kept.flatMap(([heading, ...lines]) => [heading!, "", ...lines, ""])] : [];
  };
  const body = [
    "",
    ...header,
    "",
    ...group("一、问题", [moduleLocation, moduleSymptom, moduleRepro]),
    ...group("二、原因", [moduleCause, moduleCode]),
    ...group("三、处理", [moduleFix, moduleMissing]),
    `来源：${[input.ticketNo, `r${input.revision}`, input.savedByName, formatTime(input.savedAt)].filter(Boolean).join(" · ")}`,
    "",
  ];
  // Blank lines around blocks may double up; one is enough. A marker pasted into the card must not end the segment early.
  const text = body.join("\n").replace(/\n{3,}/g, "\n\n").replace(/——(?=\s*Bug 卡片)/g, "—");
  return [bugCardSegmentStart(input.revision), text, BUG_CARD_SEGMENT_END].join("\n");
}

/**
 * The first complete segment: a start marker and the end marker that follows it with no other start marker in
 * between. A start that lost its end is skipped, because what follows it may be the developers' own notes.
 */
function findBugCardSegment(text: string): { start: number; end: number } | undefined {
  const starts = [...text.matchAll(new RegExp(BUG_CARD_SEGMENT_START_PATTERN, "g"))].map((match) => match.index);
  for (const [index, start] of starts.entries()) {
    const endAt = text.indexOf(BUG_CARD_SEGMENT_END, start);
    if (endAt < 0) return undefined;
    if (endAt < (starts[index + 1] ?? Infinity)) return { start, end: endAt + BUG_CARD_SEGMENT_END.length };
  }
  return undefined;
}

/**
 * Puts the segment into the field's current text. A complete marker pair is replaced in place; when the pair
 * is missing or broken (the developers deleted a marker) the segment is appended to the end, and the
 * developers' text stays exactly as it was.
 */
export function replaceBugCardSegment(current: string, segment: string): string {
  const found = findBugCardSegment(current);
  if (found) return current.slice(0, found.start) + segment + current.slice(found.end);
  const base = current.replace(/\s+$/, "");
  return base ? `${base}\n\n${segment}` : segment;
}

/** What the developers wrote: the text without the segment `replaceBugCardSegment` would replace. */
export function textOutsideBugCard(text: string): string {
  const found = findBugCardSegment(text);
  return found ? `${text.slice(0, found.start)}\n${text.slice(found.end)}` : text;
}
