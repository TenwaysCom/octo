import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "pg";
import type { Kysely } from "kysely";
import { z } from "zod";
import type { DatabaseSchema } from "../../adapters/postgres/schema.js";
import { RequesterProfileFailureFileStore } from "../../adapters/filesystem/requester-profile-failure-store.js";
import { PostgresRequesterProfileStore } from "../../adapters/postgres/requester-profile-store.js";
import { createTicketSummaryJsonCompletionClient, readTicketSummaryProvider } from "../../adapters/ai/ticket-summary-client.js";
import { extractProfile, profileFingerprint, PROFILE_PROMPT } from "../../domain/user-profile-extractor.js";
import { REQUESTER_PROFILE_DEFAULT_TOP, REQUESTER_PROFILE_ANALYSIS_POLICY, requesterProfileTopSchema, requesterProfileScopeSchema, type RequesterProfileScope } from "../../domain/requester-profile.js";
import { requesterRankingQuery, readRequesterProfileSnapshot, requesterProfileExportAdapters } from "../../scripts/export-requester-profiles.js";
import { fingerprint, validateBundle, type AnalysisRuntime } from "./requester-profile-analysis.js";
import { refreshRequesterProfiles, requesterProfileThreadFingerprint, type RequesterProfileSnapshot, type RefreshRequesterProfileOptions } from "./requester-profile-refresh.js";
import { RequesterProfileWorker } from "./requester-profile-worker.js";
import type { PlatformSyncConfig } from "../../config/platform-sync-config.js";
import { logger } from "../../logger.js";
import { requesterProfileDiagnostic } from "../../domain/requester-profile-error.js";

const log = logger.child({ module: "requester-profiles" });
const readonlyOptions = "-c default_transaction_read_only=on -c statement_timeout=20000 -c lock_timeout=3000";
export function requesterProfileGenerationFingerprint(): string {
  return fingerprint({ version: "requester-profile-current/v1", provider: readTicketSummaryProvider(), model: process.env.LARK_TICKET_SUMMARY_MODEL ?? process.env.DEEPSEEK_LARK_TICKET_SUMMARY_MODEL ?? null, prompt: PROFILE_PROMPT, policy: REQUESTER_PROFILE_ANALYSIS_POLICY });
}
export function createRequesterProfileAnalysisRuntime(): AnalysisRuntime {
  const provider = readTicketSummaryProvider();
  const configuredModel = process.env.LARK_TICKET_SUMMARY_MODEL?.trim() || process.env.DEEPSEEK_LARK_TICKET_SUMMARY_MODEL?.trim() || null;
  return { provider, configuredModel, runtimeFingerprint: requesterProfileGenerationFingerprint(), client: createTicketSummaryJsonCompletionClient(), extractor: { extractProfile, profileFingerprint } };
}
export function requesterProfileSnapshotReader(connectionString: string, scope: RequesterProfileScope, includeMessages = true, includeRequesterNames = false) {
  return async (requesterId?: string, top = REQUESTER_PROFILE_DEFAULT_TOP): Promise<RequesterProfileSnapshot> => {
    const limit = requesterProfileTopSchema.parse(top);
    const db = new Client({ connectionString, options: readonlyOptions, connectionTimeoutMillis: 10_000 });
    await db.connect();
    try {
      const requesterNames = includeRequesterNames ? new Map<string, string>() : undefined;
      const result = await readRequesterProfileSnapshot(db, { scopes: [{ baseId: scope.baseId, tableId: scope.tableId }], selection: requesterId ? { kind: "requester", requesterId } : { kind: "top", limit }, adapters: requesterProfileExportAdapters(), observedAt: new Date().toISOString(), includeMessages, ...(requesterNames ? { onRequesterName: (identity, name) => { if (identity.baseId === scope.baseId && identity.tableId === scope.tableId) requesterNames.set(identity.requesterId, name); } } : {}) });
      return { bundle: validateBundle(result.bundle), snapshot: result.snapshot, ...(requesterNames ? { requesterNames } : {}) };
    } finally { await db.end(); }
  };
}
interface RequesterProfileLockOptions { mode?: "try" | "wait"; onWait?: () => void }
/** Session advisory lock survives model requests and releases on exit/crash. Workers try; manual callers may wait. */
export async function withRequesterProfileLock<T>(connectionString: string, scopeKey: string, execute: () => Promise<T>, options: RequesterProfileLockOptions = {}): Promise<T | undefined> {
  const client = new Client({ connectionString, connectionTimeoutMillis: 10_000 });
  await client.connect();
  try {
    const row = z.strictObject({ locked: z.boolean() }).parse((await client.query("SELECT pg_try_advisory_lock(hashtextextended($1,0)) AS locked", [`requester-profile:${scopeKey}`])).rows[0]);
    if (!row.locked) {
      if (options.mode !== "wait") return undefined;
      options.onWait?.();
      await client.query("SELECT pg_advisory_lock(hashtextextended($1,0))", [`requester-profile:${scopeKey}`]);
    }
    return await execute();
  } finally { await client.end(); }
}
/** Current-source checks use version/semantic metadata only; no messages or model requests. */
export async function maintainRequesterProfileSources(input: { connectionString: string; scope: RequesterProfileScope; store: PostgresRequesterProfileStore }) {
  const ids = await input.store.listCurrentRequesterIds(input.scope.scopeKey);
  for (const requesterId of ids) {
    const old = await input.store.getSourceManifest(input.scope.scopeKey, requesterId);
    if (!old) continue;
    const probe = new Client({ connectionString: input.connectionString, options: readonlyOptions, connectionTimeoutMillis: 10_000 });
    await probe.connect();
    try {
      const query = requesterRankingQuery([{ baseId: input.scope.baseId, tableId: input.scope.tableId }], requesterProfileExportAdapters().requesterFields, { kind: "requester", requesterId });
      const rows = (await probe.query(query.text, query.values)).rows;
      if (rows.length === 0) {
        await input.store.invalidate({ scopeKey: input.scope.scopeKey, requesterId, sourceScope: { baseId: input.scope.baseId, tableId: input.scope.tableId }, attemptedAt: new Date().toISOString(), errorCode: "PROFILE_SOURCE_REVOKED" });
        continue;
      }
    } finally { await probe.end(); }
    const current = await requesterProfileSnapshotReader(input.connectionString, input.scope, false)(requesterId);
    const index = new Map((current.bundle.subjects[0]?.ticketIndex ?? []).map(item => {
      const row = z.object({ ref: z.strictObject({ baseId: z.string(), tableId: z.string(), recordId: z.string() }), sourceFingerprint: z.string(), threadVersion: z.number().optional() }).passthrough().parse(item);
      return [JSON.stringify([row.ref.baseId, row.ref.tableId, row.ref.recordId]), row];
    }));
    if (old.some(source => { const row = index.get(JSON.stringify([source.ref.baseId, source.ref.tableId, source.ref.recordId])); return !row || row.sourceFingerprint !== source.fingerprint || source.threadVersion !== undefined && source.threadVersion !== requesterProfileThreadFingerprint(row); })) {
      await input.store.invalidate({ scopeKey: input.scope.scopeKey, requesterId, sourceScope: { baseId: input.scope.baseId, tableId: input.scope.tableId }, attemptedAt: new Date().toISOString(), errorCode: "PROFILE_SOURCE_CHANGED" });
    }
  }
}
export function createRequesterProfileRuntime(input: { db: Kysely<DatabaseSchema>; connectionString: string; scope: RequesterProfileScope }) {
  const scope = requesterProfileScopeSchema.parse({ scopeKey: input.scope.scopeKey, baseId: input.scope.baseId, tableId: input.scope.tableId });
  const store = new PostgresRequesterProfileStore(input.db);
  const failureStore = new RequesterProfileFailureFileStore();
  const readSnapshot = requesterProfileSnapshotReader(input.connectionString, scope);
  return {
    store, readSnapshot,
    maintain: () => withRequesterProfileLock(input.connectionString, scope.scopeKey, () => maintainRequesterProfileSources({ ...input, scope, store })),
    refresh: async (options: RefreshRequesterProfileOptions = {}, lockOptions: RequesterProfileLockOptions = {}) => {
      requesterProfileTopSchema.parse(options.top ?? REQUESTER_PROFILE_DEFAULT_TOP);
      if (options.requesterId !== undefined && options.top !== undefined) throw Object.assign(new Error("PROFILE_SELECTION_REQUIRED"), { code: "PROFILE_SELECTION_REQUIRED" });
      return withRequesterProfileLock(input.connectionString, scope.scopeKey, async () => {
        const outputDir = await mkdtemp(join(tmpdir(), "octo-requester-profile-"));
        try { return await refreshRequesterProfiles({ scope, store, failureStore, readSnapshot: options.onProgress ? requesterProfileSnapshotReader(input.connectionString, scope, true, true) : readSnapshot, outputDir, generationFingerprint: requesterProfileGenerationFingerprint(), ...(options.model ? { runtime: createRequesterProfileAnalysisRuntime() } : {}) }, options); }
        finally { await rm(outputDir, { recursive: true, force: true }); }
      }, lockOptions);
    },
  };
}
export function createRequesterProfileWorker(input: { db: Kysely<DatabaseSchema>; connectionString: string; config: PlatformSyncConfig }) {
  const task = input.config.scheduler.tasks.requesterProfiles;
  if (!task) return undefined;
  const runtime = createRequesterProfileRuntime({ ...input, scope: task });
  return new RequesterProfileWorker({
    enabled: input.config.scheduler.enabled && task.enabled,
    maintain: async () => { await runtime.maintain(); },
    refresh: async scheduledPeriodStart => {
      const result = await runtime.refresh({ top: REQUESTER_PROFILE_DEFAULT_TOP, apply: true, model: true, mode: task.mode, scheduledPeriodStart });
      if (result === undefined) {
        log.info({ layer: "server", stage: "server.requester_profile.skipped", reason: "locked" }, "REQUESTER_PROFILE_REFRESH_SKIPPED");
        return;
      }
      const { selected, succeeded, partial, unchanged, failed, skipped, planned, acceptedClaims, rejectedClaims } = result;
      log.info({ layer: "server", stage: "server.requester_profile.completed", selected, succeeded, partial, unchanged, failed, skipped, planned, acceptedClaims, rejectedClaims }, "REQUESTER_PROFILE_REFRESH_COMPLETED");
    },
    onError: error => log.error({ layer: "server", ...requesterProfileDiagnostic(error, "source_read") }, "REQUESTER_PROFILE_REFRESH_FAILED"),
  });
}
