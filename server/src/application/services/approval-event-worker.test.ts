import { WSClient } from "@larksuiteoapi/node-sdk";
import { createTestPostgresDatabase } from "../../adapters/postgres/test-db.js";
import { parsePlatformSyncConfig } from "../../config/platform-sync-config.js";
import type { ApprovalEvent } from "../../domain/lark-approval.js";
import { createApprovalEventWorker } from "./approval-event-worker.js";
import { createLarkApprovalSyncRuntime } from "./lark-approval-sync.factory.js";

const scope = { tenantKey: "tenant", approvalCode: "definition" };
const startAt = "2026-01-01T00:00:00.000Z";
const change: ApprovalEvent = { eventId: "event", eventType: "approval_instance", instanceCode: "request",
  taskId: null, status: "PENDING", eventTime: startAt };

function fixture(initial?: string, failOnce = false) {
  let due = initial;
  const stop = new AbortController();
  const events = {
    enqueue: vi.fn(async () => { due = new Date().toISOString(); }),
    nextAt: vi.fn(async () => due),
  };
  const health = { heartbeat: vi.fn(async () => {}), offline: vi.fn(async () => {}) };
  const processDue = vi.fn(async () => {
    due = undefined;
    return { listed: 1, synced: 1 };
  });
  let push!: (event: ApprovalEvent) => Promise<void>;
  let status!: (online: boolean) => void;
  const listen = vi.fn<Parameters<typeof createApprovalEventWorker>[0]["listen"]>(async (signal, accept, connection) => {
    push = accept;
    status = connection;
    connection(true);
    await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
  });
  if (failOnce) listen.mockRejectedValueOnce(new Error("private"));
  const running = createApprovalEventWorker({ scope, events, processDue, health, listen }).run(stop.signal);
  return { close: () => { stop.abort(); return running; }, events, processDue, health, listen,
    push: (event = change) => push(event), status: (connected: boolean) => status(connected),
    externalCommit: () => { due = new Date().toISOString(); } };
}

describe("WebSocket approval worker lifecycle", () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date(startAt)); });
  afterEach(() => { vi.useRealTimers(); });

  it("keeps the connection alive with zero idle syncs and persists a burst before dispatching it", async () => {
    const f = fixture();
    await vi.advanceTimersByTimeAsync(3 * 3_600_000);
    expect(f.listen).toHaveBeenCalledOnce();
    expect(f.health.heartbeat).toHaveBeenCalled();
    expect(f.processDue).not.toHaveBeenCalled();
    await f.push();
    await f.push({ ...change, eventId: "second" });
    expect(f.events.enqueue).toHaveBeenCalledTimes(2);
    expect(f.processDue).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(400);
    expect(f.processDue).toHaveBeenCalledOnce();
    await f.close();
    expect(f.health.offline).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("resumes a deferred retry at startup even while the connection is down", async () => {
    const f = fixture("2026-01-01T00:00:05.000Z", true);
    await vi.advanceTimersByTimeAsync(4_999);
    expect(f.processDue).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(400);
    expect(f.processDue).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(25_000);
    expect(f.listen).toHaveBeenCalledTimes(2);
    await f.close();
  });

  it("wakes for a new event ahead of a delayed retry and survives a busy manual lease", async () => {
    const f = fixture("2026-01-01T00:10:00.000Z");
    f.processDue.mockRejectedValueOnce(new Error("SYNC_ALREADY_RUNNING"));
    await vi.advanceTimersByTimeAsync(5);
    await f.push();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(f.processDue).toHaveBeenCalledTimes(2);
    await f.close();
  });

  it("recovers a durable delivery if a receiver stopped immediately after committing it", async () => {
    const f = fixture();
    await vi.advanceTimersByTimeAsync(100);
    f.externalCommit();
    await vi.advanceTimersByTimeAsync(61_000);
    expect(f.processDue).toHaveBeenCalledOnce();
    await f.close();
  });

  it("marks a coverage gap after a failed insert or disconnect and does not fake a successful delivery", async () => {
    const f = fixture();
    await vi.advanceTimersByTimeAsync(1_000);
    f.events.enqueue.mockRejectedValueOnce(new Error("sensitive contents"));
    await expect(f.push()).rejects.toThrow("APPROVAL_EVENT_SAVE_FAILED");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(f.health.heartbeat.mock.calls.at(-1)).toEqual(["2026-01-01T00:00:01.000Z", "2026-01-01T00:00:01.000Z"]);
    f.status(false);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(f.health.offline).toHaveBeenCalledOnce();
    f.status(true);
    await vi.advanceTimersByTimeAsync(100);
    expect(f.health.heartbeat.mock.calls.at(-1)).toEqual(["2026-01-01T00:00:03.000Z", "2026-01-01T00:00:03.000Z"]);
    expect(f.processDue).not.toHaveBeenCalled();
    await f.close();
  });
});

it("never opens an approval socket without both worker flags", async () => {
  const { db, pool } = await createTestPostgresDatabase();
  const start = vi.spyOn(WSClient.prototype, "start").mockRejectedValue(new Error("must not start"));
  try {
    for (const [scheduler, enabled] of [[false, true], [true, false]]) {
      const config = parsePlatformSyncConfig({ scheduler: { enabled: scheduler, tasks: { larkApprovals: { ...scope, enabled, startAt } } } });
      await createLarkApprovalSyncRuntime({ db, config }).startEvents(new AbortController().signal);
    }
    expect(start).not.toHaveBeenCalled();
  } finally {
    start.mockRestore();
    await db.destroy();
    await pool.end();
  }
});
