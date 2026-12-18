import { createHash } from "node:crypto";
import { RequesterProfileFailureFileStore } from "../../adapters/filesystem/requester-profile-failure-store.js";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { logger } from "../../logger.js";
import { join } from "node:path";
import { buildRequesterProfileExport } from "../../scripts/export-requester-profiles.js";
import type { SaveRequesterProfile, SaveRejectedRequesterProfile } from "../../adapters/postgres/requester-profile-store.js";
import { requesterProfileCurrentSchema, type RequesterProfileLastUpdate } from "../../domain/requester-profile.js";
import { extractProfile, profileFingerprint } from "../../domain/user-profile-extractor.js";
import { buildCurrentRequesterProfile, refreshRequesterProfiles, requesterProfileLimitations, semanticSnapshotFingerprint, type RequesterProfileRefreshProgress } from "./requester-profile-refresh.js";
import { validateBundle, type AnalysisRuntime } from "./requester-profile-analysis.js";

const scope = { scopeKey: "synthetic-app-tenant", baseId: "base", tableId: "table" };
const now = () => new Date("2026-12-02T10:00:00Z");
function snapshot(ids = ["ou_a", "ou_b"], titleSuffix = "", includeRequesterNames = false) {
  const requesterNames = new Map<string, string>();
  const rows = ids.map((id, index) => ({ base_id: scope.baseId, table_id: scope.tableId, record_id: "record-" + id,
    title: "Synthetic ticket " + id + titleSuffix, fields_json: { requester: [{ id, name: "Person " + id }], responsible: [{ id: "ou_b", name: "Person ou_b" }] },
    synced_at: "2026-12-01T00:00:00Z", source_updated_at: "2026-11-30T00:00:00Z", created_time: "2026-11-20T00:00:00Z", stale: false,
    ticket_number: String(index + 1), ticket_status: "New", responsible: "Person ou_b", priority: "P2", issue_type: "Question", detail_description: "Synthetic request",
    messages_json: { schemaVersion: 1, messages: [{ messageId: "message-" + id, senderType: "user", senderId: id, createdAt: "2026-11-20T00:00:00Z", content: "以后核对异常时请给明细和对比结果。" }] },
    snapshot_version: 1, thread_id: "thread-" + id, history_complete: true, dirty: false,
  }));
  const value = buildRequesterProfileExport({ groups: ids.map(id => ({ base_id: scope.baseId, table_id: scope.tableId, person_id: id, tickets: 1 })), rows,
    observedAt: "2026-12-01T00:00:00Z", ...(includeRequesterNames ? { onRequesterName: (identity: { requesterId: string }, name: string) => requesterNames.set(identity.requesterId, name) } : {}), adapters: { requesterFields: ["requester"], responsibleFields: ["responsible"], project: (_, createdAt) => ({ createdAt }), redact: value => value, shadow: () => undefined,
      prepare: messages => messages.map(message => ({ messageId: message.messageId, text: message.content ?? "", createdAt: message.createdAt })) } });
  return { bundle: validateBundle(value.bundle), snapshot: value.snapshot, ...(includeRequesterNames ? { requesterNames } : {}) };
}
function store() {
  const rejected = new Map<string, SaveRejectedRequesterProfile>();
  const values = new Map<string, SaveRequesterProfile>(), updates = new Map<string, RequesterProfileLastUpdate>(), scheduled = new Map<string, string>(), selections = new Map<string, string[]>();
  return {
    values, rejected, updates, scheduled, selections,
    async getCurrent(_: string, id: string) { const value = values.get(id); if (!value) return undefined; const { failedClaims, ...result } = value.result; return { ...requesterProfileCurrentSchema.parse({ ...result, requesterId: id, sourceScope: value.sourceScope, coverage: value.coverage, generatedAt: value.generatedAt, sourceObservedAt: value.sourceObservedAt, model: value.model, methodVersion: value.methodVersion, lastUpdate: updates.get(id) }), failedClaims }; },
    async getLatestUpdate(_: string, id: string) { return updates.get(id); }, async getLastScheduledPeriod(_: string, id: string) { return scheduled.get(id); },
    async getInputFingerprint(_: string, id: string) { return values.get(id)?.inputFingerprint; }, async getSourceManifest(_: string, id: string) { return values.get(id)?.sourceManifest; },
    async saveSuccess(value: SaveRequesterProfile) { values.set(value.requesterId, value); updates.set(value.requesterId, { status: "succeeded", attemptedAt: value.attemptedAt, errorCode: null }); if (value.scheduledPeriod) scheduled.set(value.requesterId, value.scheduledPeriod); return true; },
    async saveRejectedClaims(value: SaveRejectedRequesterProfile) { rejected.set(value.requesterId, value); const previous = values.get(value.requesterId); if (previous) values.set(value.requesterId, { ...previous, result: { ...previous.result, failedClaims: value.failedClaims } }); updates.set(value.requesterId, { status: "failed", attemptedAt: value.attemptedAt, errorCode: "PROFILE_CLAIM_VALIDATION_FAILED" }); if (value.scheduledPeriod) scheduled.set(value.requesterId, value.scheduledPeriod); return true; },
    async saveFailure(value: { requesterId: string; attemptedAt: string; errorCode: string }) { updates.set(value.requesterId, { status: "failed", attemptedAt: value.attemptedAt, errorCode: value.errorCode }); return true; },
    async markSelectedPeriod(value: { period: string; requesterIds: string[] }) { selections.set(value.period, value.requesterIds); }, async getSelectedRequesterIds(_: string, period: string) { return selections.get(period) ?? []; },
  };
}
async function fixture() {
  const outputDir = await mkdtemp(join(tmpdir(), "requester-profile-refresh-test-")); onTestFinished(() => rm(outputDir, { recursive: true, force: true }));
  const failureDir = await mkdtemp(join(tmpdir(), "requester-profile-failure-test-")); onTestFinished(() => rm(failureDir, { recursive: true, force: true }));
  const failureStore = new RequesterProfileFailureFileStore(failureDir);
  let calls = 0;
  const runtime: AnalysisRuntime = { provider: "synthetic", configuredModel: "test", runtimeFingerprint: "synthetic-v1", extractor: { extractProfile, profileFingerprint }, client: { async createJsonCompletion() {
    calls++;
    return { model: "synthetic-model", content: JSON.stringify({ claims: [{ id: "C1", kind: "communication", summary: "核对时需要明细对比", statement: "明确表示后续核对异常时希望给出明细与对比结果。", scope: "差异核对", basis: "explicit", status: "supported", evidenceIds: ["T1.M1"], counterEvidenceIds: [] }], limitations: ["模型编造的分块/限制不应进入当前画像"] }) };
  } } };
  const deps = { scope, store: store(), outputDir, failureStore, runtime, now, readSnapshot: async (id?: string, _top?: number) => snapshot(id ? [id] : undefined) };
  return { deps, failureDir, calls: () => calls };
}
it("publishes the second ranked requester despite changed anonymous labels, using real export/analysis/conversion", async () => {
  const f = await fixture();
  const result = await refreshRequesterProfiles(f.deps, { apply: true, model: true });
  expect(result.succeeded, JSON.stringify([...f.deps.store.updates.values()])).toBe(2); expect(f.calls()).toBe(2);
  expect(result.errors).toEqual([]);
  expect(f.deps.store.values.get("ou_b")?.result.evidence[0]).toMatchObject({ ticketTitle: expect.any(String), messageId: "message-ou_b", role: "requester" });
  expect(f.deps.store.values.get("ou_b")?.result.limitations.join()).toContain("本次观察仅基于最近创建的1张");
  expect(f.deps.store.values.get("ou_b")?.result.limitations.join()).not.toContain("模型编造");
});
it("stable input provenance ignores ranking aliases but changes for source, thread and method inputs", () => {
  const many = snapshot().bundle.subjects[1], one = snapshot(["ou_b"]).bundle.subjects[0];
  expect(many.input.subjectKey).not.toBe(one.input.subjectKey);
  expect(semanticSnapshotFingerprint(many)).toBe(semanticSnapshotFingerprint(one));
  const altered = structuredClone(one); altered.ticketIndex![0].threadVersion = 2;
  expect(semanticSnapshotFingerprint(altered)).not.toBe(semanticSnapshotFingerprint(one));
});
it("reuses unchanged results and real generation time without new model calls", async () => {
  const f = await fixture(); await refreshRequesterProfiles(f.deps, { apply: true, model: true });
  const generatedAt = f.deps.store.values.get("ou_b")?.generatedAt;
  expect((await refreshRequesterProfiles(f.deps, { apply: true, model: true })).unchanged).toBe(2);
  expect(f.calls()).toBe(2); expect(f.deps.store.values.get("ou_b")?.generatedAt).toBe(generatedAt);
});
it("freezes monthly membership and keeps completed month markers when a saved profile is missing", async () => {
  const f = await fixture(); const options = { apply: true, model: true, scheduledPeriodStart: "2026-11-30T17:00:00Z" };
  await refreshRequesterProfiles(f.deps, options);
  expect(f.deps.store.selections.get("2026-12")).toEqual(["ou_a", "ou_b"]);
  f.deps.store.values.delete("ou_b");
  f.deps.readSnapshot = async (id?: string) => snapshot(id ? [id] : ["ou_new", "ou_a"]);
  const result = await refreshRequesterProfiles(f.deps, options);
  expect(result.skipped).toBe(2); expect(f.calls()).toBe(2); expect(f.deps.store.values.has("ou_new")).toBe(false);
});
it("a fresh month can regenerate a missing result and select its own Top20", async () => {
  const f = await fixture(); await refreshRequesterProfiles(f.deps, { apply: true, model: true, scheduledPeriodStart: "2026-10-31T17:00:00Z" });
  f.deps.store.values.delete("ou_b");
  const result = await refreshRequesterProfiles(f.deps, { apply: true, model: true, scheduledPeriodStart: "2026-11-30T17:00:00Z" });
  expect(result.succeeded + result.unchanged).toBe(2); expect(f.deps.store.scheduled.get("ou_b")).toBe("2026-12");
});
it("dry-run never calls a model, writes current state or freezes monthly selection", async () => {
  const f = await fixture(); const result = await refreshRequesterProfiles(f.deps);
  expect(result.planned).toBe(2); expect(f.calls()).toBe(0); expect(f.deps.store.values.size).toBe(0); expect(f.deps.store.selections.size).toBe(0);
  expect(result.errors).toEqual([]);
});
it("visible limitations distinguish verified gaps from unknown completeness", () => {
  const subject = snapshot().bundle.subjects[0];
  expect(requesterProfileLimitations(subject)).toEqual([]);
  Reflect.deleteProperty(subject.ticketIndex![0], "historyComplete");
  expect(requesterProfileLimitations(subject).join()).toContain("无法确认");
  subject.ticketIndex![0].historyComplete = false;
  expect(requesterProfileLimitations(subject).join()).toContain("尚未同步完整");
});

it("rejects stale reuse without discarding the last successful profile", async () => {
  const f = await fixture(); await refreshRequesterProfiles(f.deps, { apply: true, model: true });
  const previous = f.deps.store.values.get("ou_a");
  f.deps.readSnapshot = async (id?: string) => {
    const value = snapshot(id ? [id] : undefined);
    if (id === "ou_a") value.bundle.subjects[0].ticketIndex![0].sourceFingerprint = "changed-after-initial-snapshot";
    return value;
  };
  const result = await refreshRequesterProfiles(f.deps, { apply: true, model: true, scheduledPeriodStart: "2026-11-30T17:00:00Z" });
  expect(result.failed).toBe(1); expect(result.unchanged).toBe(1);
  expect(result.errors[0].errorCode).toBe("PROFILE_SOURCE_CHANGED");
  expect(f.deps.store.values.get("ou_a")).toEqual(previous);
  expect(f.deps.store.scheduled.has("ou_a")).toBe(false);
  expect(f.calls()).toBe(2);
});

it.each(["source_read", "source_recheck"])("retains the snapshot if the requester disappears during %s", async stage => {
  const f = await fixture();
  const options = { apply: true, model: true, requesterId: "ou_a" };
  await refreshRequesterProfiles(f.deps, options);
  const previous = f.deps.store.values.get("ou_a");
  let reads = 0;
  f.deps.readSnapshot = async () => {
    if (stage === "source_read" || reads++ > 0) throw Object.assign(new Error("EXPORT_REQUESTER_NOT_FOUND"), { code: "EXPORT_REQUESTER_NOT_FOUND" });
    return snapshot(["ou_a"], " updated");
  };
  if (stage === "source_read") {
    await expect(refreshRequesterProfiles(f.deps, options)).rejects.toThrow("EXPORT_REQUESTER_NOT_FOUND");
  } else {
    expect((await refreshRequesterProfiles(f.deps, options)).failed).toBe(1);
  }
  expect(f.deps.store.values.get("ou_a")).toEqual(previous);
  f.deps.readSnapshot = async () => snapshot(["ou_a"], " updated");
  expect((await refreshRequesterProfiles(f.deps, options)).succeeded).toBe(1);
  expect(f.deps.store.values.get("ou_a")?.inputFingerprint).not.toEqual(previous?.inputFingerprint);
});

it("keeps a frozen monthly requester's saved profile when their tickets are no longer assigned", async () => {
  const f = await fixture();
  await refreshRequesterProfiles(f.deps, { requesterId: "ou_a", apply: true, model: true });
  const previous = f.deps.store.values.get("ou_a");
  f.deps.store.selections.set("2026-12", ["ou_a"]);
  f.deps.readSnapshot = async () => { throw Object.assign(new Error("EXPORT_REQUESTER_NOT_FOUND"), { code: "EXPORT_REQUESTER_NOT_FOUND" }); };
  const result = await refreshRequesterProfiles(f.deps, { apply: true, model: true, scheduledPeriodStart: "2026-11-30T17:00:00Z" });
  expect(result.errors).toEqual([{ requesterId: "ou_a", stage: "source_read", errorCode: "EXPORT_REQUESTER_NOT_FOUND" }]);
  expect(f.deps.store.values.get("ou_a")).toEqual(previous);
  expect(f.deps.store.updates.get("ou_a")).toMatchObject({ status: "failed", errorCode: "EXPORT_REQUESTER_NOT_FOUND" });
  expect(f.calls()).toBe(1);
});

it("isolates a provider failure and preserves the prior valid record", async () => {
  const f = await fixture(); await refreshRequesterProfiles(f.deps, { apply: true, model: true });
  const previous = f.deps.store.values.get("ou_a");
  f.deps.readSnapshot = async (id?: string) => snapshot(id ? [id] : undefined, " updated source");
  const complete = f.deps.runtime.client.createJsonCompletion;
  let attempts = 0;
  f.deps.runtime.client.createJsonCompletion = request => {
    if (attempts++ === 0) throw Object.assign(new Error("sensitive provider text"), { code: "ZCODE_TIMEOUT" });
    return complete(request);
  };
  const result = await refreshRequesterProfiles(f.deps, { apply: true, model: true });
  expect(result.failed).toBe(1); expect(result.succeeded).toBe(1);
  expect(f.deps.store.values.get("ou_a")).toEqual(previous);
  expect(f.deps.store.updates.get("ou_a")).toMatchObject({ status: "failed", errorCode: "ZCODE_TIMEOUT" });
  expect(JSON.stringify([...f.deps.store.updates])).not.toContain("sensitive provider text");
});

it("returns the actual safe diagnostic for a single failed requester", async () => {
  const f = await fixture();
  f.deps.runtime.client.createJsonCompletion = async () => { throw Object.assign(new Error("private-provider-response"), { code: "ZCODE_TIMEOUT" }); };
  const result = await refreshRequesterProfiles(f.deps, { requesterId: "ou_b", apply: true, model: true });
  expect(result).toEqual({ selected: 1, succeeded: 0, partial: 0, unchanged: 0, failed: 1, skipped: 0, planned: 0, acceptedClaims: 0, rejectedClaims: 0, claimErrors: [],
    errors: [{ requesterId: "ou_b", stage: "model_request", errorCode: "ZCODE_TIMEOUT" }] });
  expect(f.deps.store.updates.get("ou_b")).toMatchObject({ status: "failed", errorCode: "ZCODE_TIMEOUT" });
});

it("returns diagnostics linked to each failed requester while continuing successful requesters", async () => {
  const f = await fixture();
  f.deps.readSnapshot = async (id?: string) => snapshot(id ? [id] : ["ou_a", "ou_b", "ou_c"]);
  const complete = f.deps.runtime.client.createJsonCompletion;
  let attempts = 0;
  f.deps.runtime.client.createJsonCompletion = request => {
    const attempt = attempts++;
    if (attempt === 0) throw Object.assign(new Error("private-provider-response"), { code: "ZCODE_TIMEOUT" });
    if (attempt === 2) return Promise.resolve({ model: "synthetic-model", content: "private-invalid-model-json" });
    return complete(request);
  };
  const result = await refreshRequesterProfiles(f.deps, { top: 3, apply: true, model: true });
  expect(result).toEqual({ selected: 3, succeeded: 1, partial: 0, unchanged: 0, failed: 2, skipped: 0, planned: 0, acceptedClaims: 1, rejectedClaims: 0, claimErrors: [],
    errors: [{ requesterId: "ou_a", stage: "model_request", errorCode: "ZCODE_TIMEOUT" }, { requesterId: "ou_c", stage: "json_parse", errorCode: "PROFILE_JSON_INVALID" }] });
  expect(f.deps.store.values.has("ou_b")).toBe(true);
  expect(f.deps.store.values.has("ou_a")).toBe(false);
  expect(f.deps.store.values.has("ou_c")).toBe(false);
});

it("forwards manual Top3 and Top49, while default and monthly selection remain Top20", async () => {
  const f = await fixture();
  const ids = Array.from({ length: 49 }, (_, i) => `ou_synthetic_${i}`);
  const reads: Array<{ id?: string; top?: number }> = [];
  f.deps.readSnapshot = async (id?: string, top?: number) => { reads.push({ id, top }); return snapshot(id ? [id] : ids.slice(0, top)); };
  for (const [options, expected] of [[{ top: 3 }, 3], [{ top: 49 }, 49], [{}, 20], [{ top: 49, scheduledPeriodStart: "2026-11-30T17:00:00Z" }, 20]] satisfies Array<[{ top?: number; scheduledPeriodStart?: string }, number]>) {
    const result = await refreshRequesterProfiles(f.deps, options);
    expect(result).toMatchObject({ selected: expected, planned: expected, succeeded: 0, failed: 0 });
    expect(reads.at(-1)).toEqual({ id: undefined, top: expected });
  }
  expect(f.calls()).toBe(0); expect(f.deps.store.values.size).toBe(0); expect(f.deps.store.selections.size).toBe(0);
});

it("rejects invalid manual counts and requester/top combinations before reading sources or stores", async () => {
  const f = await fixture();
  const readSnapshot = vi.fn(f.deps.readSnapshot);
  const getSelectedRequesterIds = vi.spyOn(f.deps.store, "getSelectedRequesterIds");
  for (const top of [0, -1, 1.5, 50, Number.NaN]) await expect(refreshRequesterProfiles({ ...f.deps, readSnapshot }, { top })).rejects.toThrow();
  await expect(refreshRequesterProfiles({ ...f.deps, readSnapshot }, { requesterId: "ou_a", top: 3 })).rejects.toMatchObject({ code: "PROFILE_SELECTION_REQUIRED" });
  expect(readSnapshot).not.toHaveBeenCalled(); expect(getSelectedRequesterIds).not.toHaveBeenCalled();
});

it("stores a specific safe code when saving a successful result fails", async () => {
  const f = await fixture();
  vi.spyOn(f.deps.store, "saveSuccess").mockRejectedValueOnce(new Error("private-database-connection"));
  const result = await refreshRequesterProfiles(f.deps, { apply: true, model: true });
  expect(result).toMatchObject({ failed: 1, succeeded: 1 });
  expect(f.deps.store.updates.get("ou_a")).toMatchObject({ status: "failed", errorCode: "PROFILE_SAVE_FAILED" });
  expect(JSON.stringify([...f.deps.store.updates])).not.toContain("private-database-connection");
});
it("logs failure-save errors safely even though no diagnostic can be written to the database", async () => {
  const f = await fixture();
  const errorLog = vi.spyOn(logger, "error").mockImplementation(() => undefined);
  onTestFinished(() => errorLog.mockRestore());
  f.deps.runtime.client.createJsonCompletion = async () => { throw Object.assign(new Error("private-model-reply"), { code: "ZCODE_TIMEOUT" }); };
  vi.spyOn(f.deps.store, "saveFailure").mockRejectedValueOnce(new Error("private-database-credentials"));
  await expect(refreshRequesterProfiles(f.deps, { apply: true, model: true })).rejects.toMatchObject({ diagnostic: { stage: "save_failure", errorCode: "PROFILE_FAILURE_SAVE_FAILED" } });
  expect(errorLog).toHaveBeenCalledWith(expect.objectContaining({ stage: "save_failure", errorCode: "PROFILE_FAILURE_SAVE_FAILED", originalErrorCode: "ZCODE_TIMEOUT", actionRunId: expect.any(String), subjectAlias: expect.any(String) }), "REQUESTER_PROFILE_FAILURE_SAVE_FAILED");
  expect(JSON.stringify(errorLog.mock.calls)).not.toContain("private-");
  expect(JSON.stringify(errorLog.mock.calls)).not.toContain("ou_a");
});
it("classifies fresh-source read failures without dropping a valid old result", async () => {
  const f = await fixture();
  await refreshRequesterProfiles(f.deps, { apply: true, model: true });
  const previous = f.deps.store.values.get("ou_a");
  f.deps.readSnapshot = async (id?: string) => {
    if (id) throw new Error("private-source-connection");
    return snapshot();
  };
  const result = await refreshRequesterProfiles(f.deps, { apply: true, model: true });
  expect(result.failed).toBe(2);
  expect(f.deps.store.updates.get("ou_a")?.errorCode).toBe("PROFILE_SOURCE_RECHECK_FAILED");
  expect(f.deps.store.values.get("ou_a")).toEqual(previous);
  expect(f.calls()).toBe(2);
});

function failurePath(directory: string, requesterId = "ou_a", scopeKey = scope.scopeKey) {
  return join(directory, createHash("sha256").update(JSON.stringify([scopeKey, requesterId])).digest("hex") + ".private.json");
}

it("keeps the exact failed JSON call privately, replaces the latest failure, and does not leak it to logs or results", async () => {
  const f = await fixture();
  const errorLog = vi.spyOn(logger, "error").mockImplementation(() => undefined);
  onTestFinished(() => errorLog.mockRestore());
  const call = vi.fn(f.deps.runtime.client.createJsonCompletion).mockResolvedValue({ model: "actual-model", content: "private invalid model output" });
  f.deps.runtime.client.createJsonCompletion = call;
  const result = await refreshRequesterProfiles(f.deps, { requesterId: "ou_a", apply: true, model: true });
  const path = failurePath(f.failureDir);
  expect(JSON.parse(await readFile(path, "utf8"))).toEqual({ schemaVersion: 1, attemptedAt: now().toISOString(), diagnostic: { stage: "json_parse", errorCode: "PROFILE_JSON_INVALID", actionRunId: expect.any(String) }, modelCall: { prompt: call.mock.calls[0][0].prompt, response: { model: "actual-model", content: "private invalid model output" } } });
  expect(call.mock.calls[0][0]).toMatchObject({ reasoningEffort: "low", collectDiagnostics: true, actionRunId: expect.any(String) });
  expect(JSON.stringify({ result, logs: errorLog.mock.calls })).not.toContain("private invalid model output");
  expect(JSON.stringify({ result, logs: errorLog.mock.calls })).not.toContain(call.mock.calls[0][0].prompt);
  call.mockResolvedValue({ model: "latest-model", content: "latest invalid output" });
  await refreshRequesterProfiles(f.deps, { requesterId: "ou_a", apply: true, model: true });
  expect(await readdir(f.failureDir)).toEqual([path.split("/").at(-1)]);
  expect(JSON.parse(await readFile(path, "utf8")).modelCall.response).toEqual({ model: "latest-model", content: "latest invalid output" });
  await rm(f.deps.outputDir, { recursive: true, force: true });
  expect(JSON.parse(await readFile(path, "utf8")).modelCall.response.content).toBe("latest invalid output");
});

it("captures the actual invalid cited ID alongside its claim-validation diagnostic", async () => {
  const f = await fixture();
  const content = JSON.stringify({ claims: [{ kind: "behavior", summary: "核对引用证据来源", statement: "有来源的观察", basis: "explicit", status: "supported", evidenceIds: ["T1.M999"], counterEvidenceIds: [] }] });
  const call = vi.fn().mockResolvedValue({ model: "actual-model", content });
  f.deps.runtime.client.createJsonCompletion = call;
  const result = await refreshRequesterProfiles(f.deps, { requesterId: "ou_a", apply: true, model: true });
  expect(result).toMatchObject({ partial: 1, failed: 0, acceptedClaims: 0, rejectedClaims: 1, errors: [], claimErrors: [{ requesterId: "ou_a", claimId: "C1", stage: "claim_validation", errorCode: "PROFILE_REFERENCE_INVALID" }] });
  expect(JSON.parse(await readFile(failurePath(f.failureDir), "utf8"))).toMatchObject({ diagnostic: { stage: "claim_validation", errorCode: "PROFILE_REFERENCE_INVALID", issues: [{ path: "claims.0.evidenceIds.0", code: "custom" }] }, modelCall: { prompt: call.mock.calls[0][0].prompt, response: { model: "actual-model", content } } });
});

it("retains only the failing full-mode call and never a previous successful response or provider error body", async () => {
  const f = await fixture();
  const complete = f.deps.runtime.client.createJsonCompletion;
  const call = vi.fn(complete).mockImplementationOnce(complete).mockRejectedValueOnce(Object.assign(new Error("private provider body and connection data"), { code: "ZCODE_TIMEOUT" }));
  f.deps.runtime.client.createJsonCompletion = call;
  const result = await refreshRequesterProfiles(f.deps, { requesterId: "ou_a", apply: true, model: true, mode: "full" });
  expect(call).toHaveBeenCalledTimes(2);
  expect(result.errors).toEqual([{ requesterId: "ou_a", stage: "model_request", errorCode: "ZCODE_TIMEOUT" }]);
  const raw = await readFile(failurePath(f.failureDir), "utf8");
  expect(JSON.parse(raw).modelCall).toEqual({ prompt: call.mock.calls[1][0].prompt });
  expect(raw).not.toContain("private provider body");
});

it("isolates each requester's capture and clears only a successfully saved person's failure", async () => {
  const f = await fixture();
  const complete = f.deps.runtime.client.createJsonCompletion;
  const call = vi.fn(complete).mockResolvedValueOnce({ model: "first-model", content: "first invalid output" }).mockRejectedValueOnce(Object.assign(new Error("private provider body"), { code: "ZCODE_TIMEOUT" }));
  f.deps.runtime.client.createJsonCompletion = call;
  expect((await refreshRequesterProfiles(f.deps, { apply: true, model: true })).failed).toBe(2);
  expect(JSON.parse(await readFile(failurePath(f.failureDir, "ou_b"), "utf8")).modelCall).toEqual({ prompt: call.mock.calls[1][0].prompt });
  await refreshRequesterProfiles(f.deps, { requesterId: "ou_a", apply: true, model: true });
  await expect(readFile(failurePath(f.failureDir), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  expect(await readdir(f.failureDir)).toHaveLength(1);
  await f.deps.failureStore.save({ scopeKey: scope.scopeKey, requesterId: "ou_a", attemptedAt: now().toISOString(), diagnostic: { stage: "json_parse", errorCode: "PROFILE_JSON_INVALID" } });
  expect((await refreshRequesterProfiles(f.deps, { requesterId: "ou_a", apply: true, model: true })).unchanged).toBe(1);
  await expect(readFile(failurePath(f.failureDir), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  expect(await readdir(f.failureDir)).toHaveLength(1);
});

it("plans never create diagnostic output and a non-model apply cannot retain another call", async () => {
  const f = await fixture();
  const save = vi.spyOn(f.deps.failureStore, "save");
  const clear = vi.spyOn(f.deps.failureStore, "clear");
  await refreshRequesterProfiles(f.deps, { model: true });
  expect(save).not.toHaveBeenCalled(); expect(clear).not.toHaveBeenCalled(); expect(f.calls()).toBe(0);
  expect(await readdir(f.failureDir)).toEqual([]);
  await f.deps.failureStore.save({ scopeKey: scope.scopeKey, requesterId: "ou_a", attemptedAt: now().toISOString(), diagnostic: { stage: "json_parse", errorCode: "PROFILE_JSON_INVALID" }, modelCall: { prompt: "prior failed call", response: { model: "old-model", content: "old invalid output" } } });
  const result = await refreshRequesterProfiles(f.deps, { requesterId: "ou_a", apply: true });
  expect(result.errors).toEqual([{ requesterId: "ou_a", stage: "source_read", errorCode: "PROFILE_MODEL_REQUIRED" }]);
  expect(JSON.parse(await readFile(failurePath(f.failureDir), "utf8"))).not.toHaveProperty("modelCall");
  expect(f.calls()).toBe(0);
});

it("keeps artifact I/O failures separate from the generation result and continues other people", async () => {
  const f = await fixture();
  const warning = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
  onTestFinished(() => warning.mockRestore());
  const complete = f.deps.runtime.client.createJsonCompletion;
  f.deps.runtime.client.createJsonCompletion = vi.fn(complete).mockResolvedValueOnce({ model: "actual-model", content: "invalid model output" });
  vi.spyOn(f.deps.failureStore, "save").mockRejectedValueOnce(new Error("private path or connection"));
  vi.spyOn(f.deps.failureStore, "clear").mockRejectedValueOnce(new Error("private clear exception"));
  const result = await refreshRequesterProfiles(f.deps, { apply: true, model: true });
  expect(result).toMatchObject({ failed: 1, succeeded: 1, errors: [{ requesterId: "ou_a", stage: "json_parse", errorCode: "PROFILE_JSON_INVALID" }] });
  expect(f.deps.store.updates.get("ou_a")?.errorCode).toBe("PROFILE_JSON_INVALID");
  expect(f.deps.store.values.has("ou_b")).toBe(true);
  expect(warning).toHaveBeenCalledTimes(2);
  expect(JSON.stringify(warning.mock.calls)).not.toContain("private");
  expect(JSON.stringify(warning.mock.calls)).not.toContain("invalid model output");
});

it("leaves newer artifacts untouched when the current-record store rejects stale writes", async () => {
  const f = await fixture();
  const key = { scopeKey: scope.scopeKey, requesterId: "ou_a" };
  await f.deps.failureStore.save({ ...key, attemptedAt: "2026-12-03T12:00:00.000Z", diagnostic: { stage: "json_parse", errorCode: "PROFILE_JSON_INVALID" }, modelCall: { prompt: "newer private request" } });
  const path = failurePath(f.failureDir), original = await readFile(path, "utf8");
  const complete = f.deps.runtime.client.createJsonCompletion;
  f.deps.runtime.client.createJsonCompletion = vi.fn(complete).mockResolvedValueOnce({ model: "model", content: "older invalid response" });
  vi.spyOn(f.deps.store, "saveFailure").mockResolvedValueOnce(false);
  await refreshRequesterProfiles(f.deps, { requesterId: "ou_a", apply: true, model: true });
  expect(await readFile(path, "utf8")).toBe(original);
  vi.spyOn(f.deps.store, "saveSuccess").mockResolvedValueOnce(false);
  expect((await refreshRequesterProfiles(f.deps, { requesterId: "ou_a", apply: true, model: true })).skipped).toBe(1);
  expect(await readFile(path, "utf8")).toBe(original);
  await refreshRequesterProfiles(f.deps, { requesterId: "ou_a", apply: true, model: true });
  await f.deps.failureStore.save({ ...key, attemptedAt: "2026-12-03T12:00:00.000Z", diagnostic: { stage: "json_parse", errorCode: "PROFILE_JSON_INVALID" } });
  const reusedOriginal = await readFile(path, "utf8");
  vi.spyOn(f.deps.store, "saveSuccess").mockResolvedValueOnce(false);
  expect((await refreshRequesterProfiles(f.deps, { requesterId: "ou_a", apply: true, model: true })).skipped).toBe(1);
  expect(await readFile(path, "utf8")).toBe(reusedOriginal);
});


function syntheticClaim(overrides: Record<string, unknown> = {}) {
  return { kind: "communication", summary: "核对时需要明细对比", statement: "明确表示核对异常时希望提供明细。", basis: "explicit", status: "supported", evidenceIds: ["T1.M1"], counterEvidenceIds: [], ...overrides };
}

it("saves a valid claim beside a malformed claim, retains its private failure call, and retries partial input manually", async () => {
  const f = await fixture();
  const complete = f.deps.runtime.client.createJsonCompletion;
  const content = JSON.stringify({ claims: [syntheticClaim(), syntheticClaim({ summary: 17 })] });
  const call = vi.fn(complete).mockResolvedValueOnce({ model: "synthetic-model", content });
  f.deps.runtime.client.createJsonCompletion = call;
  const partial = await refreshRequesterProfiles(f.deps, { requesterId: "ou_a", apply: true, model: true });
  expect(partial).toMatchObject({ selected: 1, succeeded: 0, partial: 1, failed: 0, acceptedClaims: 1, rejectedClaims: 1, errors: [] });
  expect(partial.claimErrors).toEqual([{ requesterId: "ou_a", claimId: "C2", stage: "output_schema", errorCode: "PROFILE_OUTPUT_SCHEMA_INVALID" }]);
  expect(f.deps.store.values.get("ou_a")?.result).toMatchObject({ claims: [{ id: "C1" }], failedClaims: [{ id: "C2", claim: syntheticClaim({ summary: 17 }) }] });
  expect(JSON.parse(await readFile(failurePath(f.failureDir), "utf8"))).toMatchObject({ modelCall: { response: { content } } });
  const retried = await refreshRequesterProfiles(f.deps, { requesterId: "ou_a", apply: true, model: true });
  expect(retried).toMatchObject({ succeeded: 1, partial: 0, unchanged: 0, acceptedClaims: 1, rejectedClaims: 0 });
  expect(call).toHaveBeenCalledTimes(2);
  await expect(readFile(failurePath(f.failureDir), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  expect((await refreshRequesterProfiles(f.deps, { requesterId: "ou_a", apply: true, model: true })).unchanged).toBe(1);
  expect(call).toHaveBeenCalledTimes(2);
  expect(JSON.stringify(partial)).not.toContain("statement");
});

it("quarantines an all-invalid response while retaining the previous successful generation", async () => {
  const f = await fixture();
  await refreshRequesterProfiles(f.deps, { requesterId: "ou_a", apply: true, model: true });
  const previous = f.deps.store.values.get("ou_a");
  f.deps.runtime.runtimeFingerprint = "new-runtime";
  f.deps.runtime.client.createJsonCompletion = vi.fn().mockResolvedValue({ model: "synthetic-model", content: JSON.stringify({ claims: [syntheticClaim({ evidenceIds: ["T1.M999"] })] }) });
  const result = await refreshRequesterProfiles(f.deps, { requesterId: "ou_a", apply: true, model: true });
  expect(result).toMatchObject({ partial: 1, succeeded: 0, failed: 0, acceptedClaims: 0, rejectedClaims: 1, errors: [] });
  expect(f.deps.store.values.get("ou_a")).toEqual({ ...previous, result: { ...previous?.result, failedClaims: expect.arrayContaining([expect.objectContaining({ id: "C1" })]) } });
  expect(f.deps.store.updates.get("ou_a")).toMatchObject({ status: "failed", errorCode: "PROFILE_CLAIM_VALIDATION_FAILED" });
  expect(f.deps.store.rejected.has("ou_a")).toBe(true);
});

it("keeps all-invalid first attempts hidden and retains prior profiles across source changes", async () => {
  const f = await fixture();
  await refreshRequesterProfiles(f.deps, { requesterId: "ou_a", apply: true, model: true });
  const previous = f.deps.store.values.get("ou_a");
  f.deps.readSnapshot = async (id?: string) => snapshot(id ? [id] : undefined, " updated source");
  f.deps.runtime.client.createJsonCompletion = vi.fn().mockResolvedValue({ model: "synthetic-model", content: JSON.stringify({ claims: [syntheticClaim({ evidenceIds: ["T1.M999"] })] }) });
  const result = await refreshRequesterProfiles(f.deps, { apply: true, model: true });
  expect(result).toMatchObject({ partial: 2, failed: 0, acceptedClaims: 0, rejectedClaims: 2 });
  expect(f.deps.store.values.get("ou_a")).toEqual({ ...previous, result: { ...previous?.result, failedClaims: expect.any(Array) } });
  expect(f.deps.store.values.has("ou_b")).toBe(false);
  expect(f.deps.store.rejected.size).toBe(2);
});

it.each([false, true])("marks scheduled partial attempts complete for the month, all rejected=%s", async allRejected => {
  const f = await fixture();
  f.deps.runtime.client.createJsonCompletion = vi.fn().mockResolvedValue({ model: "synthetic-model", content: JSON.stringify({ claims: [...(allRejected ? [] : [syntheticClaim()]), syntheticClaim({ evidenceIds: ["T1.M999"] })] }) });
  const options = { apply: true, model: true, scheduledPeriodStart: "2026-11-30T17:00:00Z" };
  expect((await refreshRequesterProfiles(f.deps, options)).partial).toBe(2);
  expect((await refreshRequesterProfiles(f.deps, options)).skipped).toBe(2);
  expect(f.deps.runtime.client.createJsonCompletion).toHaveBeenCalledTimes(2);
});

it("does not replace newer private artifacts or count claims when an all-rejected write is stale", async () => {
  const f = await fixture();
  await f.deps.failureStore.save({ scopeKey: scope.scopeKey, requesterId: "ou_a", attemptedAt: "2026-12-03T00:00:00Z", diagnostic: { stage: "json_parse", errorCode: "PROFILE_JSON_INVALID" }, modelCall: { prompt: "newer private call" } });
  const path = failurePath(f.failureDir), before = await readFile(path, "utf8");
  f.deps.runtime.client.createJsonCompletion = vi.fn().mockResolvedValue({ model: "synthetic-model", content: JSON.stringify({ claims: [syntheticClaim({ evidenceIds: ["T1.M999"] })] }) });
  vi.spyOn(f.deps.store, "saveRejectedClaims").mockResolvedValueOnce(false);
  const result = await refreshRequesterProfiles(f.deps, { requesterId: "ou_a", apply: true, model: true });
  expect(result).toMatchObject({ partial: 0, skipped: 1, failed: 0, acceptedClaims: 0, rejectedClaims: 0, claimErrors: [] });
  expect(await readFile(path, "utf8")).toBe(before);
});

it("rechecks source freshness before storing quarantined claims", async () => {
  const f = await fixture();
  f.deps.runtime.client.createJsonCompletion = vi.fn().mockResolvedValue({ model: "synthetic-model", content: JSON.stringify({ claims: [syntheticClaim({ evidenceIds: ["T1.M999"] })] }) });
  f.deps.readSnapshot = async (id?: string) => {
    const value = snapshot(id ? [id] : undefined);
    if (id) value.bundle.subjects[0].ticketIndex![0].sourceFingerprint = "changed-during-generation";
    return value;
  };
  const rejected = vi.spyOn(f.deps.store, "saveRejectedClaims");
  const result = await refreshRequesterProfiles(f.deps, { requesterId: "ou_a", apply: true, model: true });
  expect(result.failed).toBe(1);
  expect(result.partial).toBe(0);
  expect(rejected).not.toHaveBeenCalled();
  expect(f.deps.store.values.size).toBe(0);
});


it("retains the rejected chunk call privately when full-mode final generation succeeds", async () => {
  const f = await fixture();
  const complete = f.deps.runtime.client.createJsonCompletion;
  const content = JSON.stringify({ claims: [syntheticClaim(), syntheticClaim({ evidenceIds: ["T1.M999"] })] });
  const call = vi.fn(complete).mockResolvedValueOnce({ model: "synthetic-model", content });
  f.deps.runtime.client.createJsonCompletion = call;
  const result = await refreshRequesterProfiles(f.deps, { requesterId: "ou_a", apply: true, model: true, mode: "full" });
  expect(result).toMatchObject({ partial: 1, failed: 0, acceptedClaims: 1, rejectedClaims: 1, claimErrors: [{ requesterId: "ou_a", claimId: "chunk-1:C2", stage: "claim_validation", errorCode: "PROFILE_REFERENCE_INVALID" }] });
  expect(call).toHaveBeenCalledTimes(2);
  expect(f.deps.store.values.get("ou_a")?.result.failedClaims[0]?.id).toBe("chunk-1:C2");
  expect(JSON.parse(await readFile(failurePath(f.failureDir), "utf8"))).toMatchObject({ modelCall: { prompt: call.mock.calls[0][0].prompt, response: { content } } });
});


it("pairs named start/end progress with elapsed time for success, reuse, partial output and provider failure", async () => {
  const f = await fixture();
  await refreshRequesterProfiles(f.deps, { requesterId: "ou_b", apply: true, model: true });
  const ids = ["ou_a", "ou_b", "ou_c", "ou_d"];
  f.deps.readSnapshot = async (id?: string) => snapshot(id ? [id] : ids, "", true);
  const complete = f.deps.runtime.client.createJsonCompletion;
  let attempts = 0;
  const prompts: string[] = [];
  f.deps.runtime.client.createJsonCompletion = request => {
    prompts.push(request.prompt);
    const attempt = attempts++;
    if (attempt === 1) return Promise.resolve({ model: "synthetic-model", content: JSON.stringify({ claims: [syntheticClaim(), syntheticClaim({ summary: 17 })] }) });
    if (attempt === 2) throw Object.assign(new Error("private model text"), { code: "ZCODE_TIMEOUT" });
    return complete(request);
  };
  const events: RequesterProfileRefreshProgress[] = [];
  let elapsed = 0;
  const clock = vi.spyOn(performance, "now").mockImplementation(() => elapsed += 400);
  const errorLog = vi.spyOn(logger, "error").mockImplementation(() => undefined);
  onTestFinished(() => { clock.mockRestore(); errorLog.mockRestore(); });
  const result = await refreshRequesterProfiles(f.deps, { top: 4, model: true, apply: true, onProgress: event => events.push(event) });
  expect(result).toMatchObject({ selected: 4, succeeded: 1, unchanged: 1, partial: 1, failed: 1, acceptedClaims: 2, rejectedClaims: 1 });
  expect(events).toEqual(ids.flatMap((requesterId, index) => [
    { kind: "start", index: index + 1, total: 4, requesterId, requesterName: "Person " + requesterId },
    { kind: "end", index: index + 1, total: 4, requesterId, requesterName: "Person " + requesterId, outcome: ["succeeded", "unchanged", "partial", "failed"][index], durationMs: 400 },
  ]));
  expect(attempts).toBe(3);
  expect(JSON.stringify(prompts)).not.toContain("Person ou_");
  expect(JSON.stringify(result)).not.toContain("Person ou_");
  expect(JSON.stringify(errorLog.mock.calls)).not.toContain("Person ou_");
});

it("pairs planned jobs with requester ID fallback and ignores failing progress consumers", async () => {
  const f = await fixture();
  const onProgress = vi.fn(() => { throw new Error("terminal unavailable"); });
  const result = await refreshRequesterProfiles(f.deps, { top: 2, onProgress });
  expect(result).toMatchObject({ selected: 2, planned: 2, failed: 0 });
  expect(onProgress.mock.calls).toEqual(["ou_a", "ou_b"].flatMap((requesterId, index) => [
    [{ kind: "start", index: index + 1, total: 2, requesterId, requesterName: requesterId }],
    [{ kind: "end", index: index + 1, total: 2, requesterId, requesterName: requesterId, outcome: "planned", durationMs: expect.any(Number) }],
  ]));
  expect(f.calls()).toBe(0);
  expect(f.deps.store.values.size).toBe(0);
});

it("keeps successful writes and original fatal save errors when progress output fails", async () => {
  const f = await fixture();
  const onProgress = vi.fn(() => { throw new Error("terminal unavailable"); });
  await expect(refreshRequesterProfiles(f.deps, { requesterId: "ou_a", model: true, apply: true, onProgress })).resolves.toMatchObject({ succeeded: 1, failed: 0 });
  expect(f.deps.store.values.has("ou_a")).toBe(true);
  f.deps.runtime.runtimeFingerprint = "force-generation";
  f.deps.runtime.client.createJsonCompletion = async () => { throw Object.assign(new Error("provider unavailable"), { code: "ZCODE_TIMEOUT" }); };
  vi.spyOn(f.deps.store, "saveFailure").mockRejectedValueOnce(new Error("database unavailable"));
  onProgress.mockClear();
  await expect(refreshRequesterProfiles(f.deps, { requesterId: "ou_a", model: true, apply: true, onProgress })).rejects.toMatchObject({ diagnostic: { errorCode: "PROFILE_FAILURE_SAVE_FAILED" } });
  expect(onProgress.mock.calls).toEqual([
    [expect.objectContaining({ kind: "start", requesterId: "ou_a" })],
    [expect.objectContaining({ kind: "end", requesterId: "ou_a", outcome: "failed", durationMs: expect.any(Number) })],
  ]);
});

it("pairs progress for monthly and refused-write skips", async () => {
  const f = await fixture();
  const onProgress = vi.fn();
  const options = { apply: true, model: true, scheduledPeriodStart: "2026-11-30T17:00:00Z" };
  await refreshRequesterProfiles(f.deps, options);
  await expect(refreshRequesterProfiles(f.deps, { ...options, onProgress })).resolves.toMatchObject({ skipped: 2 });
  expect(onProgress.mock.calls.map(([event]) => event.kind === "end" ? event.outcome : event.kind)).toEqual(["start", "skipped", "start", "skipped"]);
  onProgress.mockClear();
  vi.spyOn(f.deps.store, "saveSuccess").mockResolvedValueOnce(false);
  await expect(refreshRequesterProfiles(f.deps, { requesterId: "ou_a", apply: true, model: true, onProgress })).resolves.toMatchObject({ skipped: 1 });
  expect(onProgress).toHaveBeenLastCalledWith(expect.objectContaining({ kind: "end", outcome: "skipped" }));
});


it("closes progress before propagating an initial requester lookup failure", async () => {
  const f = await fixture();
  const failure = new Error("lookup unavailable");
  vi.spyOn(f.deps.store, "getLatestUpdate").mockRejectedValueOnce(failure);
  const onProgress = vi.fn();
  await expect(refreshRequesterProfiles(f.deps, { top: 2, apply: true, model: true, onProgress })).rejects.toBe(failure);
  expect(onProgress.mock.calls).toEqual([
    [expect.objectContaining({ kind: "start", index: 1, total: 2, requesterId: "ou_a" })],
    [expect.objectContaining({ kind: "end", index: 1, total: 2, requesterId: "ou_a", outcome: "failed", durationMs: expect.any(Number) })],
  ]);
  expect(f.calls()).toBe(0);
});
