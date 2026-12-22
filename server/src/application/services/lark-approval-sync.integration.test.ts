import { PostgresLarkApprovalEventStore } from "../../adapters/postgres/lark-approval-event-store.js";
import { PostgresLarkApprovalStore } from "../../adapters/postgres/lark-approval-store.js";
import { PostgresPlatformSyncCheckpointStore } from "../../adapters/postgres/platform-sync-checkpoint-store.js";
import { PostgresPlatformSyncLeaseStore } from "../../adapters/postgres/platform-sync-lease-store.js";
import { PostgresPlatformSyncRunStore } from "../../adapters/postgres/platform-sync-run-store.js";
import { createTestPostgresDatabase } from "../../adapters/postgres/test-db.js";
import { parsePlatformSyncConfig } from "../../config/platform-sync-config.js";
import type { ApprovalEvent, ApprovalRef, ApprovalScope, ApprovalSnapshot } from "../../domain/lark-approval.js";
import { approvalScopeKey, createLarkApprovalSyncService, isApprovalCheckpointPartial } from "./lark-approval-sync.service.js";
import { PlatformSyncCoordinator } from "./platform-sync-coordinator.js";

const scope = { tenantKey: "tenant", approvalCode: "definition" };
const startAt = "2026-01-01T00:00:00.000Z";
const state = (instanceCode: string, status = "PENDING", endedAt: string | null = null) =>
  ({ instanceCode, status, startedAt: startAt, endedAt });
const node = (taskId: string, startedAt = startAt) =>
  ({ taskId, node: "review", status: "PENDING", handler: null, startedAt, endedAt: null });
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); });

async function fixture() {
  const { db, pool } = await createTestPostgresDatabase();
  cleanups.push(async () => { await db.destroy(); await pool.end(); });
  const checkpointStore = new PostgresPlatformSyncCheckpointStore(db);
  const leaseStore = new PostgresPlatformSyncLeaseStore(db);
  const coordinator = new PlatformSyncCoordinator({ checkpointStore, runStore: new PostgresPlatformSyncRunStore(db), leaseStore });
  const task = { ...scope, startAt, intervalMinutes: 10, privateSetting: ["not-a-source-id"] };
  let time = "2026-01-03T00:00:00.000Z";
  const store = new PostgresLarkApprovalStore(db);
  const events = new PostgresLarkApprovalEventStore(db);
  const codes = async () => (await store.list(scope)).map(row => row.ref.instanceCode);
  const get = (instanceCode: string) => store.get({ ...scope, kind: "lark-approval", instanceCode });
  const details = new Map<string, Partial<ApprovalSnapshot>>();
  const client = {
    list: vi.fn<(source: ApprovalScope, input: { from: string; to: string; pageToken?: string }) =>
      Promise<{ instanceCodes: string[]; nextPageToken?: string }>>().mockResolvedValue({ instanceCodes: [] }),
    listStates: vi.fn<() => Promise<ReturnType<typeof state>[]>>().mockResolvedValue([]),
    listTasks: vi.fn<(scope: ApprovalScope, window?: { from: string; to: string }) =>
      Promise<Array<{ instanceCode: string; taskId: string; startedAt: string }>>>().mockResolvedValue([]),
    read: vi.fn(async (ref: ApprovalRef): Promise<ApprovalSnapshot> => ({
      ref, startedAt: startAt, serialNumber: ref.instanceCode, supportLink: null, title: "request", status: "PENDING",
      requestType: "configuration", sourceUrl: null, updatedAt: null, system: null, applicant: null, requester: null,
      department: null, currentNodes: [], endedAt: null, syncedAt: time, form: {}, tasks: [], timeline: [],
      comments: [], attachments: [], raw: {}, ...details.get(ref.instanceCode),
    })),
  };
  const createClient = vi.fn(() => client);
  const recreate = () => createLarkApprovalSyncService({ task, events, createClient, store, coordinator, checkpointStore, now: () => new Date(time) });
  return { db, store, events, client, createClient, leaseStore, checkpointStore, details, get, codes, recreate, runtime: recreate(),
    checkpoint: () => checkpointStore.get("lark", approvalScopeKey(scope)), setTime: (value: string) => { time = value; } };
}

describe("approval worker with mock Lark and persisted checkpoints", () => {
  it("defaults to opt-in and accepts an app-only worker with no user-owned platform targets", () => {
    const config = parsePlatformSyncConfig({ scheduler: { enabled: true, tasks: { larkApprovals: { ...scope, startAt } } } });
    expect(config.scheduler.tasks.larkApprovals?.enabled).toBe(false);
    expect(config.scheduler.tasks.larkApprovals).not.toHaveProperty("readers");
  });

  it("scans half-open windows, paginates, deduplicates repeated instances and replays a full import", async () => {
    const f = await fixture();
    const last = "2026-02-02T00:00:00.000Z";
    const boundary = "2026-01-31T00:00:00.000Z";
    f.setTime(last);
    f.client.list.mockImplementation(async (_scope, { from, pageToken }) => {
      if (from === boundary) return { instanceCodes: ["c"] };
      return pageToken ? { instanceCodes: ["a", "b"] } : { instanceCodes: ["a"], nextPageToken: "next" };
    });
    const first = await f.runtime.runOnce();
    expect(first.synced).toBe(3);
    expect(f.createClient).toHaveBeenCalledWith(first.actionRunId);
    expect(f.client.list.mock.calls).toEqual([
      [scope, { from: startAt, to: boundary }],
      [scope, { from: startAt, to: boundary, pageToken: "next" }],
      [scope, { from: boundary, to: last }],
    ]);
    expect(f.client.read).toHaveBeenCalledWith({ ...scope, kind: "lark-approval", instanceCode: "c" });
    expect(isApprovalCheckpointPartial(await f.checkpoint())).toBe(false);
    await f.runtime.runOnce({ full: true });
    expect(await f.codes()).toEqual(["a", "b", "c"]);
    expect(approvalScopeKey({ ...scope, tenantKey: "other" })).not.toBe(approvalScopeKey(scope));
    expect(approvalScopeKey({ ...scope, approvalCode: "other" })).not.toBe(approvalScopeKey(scope));
  });

  it("enforces a fixed half-open sample and keeps sync completion distinct from coverage", async () => {
    const f = await fixture();
    const to = "2026-01-02T00:00:00.000Z";
    f.client.list.mockResolvedValueOnce({ instanceCodes: ["before", "inclusive", "exclusive"] });
    f.details.set("before", { startedAt: "2025-12-31T23:59:59.999Z" });
    f.details.set("exclusive", { startedAt: to });
    await expect(f.runtime.runOnce({ to })).resolves.toMatchObject({ synced: 1, skippedInactive: 2 });
    expect(await f.codes()).toEqual(["inclusive"]);
    expect(await f.checkpoint()).toMatchObject({ watermarkUpdatedAt: to, lastSuccessAt: "2026-01-03T00:00:00.000Z" });
    await expect(f.runtime.runOnce({ to: startAt })).rejects.toThrow("APPROVAL_INVALID_RANGE");
    expect((await f.checkpoint())?.watermarkUpdatedAt).toBe(to);
  });

  it("resumes the interrupted page with the original upper bound and keeps sensitive errors out of audit", async () => {
    const f = await fixture();
    f.client.list.mockResolvedValueOnce({ instanceCodes: ["a"], nextPageToken: "resume" })
      .mockRejectedValueOnce(new Error("sensitive payload"));
    await expect(f.runtime.runOnce()).rejects.toThrow("APPROVAL_SYNC_FAILED");
    const partial = await f.checkpoint();
    expect(isApprovalCheckpointPartial(partial)).toBe(true);
    expect(partial?.lastSuccessAt).toBeUndefined();
    expect(partial?.watermarkUpdatedAt).toBeUndefined();
    expect(await f.codes()).toEqual(["a"]);
    expect(await f.db.selectFrom("platform_sync_runs").select(["status", "error_message"]).execute())
      .toEqual([{ status: "failed", error_message: "APPROVAL_SYNC_FAILED" }]);
    f.client.list.mockResolvedValueOnce({ instanceCodes: ["b"] });
    f.setTime("2026-01-03T00:10:00.000Z");
    f.details.set("a", { status: "REJECTED" });
    f.client.listStates.mockResolvedValue([state("a", "REJECTED"), state("b")]);
    await f.recreate().runOnce();
    expect(f.client.list.mock.calls[2]![1]).toEqual({ from: startAt, to: "2026-01-03T00:00:00.000Z", pageToken: "resume" });
    expect(f.client.list.mock.calls[3]![1]).toMatchObject({ from: "2026-01-03T00:00:00.000Z", to: "2026-01-03T00:10:00.000Z" });
    expect(await f.codes()).toEqual(["a", "b"]);
    expect((await f.get("a"))?.status).toBe("REJECTED");
    expect(f.client.listTasks).toHaveBeenCalledWith(scope, {
      from: "2026-01-02T23:55:00.000Z", to: "2026-01-03T00:10:00.000Z",
    });
    expect(isApprovalCheckpointPartial(await f.checkpoint())).toBe(false);
  });

  it("stops repeated page tokens and restarts the same window instead of marking a missing page complete", async () => {
    const f = await fixture();
    f.client.list.mockResolvedValue({ instanceCodes: ["a"], nextPageToken: "loop" });
    await expect(f.runtime.runOnce()).rejects.toThrow("APPROVAL_INVALID_CURSOR");
    expect(f.client.list).toHaveBeenCalledTimes(2);
    expect((await f.checkpoint())?.lastError).toBe("APPROVAL_INVALID_CURSOR");
    f.client.list.mockResolvedValue({ instanceCodes: ["a", "b"] });
    await f.runtime.runOnce();
    expect(f.client.list.mock.calls[2]![1].pageToken).toBeUndefined();
    expect(await f.codes()).toHaveLength(2);
  });

  it("skips unchanged pending and terminal detail even after days, and reloads one comment manually", async () => {
    const f = await fixture();
    f.client.list.mockResolvedValueOnce({ instanceCodes: ["a", "b"] });
    f.details.set("a", { tasks: [node("one"), node("two")] });
    f.details.set("b", { status: "APPROVED", endedAt: startAt });
    await f.runtime.runOnce();
    f.client.listStates.mockResolvedValue([state("a"), state("b", "APPROVED", startAt)]);
    f.client.listTasks.mockImplementation(async (_scope, window) => window ? [] :
      ["two", "one"].map(taskId => ({ instanceCode: "a", taskId, startedAt: startAt })));
    f.details.set("b", { ...f.details.get("b"), comments: [{ id: "msg", author: null, time: null, content: "follow-up" }] });
    f.setTime("2026-01-05T00:10:00.000Z");
    await expect(f.runtime.runOnce()).resolves.toMatchObject({ synced: 0 });
    expect(f.client.listTasks).toHaveBeenCalledWith(scope, {
      from: "2026-01-02T23:55:00.000Z", to: "2026-01-05T00:10:00.000Z",
    });
    expect(f.client.read).toHaveBeenCalledTimes(2);
    expect((await f.get("b"))?.comments).toEqual([]);
    const checkpoint = await f.checkpoint();
    await expect(f.runtime.refresh("unknown")).rejects.toThrow("APPROVAL_NOT_FOUND");
    await expect(f.runtime.refresh("b")).resolves.toMatchObject({ synced: 1 });
    expect(f.client.read).toHaveBeenCalledTimes(3);
    expect((await f.get("b"))?.comments[0]?.content).toBe("follow-up");
    expect(await f.checkpoint()).toEqual(checkpoint);
    expect((await f.store.listFlows(scope, true)).map(row => row.ref.instanceCode)).toEqual(["a"]);
    expect(await f.store.listFlows({ ...scope, approvalCode: "other" })).toEqual([]);
  });

  it("discovers new instances and status changes including a terminal revocation, skips unchanged ones", async () => {
    const f = await fixture();
    f.client.list.mockResolvedValueOnce({ instanceCodes: ["a", "b", "c"] });
    f.details.set("b", { status: "APPROVED" });
    await f.runtime.runOnce();
    const endedAt = "2026-01-03T00:05:00.000Z";
    f.setTime("2026-01-03T00:10:00.000Z");
    f.details.set("a", { status: "APPROVED", endedAt });
    f.details.set("b", { status: "CANCELED", endedAt });
    f.client.listStates.mockResolvedValue([state("a", "APPROVED", endedAt), state("b", "CANCELED", endedAt),
      state("c"), state("d"), { ...state("old"), startedAt: "2025-12-31T00:00:00.000Z" }]);
    f.client.read.mockClear();
    await expect(f.runtime.runOnce()).resolves.toMatchObject({ listed: 4, synced: 3 });
    expect(f.client.read.mock.calls.map(([ref]) => ref.instanceCode)).toEqual(["a", "b", "d"]);
    await expect(f.runtime.runOnce()).resolves.toMatchObject({ synced: 0 });
    expect((await f.get("b"))?.status).toBe("CANCELED");
  });

  it("catches old tasks leaving the open set, transfers, and additional steps between polls", async () => {
    const f = await fixture();
    f.client.list.mockResolvedValueOnce({ instanceCodes: ["a", "b", "c"] });
    for (const code of ["a", "b", "c"]) f.details.set(code, { tasks: [node("old")] });
    await f.runtime.runOnce();
    // A short node indexed after the last snapshot, within the five-minute overlap.
    const time = "2026-01-02T23:59:00.000Z";
    f.setTime("2026-01-03T00:04:00.000Z");
    f.client.listStates.mockResolvedValue(["a", "b", "c"].map(code => state(code)));
    f.client.listTasks.mockImplementation(async (_scope, window) => window ? [
      { instanceCode: "a", taskId: "next", startedAt: time }, { instanceCode: "c", taskId: "short", startedAt: time },
    ] : [
      { instanceCode: "a", taskId: "next", startedAt: time }, { instanceCode: "c", taskId: "old", startedAt: startAt },
    ]);
    f.details.set("a", { tasks: [node("next", time)] });
    f.details.set("b", { tasks: [] });
    f.details.set("c", { tasks: [node("old"), { ...node("short", time), status: "APPROVED", endedAt: time }] });
    await expect(f.runtime.runOnce()).resolves.toMatchObject({ synced: 3 });
    await expect(f.runtime.runOnce()).resolves.toMatchObject({ synced: 0 });
    expect(f.client.read).toHaveBeenCalledTimes(6);
  });

  it("retains the previous coverage on source gaps and retryable failures, including a failed manual read", async () => {
    const f = await fixture();
    f.client.list.mockResolvedValueOnce({ instanceCodes: ["a"] });
    await f.runtime.runOnce();
    const checkpoint = await f.checkpoint();
    f.setTime("2026-01-03T00:10:00.000Z");
    f.client.read.mockRejectedValueOnce(new Error("sensitive manual detail"));
    await expect(f.runtime.refresh("a")).rejects.toThrow("APPROVAL_SYNC_FAILED");
    expect(await f.checkpoint()).toEqual(checkpoint);
    await expect(f.runtime.runOnce()).rejects.toThrow("APPROVAL_INVALID_DATA");
    f.client.listStates.mockResolvedValue([state("a"), state("b")]);
    f.client.listTasks.mockRejectedValueOnce(new Error("APPROVAL_UNAVAILABLE"));
    await expect(f.runtime.runOnce()).rejects.toThrow("APPROVAL_UNAVAILABLE");
    expect(await f.codes()).toEqual(["a", "b"]);
    f.client.listStates.mockResolvedValue([state("a", "APPROVED"), state("b")]);
    f.client.read.mockRejectedValueOnce(new Error("APPROVAL_UNAVAILABLE"));
    await expect(f.runtime.runOnce()).rejects.toThrow("APPROVAL_UNAVAILABLE");
    expect((await f.checkpoint())?.watermarkUpdatedAt).toBe(checkpoint?.watermarkUpdatedAt);
    expect(isApprovalCheckpointPartial(await f.checkpoint())).toBe(true);
    f.details.set("a", { status: "APPROVED" });
    await f.recreate().runOnce();
    expect((await f.get("a"))?.status).toBe("APPROVED");
    expect(isApprovalCheckpointPartial(await f.checkpoint())).toBe(false);
  });

  it("does not advance coverage when the detail replica lags behind a state or task change", async () => {
    const f = await fixture();
    f.client.list.mockResolvedValueOnce({ instanceCodes: ["a", "b"] });
    await f.runtime.runOnce();
    const previous = await f.checkpoint();
    f.setTime("2026-01-03T00:10:00.000Z");
    f.client.listStates.mockResolvedValue([state("a", "APPROVED", startAt), state("b")]);
    await expect(f.runtime.runOnce()).rejects.toThrow("APPROVAL_INVALID_DATA");
    f.details.set("a", { status: "APPROVED", endedAt: startAt });
    f.client.listTasks.mockResolvedValue([{ instanceCode: "b", taskId: "new", startedAt: startAt }]);
    await expect(f.runtime.runOnce()).rejects.toThrow("APPROVAL_INVALID_DATA");
    expect((await f.checkpoint())?.watermarkUpdatedAt).toBe(previous?.watermarkUpdatedAt);
    f.details.set("b", { tasks: [node("new")] });
    await expect(f.runtime.runOnce()).resolves.toMatchObject({ synced: 1 });
    expect(isApprovalCheckpointPartial(await f.checkpoint())).toBe(false);
  });

  it("resumes an explicitly requested full replay even when an older success exists", async () => {
    const f = await fixture();
    f.client.list.mockResolvedValueOnce({ instanceCodes: ["a", "b"] })
      .mockResolvedValueOnce({ instanceCodes: ["a"], nextPageToken: "page2" })
      .mockRejectedValueOnce(new Error("APPROVAL_UNAVAILABLE"))
      .mockResolvedValueOnce({ instanceCodes: ["b"] });
    await f.runtime.runOnce();
    await expect(f.runtime.runOnce({ full: true })).rejects.toThrow("APPROVAL_UNAVAILABLE");
    await f.recreate().runOnce();
    expect(f.client.list.mock.calls.at(-1)?.[1].pageToken).toBe("page2");
    expect(f.client.read).toHaveBeenCalledTimes(4);
  });

  it("rejects a foreign instance, retains other records and retries the missing detail without stalling discovery", async () => {
    const f = await fixture();
    f.client.list.mockResolvedValueOnce({ instanceCodes: ["a", "b"] });
    f.details.set("a", { ref: { ...scope, kind: "lark-approval", tenantKey: "foreign", instanceCode: "a" } });
    await expect(f.runtime.runOnce()).rejects.toThrow("APPROVAL_INVALID_DATA");
    expect(await f.codes()).toEqual(["b"]);
    f.details.clear();
    f.setTime("2026-01-03T00:10:00.000Z");
    f.client.list.mockResolvedValueOnce({ instanceCodes: ["c"] });
    f.client.listStates.mockResolvedValue(["a", "b", "c"].map(code => state(code)));
    await f.recreate().runOnce();
    expect(await f.codes()).toEqual(["a", "b", "c"]);
    expect(isApprovalCheckpointPartial(await f.checkpoint())).toBe(false);
  });

  it("does not write snapshots or advance progress after losing its lease", async () => {
    const f = await fixture();
    f.client.list.mockResolvedValue({ instanceCodes: ["a"] });
    vi.spyOn(f.leaseStore, "isOwner").mockResolvedValue(false);
    await expect(f.runtime.runOnce()).rejects.toMatchObject({ code: "SYNC_LEASE_LOST" });
    expect(await f.codes()).toEqual([]);
    expect((await f.checkpoint())?.lastSuccessAt).toBeUndefined();
  });

  it("does not overwrite a checkpoint changed while a page request was in flight", async () => {
    const f = await fixture();
    f.client.list.mockImplementationOnce(async () => {
      await f.checkpointStore.resetWatermark("lark", approvalScopeKey(scope), startAt, "");
      return { instanceCodes: [] };
    });
    await expect(f.runtime.runOnce()).rejects.toMatchObject({ code: "SYNC_CHECKPOINT_CONFLICT" });
    expect(await f.checkpoint()).toMatchObject({ watermarkUpdatedAt: startAt, watermarkTiebreaker: "", version: 1 });
  });
});

describe("approval changes delivered to the platform worker", () => {
  const at = "2026-01-03T00:00:00.000Z";
  const afterRetry = "2026-01-03T00:00:05.000Z";
  const event: ApprovalEvent = { eventId: "delivery-1", instanceCode: "a", eventType: "approval_instance",
    eventTime: at, status: "PENDING", taskId: null };
  const push = (f: Awaited<ReturnType<typeof fixture>>, change: Partial<ApprovalEvent> = {}) =>
    f.events.enqueue(scope, { ...event, ...change }, at, at);
  const signal = new AbortController().signal;

  it("creates a new approval from a burst using only one detail read and no global watermark", async () => {
    const f = await fixture();
    f.details.set("a", { tasks: [node("t", at)] });
    await push(f);
    await push(f, { eventId: "delivery-2", eventType: "approval_task", taskId: "t" });
    await push(f);
    await expect(f.runtime.processDue(signal, "run-1")).resolves.toMatchObject({ listed: 2, synced: 1 });
    expect(f.client.read).toHaveBeenCalledOnce();
    expect(f.client.listStates).not.toHaveBeenCalled();
    expect(f.client.listTasks).not.toHaveBeenCalled();
    expect(f.client.list).not.toHaveBeenCalled();
    expect(await f.codes()).toEqual(["a"]);
    expect(await f.checkpoint()).toBeUndefined();
    await push(f);
    expect(await f.events.nextAt(scope)).toBeUndefined();
    expect(await f.db.selectFrom("platform_sync_runs").select(["trigger", "action_run_id"]).execute())
      .toEqual([{ trigger: "event", action_run_id: "run-1" }]);
  });

  it("keeps other approvals moving, redacts failures and resumes only failed instances after restart", async () => {
    const f = await fixture();
    await f.runtime.runOnce();
    const checkpoint = await f.checkpoint();
    await push(f);
    await push(f, { instanceCode: "b", eventId: "delivery-2" });
    f.client.read.mockRejectedValueOnce(new Error("private token or response"));
    await expect(f.runtime.processDue(signal, "run-1")).rejects.toThrow("APPROVAL_SYNC_FAILED");
    expect(await f.codes()).toEqual(["b"]);
    expect(await f.events.nextAt(scope)).toBe(afterRetry);
    expect(await f.events.due(scope, at, 50)).toHaveLength(0);
    const audit = await f.db.selectFrom("platform_sync_runs").select("error_message").where("action_run_id", "=", "run-1").executeTakeFirst();
    expect(audit?.error_message).toBe("APPROVAL_SYNC_FAILED");
    f.setTime(afterRetry);
    const restored = f.recreate();
    f.client.read.mockRejectedValueOnce(new Error("APPROVAL_UNAVAILABLE"));
    await expect(restored.processDue(signal, "run-2")).rejects.toThrow("APPROVAL_UNAVAILABLE");
    expect(await f.events.nextAt(scope)).toBe("2026-01-03T00:00:15.000Z");
    f.setTime("2026-01-03T00:00:15.000Z");
    await restored.processDue(signal, "run-3");
    expect(f.client.read.mock.calls.map(([ref]) => ref.instanceCode)).toEqual(["a", "b", "a", "a"]);
    expect(await f.events.nextAt(scope)).toBeUndefined();
    expect(await f.checkpoint()).toEqual(checkpoint);
  });

  it("preserves concurrent notifications, shares the manual lease and replays after a crash between snapshot and completion", async () => {
    const f = await fixture();
    await push(f);
    const reader = f.client.read.getMockImplementation()!;
    f.client.read.mockImplementationOnce(async ref => {
      await push(f, { eventId: "delivery-2" });
      await expect(f.runtime.runOnce()).rejects.toMatchObject({ code: "SYNC_ALREADY_RUNNING" });
      return reader(ref);
    });
    await f.runtime.processDue(signal, "run-1");
    expect((await f.events.due(scope, at, 50)).map(r => r.eventId)).toEqual(["delivery-2"]);
    vi.spyOn(f.events, "complete").mockRejectedValueOnce(new Error("db failed"));
    await expect(f.runtime.processDue(signal, "run-2")).rejects.toThrow("APPROVAL_SYNC_FAILED");
    expect(await f.events.nextAt(scope)).toBe(afterRetry);
    f.setTime(afterRetry);
    await f.recreate().processDue(signal, "run-3");
    expect(await f.codes()).toEqual(["a"]);
    expect(await f.events.nextAt(scope)).toBeUndefined();
  });

  it("does not consume events on abort or lost lease and enforces identity and historical bounds", async () => {
    const f = await fixture();
    await push(f);
    await expect(f.runtime.processDue(AbortSignal.abort(), "abort")).rejects.toThrow("APPROVAL_ABORTED");
    vi.spyOn(f.leaseStore, "isOwner").mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    await expect(f.runtime.processDue(signal, "lost")).rejects.toMatchObject({ code: "SYNC_LEASE_LOST" });
    expect(await f.events.nextAt(scope)).toBe(at);
    expect(await f.codes()).toEqual([]);
    f.details.set("a", { ref: { ...scope, kind: "lark-approval", tenantKey: "other", instanceCode: "a" } });
    await expect(f.runtime.processDue(signal, "foreign")).rejects.toThrow("APPROVAL_INVALID_DATA");
    f.details.set("a", { startedAt: "2025-12-01T00:00:00.000Z" });
    f.setTime(afterRetry);
    await expect(f.runtime.processDue(signal, "old")).resolves.toMatchObject({ synced: 0, skippedInactive: 1 });
    expect(await f.codes()).toEqual([]);
    expect(await f.events.nextAt(scope)).toBeUndefined();
  });

  it("retries lagging terminal and task details without treating unrelated CC or comments as proof of change", async () => {
    const f = await fixture();
    await push(f, { status: "DELETED" });
    await push(f, { instanceCode: "b", eventId: "task", eventType: "approval_task", taskId: "t", status: "APPROVED" });
    f.details.set("a", { status: "APPROVED", endedAt: startAt, updatedAt: afterRetry });
    f.details.set("b", { tasks: [node("t")], timeline: [
      { id: "cc", action: "CC", time: afterRetry, opinion: null, taskId: null, handler: null },
    ] });
    await expect(f.runtime.processDue(signal, "early")).rejects.toThrow("APPROVAL_UNAVAILABLE");
    expect(await f.codes()).toEqual([]);
    expect(await f.events.due(scope, afterRetry, 50)).toHaveLength(2);
    f.details.set("a", { status: "DELETED", endedAt: startAt });
    f.details.set("b", { tasks: [{ ...node("t"), status: "APPROVED", endedAt: at }] });
    f.setTime(afterRetry);
    await f.runtime.processDue(signal, "caught-up");
    expect((await f.get("a"))?.status).toBe("DELETED");
    expect((await f.get("b"))?.tasks[0]?.status).toBe("APPROVED");
    expect(await f.events.nextAt(scope)).toBeUndefined();
  });

  it("preserves a completed approval when a delayed notification and the detail replica both show an older pending state", async () => {
    const f = await fixture();
    f.details.set("a", { status: "APPROVED", endedAt: at });
    await push(f, { status: "APPROVED" });
    await f.runtime.processDue(signal, "closed");
    f.details.set("a", { tasks: [node("old")], updatedAt: afterRetry });
    await push(f, { eventId: "delayed", eventTime: startAt });
    await expect(f.runtime.processDue(signal, "replica-lag")).rejects.toThrow("APPROVAL_UNAVAILABLE");
    expect((await f.get("a"))?.status).toBe("APPROVED");
    expect(await f.events.nextAt(scope)).toBe(afterRetry);
    f.details.set("a", { status: "APPROVED", endedAt: at });
    f.setTime(afterRetry);
    await f.recreate().processDue(signal, "caught-up");
    expect(await f.events.nextAt(scope)).toBeUndefined();
    expect((await f.get("a"))?.status).toBe("APPROVED");
  });

  it("accepts a recovered approval with evidence of a new workflow after timeout", async () => {
    const f = await fixture();
    f.details.set("a", { status: "OVERTIME_CLOSE", endedAt: at });
    await push(f, { status: "OVERTIME_CLOSE" });
    await f.runtime.processDue(signal, "timeout");
    f.setTime(afterRetry);
    await push(f, { eventId: "recover", eventTime: afterRetry, status: "OVERTIME_RECOVER" });
    f.details.set("a", { tasks: [node("new", afterRetry)] });
    await f.runtime.processDue(signal, "reopened");
    expect((await f.get("a"))?.status).toBe("PENDING");
    expect(await f.events.nextAt(scope)).toBeUndefined();
  });

  it("reads authoritative detail for out-of-order events and never restores an obsolete approval state", async () => {
    const f = await fixture();
    f.details.set("a", { status: "CANCELED", endedAt: at });
    await push(f, { status: "CANCELED" });
    await f.runtime.processDue(signal, "closed");
    await push(f, { eventId: "delayed", eventTime: startAt, status: "APPROVED" });
    await f.runtime.processDue(signal, "delayed");
    expect((await f.get("a"))?.status).toBe("CANCELED");
    expect(await f.events.nextAt(scope)).toBeUndefined();
  });
});
