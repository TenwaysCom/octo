import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildRequesterProfileExport } from "./export-requester-profiles.js";
import { fingerprint } from "../application/services/requester-profile-analysis.js";
import { requesterProfileDatabaseUri, requesterProfileSshConfig, assertLocalSnapshotDatabase, refreshRequesterProfilesCli } from "./refresh-requester-profiles.js";

const cliMocks = vi.hoisted(() => ({ refresh: vi.fn(), lock: vi.fn(), saveSuccess: vi.fn(), destroy: vi.fn(), close: vi.fn(), ensureSchema: vi.fn() }));
vi.mock("../application/services/requester-profile-refresh.factory.js", () => ({ createRequesterProfileRuntime: () => ({ refresh: cliMocks.refresh }), withRequesterProfileLock: cliMocks.lock }));
vi.mock("../adapters/postgres/database.js", async importOriginal => ({ ...await importOriginal<typeof import("../adapters/postgres/database.js")>(), createPostgresDatabase: () => ({ destroy: cliMocks.destroy }), getDefaultPostgresUri: () => "postgresql://synthetic@localhost/validation", ensureRequesterProfileSchema: cliMocks.ensureSchema }));
vi.mock("../adapters/postgres/ssh-tunnel.js", async importOriginal => ({ ...await importOriginal<typeof import("../adapters/postgres/ssh-tunnel.js")>(), preparePostgresConnection: async () => ({ postgresUri: "postgresql://synthetic@localhost/validation", close: cliMocks.close }) }));
vi.mock("../adapters/postgres/requester-profile-store.js", () => ({ PostgresRequesterProfileStore: vi.fn(function () { return { saveSuccess: cliMocks.saveSuccess }; }) }));

beforeEach(() => { vi.clearAllMocks(); cliMocks.refresh.mockReset(); cliMocks.lock.mockReset(); });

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
