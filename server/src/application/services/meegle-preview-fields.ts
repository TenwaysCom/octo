import { richText } from "../../adapters/meegle/meegle-rich-text.js";
import { redactSupportText } from "../../domain/support-ticket-analysis.js";
import type { MeegleWorkitem } from "../../adapters/meegle/meegle-client.js";
import { isMeegleProductionBugType } from "../../domain/meegle-workitem-types.js";
import { previewSystemLabels } from "./meegle-cleaning.config.js";
import { resolveMeegleStoryFieldKey } from "./meegle-story-field-config.js";

// Source ticket link populated by lark-base-workflow. Keep custom keys at this mapping boundary.
const sourceTicket = "field_e8ad0a";
const story = resolveMeegleStoryFieldKey("storySummary");
const storyPrd = resolveMeegleStoryFieldKey("prd");
const tech = resolveMeegleStoryFieldKey("techSummary");
const techTask = "66700acbf297a8f821b4b860";

export function getMeeglePreviewFieldKeys(type: string): string[] {
  if (type === "story") return ["description", sourceTicket, story, tech];
  if (type === "techtask" || type === techTask) return ["description"];
  if (isMeegleProductionBugType(type)) return ["description", sourceTicket];
  return [];
}

const aliases = {
  description: ["description", "descriptionText", "Feature Description", "需求描述", "缺陷描述", "问题描述", "描述"],
  storySummary: [story, "storySummary", "需求概述", "需求摘要"],
  acceptanceCriteria: ["acceptanceCriteria", "acceptanceCriterion", "acceptanceStandards", "验收标准", "验收条件"],
  techSummary: [tech, "techSummary", "technicalSummary", "技术方案", "技术摘要"],
  stepsToReproduce: ["stepsToReproduce", "reproductionSteps", "reproduceSteps", "reproSteps", "复现步骤", "重现步骤"],
  expectedResult: ["expectedResult", "expectedResults", "expectedBehavior", "预期结果", "期望结果"],
  actualResult: ["actualResult", "actualResults", "actualBehavior", "实际结果"],
  system: ["system", "系统", "所属系统"],
  relevantSystem: ["relevantSystem", "相关系统"],
  links: [sourceTicket],
  prd: ["requirementDocument", "prd", "prdLink", "需求文档", "需求文档链接"],
};
type Field = keyof typeof aliases;
const normalize = (key: string) => key.toLowerCase().replace(/[\s_-]+/g, "");
const semanticFields = new Map((Object.keys(aliases) as Field[]).flatMap(
  (key) => aliases[key].map((name) => [normalize(name), key] as const),
));

const record = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

export function previewText(value: unknown): string {
  return richText(value)
    .replace(/!\[[^\]]*\]\([^)]*\)|<(?:img|video|source|iframe|object)\b[^>]*>/gi, "")
    .replace(/<\/?(?:p|br|div|li)\b[^>]*>/gi, "\n")
    .replace(/<\/?(?:a|span|b|i|em|strong|ul|ol|table|tr|td|th|code|pre)\b[^>]*>/gi, "")
    .replace(/data:[\w+./;-]+;base64,[a-z\d+/=]+/gi, "")
    .replace(/https?:\/\/[^\s"'<>()）、，。；！\]]+/gi, (url) => {
      try {
        const parsed = new URL(url);
        if (parsed.username || parsed.password || /\/(?:file|image|attachment)s?\//i.test(parsed.pathname)
          || /\.(?:png|jpe?g|gif|svg|webp|zip|pdf|docx?|xlsx?)$/i.test(parsed.pathname)) return "";
        return parsed.origin + parsed.pathname;
      } catch { return ""; }
    }).trim();
}

function indexFields(type: string, raw: Record<string, unknown>, metadata: Record<string, unknown>[]) {
  const values = new Map<string, unknown>();
  const links: string[] = [];
  const documents: { source: "description" | "prd"; value: unknown }[] = [];
  const options = new Map<string, Map<string, string>>();
  const add = (key: string, value: unknown, names: unknown[]) => {
    const semantic = [key, ...names].map((name) => typeof name === "string" && semanticFields.get(normalize(name))).find(Boolean);
    const meta = labels.get(key);
    const choices = meta?.option ?? meta?.options;
    if (Array.isArray(choices)) {
      const byId = new Map<string, string>();
      for (const option of choices) {
        const id = option?.option_id ?? option?.key;
        const label = option?.option_name ?? option?.label;
        if (id != null && typeof label === "string") byId.set(String(id), label);
      }
      options.set(key, byId);
      if (semantic) options.set(semantic, byId);
    }
    values.set(key, value);
    if (semantic === "description") documents.push({ source: semantic, value });
    if (type === "story" && (key === storyPrd || semantic === "prd")) documents.push({ source: "prd", value });
    if (semantic === "links" || semantic === "prd") links.push(richText(value));
    else if (semantic) values.set(semantic, value);
  };
  const labels = new Map(metadata.filter(field => field && (!field.work_item_type_key || field.work_item_type_key === type))
    .map(field => [field.field_key ?? field.key, field]));
  function visit(container: unknown, depth = 0): void {
    if (depth > 3) return;
    if (Array.isArray(container)) {
      for (const entry of container) {
        const field = record(entry);
        const key = field?.field_key ?? field?.key;
        if (!field || typeof key !== "string") continue;
        const meta = labels.get(key);
        add(key, Object.hasOwn(field, "field_value") ? field.field_value : field.value,
          [field.field_alias, field.field_name, field.name, meta?.field_alias, meta?.field_name, meta?.name]);
      }
    } else {
      for (const [key, value] of Object.entries(record(container) ?? {})) {
        if (key === "fields" || key === "work_item_fields") visit(value, depth + 1);
        else add(key, value, [labels.get(key)?.field_name, labels.get(key)?.field_alias, labels.get(key)?.name]);
      }
    }
  }
  visit(raw);
  return { values, links, options, documents };
}

export function documentFields(item: MeegleWorkitem) {
  // Link extraction only needs keys and aliases in the work item, not project field permissions.
  return indexFields(item.type, item.fields, []).documents;
}

export function projectMeegleFields(type: string, payload?: MeegleWorkitem, metadata: Record<string, unknown>[] = []) {
  const { values, links, options } = indexFields(type, payload?.fields ?? {}, metadata);
  const systemLabels = previewSystemLabels(type, values, options);
  const regions = [...new Set(systemLabels.flatMap((label) => {
    const normalized = label.toLowerCase().replace(/欧盟/g, " eu ").replace(/英国/g, " uk ").replace(/美国/g, " us ");
    return [...normalized.matchAll(/(?:^|[^a-z0-9])(eu|uk|us)(?=$|[^a-z0-9])/g)].map((match) => match[1]);
  }))];
  const keys: Field[] = ["description", "acceptanceCriteria"];
  if (type === "story") keys.push("storySummary", "techSummary");
  else if (type === "techtask" || type === techTask) keys.push("techSummary");
  else if (isMeegleProductionBugType(type) || type === "bug") keys.push("stepsToReproduce", "expectedResult", "actualResult");
  const unavailable: string[] = [], linkOnly: string[] = [], truncated: string[] = [];
  if (!systemLabels.length) unavailable.push("systemLabels");
  const content: Partial<Record<Field, string>> = {};
  for (const key of keys) {
    if (!values.has(key)) { unavailable.push(key); continue; }
    const original = richText(values.get(key));
    links.push(original);
    const text = redactSupportText(previewText(original));
    if (!text) {
      if (original.trim()) unavailable.push(key);
      continue;
    }
    if (/https?:\/\//i.test(text) && !text.replace(/\[[^\]]*\]\(https?:\/\/[^)]+\)|https?:\/\/\S+/gi, "").trim()) linkOnly.push(key);
    if (text.length > 12_000) truncated.push(key);
    content[key] = text.slice(0, 12_000).replace(/[\uD800-\uDBFF]$/, "");
  }
  return { content, systemLabels, regions, unavailable, linkOnly, truncated, links };
}
