import { randomUUID } from "node:crypto";
import type { JsonCompletionClient } from "../../adapters/ai/json-completion-client.js";
import type { RequesterProfileFailure, RequesterProfileFailureFileStore } from "../../adapters/filesystem/requester-profile-failure-store.js";
import { z } from "zod";
import { logger } from "../../logger.js";
import { RequesterProfileError, requesterProfileDiagnostic, requesterProfileLogModel, type RequesterProfileStage } from "../../domain/requester-profile-error.js";
import { REQUESTER_PROFILE_DEFAULT_TOP, REQUESTER_PROFILE_DEFAULT_MODE, REQUESTER_PROFILE_ANALYSIS_POLICY, requesterProfileAnalysisModeSchema, type RequesterProfileAnalysisMode, requesterProfileTopSchema, requesterProfileResultSchema, requesterProfileScopeSchema, type RequesterProfileScope } from "../../domain/requester-profile.js";
import type { PostgresRequesterProfileStore, SaveRequesterProfile } from "../../adapters/postgres/requester-profile-store.js";
import { buildRequesterProfileArtifact, readRequesterProfileAnalysisTraits } from "../../scripts/publish-requester-profiles.js";
import { PROFILE_PROMPT } from "../../domain/user-profile-extractor.js";
import { shouldRefreshRequesterProfile, requesterProfileMonth } from "./requester-profile-worker.js";
import { ticketKey } from "../../domain/requester-profile-artifact.js";
import { analyzeSubject, prepareRequesterProfileSubject, fingerprint, safeAnalysisCode, validateBundle, type AnalysisRuntime } from "./requester-profile-analysis.js";

const ref = z.strictObject({ baseId: z.string(), tableId: z.string(), recordId: z.string() });
const sourceIndexSchema = z.object({ ref, title: z.string(), number: z.string().optional(), ticketNumber: z.string().optional(), createdAt: z.string().optional(), threadVersion: z.number().optional(), threadPresent: z.boolean().optional(), historyComplete: z.boolean().optional(), threadDirty: z.boolean().optional() }).passthrough();
const snapshotSchema = z.object({ tickets: z.array(z.object({ baseId: z.string(), tableId: z.string(), recordId: z.string(), title: z.string(), ticketNumber: z.string().optional(), createdAt: z.string().optional() }).passthrough()) }).passthrough();
type Bundle = ReturnType<typeof validateBundle>;
type Subject = Bundle["subjects"][number];
type Store = Pick<PostgresRequesterProfileStore, "getCurrent" | "getLatestUpdate" | "getInputFingerprint" | "getSourceManifest" | "saveSuccess" | "saveRejectedClaims" | "saveFailure" | "invalidate" | "getLastScheduledPeriod" | "markSelectedPeriod" | "getSelectedRequesterIds">;

/** Stable controlled provenance excludes rank aliases and anonymized display text. */
export function semanticSnapshotFingerprint(subject: Subject, target: "source" | "snapshot" = "source"): string {
  const indexes = z.array(z.object({ ref, sourceFingerprint: z.string().optional(), snapshotFingerprint: z.string().optional(), threadVersion: z.number().optional(), threadPresent: z.boolean().optional(), historyComplete: z.boolean().optional(), threadDirty: z.boolean().optional() }).passthrough()).parse(subject.ticketIndex ?? []);
  const sources = indexes.map(item => {
    const sourceFingerprint = target === "source" ? item.sourceFingerprint : item.snapshotFingerprint;
    if (!sourceFingerprint) throw Object.assign(new Error("PROFILE_SOURCE_FINGERPRINT_REQUIRED"), { code: "PROFILE_SOURCE_FINGERPRINT_REQUIRED" });
    return { ref: item.ref, fingerprint: sourceFingerprint, threadVersion: item.threadVersion ?? null, threadPresent: item.threadPresent ?? null, historyComplete: item.historyComplete ?? null, threadDirty: item.threadDirty ?? null };
  }).sort((a, b) => ticketKey(a.ref).localeCompare(ticketKey(b.ref)));
  return fingerprint({ version: "requester-profile-current/v1", prompt: PROFILE_PROMPT, method: subject.input.methodVersion, mode: subject.analysisWindow?.mode ?? "full", policy: REQUESTER_PROFILE_ANALYSIS_POLICY[subject.analysisWindow?.mode ?? "full"], windowPolicy: subject.input.windowPolicy, sources });
}

/** The opaque thread stamp includes completeness and dirty state, not sync timestamps. */
export function requesterProfileThreadFingerprint(value: unknown): string {
  const item = z.object({ threadVersion: z.number().optional(), threadPresent: z.boolean().optional(), historyComplete: z.boolean().optional(), threadDirty: z.boolean().optional() }).passthrough().parse(value);
  return fingerprint({ version: item.threadVersion ?? null, present: item.threadPresent ?? null, complete: item.historyComplete ?? null, dirty: item.threadDirty ?? null });
}

/** Only verified input gaps belong to the visible result, never chunk/cache diagnostics. */
export function requesterProfileLimitations(subject: Subject): string[] {
  const indexes = z.array(sourceIndexSchema).parse(subject.ticketIndex ?? []);
  const limitations: string[] = [...(subject.analysisWindow?.limitations ?? [])];
  if (subject.analysisWindow?.mode === "full") {
    const dates = indexes.flatMap(item => item.createdAt && Number.isFinite(Date.parse(item.createdAt)) ? [Date.parse(item.createdAt)] : []);
    limitations.push(`本次观察覆盖${subject.input.tickets.length}张已保存工单；${dates.length ? `已知创建时间范围为${new Date(Math.min(...dates)).toISOString()}至${new Date(Math.max(...dates)).toISOString()}。` : "创建时间范围未知。"}不代表完整工作表现。`);
  }
  if (subject.input.evidence.some(item => /\[(?:图片|附件|文件|转发|image|file)\]/i.test(item.text))) limitations.push("图片、附件及未展开转发未读取，观察仅基于可用文字。");
  if (indexes.some(item => item.threadPresent === false || item.historyComplete === false || item.threadDirty === true)) limitations.push("部分工单讨论缺失或尚未同步完整，观察仅覆盖已读取资料。");
  else if (indexes.some(item => item.threadPresent === undefined || item.historyComplete === undefined)) limitations.push("部分工单缺少讨论完整性信息，无法确认讨论是否完整。");
  if (!subject.input.evidence.some(item => item.kind === "message" && item.role === "requester")) limitations.push("没有可核对的本人消息，无法归纳沟通或行为特点。");
  return limitations;
}

/** Convert checked offline output to the one current record, with self-contained evidence. */
export function buildCurrentRequesterProfile(input: {
  scope: RequesterProfileScope; sourceRaw: string; snapshot: unknown; analysis: unknown;
  subjectKey: string; target?: "snapshot" | "source"; attemptedAt?: string; mode?: RequesterProfileAnalysisMode;
}): SaveRequesterProfile {
  const scope = requesterProfileScopeSchema.parse(input.scope);
  const bundle = validateBundle(JSON.parse(input.sourceRaw));
  const fullSubject = bundle.subjects.find(item => item.input.subjectKey === input.subjectKey);
  const mode = requesterProfileAnalysisModeSchema.parse(input.mode ?? REQUESTER_PROFILE_DEFAULT_MODE);
  const subject = fullSubject ? prepareRequesterProfileSubject(fullSubject, bundle.source, mode) : undefined;
  if (!subject?.identity || subject.identity.baseId !== scope.baseId || subject.identity.tableId !== scope.tableId) throw Object.assign(new Error("PROFILE_SCOPE_MISMATCH"), { code: "PROFILE_SCOPE_MISMATCH" });
  const artifact = buildRequesterProfileArtifact({ sourceBundle: JSON.parse(input.sourceRaw), sourceRaw: input.sourceRaw, snapshot: input.snapshot, analysis: input.analysis, subjectKey: input.subjectKey, target: input.target ?? "source", mode });
  const saved = artifact.profiles[0];
  if (!saved) throw new Error("PROFILE_RESULT_MISSING");
  const tickets = new Map(snapshotSchema.parse(input.snapshot).tickets.map(ticket => [ticketKey(ticket), ticket]));
  const indexes = z.array(sourceIndexSchema).parse(subject.ticketIndex ?? []);
  const byRef = new Map(indexes.map(index => [ticketKey(index.ref), index]));
  const result = requesterProfileResultSchema.parse({
    schemaVersion: 1,
    claims: saved.claims,
    failedClaims: readRequesterProfileAnalysisTraits(input.analysis, input.subjectKey).failedClaims,
    evidence: saved.evidence.map(item => {
      const ticket = tickets.get(ticketKey(item.ref));
      if (!ticket || item.kind === "shadow") throw new Error("PROFILE_ORIGINAL_SOURCE_REQUIRED");
      const { messageId, ...base } = item;
      return { ...base, ticketTitle: ticket.title, ...(ticket.ticketNumber ? { ticketNumber: ticket.ticketNumber } : {}),
        ...(item.kind === "ticket_field" ? { fieldPath: "request_fields", ...(item.createdAt ?? ticket.createdAt ? { createdAt: item.createdAt ?? ticket.createdAt } : {}) } : { messageId }) };
    }),
    limitations: requesterProfileLimitations(subject),
  });
  return {
    scopeKey: scope.scopeKey, requesterId: subject.identity.userId, sourceScope: { baseId: scope.baseId, tableId: scope.tableId },
    result, coverage: { ticketCount: subject.input.tickets.length, evidenceCount: subject.input.evidence.length, requesterMessageCount: subject.input.evidence.filter(item => item.kind === "message" && item.role === "requester").length },
    sourceManifest: saved.sources.map(source => ({ ...source, threadVersion: requesterProfileThreadFingerprint(byRef.get(ticketKey(source.ref))) })),
    inputFingerprint: semanticSnapshotFingerprint(subject, input.target ?? "source"),
    generatedAt: saved.generatedAt, sourceObservedAt: bundle.source.observedAt, model: saved.model, methodVersion: saved.methodVersion,
    attemptedAt: input.attemptedAt ?? new Date().toISOString(),
  };
}

export interface RequesterProfileSnapshot { bundle: Bundle; snapshot: unknown; requesterNames?: ReadonlyMap<string, string> }
export type RequesterProfileRefreshOutcome = "succeeded" | "unchanged" | "partial" | "failed" | "skipped" | "planned" | "validated";
type RequesterProfileProgressSubject = { index: number; total: number; requesterId: string; requesterName: string };
export type RequesterProfileRefreshProgress = RequesterProfileProgressSubject & (
  | { kind: "start" }
  | { kind: "end"; outcome: RequesterProfileRefreshOutcome; durationMs: number }
);
export interface RefreshRequesterProfileOptions {
  requesterId?: string; top?: number; apply?: boolean; model?: boolean; scheduledPeriodStart?: string; mode?: RequesterProfileAnalysisMode;
  onProgress?: (progress: RequesterProfileRefreshProgress) => void;
}
export interface RefreshRequesterProfileDeps {
  scope: RequesterProfileScope; store: Store;
  readSnapshot(requesterId?: string, top?: number): Promise<RequesterProfileSnapshot>;
  runtime?: AnalysisRuntime; generationFingerprint?: string; outputDir: string;
  failureStore?: Pick<RequesterProfileFailureFileStore, "save" | "clear">;
  now?: () => Date;
}
/** No database transaction is held while the model works. Final source checks precede publish. */
export async function refreshRequesterProfiles(deps: RefreshRequesterProfileDeps, options: RefreshRequesterProfileOptions = {}) {
  if (options.requesterId !== undefined && options.top !== undefined) throw Object.assign(new Error("PROFILE_SELECTION_REQUIRED"), { code: "PROFILE_SELECTION_REQUIRED" });
  const mode = requesterProfileAnalysisModeSchema.parse(options.mode ?? REQUESTER_PROFILE_DEFAULT_MODE);
  const requestedTop = requesterProfileTopSchema.parse(options.top ?? REQUESTER_PROFILE_DEFAULT_TOP);
  const top = options.scheduledPeriodStart ? REQUESTER_PROFILE_DEFAULT_TOP : requestedTop;
  const now = deps.now ?? (() => new Date());
  const batchActionRunId = `profile-refresh-${randomUUID()}`;
  const period = options.scheduledPeriodStart ? requesterProfileMonth(new Date(options.scheduledPeriodStart)).key : undefined;
  type Job = { requesterId: string; source?: RequesterProfileSnapshot; subjectKey?: string };
  let jobs: Job[];
  const frozen = period ? await deps.store.getSelectedRequesterIds(deps.scope.scopeKey, period) : [];
  if (frozen.length) jobs = frozen.map(requesterId => ({ requesterId }));
  else {
    let selected: RequesterProfileSnapshot;
    try { selected = await deps.readSnapshot(options.requesterId, options.requesterId ? undefined : top); }
    catch (error) {
      const diagnostic = requesterProfileDiagnostic(error, "source_read", batchActionRunId);
      logger.error({ layer: "server", module: "requester-profiles", ...diagnostic }, "REQUESTER_PROFILE_SOURCE_READ_FAILED");
      throw new RequesterProfileError(diagnostic);
    }
    const bundle = validateBundle(JSON.parse(JSON.stringify(selected.bundle)));
    jobs = bundle.subjects.map(subject => {
      if (!subject.identity || subject.identity.baseId !== deps.scope.baseId || subject.identity.tableId !== deps.scope.tableId) throw new Error("PROFILE_SCOPE_MISMATCH");
      return { requesterId: subject.identity.userId, source: selected, subjectKey: subject.input.subjectKey };
    });
    if (period && options.apply) await deps.store.markSelectedPeriod({ scopeKey: deps.scope.scopeKey, sourceScope: { baseId: deps.scope.baseId, tableId: deps.scope.tableId }, requesterIds: jobs.map(job => job.requesterId), period, attemptedAt: now().toISOString() });
  }
  const counts = { selected: jobs.length, succeeded: 0, partial: 0, unchanged: 0, failed: 0, skipped: 0, planned: 0, acceptedClaims: 0, rejectedClaims: 0 };
  const errors: Array<{ requesterId: string; stage: RequesterProfileStage; errorCode: string }> = [];
  const claimErrors: Array<{ requesterId: string; claimId: string; stage: RequesterProfileStage; errorCode: string }> = [];
  const reportProgress = (progress: RequesterProfileRefreshProgress) => {
    try { options.onProgress?.(progress); } catch { /* Progress output must not change refresh results. */ }
  };
  for (const [index, job] of jobs.entries()) {
    const progressSubject = { index: index + 1, total: jobs.length, requesterId: job.requesterId, requesterName: job.source?.requesterNames?.get(job.requesterId)?.trim() || job.requesterId };
    const startedAt = performance.now();
    let outcome: RequesterProfileRefreshOutcome = "failed";
    reportProgress({ ...progressSubject, kind: "start" });
    try {
      if (!options.apply) { counts.planned++; outcome = "planned"; continue; }
      if (period && await deps.store.getLastScheduledPeriod(deps.scope.scopeKey, job.requesterId) === period) { counts.skipped++; outcome = "skipped"; continue; }
      const previousUpdate = await deps.store.getLatestUpdate(deps.scope.scopeKey, job.requesterId);
      if (options.scheduledPeriodStart && previousUpdate && !shouldRefreshRequesterProfile(now(), options.scheduledPeriodStart, previousUpdate)) { counts.skipped++; outcome = "skipped"; continue; }
      const attemptedAt = now().toISOString();
      const actionRunId = `profile-refresh-${randomUUID()}`;
      const subjectAlias = fingerprint(job.requesterId).slice(0, 16);
      let failureStage: RequesterProfileStage = "source_read";
      let modelCall: RequesterProfileFailure["modelCall"];
      const common = { scopeKey: deps.scope.scopeKey, requesterId: job.requesterId, sourceScope: { baseId: deps.scope.baseId, tableId: deps.scope.tableId }, attemptedAt };
      const updateFailureArtifact = async (update: { kind: "save"; diagnostic: RequesterProfileFailure["diagnostic"] } | { kind: "clear" }) => {
        if (!deps.failureStore) return;
        try {
          if (update.kind === "save") await deps.failureStore.save({ ...common, diagnostic: update.diagnostic, ...(modelCall ? { modelCall } : {}) });
          else await deps.failureStore.clear(common);
        } catch {
          logger.warn({ layer: "server", module: "requester-profiles", subjectAlias, actionRunId, stage: "save_failure", errorCode: "PROFILE_FAILURE_SAVE_FAILED", operation: update.kind }, "REQUESTER_PROFILE_FAILURE_ARTIFACT_UNAVAILABLE");
        }
      };
      try {
        const selected = job.source ?? await deps.readSnapshot(job.requesterId);
        const bundle = validateBundle(JSON.parse(JSON.stringify(selected.bundle)));
        const fullSubject = bundle.subjects.find(item => item.identity?.userId === job.requesterId);
        const identity = fullSubject?.identity;
        if (!fullSubject || !identity || identity.baseId !== deps.scope.baseId || identity.tableId !== deps.scope.tableId) throw Object.assign(new Error("PROFILE_SOURCE_REVOKED"), { code: "PROFILE_SOURCE_REVOKED" });
        const previous = await deps.store.getCurrent(deps.scope.scopeKey, identity.userId);
        const oldSources = await deps.store.getSourceManifest(deps.scope.scopeKey, identity.userId);
        const currentSources = new Map((fullSubject.ticketIndex ?? []).map(item => {
          const index = z.object({ ref, sourceFingerprint: z.string(), threadVersion: z.number().optional() }).passthrough().parse(item);
          return [ticketKey(index.ref), index];
        }));
        const changed = oldSources?.some(old => {
          const current = currentSources.get(ticketKey(old.ref));
          return !current || current.sourceFingerprint !== old.fingerprint || old.threadVersion !== undefined && requesterProfileThreadFingerprint(current) !== old.threadVersion;
        });
        if (changed) await deps.store.invalidate({ ...common, errorCode: "PROFILE_SOURCE_CHANGED" });
        const subject = prepareRequesterProfileSubject(fullSubject, bundle.source, mode);
        const inputFingerprint = fingerprint({ snapshot: semanticSnapshotFingerprint(subject), runtime: deps.generationFingerprint ?? deps.runtime?.runtimeFingerprint ?? null });
        const isCurrent = async () => {
          let fresh: RequesterProfileSnapshot;
          try { fresh = await deps.readSnapshot(identity.userId); }
          catch (error) {
            if (safeAnalysisCode(error) !== "EXPORT_REQUESTER_NOT_FOUND") throw new RequesterProfileError(requesterProfileDiagnostic(error, "source_recheck", actionRunId));
            await deps.store.invalidate({ ...common, errorCode: "PROFILE_SOURCE_REVOKED" });
            return false;
          }
          const one = fresh.bundle.subjects.find(item => item.identity?.userId === identity.userId);
          const refs = new Map((one?.ticketIndex ?? []).map(item => {
            const index = z.object({ ref, sourceFingerprint: z.string() }).passthrough().parse(item);
            return [ticketKey(index.ref), index];
          }));
          if (oldSources?.some(old => {
            const current = refs.get(ticketKey(old.ref));
            return !current || old.fingerprint !== current.sourceFingerprint || old.threadVersion !== undefined && old.threadVersion !== requesterProfileThreadFingerprint(current);
          })) await deps.store.invalidate({ ...common, errorCode: "PROFILE_SOURCE_CHANGED" });
          return !!one && semanticSnapshotFingerprint(prepareRequesterProfileSubject(one, fresh.bundle.source, mode)) === semanticSnapshotFingerprint(subject);
        };
        if (previous && previous.failedClaims.length === 0 && !changed && await deps.store.getInputFingerprint(deps.scope.scopeKey, identity.userId) === inputFingerprint) {
          failureStage = "source_recheck";
          if (!await isCurrent()) throw Object.assign(new Error("PROFILE_SOURCE_CHANGED"), { code: "PROFILE_SOURCE_CHANGED" });
          failureStage = "save";
          const saved = await deps.store.saveSuccess({ ...common, result: { schemaVersion: previous.schemaVersion, claims: previous.claims, failedClaims: [], evidence: previous.evidence, limitations: previous.limitations }, coverage: previous.coverage,
            sourceManifest: oldSources ?? [], inputFingerprint, generatedAt: previous.generatedAt, sourceObservedAt: previous.sourceObservedAt, model: previous.model, methodVersion: previous.methodVersion, ...(period ? { scheduledPeriod: period } : {}) });
          if (saved) { await updateFailureArtifact({ kind: "clear" }); counts.unchanged++; outcome = "unchanged"; } else { counts.skipped++; outcome = "skipped"; }
          continue;
        }
        if (!options.model || !deps.runtime) throw Object.assign(new Error("PROFILE_MODEL_REQUIRED"), { code: "PROFILE_MODEL_REQUIRED" });
        failureStage = "analysis";
        const runtime = deps.runtime;
        const modelCalls = new Map<string, NonNullable<RequesterProfileFailure["modelCall"]>>();
        const client: JsonCompletionClient = { createJsonCompletion: async request => {
          const call: NonNullable<RequesterProfileFailure["modelCall"]> = { prompt: request.prompt };
          modelCall = call;
          if (request.actionRunId) modelCalls.set(request.actionRunId, call);
          const response = await runtime.client.createJsonCompletion(request);
          call.response = { content: response.content, model: response.model };
          return response;
        } };
        const report = await analyzeSubject({ subject, source: bundle.source, runtime: { ...runtime, client }, outputDir: deps.outputDir, mode, isCurrent });
        if (report.status !== "complete") throw new RequesterProfileError(report.diagnostic);
        failureStage = "source_recheck";
        if (!await isCurrent()) throw Object.assign(new Error("PROFILE_SOURCE_CHANGED"), { code: "PROFILE_SOURCE_CHANGED" });
        failureStage = "publish";
        const value = buildCurrentRequesterProfile({ scope: deps.scope, sourceRaw: JSON.stringify(bundle), snapshot: selected.snapshot, analysis: report, subjectKey: subject.input.subjectKey, attemptedAt, mode });
        failureStage = "save";
        const failedClaims = value.result.failedClaims;
        const saved = value.result.claims.length === 0 && failedClaims.length > 0
          ? await deps.store.saveRejectedClaims({ ...common, failedClaims, ...(period ? { scheduledPeriod: period } : {}) })
          : await deps.store.saveSuccess({ ...value, inputFingerprint, ...(period ? { scheduledPeriod: period } : {}) });
        if (!saved) { counts.skipped++; outcome = "skipped"; continue; }
        counts.acceptedClaims += value.result.claims.length;
        counts.rejectedClaims += failedClaims.length;
        if (failedClaims.length) {
          counts.partial++;
          outcome = "partial";
          for (const claim of failedClaims) for (const diagnostic of claim.errors) {
            claimErrors.push({ requesterId: job.requesterId, claimId: claim.id, stage: diagnostic.stage, errorCode: diagnostic.errorCode });
          }
          const firstClaim = failedClaims[0];
          const chunk = firstClaim?.id.match(/^chunk-(\d+):/);
          const stageName = chunk ? `chunk-${chunk[1]}-traits` : mode === "full" ? "final-traits" : "single-traits";
          const stage = report.stages.find(item => item.name === stageName);
          modelCall = stage?.actionRunId ? modelCalls.get(stage.actionRunId) : modelCall;
          const diagnostic = firstClaim?.errors[0];
          if (diagnostic) await updateFailureArtifact({ kind: "save", diagnostic: { ...diagnostic, actionRunId } });
        } else { await updateFailureArtifact({ kind: "clear" }); counts.succeeded++; outcome = "succeeded"; }
      } catch (error) {
        const diagnostic = requesterProfileDiagnostic(error, failureStage);
        const logContext = { layer: "server", module: "requester-profiles", subjectAlias, actionRunId, configuredModel: requesterProfileLogModel(deps.runtime?.configuredModel) };
        logger.error({ ...logContext, ...diagnostic }, "REQUESTER_PROFILE_REFRESH_FAILED");
        try {
          if (diagnostic.errorCode === "EXPORT_REQUESTER_NOT_FOUND") await deps.store.invalidate({ ...common, errorCode: "PROFILE_SOURCE_REVOKED" });
          if (await deps.store.saveFailure({ ...common, errorCode: diagnostic.errorCode })) await updateFailureArtifact({ kind: "save", diagnostic });
        } catch (saveError) {
          const saveDiagnostic = requesterProfileDiagnostic(saveError, "save_failure", actionRunId);
          logger.error({ ...logContext, ...saveDiagnostic, originalErrorCode: diagnostic.errorCode }, "REQUESTER_PROFILE_FAILURE_SAVE_FAILED");
          throw new RequesterProfileError(saveDiagnostic);
        }
        errors.push({ requesterId: job.requesterId, stage: diagnostic.stage, errorCode: diagnostic.errorCode });
        counts.failed++;
      }
    } finally {
      reportProgress({ ...progressSubject, kind: "end", outcome, durationMs: Math.max(0, performance.now() - startedAt) });
    }
  }
  return { ...counts, errors, claimErrors };
}
