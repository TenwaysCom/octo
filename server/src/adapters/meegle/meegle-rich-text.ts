const record = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

export function richText(value: unknown, depth = 0): string {
  if (depth > 10) return "";
  if (typeof value === "string") {
    if (depth === 0 && /^\s*[\[{]/.test(value)) {
      try {
        const parsed = JSON.parse(value);
        if (Array.isArray(parsed) || parsed?.content || parsed?.ops || parsed?.doc || parsed?.type) {
          return richText(parsed, depth + 1);
        }
      } catch { /* Keep ordinary prose and Markdown. */ }
    }
    return value;
  }
  if (Array.isArray(value)) return value.map((part) => richText(part, depth + 1)).filter(Boolean).join("\n");
  const item = record(value);
  if (!item || /image|file|attachment|video|picture/i.test(String(item.type ?? item.tag ?? ""))) return "";
  const text = richText(item.text ?? item.value ?? item.content ?? item.children ?? item.doc ?? item.ops ?? item.insert, depth + 1);
  const link = item.href ?? item.url ?? item.link ?? record(item.attrs)?.href;
  return typeof link === "string" && /^https?:\/\//i.test(link) && !text.includes(link) ? (text + " " + link).trim() : text;
}
