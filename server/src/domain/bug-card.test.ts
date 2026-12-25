import {
  BugCardError,
  bugCardListQuerySchema,
  createBugCardReviewSchema,
  findBugCardSensitiveContent,
  hashBugCardContent,
  isReadOnlySql,
  openMissingCount,
  parseBugCardContent,
  upgradeBugCardContent,
} from "./bug-card.js";
import { bugCardWith, leanBugCard, minimalBugCard, sampleBugCard, structuredBugCard } from "./bug-card-fixtures.js";
import { bugCardSensitiveSamples } from "./bug-card-sensitive-samples.js";

function rejection(content: unknown): { fields: string[]; checks: string[] } {
  try { parseBugCardContent(content); } catch (error) {
    if (error instanceof BugCardError) {
      const details = error.details as { fields: string[]; checks?: string[] };
      return { fields: details.fields, checks: details.checks ?? [] };
    }
    throw error;
  }
  return { fields: [], checks: [] };
}

describe("bug card domain (content v2)", () => {
  it("accepts a complete card and the smallest card that lists its gaps, with regions in a fixed order", () => {
    expect(rejection(sampleBugCard)).toEqual({ fields: [], checks: [] });
    expect(rejection(minimalBugCard)).toEqual({ fields: [], checks: [] });
    expect(parseBugCardContent(bugCardWith((c) => { c.scope.regions = ["us", "eu"]; })).scope.regions).toEqual(["eu", "us"]);
    expect(openMissingCount(parseBugCardContent(sampleBugCard))).toBe(1);
  });

  it("requires the header and modules 2-5, and leaves code and fix optional", () => {
    expect(rejection({}).fields).toEqual(expect.arrayContaining(["summary", "scope", "location", "symptom", "facts", "rootCause"]));
    expect(rejection(bugCardWith((c) => { c.summary = "字".repeat(51); })).fields).toEqual(["summary"]);
    expect(rejection(bugCardWith((c) => { c.symptom.expected = " "; })).fields).toEqual(["symptom.expected"]);
    expect(rejection(bugCardWith((c) => { c.facts = []; })).fields).toEqual(["facts", "rootCause.evidence"]);
    expect(rejection(bugCardWith((c) => { c.facts = Array.from({ length: 11 }, () => c.facts[0]!); })).fields).toEqual(["facts"]);
    expect(rejection(bugCardWith((c) => { delete (c as Record<string, unknown>).codeLocations; delete (c as Record<string, unknown>).fix; })).fields).toEqual([]);
  });

  it("needs a note and a path or a method on a code location, and caps the list at five (C31)", () => {
    expect(rejection(bugCardWith((c) => { c.codeLocations[0]!.method = ""; c.codeLocations[0]!.module = ""; })).fields).toEqual([]);
    expect(rejection(bugCardWith((c) => { c.codeLocations[0]!.path = ""; })).fields).toEqual([]);
    expect(rejection(bugCardWith((c) => { c.codeLocations[0]!.method = ""; c.codeLocations[0]!.path = ""; })).checks).toEqual(["code_place_required"]);
    expect(rejection(bugCardWith((c) => { c.codeLocations[0]!.note = ""; })).fields).toEqual(["codeLocations.note"]);
    expect(rejection(bugCardWith((c) => { c.codeLocations = Array.from({ length: 6 }, () => c.codeLocations[0]!); })).fields).toEqual(["codeLocations"]);
  });

  it("takes a fact and a gap as one sentence each, and still accepts the older two-part ones (C30, C32)", () => {
    const content = bugCardWith((c) => {
      c.facts[0] = { source: "code", result: "单价由 _compute_price_unit 计算。" } as never;
      c.missing[0] = { what: "需要获取价格表，判断单价是否正确。", owner: "Support", status: "open" } as never;
    });
    expect(rejection(content)).toEqual({ fields: [], checks: [] });
    expect(rejection(bugCardWith((c) => { c.facts[0]!.result = " "; })).fields).toEqual(["facts.result"]);
  });

  it("refuses the judgement and the other v1 fields", () => {
    for (const retired of [{ classification: { verdict: "bug", basis: ["x"] } }, { evidenceSummary: "x" }, { regions: ["eu"] }, { phenomenon: "x" }, { fixSuggestion: "x" }]) {
      expect(() => parseBugCardContent({ ...sampleBugCard, ...retired })).toThrow(BugCardError);
    }
  });

  it("runs the five system checks of C22 and reports which one failed", () => {
    expect(rejection(bugCardWith((c) => { c.location.records = []; c.missing = []; })).checks).toEqual(["missing_for_records"]);
    expect(rejection(bugCardWith((c) => { c.location.records = []; c.missing[0]!.status = "done"; })).checks).toEqual(["missing_for_records"]);
    expect(rejection(bugCardWith((c) => { c.rootCause.hypothesis = "暂无法确定"; c.missing = []; })).checks).toEqual(["missing_for_unknown_cause"]);
    expect(rejection(bugCardWith((c) => { c.rootCause.hypothesis = "暂无法确定：可能是并发扣减"; c.missing = []; })).checks).toEqual(["missing_for_unknown_cause"]);
    expect(rejection(bugCardWith((c) => { c.rootCause.evidence = [3]; })).checks).toEqual(["evidence_unknown"]);
    expect(rejection(bugCardWith((c) => { c.rootCause.evidence = [1]; c.facts[0]!.source = "ticket"; })).checks).toEqual(["confidence_too_high"]);
    expect(rejection(bugCardWith((c) => { c.rootCause.evidence = [1]; c.facts[0]!.source = "ticket"; c.rootCause.confidence = "low"; })).checks).toEqual([]);
    expect(rejection(bugCardWith((c) => { c.repro = { status: "reproduced" } as never; }))).toEqual({ fields: [], checks: [] });
    expect(rejection(bugCardWith((c) => { delete (c as Record<string, unknown>).repro; }))).toEqual({ fields: [], checks: [] });
    expect(rejection(bugCardWith((c) => { c.facts[1]!.sql = "UPDATE stock_picking SET state = 'done'"; })).checks).toEqual(["sql_not_read_only"]);
    expect(rejection(bugCardWith((c) => { c.fix = { dataQuery: "DELETE FROM stock_move" } as never; })).checks).toEqual(["sql_not_read_only"]);
  });

  it("needs only the cause and its facts, and treats every fact as the basis (C37, C39)", () => {
    const lean = (change: (content: any) => void) => rejection(bugCardWith(change as never, leanBugCard));
    expect(rejection(leanBugCard)).toEqual({ fields: [], checks: [] });
    expect(lean((c) => { c.facts = [{ source: "ticket", result: "客户说的" }]; }).checks).toEqual(["confidence_too_high"]);
    expect(lean((c) => { c.fix = { items: [" "] }; }).fields).toEqual(["fix.items"]);
    expect(lean((c) => { c.fix = { items: ["执行 UPDATE sale_order SET state = 1"] }; }).checks).toEqual(["sql_not_read_only"]);
    expect(lean((c) => { c.fix = { items: ["Lines delete from the order when it is confirmed."] }; }).checks).toEqual([]);
  });

  it("takes a conclusion, a premise, code roles and a structured fix, and checks the changes (C47-C57)", () => {
    const structured = (change: (content: any) => void) => rejection(bugCardWith(change as never, structuredBugCard));
    expect(rejection(structuredBugCard)).toEqual({ fields: [], checks: [] });
    expect(upgradeBugCardContent(parseBugCardContent(structuredBugCard))).toEqual(structuredBugCard);
    expect(structured((c) => { delete c.fix.changes[1].how; }).checks).toEqual(["change_how_required"]);
    expect(structured((c) => { delete c.fix.changes[0].how; }).checks).toEqual([]);
    expect(structured((c) => { delete c.fix.changes[0].how; c.fix.changes[0].table.rows = [["", " "]]; }).checks).toEqual(["change_how_required"]);
    expect(structured((c) => { c.fix.changes[0].table.rows[0][2] = "执行 UPDATE sale_order SET state = 1"; }).checks).toEqual(["sql_not_read_only"]);
    expect(structured((c) => { c.noCodeLocation = { reason: "not_found", note: " " }; }).fields).toEqual(["noCodeLocation.note"]);
    expect(findBugCardSensitiveContent(parseBugCardContent(bugCardWith((c: any) => { c.fix.changes[0].table.rows[0][2] = "密码：Hunter2Secret"; }, structuredBugCard)))).toEqual([{ field: "fix", rule: "password_assignment" }]);
  });

  it("turns an older card into today's shape without losing text, and only once", () => {
    const old = parseBugCardContent(bugCardWith((c) => {
      Object.assign(c.rootCause, { alternatives: [{ text: "仓库配置错", ruleOut: "查仓库的承运方式" }] });
      c.fix = { code: "改取值", regression: "手工建单", dataScope: "10 张单", dataFix: "改回", dataQuery: "SELECT 1", workaround: "手工改", verify: "建单看结果" } as never;
    }));
    const next = upgradeBugCardContent(old);
    expect(next.rootCause).toEqual({ hypothesis: old.rootCause.hypothesis, confidence: "medium" });
    expect(next.repro).toEqual({ steps: old.repro!.steps });
    expect(next.codeLocations).toEqual(leanBugCard.codeLocations);
    expect(next.fix).toEqual({ items: ["改取值", "可能影响：手工建单", "先确认：把正确方式设为默认后重做", "另一种可能：仓库配置错；排除方法：查仓库的承运方式", "历史数据：10 张单", "数据处理：改回",
      "查询受影响的数据：\nSELECT 1", "临时方案：手工改", "验收：建单看结果"] });
    expect(rejection(next)).toEqual({ fields: [], checks: [] });
    expect(upgradeBugCardContent(next)).toEqual(next);
    expect(upgradeBugCardContent(parseBugCardContent(leanBugCard))).toEqual(leanBugCard);
  });

  it("treats only one reading statement as read-only SQL", () => {
    for (const sql of ["SELECT 1", "select * from a where b = 'update'", "WITH x AS (SELECT 1) SELECT * FROM x", "SELECT write_date FROM t;", "-- delete\nSELECT 1"]) {
      expect(isReadOnlySql(sql)).toBe(true);
    }
    for (const sql of ["UPDATE t SET a = 1", "SELECT 1; DELETE FROM t", "WITH d AS (DELETE FROM t RETURNING *) SELECT * FROM d", "SELECT * FROM t FOR UPDATE", "EXPLAIN ANALYZE DELETE FROM t"]) {
      expect(isReadOnlySql(sql)).toBe(false);
    }
  });

  it("hashes content independently of key order and empty optional fields", () => {
    const a = parseBugCardContent(sampleBugCard);
    const reordered = Object.fromEntries(Object.entries(sampleBugCard).reverse());
    const b = parseBugCardContent({ ...reordered, scope: { regions: ["eu"] }, otherIssues: undefined });
    expect(hashBugCardContent(a)).toBe(hashBugCardContent(b));
    expect(hashBugCardContent(a)).not.toBe(hashBugCardContent({ ...a, summary: "另一个摘要" }));
  });

  it.each([
    ["a label beside its value", ["项目", "值"], [["密码", "Hunter2Secret"]], "password_assignment"],
    ["a value two cells further", ["项目", "说明", "值"], [["api_key", "接口用", "abcdEFGH12345678"]], "secret_assignment"],
    ["a column title", ["账号", "密码"], [["admin", "Hunter2Secret"]], "password_assignment"],
    ["the title row itself", ["密码", "Hunter2Secret"], [["a", "b"]], "password_assignment"],
    ["a secret written like a name", ["项目", "值"], [["密码", "hunter_secret2"]], "password_assignment"],
    ["a customer contact", ["项目", "值"], [["客户邮箱", "li@example.com"]], "customer_email"],
  ])("flags %s in a table of the fix", (_name, columns, rows, rule) => {
    const content = parseBugCardContent(bugCardWith((c: any) => { c.fix.changes[0].table = { columns, rows }; }, structuredBugCard));
    expect(findBugCardSensitiveContent(content)).toEqual([{ field: "fix", rule }]);
  });

  it.each([
    [["字段", "现状", "改哪里"], [["access_token", "过期后不刷新", "tw_connector_api"]]],
    [["字段", "改法"], [["password", "required"], ["secret", "`res_users.password_crypt`"]]],
  ])("does not flag a table that names a secret's field (%j)", (columns, rows) => {
    const content = parseBugCardContent(bugCardWith((c: any) => { c.fix.changes[0].table = { columns, rows }; }, structuredBugCard));
    expect(findBugCardSensitiveContent(content)).toEqual([]);
  });

  it("does not flag a table that only talks about passwords", () => {
    const content = parseBugCardContent(bugCardWith((c: any) => { c.fix.changes[0].table = { columns: ["项目", "密码"], rows: [["忘记密码", "发重置邮件"], ["登录", ""]] }; }, structuredBugCard));
    expect(findBugCardSensitiveContent(content)).toEqual([]);
  });

  it.each(bugCardSensitiveSamples.flagged)("flags %s in a fact result", (rule, text) => {
    expect(findBugCardSensitiveContent(parseBugCardContent(bugCardWith((c) => { c.facts[0]!.result = text; })))).toContainEqual({ field: "facts", rule });
  });

  it("also flags credentials in the error text, SQL and code location notes", () => {
    const hits = findBugCardSensitiveContent(parseBugCardContent(bugCardWith((c) => {
      (c.symptom as Record<string, string>).error = "连 postgres://odoo:s3cret@db.eu:5432/prod 失败";
      c.codeLocations[0]!.note = "password=hunter2";
    })));
    expect(hits.map((hit) => hit.field)).toEqual(expect.arrayContaining(["symptom", "codeLocations"]));
  });

  it.each(bugCardSensitiveSamples.clean)("does not flag ordinary diagnostic text: %s", (text) => {
    expect(findBugCardSensitiveContent(parseBugCardContent(bugCardWith((c) => { c.facts[0]!.result = text; })))).toEqual([]);
  });

  it("accepts one or many base/table scopes and rejects malformed ones (Q8)", () => {
    expect(bugCardListQuerySchema.parse({ scope: "app1/tbl1" }).scope).toEqual(["app1/tbl1"]);
    expect(bugCardListQuerySchema.parse({ scope: ["app1/tbl1", "app1/tbl2"] }).scope).toHaveLength(2);
    expect(bugCardListQuerySchema.parse({}).scope).toBeUndefined();
    expect(() => bugCardListQuerySchema.parse({ scope: "app1" })).toThrow();
    expect(() => bugCardListQuerySchema.parse({ scope: "a/b/c" })).toThrow();
  });

  it("drops deviation tags for ✅ and rejects unknown tags", () => {
    expect(createBugCardReviewSchema.parse({ revision: 1, verdict: "accurate", deviationTags: ["module_misplaced"], actionRunId: "r" }).deviationTags).toEqual([]);
    expect(createBugCardReviewSchema.parse({ revision: 1, verdict: "wrong", actionRunId: "r" }).deviationTags).toEqual([]);
    expect(() => createBugCardReviewSchema.parse({ revision: 1, verdict: "partial", deviationTags: ["other"], actionRunId: "r" })).toThrow();
  });

  it("no longer filters the queue by AI judgement, draft status or P0", () => {
    expect(bugCardListQuerySchema.parse({ aiVerdict: "not_bug" })).not.toHaveProperty("aiVerdict");
    expect(bugCardListQuerySchema.parse({ reviewStatus: "pending" }).reviewStatus).toBe("pending");
    expect(() => bugCardListQuerySchema.parse({ reviewStatus: "draft" })).toThrow();
    expect(bugCardListQuerySchema.parse({ p0Exempt: "true" })).not.toHaveProperty("p0Exempt");
  });
});
