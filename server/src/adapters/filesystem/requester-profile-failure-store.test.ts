import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RequesterProfileFailureFileStore } from "./requester-profile-failure-store.js";

const key = { scopeKey: "scope-a", requesterId: "ou_private_a" };
const failure = { attemptedAt: "2026-12-03T10:00:00.000Z", diagnostic: { stage: "json_parse", errorCode: "PROFILE_JSON_INVALID" }, modelCall: { prompt: "redacted actual prompt", response: { content: "invalid actual output", model: "actual-model" } } } satisfies Omit<Parameters<RequesterProfileFailureFileStore["save"]>[0], "scopeKey" | "requesterId">;
async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), "requester-profile-failure-store-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  return { directory, store: new RequesterProfileFailureFileStore(directory) };
}
function filename(value = key) { return createHash("sha256").update(JSON.stringify([value.scopeKey, value.requesterId])).digest("hex") + ".private.json"; }

it("atomically replaces the one stable private file and enforces owner-only permissions", async () => {
  const f = await fixture();
  await chmod(f.directory, 0o755);
  await f.store.save({ ...key, ...failure });
  const path = join(f.directory, filename());
  expect((await stat(f.directory)).mode & 0o777).toBe(0o700);
  expect((await stat(path)).mode & 0o777).toBe(0o600);
  expect(JSON.parse(await readFile(path, "utf8"))).toEqual({ schemaVersion: 1, ...failure });
  await chmod(path, 0o644);
  const replacement = { ...failure, attemptedAt: "2026-12-03T11:00:00.000Z", modelCall: { prompt: "latest request without a successful response" } };
  await f.store.save({ ...key, ...replacement });
  expect(await readdir(f.directory)).toEqual([filename()]);
  expect(JSON.parse(await readFile(path, "utf8"))).toEqual({ schemaVersion: 1, ...replacement });
  expect((await stat(path)).mode & 0o777).toBe(0o600);
});

it("isolates people and scopes, including delimiter-like identities, and clearing is idempotent", async () => {
  const f = await fixture();
  const keys = [key, { ...key, requesterId: "ou_private_b" }, { ...key, scopeKey: "scope-b" }, { scopeKey: "a,b", requesterId: "c" }, { scopeKey: "a", requesterId: "b,c" }];
  for (const value of keys) await f.store.save({ ...value, ...failure });
  expect((await readdir(f.directory)).sort()).toEqual(keys.map(value => filename(value)).sort());
  await f.store.clear(key); await f.store.clear(key);
  expect((await readdir(f.directory)).sort()).toEqual(keys.slice(1).map(value => filename(value)).sort());
});

it("clearing an absent artifact does not create a directory", async () => {
  const f = await fixture();
  const directory = join(f.directory, "absent");
  await new RequesterProfileFailureFileStore(directory).clear(key);
  await expect(stat(directory)).rejects.toMatchObject({ code: "ENOENT" });
});

it("removes temporary output when atomic replacement fails", async () => {
  const f = await fixture();
  await mkdir(join(f.directory, filename()));
  await expect(f.store.save({ ...key, ...failure })).rejects.toThrow();
  expect(await readdir(f.directory)).toEqual([filename()]);
});

it("rejects untrusted diagnostic fields before creating any output", async () => {
  const f = await fixture();
  const input = { ...key, ...failure, diagnostic: { ...failure.diagnostic, rawException: "provider body" } };
  await expect(f.store.save(input)).rejects.toThrow();
  expect(await readdir(f.directory)).toEqual([]);
  const blocked = join(f.directory, "regular-file");
  await writeFile(blocked, "synthetic");
  await expect(new RequesterProfileFailureFileStore(blocked).save({ ...key, ...failure })).rejects.toThrow();
});
