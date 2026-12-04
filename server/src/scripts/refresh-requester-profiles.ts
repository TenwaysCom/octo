import "dotenv/config";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, stripVTControlCharacters } from "node:util";
import { parse as parseEnvironment } from "dotenv";
import { z } from "zod";
import { createPostgresDatabase, getDefaultPostgresUri, ensureRequesterProfileSchema } from "../adapters/postgres/database.js";
import { PostgresRequesterProfileStore } from "../adapters/postgres/requester-profile-store.js";
import { preparePostgresConnection, readDatabaseSshConfig } from "../adapters/postgres/ssh-tunnel.js";
import { DEFAULT_PLATFORM_SYNC_CONFIG_PATH, readPlatformSyncConfig } from "../config/platform-sync-config.js";
import { requesterProfileDiagnostic } from "../domain/requester-profile-error.js";
import { buildCurrentRequesterProfile, requesterProfileThreadFingerprint, semanticSnapshotFingerprint, type RequesterProfileRefreshOutcome, type RequesterProfileRefreshProgress } from "../application/services/requester-profile-refresh.js";
import { createRequesterProfileRuntime, withRequesterProfileLock } from "../application/services/requester-profile-refresh.factory.js";
import { requesterProfileTopSchema, REQUESTER_PROFILE_DEFAULT_MODE, requesterProfileAnalysisModeSchema } from "../domain/requester-profile.js";
import { validateBundle, prepareRequesterProfileSubject } from "../application/services/requester-profile-analysis.js";
import { requesterProfileTicketFingerprint, ticketKey, ticketRefSchema, ticketSchema } from "../domain/requester-profile-artifact.js";

export function requesterProfileDatabaseUri(explicitEnvironment: Record<string, string> | undefined, defaultUri: string | undefined): string {
  const uri = explicitEnvironment === undefined ? defaultUri : explicitEnvironment.POSTGRES_URI || explicitEnvironment.DATABASE_URL;
  if (!uri) throw Object.assign(new Error("PROFILE_DATABASE_CONFIG_MISSING"), { code: "PROFILE_DATABASE_CONFIG_MISSING" });
  return uri;
}

export function requesterProfileSshConfig(explicitEnvironment: Record<string, string> | undefined) {
  return readDatabaseSshConfig(explicitEnvironment ?? process.env);
}

export function assertLocalSnapshotDatabase(uri: string, explicitEnvironment: boolean, sshEnabled = false): void {
  let local = false;
  try {
    const parsed = new URL(uri);
    const hosts = [parsed.hostname, ...parsed.searchParams.getAll("host"), ...parsed.searchParams.getAll("hostaddr")].filter((host): host is string => !!host);
    local = ["postgres:", "postgresql:"].includes(parsed.protocol) && hosts.length > 0 && hosts.every(host => (host.startsWith("/") && !host.includes(",") && !host.includes("\0")) || host === "localhost" || host === "[::1]" || host === "::1" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host));
  } catch { /* Reject malformed or non-local connection strings. */ }
  if (!explicitEnvironment || sshEnabled || !local) throw Object.assign(new Error("PROFILE_SNAPSHOT_LOCAL_ONLY"), { code: "PROFILE_SNAPSHOT_LOCAL_ONLY" });
}

function writeRequesterProfileProgress(progress: RequesterProfileRefreshProgress): void {
  const clean = (value: string) => stripVTControlCharacters(value).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ").replace(/\s+/g, " ").trim();
  const requesterId = clean(progress.requesterId) || "未知ID";
  const name = clean(progress.requesterName);
  const requester = name && name !== requesterId ? `${name} (${requesterId})` : requesterId;
  const prefix = `[${progress.index}/${progress.total}]`;
  const outcomes: Record<RequesterProfileRefreshOutcome, string> = { succeeded: "已生成并保存", unchanged: "复用已有画像", partial: "部分完成", failed: "失败", skipped: "已跳过", planned: "已计划", validated: "校验通过" };
  try {
    process.stderr.write(progress.kind === "start" ? `${prefix} 开始 ${requester}\n` : `${prefix} 结束 ${requester} · ${outcomes[progress.outcome]} · ${(progress.durationMs / 1000).toFixed(1)}秒\n`);
  } catch { /* Terminal output must not change refresh results. */ }
}

export async function refreshRequesterProfilesCli(argv = process.argv.slice(2)) {
  const { values } = parseArgs({ args: argv, strict: true, options: {
    config: { type: "string" }, "database-env-file": { type: "string" }, "requester-id": { type: "string" }, top: { type: "string" },
    "source-bundle": { type: "string" }, snapshot: { type: "string" }, analysis: { type: "string" }, target: { type: "string", default: "source" },
    mode: { type: "string" }, model: { type: "boolean", default: false }, apply: { type: "boolean", default: false }, help: { type: "boolean", short: "h" },
  } });
  if (values.help) {
    process.stdout.write("node dist/scripts/refresh-requester-profiles.js [--config <json>] [--database-env-file <env>] (--requester-id <id> | --top <1..49>) [--mode incremental|full] [--model --apply]\nImport checked output without calling a model: --source-bundle <json> --snapshot <json> --analysis <json> [--target source|snapshot] [--apply]\nDefault validates/plans only; --apply writes the current record. --model and --apply together permit fresh analysis. Snapshot import is for isolated redacted previews only. No run history is retained.\n");
    return { status: "help" };
  }
  if ((values["requester-id"] !== undefined) === (values.top !== undefined) || values["requester-id"]?.trim() === "") throw Object.assign(new Error("PROFILE_SELECTION_REQUIRED"), { code: "PROFILE_SELECTION_REQUIRED" });
  const parsedTop = values.top === undefined ? undefined : requesterProfileTopSchema.safeParse(Number(values.top));
  if (values.top !== undefined && (!/^\d+$/.test(values.top) || !parsedTop?.success)) throw Object.assign(new Error("PROFILE_TOP_INVALID"), { code: "PROFILE_TOP_INVALID" });
  const top = parsedTop?.success ? parsedTop.data : undefined;
  const onProgress = top === undefined ? undefined : writeRequesterProfileProgress;
  const config = await readPlatformSyncConfig(values.config ?? DEFAULT_PLATFORM_SYNC_CONFIG_PATH);
  const task = config.scheduler.tasks.requesterProfiles;
  if (!task) throw Object.assign(new Error("PROFILE_NOT_CONFIGURED"), { code: "PROFILE_NOT_CONFIGURED" });
  const mode = requesterProfileAnalysisModeSchema.parse(values.mode ?? task.mode ?? REQUESTER_PROFILE_DEFAULT_MODE);
  const scope = { scopeKey: task.scopeKey, baseId: task.baseId, tableId: task.tableId };
  const target = z.enum(["source", "snapshot"]).parse(values.target);
  const fileCount = [values["source-bundle"], values.snapshot, values.analysis].filter(Boolean).length;
  if (fileCount && fileCount !== 3 || fileCount && values.model) throw Object.assign(new Error("PROFILE_IMPORT_ARGUMENTS_INVALID"), { code: "PROFILE_IMPORT_ARGUMENTS_INVALID" });
  let imported: Array<{ value: ReturnType<typeof buildCurrentRequesterProfile>; fullSubject: ReturnType<typeof validateBundle>["subjects"][number]; snapshotTickets: z.infer<typeof ticketSchema>[] }> | undefined;
  if (values["source-bundle"] && values.snapshot && values.analysis) {
    const sourceRaw = await readFile(values["source-bundle"], "utf8"), bundle = validateBundle(JSON.parse(sourceRaw));
    const snapshot: unknown = JSON.parse(await readFile(values.snapshot, "utf8"));
    const analysis: unknown = JSON.parse(await readFile(values.analysis, "utf8"));
    const selected = values["requester-id"] ? bundle.subjects.filter(subject => subject.identity?.userId === values["requester-id"]) : [...bundle.subjects]
      .sort((a, b) => (b.analysisWindow?.totalTicketCount ?? b.input.tickets.length) - (a.analysisWindow?.totalTicketCount ?? a.input.tickets.length) || JSON.stringify(a.identity ?? a.input.subjectKey).localeCompare(JSON.stringify(b.identity ?? b.input.subjectKey)))
      .slice(0, top);
    if (!selected.length) throw Object.assign(new Error("PROFILE_SUBJECT_NOT_FOUND"), { code: "PROFILE_SUBJECT_NOT_FOUND" });
    const snapshotTickets = z.object({ tickets: z.array(ticketSchema) }).parse(snapshot).tickets;
    imported = selected.map((fullSubject, index) => {
      const requesterId = fullSubject.identity?.userId ?? fullSubject.input.subjectKey;
      const progressSubject = { index: index + 1, total: selected.length, requesterId, requesterName: requesterId };
      const startedAt = performance.now();
      let outcome: RequesterProfileRefreshOutcome = "failed";
      if (!values.apply) onProgress?.({ ...progressSubject, kind: "start" });
      try {
        const value = buildCurrentRequesterProfile({ scope, sourceRaw, snapshot, analysis, subjectKey: fullSubject.input.subjectKey, target, mode });
        outcome = "validated";
        return { fullSubject, snapshotTickets, value };
      } finally {
        if (!values.apply) onProgress?.({ ...progressSubject, kind: "end", outcome, durationMs: Math.max(0, performance.now() - startedAt) });
      }
    });
    if (!values.apply) return { status: "validated", selected: imported.length, target, modelCalls: 0, written: 0 };
  }
  const environment = values["database-env-file"] ? parseEnvironment(await readFile(values["database-env-file"], "utf8")) : undefined;
  const uri = requesterProfileDatabaseUri(environment, getDefaultPostgresUri() ?? undefined);
  if (!uri) throw Object.assign(new Error("PROFILE_DATABASE_CONFIG_MISSING"), { code: "PROFILE_DATABASE_CONFIG_MISSING" });
  const sshConfig = requesterProfileSshConfig(environment);
  if (target === "snapshot" && values.apply) assertLocalSnapshotDatabase(uri, environment !== undefined, sshConfig.enabled);
  const connection = await preparePostgresConnection(uri, { config: sshConfig }), db = createPostgresDatabase(connection.postgresUri);
  try {
    if (values.apply) await ensureRequesterProfileSchema(db);
    const lockOptions = { mode: "wait" as const, onWait: () => { process.stderr.write(JSON.stringify({ status: "waiting", stage: "server.requester_profile.lock_wait" }) + "\n"); } };
    if (imported) {
      const store = new PostgresRequesterProfileStore(db);
      const runtime = createRequesterProfileRuntime({ db, connectionString: connection.postgresUri, scope });
      const written = await withRequesterProfileLock(connection.postgresUri, scope.scopeKey, async () => {
        const counts = { written: 0, partial: 0, acceptedClaims: 0, rejectedClaims: 0 };
        const claimErrors: Array<{ requesterId: string; claimId: string; stage: string; errorCode: string }> = [];
        for (const [index, importedProfile] of (imported ?? []).entries()) {
          const { value } = importedProfile;
          const progressSubject = { index: index + 1, total: imported?.length ?? 0, requesterId: value.requesterId, requesterName: value.requesterId };
          const startedAt = performance.now();
          let outcome: RequesterProfileRefreshOutcome = "failed";
          onProgress?.({ ...progressSubject, kind: "start" });
          try {
            let fullSubject = importedProfile.fullSubject;
            if (target === "source") {
              const fresh = await runtime.readSnapshot(value.requesterId);
              const subject = fresh.bundle.subjects.find(item => item.identity?.userId === value.requesterId);
              if (!subject || semanticSnapshotFingerprint(prepareRequesterProfileSubject(subject, fresh.bundle.source, mode)) !== value.inputFingerprint) throw Object.assign(new Error("PROFILE_SOURCE_CHANGED"), { code: "PROFILE_SOURCE_CHANGED" });
              fullSubject = subject;
            }
            const allRejected = value.result.claims.length === 0 && value.result.failedClaims.length > 0;
            if (allRejected) {
              const oldSources = await store.getSourceManifest(value.scopeKey, value.requesterId);
              const indexes = new Map(z.array(z.object({ ref: ticketRefSchema, sourceFingerprint: z.string().optional() }).passthrough()).parse(fullSubject.ticketIndex ?? []).map(index => [ticketKey(index.ref), index]));
              const snapshotTickets = new Map(importedProfile.snapshotTickets
                .filter(ticket => ticket.baseId === value.sourceScope.baseId && ticket.tableId === value.sourceScope.tableId && ticket.requesterPeople?.some(person => person.userId === value.requesterId))
                .map(ticket => [ticketKey(ticket), ticket]));
              const changed = oldSources?.some(old => {
                const key = ticketKey(old.ref), index = indexes.get(key), ticket = snapshotTickets.get(key);
                const fingerprint = target === "source" ? index?.sourceFingerprint : ticket ? requesterProfileTicketFingerprint(ticket) : undefined;
                return fingerprint !== old.fingerprint || old.threadVersion !== undefined && (!index || requesterProfileThreadFingerprint(index) !== old.threadVersion);
              });
              if (changed) await store.invalidate({ scopeKey: value.scopeKey, requesterId: value.requesterId, sourceScope: value.sourceScope, attemptedAt: value.attemptedAt, errorCode: "PROFILE_SOURCE_CHANGED" });
            }
            const saved = allRejected
              ? await store.saveRejectedClaims({ scopeKey: value.scopeKey, requesterId: value.requesterId, sourceScope: value.sourceScope, attemptedAt: value.attemptedAt, failedClaims: value.result.failedClaims })
              : await store.saveSuccess(value);
            if (!saved) { outcome = "skipped"; continue; }
            counts.written++;
            counts.acceptedClaims += value.result.claims.length;
            counts.rejectedClaims += value.result.failedClaims.length;
            if (value.result.failedClaims.length) counts.partial++;
            outcome = value.result.failedClaims.length ? "partial" : "succeeded";
            for (const claim of value.result.failedClaims) for (const diagnostic of claim.errors) claimErrors.push({ requesterId: value.requesterId, claimId: claim.id, stage: diagnostic.stage, errorCode: diagnostic.errorCode });
          } finally {
            onProgress?.({ ...progressSubject, kind: "end", outcome, durationMs: Math.max(0, performance.now() - startedAt) });
          }
        }
        return { ...counts, claimErrors };
      }, lockOptions);
      return { status: written === undefined ? "locked" : "applied", target, selected: imported.length, ...(written ?? { written: 0, partial: 0, acceptedClaims: 0, rejectedClaims: 0, claimErrors: [] }), modelCalls: 0 };
    }
    const runtime = createRequesterProfileRuntime({ db, connectionString: connection.postgresUri, scope });
    const counts = await runtime.refresh({ requesterId: values["requester-id"], top, apply: values.apply, model: values.model, mode, ...(onProgress ? { onProgress } : {}) }, lockOptions);
    if (counts === undefined) return { status: "locked" };
    return { status: values.apply ? counts.failed ? "incomplete" : "applied" : "planned", ...counts };
  } finally { await db.destroy(); await connection.close(); }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  refreshRequesterProfilesCli().then(result => { process.stdout.write(JSON.stringify(result) + "\n"); if (result.status === "incomplete" || result.status === "locked") process.exitCode = 1; })
    .catch(error => { process.stderr.write(JSON.stringify({ status: "failed", ...requesterProfileDiagnostic(error, "source_read") }) + "\n"); process.exitCode = 1; });
}
