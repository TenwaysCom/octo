import { createHash } from "node:crypto";
import { z } from "zod";

/**
 * Bug card contract (Issue #43), card content version 2 (decision log C8-C23). Field names, limits and the
 * system checks match the plugin contract in octo-dsh-plugins/packages/contracts/src/bug-card.ts.
 */
export const BUG_CARD_REGIONS = ["eu", "uk", "us"] as const;
export type BugCardRegion = typeof BUG_CARD_REGIONS[number];

export const BUG_CARD_VERDICTS = ["accurate", "partial", "wrong"] as const;
export type BugCardVerdict = typeof BUG_CARD_VERDICTS[number];

/** Fixed deviation tags from Issue #43 r1; adding a tag is a code change. */
export const BUG_CARD_DEVIATION_TAGS = {
  module_misplaced: "模块定位偏",
  root_cause_wrong: "根因判断错",
  insufficient_evidence: "取证不足",
  not_code_bug: "非代码 Bug/配置问题",
} as const;
export type BugCardDeviationTag = keyof typeof BUG_CARD_DEVIATION_TAGS;
const deviationTagKeys = Object.keys(BUG_CARD_DEVIATION_TAGS) as [BugCardDeviationTag, ...BugCardDeviationTag[]];

/** open = saved and not reviewed yet (editable); reviewed = locked. No draft/submitted states since the 2026-12-18 redesign. */
export const BUG_CARD_STATUSES = ["open", "reviewed"] as const;
export type BugCardStatus = typeof BUG_CARD_STATUSES[number];

const requiredText = (max: number) => z.string().trim().min(1).max(max);
const optionalText = (max: number) => z.string().trim().max(max).optional();
const region = z.enum(BUG_CARD_REGIONS);

/** Where a fact came from: database query, code read, Ticket text, Lark discussion, a Support action, a knowledge article. */
export const BUG_CARD_FACT_SOURCES = ["db", "code", "ticket", "discussion", "support", "knowledge"] as const;
export type BugCardFactSource = typeof BUG_CARD_FACT_SOURCES[number];
/** Only on cards before C40, which has steps alone. */
const OLDER_REPRO_STATUSES = ["reproduced", "not_reproduced", "not_tried"] as const;
export const BUG_CARD_CONFIDENCES = ["high", "medium", "low"] as const;
/** Where the problem is, code read along the way, or where to change (C51). */
export const BUG_CARD_CODE_ROLES = ["cause", "related", "change"] as const;
/** Why a card has no code location (C51): settings or data, searched without a result, or no way to look. */
export const BUG_CARD_NO_CODE_REASONS = ["not_code", "not_found", "not_checked"] as const;
/** Odoo standard code, our `tw_` custom modules, or a third-party module (C15). */
export const BUG_CARD_CODE_KINDS = ["standard", "custom", "third_party"] as const;
export const BUG_CARD_MISSING_STATUSES = ["open", "done"] as const;
/** How the hypothesis starts when the cause cannot be told yet (C14, C33); it needs an open "missing" item. */
export const BUG_CARD_UNKNOWN_CAUSE = "暂无法确定";

/**
 * Whether a query only reads: one statement starting with SELECT or WITH and no writing keyword (C22).
 * Comments are stripped first so a keyword cannot hide in them; string literals are ignored so a value
 * such as `'update'` does not count. Same rule as the plugin's `isReadOnlySql`.
 */
export function isReadOnlySql(sql: string): boolean {
  const code = sql.replace(/--[^\n]*/g, " ").replace(/\/\*[\s\S]*?\*\//g, " ").replace(/'(?:[^']|'')*'/g, "''").trim().replace(/;\s*$/, "");
  if (!/^(select|with)\b/i.test(code) || code.includes(";")) return false;
  return !/\b(insert|update|delete|merge|upsert|alter|drop|truncate|create|grant|revoke|copy|call|vacuum|reindex|lock|refresh)\b/i.test(code);
}

/**
 * Whether free text holds a statement that changes data. Keywords count only in capitals, as SQL is written, so an
 * English sentence about deleting something is not one.
 */
export const hasWritingSql = (text: string): boolean => /\b(?:UPDATE\s+\S+\s+SET|DELETE\s+FROM|INSERT\s+INTO|TRUNCATE\s+TABLE|DROP\s+TABLE|ALTER\s+TABLE)\b/.test(text);

/** Messages of the system checks; the plugin editor maps them to explanations. */
export const BUG_CARD_CHECKS = {
  missingForRecords: "missing_for_records",
  missingForUnknownCause: "missing_for_unknown_cause",
  evidenceUnknown: "evidence_unknown",
  confidenceTooHigh: "confidence_too_high",
  sqlNotReadOnly: "sql_not_read_only",
  codePlaceRequired: "code_place_required",
  changeHowRequired: "change_how_required",
} as const;

/**
 * One change of the fix (C47): what is wrong now, how to change it, what to watch for, how to check it. The table is for
 * a change with several parts; its cells may be empty, and a short row is shown with empty cells.
 */
const fixChangeSchema = z.object({
  title: requiredText(200),
  current: optionalText(3_000),
  how: optionalText(5_000),
  table: z.object({
    columns: z.array(z.string().trim().max(60)).min(2).max(4), rows: z.array(z.array(z.string().trim().max(500)).max(4)).min(1).max(12),
  }).strict().optional(),
  caution: optionalText(3_000),
  verify: optionalText(3_000),
}).strict();

const codeLocationSchema = z.object({
  role: z.enum(BUG_CARD_CODE_ROLES).optional(),
  kind: z.enum(BUG_CARD_CODE_KINDS),
  /** What was not found stays empty (C31); the path or the method must be there. */
  module: optionalText(200),
  path: optionalText(500),
  method: optionalText(200),
  line: z.number().int().min(1).max(1_000_000).optional(),
  note: requiredText(1_000),
  region: region.optional(),
}).strict();
export type BugCardCodeLocation = z.infer<typeof codeLocationSchema>;

/**
 * Card content (decision log C9-C22): a header (summary, scope, other issues) and eight modules —
 * 1 location, 2 symptom, 3 repro, 4 facts, 5 root cause, 6 code locations, 7 fix, 8 missing information.
 * Besides field limits it enforces the system checks (C22, C31).
 */
export const bugCardContentSchema = z.object({
  summary: requiredText(50),
  /** At most two sentences: the cause and what to do first (C56). The confidence is shown from `rootCause`. */
  conclusion: optionalText(500),
  scope: z.object({ regions: z.array(region).min(1).max(BUG_CARD_REGIONS.length) }).strict(),
  otherIssues: z.array(z.object({ text: requiredText(500), handled: optionalText(500) }).strict()).max(5).optional(),
  location: z.object({
    records: z.array(z.object({
      region: region.optional(), docType: optionalText(100), number: requiredText(200), model: optionalText(120), recordId: optionalText(60),
    }).strict()).max(20),
    occurredAt: optionalText(200),
    menuPath: optionalText(500),
    operator: optionalText(200),
  }).strict(),
  symptom: z.object({ actual: requiredText(5_000), expected: requiredText(5_000), error: optionalText(20_000) }).strict(),
  /** Steps, and in `preconditions` what must hold before them (C57); the other fields are only on older cards. */
  repro: z.object({
    steps: z.array(requiredText(1_000)).max(30).optional(),
    status: z.enum(OLDER_REPRO_STATUSES).optional(),
    statusNote: optionalText(1_000),
    preconditions: optionalText(5_000),
    pattern: optionalText(1_000),
  }).strict().optional(),
  /** One sentence in `result` (C30); `checked` is the first half on older cards. */
  facts: z.array(z.object({
    source: z.enum(BUG_CARD_FACT_SOURCES), region: region.optional(), checked: optionalText(1_000), result: requiredText(6_500), sql: optionalText(10_000),
  }).strict()).min(1).max(10),
  rootCause: z.object({
    hypothesis: requiredText(2_000),
    confidence: z.enum(BUG_CARD_CONFIDENCES),
    /** Only on cards before C37: the cited fact numbers, how to confirm, and other hypotheses. Now every fact is the basis. */
    evidence: z.array(z.number().int().min(1).max(10)).min(1).max(10).optional(),
    verify: optionalText(2_000),
    alternatives: z.array(z.object({ text: requiredText(1_000), ruleOut: requiredText(1_000) }).strict()).max(2).optional(),
  }).strict(),
  codeLocations: z.array(codeLocationSchema).max(5).optional(),
  /** Shown only when there is no code location. */
  noCodeLocation: z.object({ reason: z.enum(BUG_CARD_NO_CODE_REASONS), note: requiredText(1_000) }).strict().optional(),
  fix: z.object({
    /** The idea behind the changes, the changes, their order, how to accept the whole, and what is left for later (C47). */
    approach: optionalText(3_000),
    changes: z.array(fixChangeSchema).max(6).optional(),
    order: z.array(requiredText(500)).max(10).optional(),
    acceptance: optionalText(3_000),
    later: optionalText(3_000),
    /** Sentences without titles: what to check first while the cause is not confirmed, and the whole fix on cards before C47. */
    items: z.array(requiredText(12_000)).max(20).optional(),
    /** Only on cards before C39. */
    code: optionalText(10_000), regression: optionalText(5_000), dataScope: optionalText(5_000), dataFix: optionalText(5_000),
    dataQuery: optionalText(10_000), workaround: optionalText(5_000), verify: optionalText(5_000),
  }).strict().optional(),
  /** One sentence in `what` (C32); `why` is the second half on older cards. */
  missing: z.array(z.object({
    what: requiredText(2_000), why: optionalText(1_000), owner: requiredText(200), status: z.enum(BUG_CARD_MISSING_STATUSES),
  }).strict()).max(10).optional(),
}).strict().superRefine((content, ctx) => {
  const issue = (path: Array<string | number>, message: string) => ctx.addIssue({ code: "custom", path, message });
  const openMissing = (content.missing ?? []).some((item) => item.status === "open");
  if (content.location.records.length === 0 && !openMissing) issue(["missing"], BUG_CARD_CHECKS.missingForRecords);
  if (content.rootCause.hypothesis.trim().startsWith(BUG_CARD_UNKNOWN_CAUSE) && !openMissing) issue(["missing"], BUG_CARD_CHECKS.missingForUnknownCause);
  // Older cards cite facts by number; without citations every fact is the basis (C37).
  const cited = content.rootCause.evidence?.map((number) => content.facts[number - 1]) ?? content.facts;
  if (cited.some((fact) => !fact)) issue(["rootCause", "evidence"], BUG_CARD_CHECKS.evidenceUnknown);
  else if (content.rootCause.confidence !== "low" && !cited.some((fact) => fact!.source === "db" || fact!.source === "code")) {
    issue(["rootCause", "confidence"], BUG_CARD_CHECKS.confidenceTooHigh);
  }
  content.codeLocations?.forEach((loc, index) => { if (!loc.path && !loc.method) issue(["codeLocations", index], BUG_CARD_CHECKS.codePlaceRequired); });
  content.facts.forEach((fact, index) => { if (fact.sql && !isReadOnlySql(fact.sql)) issue(["facts", index, "sql"], BUG_CARD_CHECKS.sqlNotReadOnly); });
  content.fix?.items?.forEach((item, index) => { if (hasWritingSql(item)) issue(["fix", "items", index], BUG_CARD_CHECKS.sqlNotReadOnly); });
  content.fix?.changes?.forEach((change, index) => { if (!change.how && !change.table?.rows.flat().some(Boolean)) issue(["fix", "changes", index], BUG_CARD_CHECKS.changeHowRequired); });
  const { items: _items, dataQuery: _query, ...written } = content.fix ?? {};
  if (hasWritingSql(collectTexts(written).join("\n"))) issue(["fix"], BUG_CARD_CHECKS.sqlNotReadOnly);
  if (content.fix?.dataQuery && !isReadOnlySql(content.fix.dataQuery)) issue(["fix", "dataQuery"], BUG_CARD_CHECKS.sqlNotReadOnly);
});
export type BugCardContent = z.infer<typeof bugCardContentSchema>;

/**
 * A card written before C37-C40 in today's shape: reproduction is its steps and preconditions, fix is a list of short sentences, the cause is one sentence plus
 * its facts, and a code path starts with its module. Every older text is kept as a labelled sentence of the fix; only
 * the evidence numbers go, because every fact is now the basis, and the reproduction status, note and pattern (C40, C57). Content already in today's shape comes back equal.
 * Octo and the plugin keep the same function, so the card page and Meegle show an old card alike.
 */
export function upgradeBugCardContent(content: BugCardContent): BugCardContent {
  const say = (label: string, value: string | undefined) => (value?.trim() ? [`${label}${value.trim()}`] : []);
  const { evidence: _evidence, verify: confirm, alternatives, ...cause } = content.rootCause ?? {};
  const { items, code, regression, dataScope, dataFix, dataQuery, workaround, verify: accept, ...fix } = content.fix ?? {};
  const sentences = [
    ...(items ?? []), ...say("", code), ...say("可能影响：", regression), ...say("先确认：", confirm),
    ...(alternatives ?? []).flatMap((alt) => say("另一种可能：", [alt.text, alt.ruleOut?.trim() && `排除方法：${alt.ruleOut.trim()}`].filter(Boolean).join("；"))),
    ...say("历史数据：", dataScope), ...say("数据处理：", dataFix), ...say("查询受影响的数据：\n", dataQuery),
    ...say("临时方案：", workaround), ...say("验收：", accept),
  ];
  const codeLocations = content.codeLocations?.map(({ module, ...loc }) => {
    const name = module?.trim();
    if (!name || !loc.path?.trim()) return name ? { module: name, ...loc } : loc;
    return { ...loc, path: loc.path.split(/[\\/]/).includes(name) ? loc.path : `${name}/${loc.path}` };
  });
  return {
    ...content,
    ...(content.rootCause ? { rootCause: cause } : {}),
    ...(content.repro ? { repro: {
      ...(content.repro.preconditions ? { preconditions: content.repro.preconditions } : {}), ...(content.repro.steps ? { steps: content.repro.steps } : {}),
    } } : {}),
    ...(content.codeLocations ? { codeLocations } : {}),
    ...(content.fix || sentences.length ? { fix: { ...fix, ...(items || sentences.length ? { items: sentences } : {}) } } : {}),
  } as BugCardContent;
}

/** Open "missing information" items: the "还缺 N 项" of the card header. */
export function openMissingCount(content: BugCardContent): number {
  return (content.missing ?? []).filter((item) => item.status === "open").length;
}

export const saveBugCardSchema = z.object({
  baseId: z.string().trim().min(1).max(240),
  tableId: z.string().trim().min(1).max(240),
  ticketNo: z.string().trim().max(120).optional(),
  expectedRevision: z.number().int().min(0),
  content: z.unknown(),
  sourceSessionId: z.string().trim().min(1).max(240).optional(),
  actionRunId: z.string().trim().min(1).max(128),
}).strict();

export const bugCardTicketQuerySchema = z.object({
  baseId: z.string().trim().min(1).max(240),
  tableId: z.string().trim().min(1).max(240),
});

export const createBugCardReviewSchema = z.object({
  revision: z.number().int().min(1),
  verdict: z.enum(BUG_CARD_VERDICTS),
  deviationTags: z.array(z.enum(deviationTagKeys)).max(deviationTagKeys.length).default([]),
  note: z.string().trim().max(2_000).optional(),
  prLink: z.string().trim().url().max(500).optional(),
  actionRunId: z.string().trim().min(1).max(128),
}).strict().transform((review) => ({
  ...review,
  // ✅ never carries deviation tags; duplicates are dropped.
  deviationTags: review.verdict === "accurate" ? [] : [...new Set(review.deviationTags)],
}));
export type CreateBugCardReview = z.infer<typeof createBugCardReviewSchema>;

export const bugCardMeegleQuerySchema = z.object({
  projectKey: z.string().trim().min(1).max(120),
  workitemId: z.string().trim().min(1).max(120),
});

const isoDate = z.string().trim().refine((value) => !Number.isNaN(Date.parse(value)), "Invalid date");
export const bugCardListQuerySchema = z.object({
  reviewStatus: z.enum(["pending", "reviewed", "all"]).default("all"),
  verdict: z.enum(BUG_CARD_VERDICTS).optional(),
  region: z.enum(BUG_CARD_REGIONS).optional(),
  from: isoDate.optional(),
  to: isoDate.optional(),
  /** Repeatable `baseId/tableId`: the caller's Ticket tables. Counts and pages cover only these (Q8). */
  scope: z.preprocess(
    (value) => (value === undefined ? undefined : Array.isArray(value) ? value : [value]),
    z.array(z.string().trim().regex(/^[^/\s]{1,128}\/[^/\s]{1,128}$/)).max(50).optional(),
  ),
  offset: z.coerce.number().int().min(0).default(0),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});
export type BugCardListQuery = z.infer<typeof bugCardListQuerySchema>;

export type BugCardErrorCode =
  | "BUG_CARD_INVALID"
  | "BUG_CARD_REVISION_CONFLICT"
  | "BUG_CARD_SENSITIVE_CONTENT"
  | "BUG_CARD_SELF_REVIEW_FORBIDDEN"
  | "BUG_CARD_REVISION_STALE"
  | "BUG_CARD_LOCKED"
  | "BUG_CARD_NOT_FOUND"
  | "BUG_CARD_NOT_APPLICABLE"
  | "BUG_CARD_ACTION_RUN_CONFLICT"
  | "BUG_CARD_SCOPE_UNAVAILABLE";

const BUG_CARD_ERROR_STATUS: Record<BugCardErrorCode, number> = {
  BUG_CARD_INVALID: 400,
  BUG_CARD_REVISION_CONFLICT: 409,
  BUG_CARD_SENSITIVE_CONTENT: 422,
  BUG_CARD_SELF_REVIEW_FORBIDDEN: 403,
  BUG_CARD_REVISION_STALE: 409,
  BUG_CARD_LOCKED: 409,
  BUG_CARD_NOT_FOUND: 404,
  BUG_CARD_NOT_APPLICABLE: 409,
  BUG_CARD_ACTION_RUN_CONFLICT: 409,
  BUG_CARD_SCOPE_UNAVAILABLE: 503,
};

/** Only a Bug ticket may have a card (decision log R15). Lark labels it "Bug" and Octo maps it to Production Bug; both count. */
export function isBugIssueType(issueType: string | undefined): boolean {
  return ["bug", "production bug"].includes(issueType?.trim().toLowerCase() ?? "");
}

export class BugCardError extends Error {
  readonly statusCode: number;
  constructor(readonly code: BugCardErrorCode, message: string, readonly details?: unknown) {
    super(message);
    this.name = "BugCardError";
    this.statusCode = BUG_CARD_ERROR_STATUS[code];
  }
}

/** Validates content; every stored card is therefore a valid card. */
export function parseBugCardContent(input: unknown): BugCardContent {
  const parsed = bugCardContentSchema.safeParse(input);
  if (!parsed.success) {
    const fields = [...new Set(parsed.error.issues.map((issue) => issue.path.filter((part) => typeof part !== "number").join(".") || "content"))];
    const checks = [...new Set(parsed.error.issues.map((issue) => issue.message).filter((message) => (Object.values(BUG_CARD_CHECKS) as string[]).includes(message)))];
    throw new BugCardError("BUG_CARD_INVALID", `卡片内容不完整或格式不对：${fields.join("、")}。`, { fields, ...(checks.length ? { checks } : {}) });
  }
  const content = parsed.data;
  return { ...content, scope: { ...content.scope, regions: BUG_CARD_REGIONS.filter((item) => content.scope.regions.includes(item)) } };
}

/** Stable hash: same content in a different key order hashes the same. */
export function hashBugCardContent(content: BugCardContent): string {
  return createHash("sha256").update(stableStringify(content)).digest("hex");
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort()
      .filter((key) => (value as Record<string, unknown>)[key] !== undefined && (value as Record<string, unknown>)[key] !== "")
      .map((key) => `${JSON.stringify(key)}:${stableStringify((value as Record<string, unknown>)[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export interface BugCardSensitiveHit { field: string; rule: string }

const SENSITIVE_RULES: Array<{ rule: string; pattern: RegExp }> = [
  { rule: "connection_string", pattern: /\b(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|redis|amqp|mssql):\/\/[^\s:/@]*:[^\s@]+@/i },
  // Labels may be Chinese (no \b there), prefixed (DB_PASSWORD) or quoted (JSON). After a Chinese label only an ASCII value counts, so “忘记密码：无法登录” and numbered steps pass.
  { rule: "password_assignment", pattern: /(?:(?:password|passwd|pwd)[\\"'”`*]{0,3}\s*[:=：]\s*[\\"'“”`*]{0,3}[ \t]*|(?:密码|口令)[\\"'”`*]{0,3}\s*[:=：]\s*[\\"'“”`*]{0,3}[ \t]*(?=[!-~])(?!(?:\d+[.)、]|-)(?:\s|[^\x00-\x7F])))(?!(?:true|false|none|null|undefined)\b)[^\s\\"'“”`*,;，；}]/i },
  { rule: "secret_assignment", pattern: /(?:secret(?:[_-]?key)?|api[_-]?key|access[_-]?key|private[_-]?key|token|密钥|令牌)[\\"'”`*]{0,3}\s*[:=：]\s*[\\"'“”`*]{0,3}[ \t]*[A-Za-z0-9_\-./+]{8,}/i },
  { rule: "bearer_token", pattern: /\bBearer\s+[A-Za-z0-9_\-.=]{16,}/ },
  { rule: "jwt", pattern: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/ },
  { rule: "aws_access_key", pattern: /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/ },
  { rule: "github_token", pattern: /\b(?:ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]{20,}/ },
  { rule: "private_key_block", pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  // A labelled customer contact (Issue #43 AC2). An address without a customer label is usually a system account, so it passes; so does a masked one.
  { rule: "customer_email", pattern: /(?:客户|顾客|买家|收件人|收货人|联系人|customer|client|buyer|recipient|consignee)(?:['’]?s\b)?(?:[\s._-]|的|登录|注册|联系|收货|付款|常用|login|contact|billing|shipping|account){0,4}(?:(?:电子)?(?:邮箱|邮件)(?:地址|账号)?|联系方式|e-?mail(?:[\s_-]?address)?)[\\"'”`*]{0,3}\s{0,10}(?:[:=：（(]|是|为|is\b)?\s{0,10}[\\"'“”`*<]{0,3}[\w.+%-]+@[\w-]+\.[a-z]/i },
  { rule: "customer_phone", pattern: /(?:客户|顾客|买家|收件人|收货人|联系人|customer|client|buyer|recipient|consignee)(?:['’]?s\b)?(?:[\s._-]|的|登录|注册|联系|收货|付款|常用|login|contact|billing|shipping|account){0,4}(?:(?:手机|电话)(?:号码|号)?|联系方式|(?:tele|mobile[\s_-]?)?phone(?:[\s_-]?number)?|mobile(?:[\s_-]?number)?)[\\"'”`*]{0,3}\s{0,10}(?:[:=：（(]|是|为|is\b)?\s{0,10}[\\"'“”`*]{0,3}(?!\d{4}-\d{1,2}-\d{1,2}(?!\d))[+(]{0,2}\d(?:[ ().-]{0,3}\d){6,14}(?!\d)/i },
];

/** Every string inside a field, however deeply nested (modules are objects and lists). */
function collectTexts(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(collectTexts);
  if (value && typeof value === "object") return Object.values(value).flatMap(collectTexts);
  return [];
}

/** A cell that only names something, such as `account_move` or "required", next to a field name: not a secret. One with a digit is never let through. */
const NAME_CELL = /^(?!.*\d)`?(?:[a-z]+(?:[_./][a-z]+)+(?:\(\))?|(?:required|optional|not|no|none|empty|missing|expired|hidden|masked|char|string|text|boolean|integer|field))`?(?![!-~])/;
/** The cells of a fix's table, each behind the cells before it and behind its column title: a label and its value may stand in two cells. */
function tableTexts(fix: BugCardContent["fix"]): string[] {
  return (fix?.changes ?? []).flatMap(({ table }) => (table ? [table.columns, ...table.rows].flatMap((cells, row) => cells.flatMap((cell, at) => NAME_CELL.test(cell.trim()) ? [] :
    [...cells.slice(0, at), ...(row ? [table.columns[at] ?? ""] : [])].map((label) => `${label.trim()}：${cell}`))) : []));
}

/** Rule-based check for credentials and labelled customer contacts; other personal data is left to the AI prompt and the person saving. */
export function findBugCardSensitiveContent(content: BugCardContent): BugCardSensitiveHit[] {
  const hits: BugCardSensitiveHit[] = [];
  for (const [field, value] of Object.entries(content)) {
    const texts = [...collectTexts(value), ...(field === "fix" ? tableTexts(content.fix) : [])];
    for (const { rule, pattern } of SENSITIVE_RULES) {
      if (texts.some((text) => pattern.test(text))) hits.push({ field, rule });
    }
  }
  return hits;
}

export function assertNoSensitiveContent(content: BugCardContent) {
  const hits = findBugCardSensitiveContent(content);
  if (hits.length) {
    throw new BugCardError("BUG_CARD_SENSITIVE_CONTENT", "卡片内容疑似包含密码、密钥或客户联系方式，请删掉或脱敏后再保存。", { hits });
  }
}
