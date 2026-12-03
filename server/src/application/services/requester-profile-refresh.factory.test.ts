import { mkdtemp, mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RefreshRequesterProfileDeps } from "./requester-profile-refresh.js";
import type { Kysely } from "kysely";
import type { DatabaseSchema } from "../../adapters/postgres/schema.js";
import { parsePlatformSyncConfig } from "../../config/platform-sync-config.js";
import { createRequesterProfileRuntime, createRequesterProfileWorker, withRequesterProfileLock } from "./requester-profile-refresh.factory.js";

const mocks = vi.hoisted(() => ({ connect: vi.fn(), query: vi.fn(), end: vi.fn(), refresh: vi.fn(), info: vi.fn(), error: vi.fn() }));
vi.mock("pg", () => ({ Client: vi.fn(function () { return { connect: mocks.connect, query: mocks.query, end: mocks.end }; }) }));
vi.mock("./requester-profile-refresh.js", () => ({ refreshRequesterProfiles: mocks.refresh, requesterProfileThreadFingerprint: vi.fn() }));
vi.mock("../../logger.js", () => ({ logger: { child: () => ({ info: mocks.info, error: mocks.error }), info: mocks.info, error: mocks.error } }));

const uri = "postgresql://synthetic@localhost/isolated";
const scope = { scopeKey: "synthetic", baseId: "base", tableId: "table" };
const db = {} as Kysely<DatabaseSchema>;
beforeEach(() => { vi.clearAllMocks(); mocks.query.mockReset(); mocks.query.mockResolvedValue({ rows: [{ locked: true }] }); });

it("skips a contended lock immediately by default without executing or waiting", async () => {
  mocks.query.mockResolvedValue({ rows: [{ locked: false }] });
  const execute = vi.fn();
  await expect(withRequesterProfileLock(uri, scope.scopeKey, execute)).resolves.toBeUndefined();
  expect(execute).not.toHaveBeenCalled();
  expect(mocks.query).toHaveBeenCalledTimes(1);
  expect(mocks.end).toHaveBeenCalledTimes(1);
});

it("waits for a contended manual lock before executing exactly once", async () => {
  let release!: () => void;
  let waiting!: () => void;
  const acquired = new Promise<void>(resolve => { release = resolve; });
  const waitStarted = new Promise<void>(resolve => { waiting = resolve; });
  mocks.query.mockResolvedValueOnce({ rows: [{ locked: false }] }).mockImplementationOnce(() => acquired);
  const execute = vi.fn().mockResolvedValue("applied");
  const result = withRequesterProfileLock(uri, scope.scopeKey, execute, { mode: "wait", onWait: waiting });
  await waitStarted;
  expect(execute).not.toHaveBeenCalled();
  expect(mocks.end).not.toHaveBeenCalled();
  expect(mocks.query).toHaveBeenLastCalledWith("SELECT pg_advisory_lock(hashtextextended($1,0))", ["requester-profile:synthetic"]);
  release();
  await expect(result).resolves.toBe("applied");
  expect(execute).toHaveBeenCalledTimes(1);
  expect(mocks.end).toHaveBeenCalledTimes(1);
});

it("executes an uncontended manual lock without reporting a wait", async () => {
  const onWait = vi.fn();
  await expect(withRequesterProfileLock(uri, scope.scopeKey, async () => 0, { mode: "wait", onWait })).resolves.toBe(0);
  expect(onWait).not.toHaveBeenCalled();
  expect(mocks.query).toHaveBeenCalledTimes(1);
  expect(mocks.end).toHaveBeenCalledTimes(1);
});

it("closes the lock session after callback or acquisition failures", async () => {
  const failure = new Error("synthetic failure");
  await expect(withRequesterProfileLock(uri, scope.scopeKey, async () => { throw failure; })).rejects.toBe(failure);
  expect(mocks.end).toHaveBeenCalledTimes(1);
  mocks.query.mockRejectedValueOnce(failure);
  const execute = vi.fn();
  await expect(withRequesterProfileLock(uri, scope.scopeKey, execute, { mode: "wait" })).rejects.toBe(failure);
  expect(execute).not.toHaveBeenCalled();
  expect(mocks.end).toHaveBeenCalledTimes(2);
});

it("forwards manual waiting to the runtime but leaves refresh and maintenance nonblocking by default", async () => {
  const runtime = createRequesterProfileRuntime({ db, connectionString: uri, scope });
  mocks.query.mockResolvedValue({ rows: [{ locked: false }] });
  await expect(runtime.refresh({ top: 1 })).resolves.toBeUndefined();
  await expect(runtime.maintain()).resolves.toBeUndefined();
  expect(mocks.query).toHaveBeenCalledTimes(2);
  expect(mocks.refresh).not.toHaveBeenCalled();
  mocks.query.mockResolvedValueOnce({ rows: [{ locked: false }] }).mockResolvedValueOnce({ rows: [] });
  const counts = { selected: 1, planned: 1, succeeded: 0, failed: 0, skipped: 0, unchanged: 0, errors: [] };
  mocks.refresh.mockResolvedValueOnce(counts);
  const onWait = vi.fn();
  await expect(runtime.refresh({ top: 1 }, { mode: "wait", onWait })).resolves.toEqual(counts);
  expect(onWait).toHaveBeenCalledTimes(1);
  expect(mocks.refresh).toHaveBeenCalledTimes(1);
});

it("logs worker contention as skipped rather than completed", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-02T00:00:00Z"));
  onTestFinished(() => { vi.useRealTimers(); });
  mocks.query.mockResolvedValue({ rows: [{ locked: false }] });
  const config = parsePlatformSyncConfig({ larkBase: [{ baseId: scope.baseId, tableId: scope.tableId }], scheduler: { enabled: true, tasks: { requesterProfiles: { ...scope, enabled: true } } } });
  await createRequesterProfileWorker({ db, connectionString: uri, config })!.tick();
  expect(mocks.query).toHaveBeenCalledTimes(2);
  expect(mocks.refresh).not.toHaveBeenCalled();
  expect(mocks.info).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ stage: "server.requester_profile.skipped", reason: "locked" }), "REQUESTER_PROFILE_REFRESH_SKIPPED");
});

it("keeps requester failure details out of worker summary logs", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-02T00:00:00Z"));
  onTestFinished(() => { vi.useRealTimers(); });
  mocks.query.mockResolvedValueOnce({ rows: [{ locked: false }] });
  const counts = { selected: 2, succeeded: 0, partial: 1, unchanged: 0, failed: 1, skipped: 0, planned: 0, acceptedClaims: 1, rejectedClaims: 1 };
  mocks.refresh.mockResolvedValueOnce({ ...counts, errors: [{ requesterId: "ou_private_requester", stage: "model_request", errorCode: "ZCODE_TIMEOUT" }], claimErrors: [{ requesterId: "ou_private_requester", claimId: "C2", stage: "claim_validation", errorCode: "PROFILE_ROLE_UNVERIFIED" }] });
  const config = parsePlatformSyncConfig({ larkBase: [{ baseId: scope.baseId, tableId: scope.tableId }], scheduler: { enabled: true, tasks: { requesterProfiles: { ...scope, enabled: true } } } });
  await createRequesterProfileWorker({ db, connectionString: uri, config })!.tick();
  expect(mocks.info).toHaveBeenCalledExactlyOnceWith({ layer: "server", stage: "server.requester_profile.completed", ...counts }, "REQUESTER_PROFILE_REFRESH_COMPLETED");
});

it("keeps the injected latest failure under cwd logs after removing temporary analysis output", async () => {
  const directory = await mkdtemp(join(tmpdir(), "requester-profile-factory-test-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const cwd = vi.spyOn(process, "cwd").mockReturnValue(directory);
  onTestFinished(() => cwd.mockRestore());
  const counts = { selected: 1, succeeded: 0, unchanged: 0, failed: 1, skipped: 0, planned: 0, errors: [{ requesterId: "ou_synthetic", stage: "json_parse", errorCode: "PROFILE_JSON_INVALID" }] };
  let analysisDirectory = "";
  mocks.refresh.mockImplementationOnce(async (deps: RefreshRequesterProfileDeps) => {
    analysisDirectory = deps.outputDir;
    await mkdir(join(deps.outputDir, ".cache"));
    await writeFile(join(deps.outputDir, ".cache", "temporary.private.json"), "synthetic analysis cache");
    if (!deps.failureStore) throw new Error("Failure store not injected");
    await deps.failureStore.save({ scopeKey: scope.scopeKey, requesterId: "ou_synthetic", attemptedAt: "2026-12-03T10:00:00.000Z", diagnostic: { stage: "json_parse", errorCode: "PROFILE_JSON_INVALID" }, modelCall: { prompt: "actual redacted prompt", response: { model: "synthetic-model", content: "invalid output" } } });
    return counts;
  });
  const runtime = createRequesterProfileRuntime({ db, connectionString: uri, scope });
  await expect(runtime.refresh({ requesterId: "ou_synthetic", apply: true })).resolves.toEqual(counts);
  await expect(stat(analysisDirectory)).rejects.toMatchObject({ code: "ENOENT" });
  const failureDirectory = join(directory, "logs", "requester-profile-failures");
  const files = await readdir(failureDirectory);
  expect(files).toEqual([expect.stringMatching(/^[a-f0-9]{64}\.private\.json$/)]);
  expect(JSON.parse(await readFile(join(failureDirectory, files[0]), "utf8"))).toMatchObject({ diagnostic: { stage: "json_parse", errorCode: "PROFILE_JSON_INVALID" }, modelCall: { prompt: "actual redacted prompt", response: { model: "synthetic-model", content: "invalid output" } } });
});
