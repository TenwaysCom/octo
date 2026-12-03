import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { withRequesterProfileLock } from "./requester-profile-refresh.factory.js";

const uri = process.env.OCTO_REQUESTER_PROFILE_TEST_POSTGRES_URI?.trim();
function isolatedLocalUri(value: string): string {
  const parsed = new URL(value);
  if (!["postgres:", "postgresql:"].includes(parsed.protocol) || !["localhost", "127.0.0.1", "[::1]", "::1"].includes(parsed.hostname) || parsed.searchParams.size || !/^ten183_current_[a-z0-9_]+$/.test(decodeURIComponent(parsed.pathname.slice(1)))) throw new Error("REQUESTER_PROFILE_NATIVE_TEST_REQUIRES_ISOLATED_LOCAL_DATABASE");
  return value;
}

describe.skipIf(!uri)("requester profile scope lock on native PostgreSQL", () => {
  let holder: Client;
  let connectionString: string;
  beforeAll(async () => {
    if (!uri) throw new Error("REQUESTER_PROFILE_NATIVE_TEST_DATABASE_MISSING");
    connectionString = isolatedLocalUri(uri);
    holder = new Client({ connectionString, connectionTimeoutMillis: 10_000 });
    await holder.connect();
  });
  afterAll(async () => { await holder?.end(); });

  it("keeps worker attempts nonblocking and resumes a manual attempt after the scope owner releases", async () => {
    const scopeKey = `lock-test-${randomUUID()}`, key = `requester-profile:${scopeKey}`;
    await holder.query("SELECT pg_advisory_lock(hashtextextended($1,0))", [key]);
    const execute = vi.fn().mockResolvedValue("applied");
    let waiting!: () => void;
    const waitStarted = new Promise<void>(resolve => { waiting = resolve; });
    let pending: Promise<string | undefined> | undefined;
    try {
      await expect(withRequesterProfileLock(connectionString, scopeKey, execute)).resolves.toBeUndefined();
      pending = withRequesterProfileLock(connectionString, scopeKey, execute, { mode: "wait", onWait: waiting });
      await waitStarted;
      expect(execute).not.toHaveBeenCalled();
    } finally {
      await holder.query("SELECT pg_advisory_unlock(hashtextextended($1,0))", [key]);
    }
    await expect(pending).resolves.toBe("applied");
    expect(execute).toHaveBeenCalledTimes(1);
    expect((await holder.query("SELECT pg_try_advisory_lock(hashtextextended($1,0)) AS locked", [key])).rows[0].locked).toBe(true);
    await holder.query("SELECT pg_advisory_unlock(hashtextextended($1,0))", [key]);
  });

  it("releases the session lock when manual work throws", async () => {
    const scopeKey = `lock-test-${randomUUID()}`, key = `requester-profile:${scopeKey}`;
    const failure = new Error("synthetic callback failure");
    await expect(withRequesterProfileLock(connectionString, scopeKey, async () => { throw failure; }, { mode: "wait" })).rejects.toBe(failure);
    expect((await holder.query("SELECT pg_try_advisory_lock(hashtextextended($1,0)) AS locked", [key])).rows[0].locked).toBe(true);
    await holder.query("SELECT pg_advisory_unlock(hashtextextended($1,0))", [key]);
  });
});
