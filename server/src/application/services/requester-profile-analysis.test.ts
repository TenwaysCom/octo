import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { logger } from "../../logger.js";
import { join } from "node:path";
import { extractProfile, profileFingerprint, renderProfilePrompt, type ProfileInput, type ProfileOutput } from "../../domain/user-profile-extractor.js";
import {
  analyzeSubject, chunkProfileInput, consolidationCandidates, coverage, DEFAULT_LIMITS,
  finalContext, fingerprint, independentEvents, parseArgs, reduceInput,
  runRequesterProfileAnalysis, prepareRequesterProfileSubject, validateBundle, validateImprovements, validateTraits,
  type AnalysisRuntime, type AnalysisSource, type AnalysisSubject,
} from "./requester-profile-analysis.js";

function input(count = 3): ProfileInput {
  return {
    subjectKey: "subject-1", accessScope: "test-source", methodVersion: "v3-draft", windowPolicy: "synthetic-window",
    tickets: Array.from({ length: count }, (_, index) => ({ key: `T${index + 1}`, semanticVersion: "v1" })),
    evidence: Array.from({ length: count }, (_, index) => ({ id: `E${index + 1}`, ticketKey: `T${index + 1}`, kind: "message", role: "requester", text: `event:A${index} 合成需求：减少手工录入并保留核对能力。`, version: "v1" })),
    limitations: ["仅合成资料"],
  };
}
function subject(count = 3): AnalysisSubject {
  const value = input(count);
  return {
    displayName: "合成用户", input: value,
    identity: { baseId: "private-base", tableId: "private-table", userId: "private-user" },
    ticketIndex: value.tickets.map(ticket => ({ key: ticket.key, ref: { baseId: "private-base", tableId: "private-table", recordId: ticket.key }, detailDescription: "private-locator-not-for-model" })),
    evidenceIndex: value.evidence.map((item, index) => ({ ...item, eventKey: `event-${index}`, messageId: `private-msg-${index}` })),
  };
}
function claim(patch: Partial<ProfileOutput["claims"][number]> = {}): ProfileOutput["claims"][number] {
  return { id: "C1", kind: "needs", summary: "流程改进减少重复录入", statement: "在流程改进中多次要求减少重复录入。", scope: "合成独立流程改进事件", basis: "repeated", status: "supported", evidenceIds: ["E1", "E2"], counterEvidenceIds: [], ...patch };
}
const traits = (claims: ProfileOutput["claims"]): ProfileOutput => ({ claims, failedClaims: [], limitations: [] });
const source: AnalysisSource = { label: "synthetic", observedAt: "2026-12-01", latestSyncedAt: "2026-09-13", limitations: ["历史快照"] };
function bundle() { return { schemaVersion: "requester-profile-source/v1", source, subjects: [subject()] }; }
function runtime(client: AnalysisRuntime["client"]): AnalysisRuntime {
  return { provider: "synthetic", configuredModel: "stub", runtimeFingerprint: "stub-only", client, extractor: { extractProfile, profileFingerprint } };
}
async function directoryTest(run: (directory: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "requester-profile-test-"));
  try { await run(directory); } finally { await rm(directory, { recursive: true, force: true }); }
}

describe("requester profile analysis", () => {
  it("retains private indexes and rejects mismatched source references", () => {
    const value = bundle(), parsed = validateBundle(value);
    expect(parsed.subjects[0].identity).toEqual(value.subjects[0].identity);
    expect(parsed.subjects[0].ticketIndex?.[0].detailDescription).toBe("private-locator-not-for-model");
    expect(parsed.subjects[0].evidenceIndex?.[0].messageId).toBe("private-msg-0");
    value.subjects[0].evidenceIndex![0].text = "unmatched text";
    expect(() => validateBundle(value)).toThrow("SOURCE_EVIDENCE_INDEX_INVALID");
  });

  it("covers all 67 physical tickets and evidence exactly once", () => {
    const value = input(67), chunks = chunkProfileInput(value);
    expect(chunks.map(chunk => chunk.tickets.length)).toEqual([30, 30, 7]);
    expect(coverage(value, chunks).coveredTicketCount).toBe(67);
    expect(chunks.flatMap(chunk => chunk.evidence)).toEqual(value.evidence);
    expect(() => coverage(value, chunks.slice(0, 2))).toThrow("CHUNK_COVERAGE_INVALID");
  });

  it("splits by character budgets and explicitly rejects an oversized single ticket", () => {
    const value = input(4);
    const size = JSON.stringify({ ...value, tickets: [value.tickets[0]], evidence: [value.evidence[0]] }).length + 5;
    const chunks = chunkProfileInput(value, { ...DEFAULT_LIMITS, maxChunkChars: size });
    expect(chunks).toHaveLength(4);
    expect(chunks.flatMap(chunk => chunk.evidence)).toHaveLength(4);
    expect(() => chunkProfileInput(value, { ...DEFAULT_LIMITS, maxChunkChars: 10 })).toThrow("SINGLE_TICKET_EXCEEDS_CHUNK_BUDGET");
  });

  it("splits full chunks when the rendered per-kind citation lists exceed the prompt allowance", () => {
    const value = input(2);
    value.evidence = value.tickets.flatMap(ticket => Array.from({ length: 180 }, (_, i) => ({
      id: ticket.key + ".M" + String(i).padStart(3, "0") + "x".repeat(32), ticketKey: ticket.key,
      kind: "message" as const, role: "requester" as const, text: "x", version: "v1",
    })));
    expect(JSON.stringify(value).length).toBeLessThan(DEFAULT_LIMITS.maxChunkChars);
    expect(renderProfilePrompt(value).length).toBeGreaterThan(DEFAULT_LIMITS.maxChunkChars + 10_000);
    const chunks = chunkProfileInput(value);
    expect(chunks).toHaveLength(2);
    expect(chunks.flatMap(chunk => chunk.evidence)).toEqual(value.evidence);
    expect(chunks.every(chunk => renderProfilePrompt(chunk).length <= DEFAULT_LIMITS.maxChunkChars + 10_000)).toBe(true);
  });

  it("selects the latest 30 whole tickets by creation time and keeps all private indexes aligned", () => {
    const value = subject(35);
    value.ticketIndex = value.ticketIndex!.map((item, index) => ({ ...item, createdAt: new Date(Date.UTC(2026, 10, index + 1)).toISOString() }));
    const selected = prepareRequesterProfileSubject(value, source);
    expect(selected.input.tickets.map(item => item.key)).toEqual(Array.from({ length: 30 }, (_, index) => `T${35 - index}`));
    expect(selected.ticketIndex!.map(item => item.key)).toEqual(selected.input.tickets.map(item => item.key));
    expect(selected.input.evidence.map(item => item.id)).toEqual(Array.from({ length: 30 }, (_, index) => `E${index + 6}`));
    expect(selected.evidenceIndex).toHaveLength(30);
    expect(prepareRequesterProfileSubject(selected, source)).toEqual(selected);
    expect(() => prepareRequesterProfileSubject(selected, source, "full")).toThrow("PROFILE_FULL_SOURCE_REQUIRED");
    expect(prepareRequesterProfileSubject(value, source, "full").input.tickets).toHaveLength(35);
  });

  it("uses stable refs for tied or unknown creation times and ignores sync timestamps", () => {
    const value = subject(3);
    value.ticketIndex = value.ticketIndex!.map((item, index) => ({ ...item, ...(index === 2 ? {} : { createdAt: "2026-11-01T00:00:00Z" }), syncedAt: `2099-01-0${3 - index}T00:00:00Z` }));
    const selected = prepareRequesterProfileSubject(value, source);
    expect(selected.input.tickets.map(item => item.key)).toEqual(["T1", "T2", "T3"]);
    expect(selected.analysisWindow?.missingCreatedAtCount).toBe(1);
    expect(selected.input.limitations.join()).toContain("缺少可用创建时间");
  });

  it("drops the oldest complete ticket until the entire rendered prompt fits", () => {
    const value = subject(3);
    value.ticketIndex = value.ticketIndex!.map((item, index) => ({ ...item, createdAt: new Date(Date.UTC(2026, 10, index + 1)).toISOString() }));
    value.input.evidence = value.input.evidence.map(item => ({ ...item, text: "x".repeat(50_000) }));
    value.evidenceIndex = value.evidenceIndex!.map(item => ({ ...item, text: "x".repeat(50_000) }));
    const selected = prepareRequesterProfileSubject(value, source);
    expect(selected.input.tickets.map(item => item.key)).toEqual(["T3", "T2"]);
    expect(selected.input.evidence.map(item => item.id)).toEqual(["E2", "E3"]);
    expect(selected.evidenceIndex!.map(item => item.id)).toEqual(["E2", "E3"]);
    expect(selected.analysisWindow?.droppedForBudget).toBe(1);
    expect(renderProfilePrompt(selected.input).length).toBeLessThanOrEqual(120_000);
    expect(selected.input.evidence.every(item => item.text.length === 50_000)).toBe(true);
    expect(prepareRequesterProfileSubject(selected, source)).toEqual(selected);
  });

  it("rejects an oversized newest ticket before any model call instead of skipping it", async () => {
    await directoryTest(async directory => {
      const value = subject(2);
      value.ticketIndex![0].createdAt = "2026-11-02T00:00:00Z";
      value.ticketIndex![1].createdAt = "2026-11-01T00:00:00Z";
      value.input.evidence[0].text = "x".repeat(120_000);
      const client = { createJsonCompletion: vi.fn() };
      await expect(analyzeSubject({ subject: value, source, runtime: runtime(client), outputDir: directory })).rejects.toMatchObject({ code: "SINGLE_TICKET_EXCEEDS_PROMPT_BUDGET" });
      expect(client.createJsonCompletion).not.toHaveBeenCalled();
    });
  });

  it("keeps explicit full analysis on the original chunk and final stages", async () => {
    await directoryTest(async directory => {
      const client = { createJsonCompletion: vi.fn(async () => ({ content: '{"claims":[],"limitations":[]}', model: "stub-model" })) };
      const report = await analyzeSubject({ subject: subject(67), source, runtime: runtime(client), outputDir: directory, mode: "full" });
      expect(report.stages.map(stage => stage.name)).toEqual(["chunk-1-traits", "chunk-2-traits", "chunk-3-traits", "final-traits"]);
      expect(report.coverage.selectedTicketCount).toBe(67);
      expect(client.createJsonCompletion).toHaveBeenCalledTimes(4);
    });
  });

  it("requires original sources and verified independent events for repeated claims", () => {
    const value = input();
    expect(validateTraits(traits([claim()]), value).failedClaims[0].errors[0].errorCode).toBe("PROFILE_EVENT_IDENTITY_REQUIRED");
    expect(validateTraits(traits([claim()]), value, new Map([["T1", "same-event"], ["T2", "same-event"]])).failedClaims[0].errors[0].errorCode).toBe("PROFILE_EVENTS_NOT_INDEPENDENT");
    expect(validateTraits(traits([claim()]), value, independentEvents(subject())).claims).toHaveLength(1);
    expect(validateTraits(traits([claim({ evidenceIds: ["E1"] })]), value).failedClaims[0].errors[0].errorCode).toBe("PROFILE_REPETITION_UNSUPPORTED");
    const conflicted = subject();
    conflicted.evidenceIndex!.push({ ...conflicted.evidenceIndex![0], id: "extra", eventKey: "a different event" });
    expect(() => independentEvents(conflicted)).toThrow("SOURCE_EVENT_CONFLICT");
  });

  it("requires requester messages for all newly generated categories", () => {
    const value = input(), events = independentEvents(subject());
    value.evidence = value.evidence.map(item => ({ ...item, kind: "ticket_field" }));
    for (const kind of ["behavior", "communication", "needs"] as const) {
      expect(validateTraits(traits([claim({ kind })]), value, events).failedClaims[0].errors[0].errorCode).toBe("PROFILE_ROLE_UNVERIFIED");
    }
    value.evidence = value.evidence.map(item => ({ ...item, kind: "message", role: "unknown" }));
    expect(validateTraits(traits([claim({ kind: "communication" })]), value, events).failedClaims[0].errors[0].errorCode).toBe("PROFILE_ROLE_UNVERIFIED");
    value.evidence = value.evidence.map(item => ({ ...item, role: "requester" }));
    expect(validateTraits(traits([claim({ kind: "communication" })]), value, events).claims).toHaveLength(1);
  });

  it("rejects foreign references, duplicate citations, false conflicts and Shadow-only needs", () => {
    const value = input(), events = independentEvents(subject());
    expect(validateTraits(traits([claim({ evidenceIds: ["foreign"] })]), value, events).failedClaims[0].errors[0].errorCode).toBe("PROFILE_REFERENCE_INVALID");
    expect(validateTraits(traits([claim({ evidenceIds: ["E1", "E1"] })]), value, events).failedClaims[0].errors[0].errorCode).toBe("PROFILE_DUPLICATE_EVIDENCE");
    expect(validateTraits(traits([claim({ status: "conflicting" })]), value, events).failedClaims[0].errors[0].errorCode).toBe("PROFILE_CONFLICT_INVALID");
    expect(validateTraits(traits([claim({ status: "conflicting", counterEvidenceIds: ["E3"] })]), value, events).claims).toHaveLength(1);
    value.evidence = value.evidence.map(item => ({ ...item, kind: "shadow" }));
    expect(validateTraits(traits([claim()]), value, events).failedClaims[0].errors[0].errorCode).toBe("PROFILE_ROLE_UNVERIFIED");
  });

  it("keeps improvements separate, source-backed and limited to observed material", () => {
    const value = input();
    const output = { improvements: [{ id: "I1", kind: "system_process", statement: "为导出增加明细核对入口。", rationale: "原始需求要求可核对。", successCriterion: "可以逐项定位来源明细。", evidenceIds: ["E1"] }], limitations: [] };
    expect(validateImprovements(output, value).limitations).toEqual(["仅合成资料"]);
    output.improvements[0].evidenceIds = ["foreign"];
    expect(() => validateImprovements(output, value)).toThrow("IMPROVEMENT_REFERENCE_INVALID");
    output.improvements[0].evidenceIds = ["E1"];
    value.evidence[0].kind = "shadow";
    expect(() => validateImprovements(output, value)).toThrow("IMPROVEMENT_PRIMARY_EVIDENCE_REQUIRED");
  });

  it("retains every candidate and all cited support/counter evidence in reduce", () => {
    const value = input(67), candidates = consolidationCandidates([traits([claim()]), traits([claim()])]);
    expect(candidates[0].id).not.toBe(candidates[1].id);
    expect(renderProfilePrompt(value, finalContext(value, candidates))).toContain('"id":"E67"');
    expect(finalContext(value, candidates)).not.toContain('"id":"E67"');
    expect(finalContext(value, candidates)).toContain("chunk-2:C1");
    const actualSize = renderProfilePrompt(value, finalContext(value, candidates)).length;
    expect(() => finalContext(value, candidates, actualSize - 10_001)).toThrow("FINAL_CONTEXT_EXCEEDS_BUDGET");
    expect(() => finalContext(value, candidates, actualSize - 10_000)).not.toThrow();
    const reduced = reduceInput(value, [claim({ status: "conflicting", counterEvidenceIds: ["E3"] }), { evidenceIds: ["E67"] }]);
    expect(reduced.tickets).toHaveLength(67);
    expect(reduced.evidence.map(item => item.id)).toEqual(["E1", "E2", "E3", "E67"]);
    expect(reduced.limitations.some(item => item.includes("归纳可能遗漏模式"))).toBe(true);
    expect(() => reduceInput(value, [{ evidenceIds: ["foreign"] }])).toThrow("REDUCE_REFERENCE_INVALID");
  });

  it("rechecks follow-ups in full mode without extending the citations, exceeding budget or loading unrelated tickets", async () => {
    const data = subject();
    const turns = [
      { ...data.input.evidence[0], id: "PREVIOUS", text: "怎样补传？" },
      { ...data.input.evidence[0], id: "OTHER", role: "other" as const, text: "从库存页面点击补传。" },
    ];
    data.input.evidence[0].text = "仓管自己能补传吗？";
    data.input.evidence[2].text = "无关工单内容";
    data.input.evidence.unshift(...turns);
    data.evidenceIndex = data.input.evidence.map(item => ({ ...item, eventKey: item.ticketKey }));
    const candidate = claim({ basis: "explicit", evidenceIds: ["E1"] });
    const reduced = reduceInput(data.input, [candidate]);
    const small = finalContext(reduced, [candidate]);
    const size = renderProfilePrompt(reduced, small).length;
    expect(finalContext(reduced, [candidate], size - 10_000, data.input)).toEqual(small);
    await directoryTest(async directory => {
      const prompts: string[] = [];
      const configured = runtime({ async createJsonCompletion({ prompt }) {
        prompts.push(prompt);
        return { content: JSON.stringify({ claims: [candidate] }), model: "stub-model" };
      } });
      const result = await analyzeSubject({ subject: data, source, runtime: configured, outputDir: directory, mode: "full" });
      expect(result.status).toBe("complete");
      expect(prompts).toHaveLength(2);
      expect(prompts[0]).toContain("无关工单内容");
      expect(prompts[1]).not.toContain("无关工单内容");
      expect(prompts[1]).toContain("仓管自己能补传吗？");
      expect(prompts[1]).toMatch(/怎样补传？.*从库存页面点击补传。.*"id":"E1"/);
      expect(prompts[1]).not.toMatch(/PREVIOUS|OTHER/);
      expect(prompts[1].length).toBeLessThanOrEqual(DEFAULT_LIMITS.maxFinalChars + 10_000);
    });
  });

  it("caches complete stages and excludes private identities from all model prompts", async () => {
    await directoryTest(async directory => {
      let calls = 0;
      const prompts: string[] = [];
      const configured = runtime({ async createJsonCompletion(request) {
        calls++; prompts.push(request.prompt);
        return { content: request.prompt.startsWith("依据所提供") ? '{"improvements":[],"limitations":[]}' : '{"claims":[],"limitations":[]}', model: "stub-model", diagnostics: { responseHeadersMs: 1, totalMs: 2, totalTokens: 13 } };
      } });
      const args = { subject: subject(), source, runtime: configured, outputDir: directory };
      const first = await analyzeSubject(args);
      expect(first.status).toBe("complete"); expect(calls).toBe(1);
      expect(first.stages.map(stage => stage.name)).toEqual(["single-traits"]);
      expect(prompts.every(prompt => prompt.length <= 120_000)).toBe(true);
      expect(prompts.every(prompt => !prompt.includes("private-base") && !prompt.includes("private-user") && !prompt.includes("合成用户"))).toBe(true);
      expect(first.stages.every(stage => stage.diagnostics?.totalTokens === 13)).toBe(true);
      const second = await analyzeSubject(args);
      expect(calls).toBe(1); expect(second.stages.every(stage => stage.cacheHit)).toBe(true);
      expect("generatedAt" in second ? second.generatedAt : undefined).toBe("generatedAt" in first ? first.generatedAt : undefined);
      expect(second.identity).toEqual(args.subject.identity);
      expect("validation" in second ? second.validation.semanticReview : undefined).toBe("required");
      expect(second.models).toEqual(["stub-model"]);
    });
  });

  it("keeps accepted claims usable while quarantining invalid model references in one call", async () => {
    await directoryTest(async directory => {
      let calls = 0;
      const configured = runtime({ async createJsonCompletion() { calls++; return { content: JSON.stringify({ claims: [claim(), claim({ evidenceIds: ["foreign"] })] }), model: "stub-model" }; } });
      const result = await analyzeSubject({ subject: subject(), source, runtime: configured, outputDir: directory });
      expect(result.status).toBe("complete");
      expect(calls).toBe(1);
      if (result.status !== "complete") throw new Error("Expected completed partition");
      expect(result.traits.claims.map(claim => claim.id)).toEqual(["C1"]);
      expect(result.traits.failedClaims).toMatchObject([{ id: "C2", errors: [{ stage: "claim_validation", errorCode: "PROFILE_REFERENCE_INVALID", issues: [{ path: "claims.1.evidenceIds.0", code: "custom" }] }] }]);
      expect(result.validation.references).toBe("partial");
      expect(result.stages[0].status).toBe("ready");
      const retried = await analyzeSubject({ subject: subject(), source, runtime: configured, outputDir: directory });
      expect(retried.status).toBe("complete");
      expect(calls).toBe(2);
      expect(retried.stages[0].cacheHit).toBe(false);
    });
  });

  it("keeps full chunk failures separate from final accepted traits", async () => {
    await directoryTest(async directory => {
      let calls = 0;
      const configured = runtime({ async createJsonCompletion() {
        calls++;
        const claims = calls === 1 ? [claim({ basis: "explicit", evidenceIds: ["E1"] }), claim({ evidenceIds: ["E2"] })]
          : calls === 2 ? [claim({ basis: "explicit", evidenceIds: ["E31"] })]
          : [claim({ evidenceIds: ["E1", "E31"] }), claim({ basis: "explicit", status: "conflicting", evidenceIds: ["E1"] })];
        return { content: JSON.stringify({ claims }), model: "stub-model" };
      } });
      const result = await analyzeSubject({ subject: subject(31), source, runtime: configured, outputDir: directory, mode: "full" });
      expect(result.status).toBe("complete");
      expect(calls).toBe(3);
      if (result.status !== "complete") throw new Error("Expected completed full partition");
      expect(result.traits.claims.map(claim => claim.id)).toEqual(["C1"]);
      expect(result.traits.failedClaims.map(claim => claim.id)).toEqual(["C2"]);
      expect('intermediateFailedClaims' in result && result.intermediateFailedClaims.map(claim => claim.id)).toEqual(["chunk-1:C2"]);
    });
  });

  it("reconsolidates after a partial chunk retry even when accepted candidates stay unchanged", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      await directoryTest(async directory => {
        vi.setSystemTime(new Date("2026-12-01T00:01:00Z"));
        let calls = 0;
        const configured = runtime({ async createJsonCompletion() {
          calls++;
          const claims = calls === 1 ? [claim(), claim({ evidenceIds: ["E1"] })] : [claim()];
          return { content: JSON.stringify({ claims }), model: "stub-model" };
        } });
        const first = await analyzeSubject({ subject: subject(), source, runtime: configured, outputDir: directory, mode: "full" });
        expect(first.status).toBe("complete");
        expect(calls).toBe(2);
        if (first.status !== "complete") throw new Error("Expected partial full report");
        expect(first.validation).toMatchObject({ structure: "partial", references: "partial" });
        expect('intermediateFailedClaims' in first && first.intermediateFailedClaims).toHaveLength(1);
        vi.setSystemTime(new Date("2026-12-01T00:02:00Z"));
        const observedAt = new Date().toISOString();
        const retried = await analyzeSubject({ subject: subject(), source: { ...source, observedAt }, runtime: configured, outputDir: directory, mode: "full" });
        expect(retried.status).toBe("complete");
        expect(calls).toBe(4);
        if (retried.status !== "complete") throw new Error("Expected repaired full report");
        expect(retried.stages.every(stage => !stage.cacheHit)).toBe(true);
        expect(retried.generatedAt).toBe(observedAt);
        expect(retried.validation).toMatchObject({ structure: "passed", references: "passed" });
        expect('intermediateFailedClaims' in retried && retried.intermediateFailedClaims).toEqual([]);
      });
    } finally { vi.useRealTimers(); }
  });

  it("retains a safe provider error code without its sensitive message", async () => {
    await directoryTest(async directory => {
      const configured = runtime({ async createJsonCompletion() { throw Object.assign(new Error("private-provider-detail"), { code: "DEEPSEEK_TIMEOUT" }); } });
      const result = await analyzeSubject({ subject: subject(), source, runtime: configured, outputDir: directory });
      expect(result.status).toBe("failed");
      expect(result.stages[0].providerErrorCode).toBe("DEEPSEEK_TIMEOUT");
      expect(result).toMatchObject({ errorCode: "DEEPSEEK_TIMEOUT", diagnostic: { stage: "model_request", errorCode: "DEEPSEEK_TIMEOUT" } });
      expect(JSON.stringify(result)).not.toContain("private-provider-detail");
    });
  });

  it("marks changed sources superseded before any model call", async () => {
    await directoryTest(async directory => {
      let calls = 0;
      const configured = runtime({ async createJsonCompletion() { calls++; return { content: "{}", model: "stub-model" }; } });
      const result = await analyzeSubject({ subject: subject(), source, runtime: configured, outputDir: directory, isCurrent: async () => false });
      expect(result.status).toBe("superseded"); expect(calls).toBe(0);
    });
  });

  it("only accepts Server-local source/output arguments and requires an explicit model flag", () => {
    expect(parseArgs(["--source-bundle", "/tmp/input", "--output-dir", "/tmp/output"]).model).toBe(false);
    expect(parseArgs(["--source-bundle", "/tmp/input", "--output-dir", "/tmp/output", "--model"]).model).toBe(true);
    expect(parseArgs(["--source-bundle", "/tmp/input", "--output-dir", "/tmp/output", "--mode", "full"]).mode).toBe("full");
    expect(() => parseArgs(["--model"])).toThrow("CLI_REQUIRED_ARGUMENT_MISSING");
    expect(() => parseArgs(["--octo-checkout", "/tmp/octo"])).toThrow("CLI_ARGUMENT_INVALID");
    expect(() => parseArgs(["--unknown", "x"])).toThrow("CLI_ARGUMENT_INVALID");
  });

  it("writes a no-model coverage plan using only synthetic local input", async () => {
    await directoryTest(async directory => {
      const sourcePath = join(directory, "source.json"), outputDir = join(directory, "output");
      await writeFile(sourcePath, JSON.stringify(bundle()));
      const result = await runRequesterProfileAnalysis(["--source-bundle", sourcePath, "--output-dir", outputDir]);
      expect(result.status).toBe("planned");
      const plan: unknown = JSON.parse(await readFile(join(outputDir, "analysis-plan.private.json"), "utf8"));
      expect(plan).toMatchObject({ modelRequested: false, subjects: [{ coverage: { selectedTicketCount: 3, allInputIncluded: true }, estimatedModelCalls: 1 }] });
    });
  });

  it("fingerprints object keys stably while preserving array order", () => {
    expect(fingerprint({ z: 1, A: 2, a: ["x", "y"] })).toBe(fingerprint({ a: ["x", "y"], A: 2, z: 1 }));
    expect(fingerprint(["x", "y"])).not.toBe(fingerprint(["y", "x"]));
  });
});

it("rejects failure-only selection flags instead of adding a new execution mode", () => {
  expect(() => parseArgs(["--source-bundle", "/tmp/source.json", "--output-dir", "/tmp/output", "--failed-only"])).toThrow("CLI_ARGUMENT_INVALID");
});
