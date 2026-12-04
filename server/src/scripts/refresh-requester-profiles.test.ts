import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildRequesterProfileExport } from "./export-requester-profiles.js";
import { fingerprint } from "../application/services/requester-profile-analysis.js";
import { requesterProfileThreadFingerprint, type RefreshRequesterProfileOptions } from "../application/services/requester-profile-refresh.js";
import { requesterProfileDatabaseUri, requesterProfileSshConfig, assertLocalSnapshotDatabase, refreshRequesterProfilesCli } from "./refresh-requester-profiles.js";

const cliMocks = vi.hoisted(() => ({ refresh: vi.fn(), readSnapshot: vi.fn(), lock: vi.fn(), getSourceManifest: vi.fn(), invalidate: vi.fn(), saveSuccess: vi.fn(), saveRejectedClaims: vi.fn(), destroy: vi.fn(), close: vi.fn(), ensureSchema: vi.fn() }));
vi.mock("../application/services/requester-profile-refresh.factory.js", () => ({ createRequesterProfileRuntime: () => ({ refresh: cliMocks.refresh, readSnapshot: cliMocks.readSnapshot }), withRequesterProfileLock: cliMocks.lock }));
vi.mock("../adapters/postgres/database.js", async importOriginal => ({ ...await importOriginal<typeof import("../adapters/postgres/database.js")>(), createPostgresDatabase: () => ({ destroy: cliMocks.destroy }), getDefaultPostgresUri: () => "postgresql://synthetic@localhost/validation", ensureRequesterProfileSchema: cliMocks.ensureSchema }));
vi.mock("../adapters/postgres/ssh-tunnel.js", async importOriginal => ({ ...await importOriginal<typeof import("../adapters/postgres/ssh-tunnel.js")>(), preparePostgresConnection: async () => ({ postgresUri: "postgresql://synthetic@localhost/validation", close: cliMocks.close }) }));
vi.mock("../adapters/postgres/requester-profile-store.js", () => ({ PostgresRequesterProfileStore: vi.fn(function () { return { getSourceManifest: cliMocks.getSourceManifest, invalidate: cliMocks.invalidate, saveSuccess: cliMocks.saveSuccess, saveRejectedClaims: cliMocks.saveRejectedClaims }; }) }));

beforeEach(() => { vi.clearAllMocks(); cliMocks.refresh.mockReset(); cliMocks.readSnapshot.mockReset(); cliMocks.lock.mockReset(); cliMocks.getSourceManifest.mockReset(); cliMocks.invalidate.mockReset(); cliMocks.saveRejectedClaims.mockReset(); });

it("uses only the explicitly supplied database configuration and never falls back to a default", () => {
  const fallback = "postgresql://synthetic@default.invalid/production";
  expect(requesterProfileDatabaseUri({ DATABASE_URL: "postgresql://synthetic@localhost/validation" }, fallback)).toBe("postgresql://synthetic@localhost/validation");
  expect(() => requesterProfileDatabaseUri({}, fallback)).toThrow("PROFILE_DATABASE_CONFIG_MISSING");
  expect(() => requesterProfileDatabaseUri({ DATABASE_URL: "" }, fallback)).toThrow("PROFILE_DATABASE_CONFIG_MISSING");
});

it("uses deployment defaults only when no explicit database file was selected", () => {
  const fallback = "postgresql://synthetic@localhost/configured";
  expect(requesterProfileDatabaseUri(undefined, fallback)).toBe(fallback);
  expect(() => requesterProfileDatabaseUri(undefined, undefined)).toThrow("PROFILE_DATABASE_CONFIG_MISSING");
});

it("preserves the explicit POSTGRES_URI precedence within the chosen file", () => {
  expect(requesterProfileDatabaseUri({ POSTGRES_URI: "postgresql://localhost/preferred", DATABASE_URL: "postgresql://localhost/secondary" }, "postgresql://default.invalid/other")).toBe("postgresql://localhost/preferred");
});

it("permits redacted snapshot writes only with an explicit local database", () => {
  expect(() => assertLocalSnapshotDatabase("postgresql://synthetic@localhost/validation", true)).not.toThrow();
  expect(() => assertLocalSnapshotDatabase("postgresql://synthetic@127.0.0.1/validation", true)).not.toThrow();
  expect(() => assertLocalSnapshotDatabase("postgresql://synthetic@localhost/validation?host=%2Ftmp%2Fpg-socket", true)).not.toThrow();
  expect(() => assertLocalSnapshotDatabase("postgresql://synthetic@localhost/validation", false)).toThrow();
});

it("rejects remote targets including host overrides before creating a snapshot connection", () => {
  for (const uri of ["postgresql://synthetic@remote.invalid/validation", "postgresql://localhost/validation?host=remote.invalid", "postgresql://localhost/validation?host=%2Ftmp&host=remote.invalid", "postgresql://localhost/validation?hostaddr=127.0.0.1&hostaddr=192.0.2.1", "postgresql://localhost/validation?host=%2Ftmp%2Fpg-socket,remote.invalid", "https://localhost/validation"]) {
    expect(() => assertLocalSnapshotDatabase(uri, true)).toThrow();
  }
});

it("rejects missing or ambiguous selection before accessing a config, database or model", async () => {
  await expect(refreshRequesterProfilesCli(["--apply"])).rejects.toMatchObject({ code: "PROFILE_SELECTION_REQUIRED" });
  await expect(refreshRequesterProfilesCli(["--requester-id", "ou_synthetic", "--top", "20", "--model", "--apply"])).rejects.toMatchObject({ code: "PROFILE_SELECTION_REQUIRED" });
  await expect(refreshRequesterProfilesCli(["--requester-id", "", "--top", "3"])).rejects.toMatchObject({ code: "PROFILE_SELECTION_REQUIRED" });
  for (const top of ["0", "-1", "1.5", "50", "200", "no", ""]) await expect(refreshRequesterProfilesCli(["--config", "/does-not-exist/synthetic-config.json", "--top=" + top, "--apply"])).rejects.toMatchObject({ code: "PROFILE_TOP_INVALID" });
});

it("does not inherit process SSH settings when an explicit database file is selected", () => {
  onTestFinished(() => { vi.unstubAllEnvs(); });
  vi.stubEnv("DATABASE_SSH_ENABLED", "true");
  vi.stubEnv("DATABASE_SSH_HOST", "synthetic.invalid");
  vi.stubEnv("DATABASE_SSH_USER", "synthetic");
  vi.stubEnv("DATABASE_SSH_IDENTITY_FILE", "/synthetic/key");
  vi.stubEnv("DATABASE_SSH_KNOWN_HOSTS_FILE", "/synthetic/known-hosts");
  vi.stubEnv("DATABASE_SSH_REMOTE_HOST", "synthetic-database.invalid");
  expect(requesterProfileSshConfig(undefined).enabled).toBe(true);
  expect(requesterProfileSshConfig({ DATABASE_URL: "postgresql://localhost/validation" })).toEqual({ enabled: false });
  expect(requesterProfileSshConfig({ DATABASE_SSH_ENABLED: "false" })).toEqual({ enabled: false });
});

it("rejects snapshot application through an explicitly enabled SSH tunnel", () => {
  expect(() => assertLocalSnapshotDatabase("postgresql://localhost/validation", true, true)).toThrow();
});


async function checkedImportFixture(onlyRequesterIds?: string[]) {
  const directory = await mkdtemp(join(tmpdir(), "requester-profile-cli-test-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const scope = { scopeKey: "synthetic", baseId: "base", tableId: "table" };
  const groups = [{ person_id: "ou_d", tickets: 1 }, { person_id: "ou_c", tickets: 3 }, { person_id: "ou_a", tickets: 2 }, { person_id: "ou_b", tickets: 3 }].map(item => ({ ...item, base_id: scope.baseId, table_id: scope.tableId }));
  const observedAt = "2026-12-01T00:00:00Z";
  const rows = groups.flatMap(group => Array.from({ length: group.tickets }, (_, i) => ({
    base_id: group.base_id, table_id: group.table_id, record_id: `${group.person_id}-${i}`, title: "Synthetic request", fields_json: { Requester: [{ id: group.person_id, name: "Synthetic requester" }] },
    synced_at: observedAt, source_updated_at: observedAt, created_time: observedAt, stale: false,
    ticket_number: String(i), ticket_status: "New", responsible: null, priority: null, issue_type: "Question", detail_description: "Synthetic description",
    messages_json: null, snapshot_version: null, thread_id: null, history_complete: null, dirty: null,
  })));
  const { bundle, snapshot } = buildRequesterProfileExport({ groups, rows, observedAt, adapters: { requesterFields: ["Requester"], responsibleFields: ["Responsible"], project: (_, createdAt) => ({ createdAt }), redact: text => text, shadow: () => undefined, prepare: () => [] } });
  const sourceRaw = JSON.stringify(bundle);
  const profiles = bundle.subjects.filter(subject => !onlyRequesterIds || onlyRequesterIds.includes(subject.identity.userId)).map(subject => ({
    subjectKey: subject.input.subjectKey, identity: subject.identity, status: "complete", generatedAt: observedAt,
    inputFingerprint: fingerprint({ ...subject.input, limitations: [...new Set([...bundle.source.limitations, ...subject.input.limitations])] }),
    traits: { claims: [], limitations: [] }, limitations: [],
    coverage: { selectedTicketCount: subject.input.tickets.length, coveredTicketCount: subject.input.tickets.length, evidenceCount: subject.input.evidence.length, allInputIncluded: true },
    ticketIndex: subject.ticketIndex, evidenceIndex: subject.evidenceIndex, models: ["synthetic-model"],
  }));
  const files = { config: { larkBase: [{ baseId: scope.baseId, tableId: scope.tableId }], scheduler: { tasks: { requesterProfiles: scope } } }, bundle, snapshot,
    analysis: { schemaVersion: "requester-profile-analysis/v2", sourceFingerprint: fingerprint(sourceRaw), status: "complete", profiles } };
  for (const [name, value] of Object.entries(files)) await writeFile(join(directory, name + ".json"), JSON.stringify(value));
  return ["--mode", "full", "--config", join(directory, "config.json"), "--source-bundle", join(directory, "bundle.json"), "--snapshot", join(directory, "snapshot.json"), "--analysis", join(directory, "analysis.json")];
}

it("imports only the requested Top3 from an unordered four-person bundle, with stable ticket-count ranking", async () => {
  const args = await checkedImportFixture(["ou_b", "ou_c", "ou_a"]);
  // The omitted one-ticket requester has no report: selecting the entire bundle would fail validation.
  await expect(refreshRequesterProfilesCli([...args, "--top", "3"])).resolves.toMatchObject({ status: "validated", selected: 3, modelCalls: 0, written: 0 });
});

it("breaks offline ticket-count ties by identity and permits Top49 with fewer available requesters", async () => {
  const tieArgs = await checkedImportFixture(["ou_b"]);
  await expect(refreshRequesterProfilesCli([...tieArgs, "--top", "1"])).resolves.toMatchObject({ status: "validated", selected: 1, modelCalls: 0, written: 0 });
  const args = await checkedImportFixture();
  await expect(refreshRequesterProfilesCli([...args, "--top", "49"])).resolves.toMatchObject({ status: "validated", selected: 4, modelCalls: 0, written: 0 });
});

it("requests waiting for normal manual refresh and reports actual counters", async () => {
  const args = await checkedImportFixture();
  const counts = { selected: 1, succeeded: 1, unchanged: 0, failed: 0, skipped: 0, planned: 0, errors: [] };
  cliMocks.refresh.mockResolvedValueOnce(counts);
  await expect(refreshRequesterProfilesCli(["--config", args[3], "--requester-id", "ou_a", "--apply"])).resolves.toEqual({ status: "applied", ...counts });
  expect(cliMocks.refresh).toHaveBeenLastCalledWith(expect.objectContaining({ requesterId: "ou_a", apply: true }), expect.objectContaining({ mode: "wait", onWait: expect.any(Function) }));
});

it("passes requester failure codes through the incomplete CLI result", async () => {
  const args = await checkedImportFixture();
  const counts = { selected: 3, succeeded: 1, unchanged: 0, failed: 2, skipped: 0, planned: 0,
    errors: [{ requesterId: "ou_a", stage: "model_request", errorCode: "ZCODE_TIMEOUT" }, { requesterId: "ou_c", stage: "json_parse", errorCode: "PROFILE_JSON_INVALID" }] };
  cliMocks.refresh.mockResolvedValueOnce(counts);
  await expect(refreshRequesterProfilesCli(["--config", args[3], "--top", "3", "--model", "--apply"])).resolves.toEqual({ status: "incomplete", ...counts });
});

it("never reports a missing normal result as applied or planned", async () => {
  const args = await checkedImportFixture();
  cliMocks.refresh.mockResolvedValue(undefined);
  for (const apply of [[], ["--apply"]]) {
    await expect(refreshRequesterProfilesCli(["--config", args[3], "--requester-id", "ou_a", ...apply])).resolves.toMatchObject({ status: "locked" });
  }
});

it("requests waiting for checked import and reports a missing result as locked", async () => {
  const args = await checkedImportFixture();
  cliMocks.lock.mockResolvedValueOnce(undefined);
  await expect(refreshRequesterProfilesCli([...args, "--top", "1", "--apply"])).resolves.toMatchObject({ status: "locked", written: 0, modelCalls: 0 });
  expect(cliMocks.lock).toHaveBeenLastCalledWith("postgresql://synthetic@localhost/validation", "synthetic", expect.any(Function), expect.objectContaining({ mode: "wait", onWait: expect.any(Function) }));
});

it("writes the manual wait notice to stderr without polluting stdout", async () => {
  const args = await checkedImportFixture();
  const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  onTestFinished(() => { stdout.mockRestore(); stderr.mockRestore(); });
  cliMocks.refresh.mockImplementationOnce(async (_options, lockOptions) => { lockOptions.onWait(); return { selected: 1, planned: 1, failed: 0 }; });
  await refreshRequesterProfilesCli(["--config", args[3], "--requester-id", "ou_a"]);
  expect(stdout).not.toHaveBeenCalled();
  expect(stderr).toHaveBeenCalledExactlyOnceWith(JSON.stringify({ status: "waiting", stage: "server.requester_profile.lock_wait" }) + "\n");
});


it("reports quarantined claim failures as applied partial output without fatal errors", async () => {
  const args = await checkedImportFixture();
  const counts = { selected: 2, succeeded: 0, partial: 2, unchanged: 0, failed: 0, skipped: 0, planned: 0, acceptedClaims: 1, rejectedClaims: 2, errors: [], claimErrors: [{ requesterId: "ou_a", claimId: "C2", stage: "claim_validation", errorCode: "PROFILE_REFERENCE_INVALID" }] };
  cliMocks.refresh.mockResolvedValueOnce(counts);
  await expect(refreshRequesterProfilesCli(["--config", args[3], "--top", "3", "--model", "--apply"])).resolves.toEqual({ status: "applied", ...counts });
});


it("checked imports quarantine all-invalid attempts instead of replacing accepted profiles", async () => {
  const args = await checkedImportFixture();
  const bundle = JSON.parse(await readFile(args[5], "utf8"));
  const analysis = JSON.parse(await readFile(args[9], "utf8"));
  const report = analysis.profiles.find((item: { identity: { userId: string } }) => item.identity.userId === "ou_b");
  report.traits.failedClaims = [{ id: "C1", claim: { statement: "private rejected claim" }, errors: [{ stage: "claim_validation", errorCode: "PROFILE_REFERENCE_INVALID" }] }];
  await writeFile(args[9], JSON.stringify(analysis));
  cliMocks.readSnapshot.mockResolvedValue({ bundle });
  cliMocks.saveRejectedClaims.mockResolvedValueOnce(true);
  cliMocks.lock.mockImplementationOnce(async (_uri, _scope, run) => run());
  const result = await refreshRequesterProfilesCli([...args, "--top", "1", "--apply"]);
  expect(result).toMatchObject({ status: "applied", written: 1, partial: 1, acceptedClaims: 0, rejectedClaims: 1, modelCalls: 0, claimErrors: [{ requesterId: "ou_b", claimId: "C1", stage: "claim_validation", errorCode: "PROFILE_REFERENCE_INVALID" }] });
  expect(cliMocks.saveRejectedClaims).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ requesterId: "ou_b", failedClaims: report.traits.failedClaims }));
  expect(cliMocks.saveSuccess).not.toHaveBeenCalled();
  expect(JSON.stringify(result)).not.toContain("private rejected");
});

it("revokes accepted claims from a removed source before importing rejected claims from the new source", async () => {
  const args = await checkedImportFixture();
  const bundle = JSON.parse(await readFile(args[5], "utf8"));
  const analysis = JSON.parse(await readFile(args[9], "utf8"));
  const report = analysis.profiles.find((item: { identity: { userId: string } }) => item.identity.userId === "ou_b");
  report.traits.failedClaims = [{ id: "C1", claim: null, errors: [{ stage: "output_schema", errorCode: "PROFILE_OUTPUT_SCHEMA_INVALID" }] }];
  await writeFile(args[9], JSON.stringify(analysis));
  const oldSource = { ref: { baseId: "base", tableId: "table", recordId: "removed-old-A" }, fingerprint: "old-source-fingerprint" };
  let current: { claims: Array<{ id: string; statement: string }>; failedClaims: unknown[] } = { claims: [{ id: "C1", statement: "accepted observation from old A" }], failedClaims: [] };
  cliMocks.getSourceManifest.mockResolvedValueOnce([oldSource]);
  cliMocks.invalidate.mockImplementationOnce(async () => { current = { claims: [], failedClaims: [] }; return true; });
  cliMocks.readSnapshot.mockResolvedValueOnce({ bundle });
  cliMocks.saveRejectedClaims.mockImplementationOnce(async value => { current.failedClaims = value.failedClaims; return true; });
  cliMocks.lock.mockImplementationOnce(async (_uri, _scope, run) => run());
  await expect(refreshRequesterProfilesCli([...args, "--top", "1", "--apply"])).resolves.toMatchObject({ written: 1, partial: 1, acceptedClaims: 0, rejectedClaims: 1 });
  expect(current).toEqual({ claims: [], failedClaims: report.traits.failedClaims });
  expect(cliMocks.invalidate).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ requesterId: "ou_b", errorCode: "PROFILE_SOURCE_CHANGED" }));
  expect(cliMocks.invalidate.mock.calls[0][0].attemptedAt).toBe(cliMocks.saveRejectedClaims.mock.calls[0][0].attemptedAt);
  expect(cliMocks.invalidate.mock.invocationCallOrder[0]).toBeLessThan(cliMocks.saveRejectedClaims.mock.invocationCallOrder[0]);
  expect(cliMocks.saveSuccess).not.toHaveBeenCalled();
});

async function rejectedImportFixture() {
  const args = await checkedImportFixture();
  const bundle = JSON.parse(await readFile(args[5], "utf8"));
  const analysis = JSON.parse(await readFile(args[9], "utf8"));
  const report = analysis.profiles.find((item: { identity: { userId: string } }) => item.identity.userId === "ou_b");
  report.traits.failedClaims = [{ id: "C1", claim: null, errors: [{ stage: "output_schema", errorCode: "PROFILE_OUTPUT_SCHEMA_INVALID" }] }];
  await writeFile(args[9], JSON.stringify(analysis));
  cliMocks.readSnapshot.mockResolvedValueOnce({ bundle });
  cliMocks.lock.mockImplementationOnce(async (_uri, _scope, run) => run());
  cliMocks.saveRejectedClaims.mockResolvedValueOnce(true);
  const subject = bundle.subjects.find((item: { identity: { userId: string } }) => item.identity.userId === "ou_b");
  return { args, bundle, index: subject.ticketIndex[0] };
}

it.each(["source fingerprint", "thread stamp"])("invalidates an unchanged ticket identity with a changed prior %s before quarantine", async changed => {
  const { args, index } = await rejectedImportFixture();
  cliMocks.getSourceManifest.mockResolvedValueOnce([{ ref: index.ref, fingerprint: changed === "source fingerprint" ? "old-source-version" : index.sourceFingerprint, threadVersion: changed === "thread stamp" ? "old-thread-version" : requesterProfileThreadFingerprint(index) }]);
  await expect(refreshRequesterProfilesCli([...args, "--top", "1", "--apply"])).resolves.toMatchObject({ written: 1, rejectedClaims: 1 });
  expect(cliMocks.invalidate).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ requesterId: "ou_b", errorCode: "PROFILE_SOURCE_CHANGED" }));
  expect(cliMocks.invalidate.mock.invocationCallOrder[0]).toBeLessThan(cliMocks.saveRejectedClaims.mock.invocationCallOrder[0]);
});

it.each(["unchanged", "reassigned"])("checks %s snapshot sources against requester membership and snapshot fingerprints", async scenario => {
  const { args, bundle, index } = await rejectedImportFixture();
  const priorIndex = scenario === "unchanged" ? index : bundle.subjects.find((item: { identity: { userId: string } }) => item.identity.userId === "ou_a").ticketIndex[0];
  cliMocks.getSourceManifest.mockResolvedValueOnce([{ ref: priorIndex.ref, fingerprint: priorIndex.snapshotFingerprint, threadVersion: requesterProfileThreadFingerprint(priorIndex) }]);
  const environmentFile = args[3] + ".env";
  await writeFile(environmentFile, "POSTGRES_URI=postgresql://synthetic@localhost/validation\nDATABASE_SSH_ENABLED=false\n");
  await expect(refreshRequesterProfilesCli([...args, "--top", "1", "--target", "snapshot", "--database-env-file", environmentFile, "--apply"])).resolves.toMatchObject({ written: 1, rejectedClaims: 1 });
  expect(cliMocks.readSnapshot).not.toHaveBeenCalled();
  if (scenario === "unchanged") expect(cliMocks.invalidate).not.toHaveBeenCalled();
  else expect(cliMocks.invalidate).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ requesterId: "ou_b", errorCode: "PROFILE_SOURCE_CHANGED" }));
});

it("leaves newer stored state untouched when stale invalidation and quarantine writes are refused", async () => {
  const { args } = await rejectedImportFixture();
  cliMocks.getSourceManifest.mockResolvedValueOnce([{ ref: { baseId: "base", tableId: "table", recordId: "removed-old-A" }, fingerprint: "old-source" }]);
  cliMocks.invalidate.mockResolvedValueOnce(false);
  cliMocks.saveRejectedClaims.mockReset().mockResolvedValueOnce(false);
  await expect(refreshRequesterProfilesCli([...args, "--top", "1", "--apply"])).resolves.toMatchObject({ written: 0, partial: 0, acceptedClaims: 0, rejectedClaims: 0 });
  expect(cliMocks.invalidate).toHaveBeenCalledOnce();
  expect(cliMocks.saveRejectedClaims).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ requesterId: "ou_b", attemptedAt: cliMocks.invalidate.mock.calls[0][0].attemptedAt }));
  expect(cliMocks.saveSuccess).not.toHaveBeenCalled();
});


it.each([false, true])("prints named Top progress on stderr for online apply=%s while keeping the result JSON clean", async apply => {
  const args = await checkedImportFixture();
  const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  onTestFinished(() => { stdout.mockRestore(); stderr.mockRestore(); });
  const counts = { selected: 2, succeeded: apply ? 1 : 0, unchanged: 0, failed: 0, skipped: 0, planned: apply ? 0 : 2, errors: [] };
  cliMocks.refresh.mockImplementationOnce(async (options: RefreshRequesterProfileOptions) => {
    expect(options.onProgress).toBeTypeOf("function");
    const first = { index: 1, total: 2, requesterId: "ou_a", requesterName: "Jack\r\n\u001b[31mZhang\u001b[0m" };
    options.onProgress?.({ ...first, kind: "start" });
    options.onProgress?.({ ...first, kind: "end", outcome: apply ? "unchanged" : "planned", durationMs: 400 });
    const second = { index: 2, total: 2, requesterId: "ou_\r\n\u001b[32mb\u001b[0m", requesterName: "" };
    options.onProgress?.({ ...second, kind: "start" });
    options.onProgress?.({ ...second, kind: "end", outcome: apply ? "succeeded" : "planned", durationMs: 1200 });
    return counts;
  });
  const result = await refreshRequesterProfilesCli(["--config", args[3], "--top", "2", ...(apply ? ["--model", "--apply"] : [])]);
  expect(result).toEqual({ status: apply ? "applied" : "planned", ...counts });
  expect(stdout).not.toHaveBeenCalled();
  expect(stderr.mock.calls.map(([text]) => text)).toEqual([
    "[1/2] 开始 Jack Zhang (ou_a)\n",
    `[1/2] 结束 Jack Zhang (ou_a) · ${apply ? "复用已有画像" : "已计划"} · 0.4秒\n`,
    "[2/2] 开始 ou_ b\n",
    `[2/2] 结束 ou_ b · ${apply ? "已生成并保存" : "已计划"} · 1.2秒\n`,
  ]);
  expect(JSON.stringify(result)).not.toMatch(/Jack|Zhang/);
});

it("does not attach per requester progress to single requester refreshes", async () => {
  const args = await checkedImportFixture();
  const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  onTestFinished(() => stderr.mockRestore());
  cliMocks.refresh.mockResolvedValueOnce({ selected: 1, planned: 1, failed: 0 });
  await refreshRequesterProfilesCli(["--config", args[3], "--requester-id", "ou_a"]);
  expect(cliMocks.refresh.mock.calls[0][0]).not.toHaveProperty("onProgress");
  expect(stderr).not.toHaveBeenCalled();
});

it("keeps the Top business result when the terminal rejects progress writes", async () => {
  const args = await checkedImportFixture();
  const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => { throw new Error("terminal unavailable"); });
  onTestFinished(() => stderr.mockRestore());
  const counts = { selected: 1, planned: 1, failed: 0 };
  cliMocks.refresh.mockImplementationOnce(async (options: RefreshRequesterProfileOptions) => {
    options.onProgress?.({ kind: "start", index: 1, total: 1, requesterId: "ou_a", requesterName: "Jack Zhang" });
    options.onProgress?.({ kind: "end", index: 1, total: 1, requesterId: "ou_a", requesterName: "Jack Zhang", outcome: "planned", durationMs: 1 });
    return counts;
  });
  await expect(refreshRequesterProfilesCli(["--config", args[3], "--top", "1"])).resolves.toEqual({ status: "planned", ...counts });
});

it("pairs offline Top validation progress with an ID fallback", async () => {
  const args = await checkedImportFixture();
  const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  onTestFinished(() => { stdout.mockRestore(); stderr.mockRestore(); });
  await expect(refreshRequesterProfilesCli([...args, "--top", "1"])).resolves.toMatchObject({ status: "validated", selected: 1, written: 0 });
  expect(stderr).toHaveBeenCalledTimes(2);
  expect(stderr.mock.calls[0][0]).toBe("[1/1] 开始 ou_b\n");
  expect(stderr.mock.calls[1][0]).toMatch(/^\[1\/1\] 结束 ou_b · 校验通过 · \d+\.\d秒\n$/);
  expect(stdout).not.toHaveBeenCalled();
});

it.each(["saved", "skipped", "failed"])("pairs offline Top import progress for %s writes", async outcome => {
  const args = await checkedImportFixture();
  const bundle = JSON.parse(await readFile(args[5], "utf8"));
  const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  onTestFinished(() => stderr.mockRestore());
  cliMocks.readSnapshot.mockResolvedValueOnce({ bundle });
  cliMocks.lock.mockImplementationOnce(async (_uri, _scope, run) => run());
  if (outcome === "failed") cliMocks.saveSuccess.mockRejectedValueOnce(new Error("database unavailable"));
  else cliMocks.saveSuccess.mockResolvedValueOnce(outcome === "saved");
  const result = refreshRequesterProfilesCli([...args, "--top", "1", "--apply"]);
  if (outcome === "failed") await expect(result).rejects.toThrow("database unavailable");
  else await expect(result).resolves.toMatchObject({ status: "applied", written: outcome === "saved" ? 1 : 0 });
  expect(stderr).toHaveBeenCalledTimes(2);
  expect(stderr.mock.calls[0][0]).toBe("[1/1] 开始 ou_b\n");
  expect(stderr.mock.calls[1][0]).toContain(outcome === "saved" ? "已生成并保存" : outcome === "skipped" ? "已跳过" : "失败");
});
