import type { BugCardSensitiveHit } from "./bug-card.js";

/**
 * Why a card could not be written to Meegle. The code is what is stored and logged; people only see the fixed
 * text below, because Meegle's own messages may carry internal details. The original error goes to the log.
 */
export const BUG_CARD_SYNC_ERRORS = {
  BUG_CARD_LOOKUP_FAILED: "暂时读不到这张卡片",
  MEEGLE_BINDING_REQUIRED: "你的账号还没有绑定 Meegle，请先用 Tenways Octo 浏览器插件绑定",
  MEEGLE_AUTH_REQUIRED: "你的 Meegle 授权已失效，请用 Tenways Octo 浏览器插件重新授权",
  MEEGLE_ACCESS_DENIED: "你在 Meegle 里没有这个工作项的权限",
  MEEGLE_WORKITEM_NOT_FOUND: "在 Meegle 找不到这个工作项，可能已被删除",
  MEEGLE_WORKITEM_CHANGED: "写入期间，卡片关联的 Meegle 工作项变了，请重试同步",
  MEEGLE_RATE_LIMITED: "Meegle 请求太频繁，请过几分钟再试",
  MEEGLE_UNAVAILABLE: "暂时连不上 Meegle",
  MEEGLE_READ_FAILED: "读取 Meegle 工作项失败，可能没有权限或工作项已被删除",
  MEEGLE_WRITE_REFUSED: "Meegle 拒绝了这次写入，请检查你的编辑权限和字段配置",
  MEEGLE_WRITE_UNCONFIRMED: "Meegle 没有确认写入成功，Description2 里也没有读到这一版卡片",
  BUG_CARD_SENSITIVE_CONTENT: "卡片里疑似有密码、密钥或客户联系方式，这次没有写入，请删掉后保存",
  DEV_DESCRIPTION_NOT_CONFIGURED: "还没有配置 Description2 字段，请联系管理员",
  DEV_DESCRIPTION_UNREAD: "没有读清楚 Description2 的现有内容，为避免覆盖研发写的内容，这次没有写入；一直这样请联系管理员",
  DEV_DESCRIPTION_FORMATTED: "Description2 里除了卡片还有带格式的内容，为避免覆盖研发写的内容，这次没有写入，请手动把卡片内容贴进去",
  BUG_CARD_SYNC_FAILED: "写入 Meegle 时出错，请联系管理员查看日志",
} as const;

/** Module names as the workbench shows them. */
const FIELD_NAMES: Record<string, string> = {
  summary: "问题摘要",
  conclusion: "结论",
  scope: "影响范围",
  otherIssues: "本工单的其他问题",
  location: "定位信息",
  symptom: "问题现象",
  repro: "复现步骤",
  facts: "依据",
  rootCause: "根因",
  codeLocations: "代码定位",
  noCodeLocation: "代码定位",
  fix: "修复方案",
  missing: "待确认事项",
};

export type BugCardSyncErrorCode = keyof typeof BUG_CARD_SYNC_ERRORS;

export class BugCardSyncError extends Error {
  /** `hits` only for BUG_CARD_SENSITIVE_CONTENT: field and rule names, never the text that was found. */
  constructor(public readonly code: BugCardSyncErrorCode, public readonly hits: readonly BugCardSensitiveHit[] = []) {
    super(code);
    this.name = "BugCardSyncError";
  }
}

/** What is stored: the code, and for sensitive content the hits after it ("CODE symptom:customer_email"). */
export function toStoredSyncError(code: BugCardSyncErrorCode, hits: readonly BugCardSensitiveHit[] = []): string {
  return [code, ...hits.map((hit) => `${hit.field}:${hit.rule}`)].join(" ");
}

const HIT = /^([A-Za-z]+):([a-z_]+)$/;

export function parseStoredSyncError(value: string): { code: BugCardSyncErrorCode; hits: BugCardSensitiveHit[] } {
  const [first = "", ...rest] = value.split(" ");
  const hits = rest.map((part) => HIT.exec(part));
  if (first !== "BUG_CARD_SENSITIVE_CONTENT" || hits.some((hit) => !hit)) return { code: toBugCardSyncErrorCode(value), hits: [] };
  return { code: first, hits: hits.map((hit) => ({ field: hit![1]!, rule: hit![2]! })) };
}

/** A stored value that is not a known code is a raw message from before codes were stored; it is not shown. */
export function toBugCardSyncErrorCode(value: string): BugCardSyncErrorCode {
  return Object.hasOwn(BUG_CARD_SYNC_ERRORS, value) ? value as BugCardSyncErrorCode : "BUG_CARD_SYNC_FAILED";
}

export function bugCardSyncErrorText(code: BugCardSyncErrorCode, hits: readonly BugCardSensitiveHit[] = []): string {
  const found = hits.map((hit) => `${FIELD_NAMES[hit.field] ?? hit.field} ${hit.rule}`).join("、");
  return `${BUG_CARD_SYNC_ERRORS[code]}${found ? `：${found}` : ""}（${code}）`;
}
