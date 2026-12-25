import { openMissingCount, upgradeBugCardContent, type BugCardContent } from "./bug-card.js";

/**
 * Markdown rendering of a card for the Meegle "Dev Description" field (Issue #43, decision log R14, C20, C37-C40).
 * Same order as the card: header, then three groups of seven blocks (C30). Only headings and lists, no tables
 * or colours, so it reads both rendered and as raw text; states are written as 【】 text and empty fields
 * are left out. The text sits between two marker lines (the "Octo segment"); everything the developers
 * wrote outside the markers is theirs and is never touched.
 */
export const BUG_CARD_SEGMENT_START_PATTERN = /—— Bug 卡片 r\d+（Octo 自动生成[^\n]*?）——/;
export const BUG_CARD_SEGMENT_END = "—— Bug 卡片结束 ——";

const SOURCE_LABEL = { db: "查库", code: "查代码", ticket: "工单", discussion: "讨论", support: "Support 确认", knowledge: "知识库" } as const;
/** Not checked by anyone, so marked as such. */
const REFERENCE_SOURCES = new Set<string>(["ticket", "discussion", "knowledge"]);
const CONFIDENCE_LABEL = { high: "高", medium: "中", low: "低" } as const;
const CODE_KIND_LABEL = { standard: "Odoo 标准", custom: "定制", third_party: "第三方" } as const;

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
/** Continuation lines of a multi-line value stay inside their list item. */
const indent = (value: string, by: string) => value.trim().split(/\r?\n/).join(`\n${by}`);
/** A list item `- name：value`, or nothing when the value is empty. */
const item = (name: string, value: string | undefined) => (has(value) ? [`- ${name}：${indent(value, "  ")}`] : []);
/** Code (SQL, a stack) as an indented block under a list item, so Markdown keeps it verbatim. */
const code = (value: string, by = "    ") => ["", ...value.trim().split(/\r?\n/).map((line) => `${by}${line}`), ""];
const upper = (region: string | undefined) => (region ? region.toUpperCase() : "");

export function renderBugCardSegment(input: RenderBugCardInput): string {
  // Older cards are written in today's shape (C37-C40).
  const content = upgradeBugCardContent(input.content);
  const { location, symptom, repro, rootCause, fix } = content;
  const open = openMissingCount(content);
  const multiRegion = content.scope.regions.length > 1;

  const header = [
    `# ${content.summary}`,
    [`区域：${content.scope.regions.map(upper).join(" / ")}`, input.priority ? `紧急度：${input.priority}` : undefined, open ? `⚠ ${open} 项待确认` : undefined]
      .filter(Boolean).join(" ｜ "),
    ...(content.otherIssues?.length ? [
      "", `本工单另有 ${content.otherIssues.length} 个问题：`,
      ...content.otherIssues.map((issue) => `- ${issue.text}${has(issue.handled) ? `（${issue.handled}）` : ""}`),
    ] : []),
  ];

  const records = location.records.map((record) => {
    const where = [record.model, record.recordId ? `#${record.recordId}` : undefined].filter(Boolean).join(" ");
    return `${multiRegion && record.region ? `${upper(record.region)}｜` : ""}${[record.docType, record.number].filter(has).join(" ")}${where ? `（${where}）` : ""}`;
  });
  const moduleLocation = [
    "### 1 定位信息",
    records.length === 0 ? "- 相关单据：暂无（见待确认事项）"
      : records.length === 1 ? `- 相关单据：${records[0]}` : ["- 相关单据：", ...records.map((line) => `  - ${line}`)].join("\n"),
    ...item("发生时间", location.occurredAt), ...item("菜单路径", location.menuPath), ...item("操作人", location.operator),
  ];
  const moduleSymptom = [
    "### 2 问题现象",
    ...item("实际结果", symptom.actual), ...item("预期结果", symptom.expected),
    ...(has(symptom.error) ? ["- 报错信息：", ...code(symptom.error)] : []),
  ];
  const steps = repro?.steps ?? [];
  const moduleRepro = steps.length ? ["### 3 复现步骤", ...steps.map((step, index) => `${index + 1}. ${indent(step, "   ")}`)] : [];
  const moduleCause = [
    "### 4 原因分析",
    ...item("根因", `${rootCause.hypothesis}（把握程度：${CONFIDENCE_LABEL[rootCause.confidence]}）`),
    "- 依据：",
    ...content.facts.flatMap((fact) => [
      `  - ${indent([fact.checked, fact.result].filter(has).join("，"), "    ")}（${SOURCE_LABEL[fact.source]}${fact.source === "db" && fact.region ? ` ${upper(fact.region)}` : ""}${REFERENCE_SOURCES.has(fact.source) ? "，未验证" : ""}）`,
      ...(has(fact.sql) ? code(fact.sql, "        ") : []),
    ]),
  ];
  const moduleCode = content.codeLocations?.length ? [
    "### 5 代码定位",
    ...content.codeLocations.flatMap((loc) => [
      `- ${[loc.module, loc.path, loc.method, loc.line ? `第 ${loc.line} 行` : undefined].filter(has).join(" · ")}（${[CODE_KIND_LABEL[loc.kind], upper(loc.region)].filter(Boolean).join(" ")}）`,
      `  ${indent(loc.note, "  ")}`,
    ]),
  ] : [];
  const moduleFix = fix?.items?.length ? ["### 6 修复方案", ...fix.items.map((line) => `- ${indent(line, "  ")}`)] : [];
  const moduleMissing = content.missing?.length ? [
    `### 7 待确认事项${open ? `（${open} 项待确认）` : ""}`,
    ...content.missing.map((gap) => `- ${gap.status === "done" ? "【已确认】" : ""}${indent([gap.what, gap.why].filter(has).join(" — "), "  ")}（找 ${gap.owner}）`),
  ] : [];

  const group = (title: string, modules: string[][]) => {
    const kept = modules.filter((lines) => lines.length);
    return kept.length ? [`## ${title}`, ...kept.flatMap((lines) => [...lines, ""])] : [];
  };
  const out = [
    bugCardSegmentStart(input.revision),
    ...(input.workbenchUrl ? [`在工作台查看和评审 ↗ ${input.workbenchUrl}`] : []),
    "",
    ...header,
    "",
    ...group("一、问题", [moduleLocation, moduleSymptom, moduleRepro]),
    ...group("二、原因", [moduleCause, moduleCode]),
    ...group("三、处理", [moduleFix, moduleMissing]),
    `来源：${[input.ticketNo, `r${input.revision}`, input.savedByName, formatTime(input.savedAt)].filter(Boolean).join(" · ")}`,
    BUG_CARD_SEGMENT_END,
  ];
  // Blank lines around code blocks may double up; one is enough.
  return out.join("\n").replace(/\n{3,}/g, "\n\n");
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

/** True when the text is one Bug card segment and nothing else. */
export function isOnlyBugCardSegment(text: string): boolean {
  const trimmed = text.trim();
  const found = findBugCardSegment(trimmed);
  return found?.start === 0 && found.end === trimmed.length;
}
