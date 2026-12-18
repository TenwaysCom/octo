import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import type { createLarkApprovalClient } from "../../adapters/lark/approval-client.js";
import type { PostgresLarkApprovalEventStore } from "../../adapters/postgres/lark-approval-event-store.js";
import type { PostgresLarkApprovalStore, StoredApproval } from "../../adapters/postgres/lark-approval-store.js";
import type { PlatformSyncCheckpoint, PostgresPlatformSyncCheckpointStore } from "../../adapters/postgres/platform-sync-checkpoint-store.js";
import type { LarkApprovalTask } from "../../config/platform-sync-config.js";
import type { ApprovalEvent, ApprovalScope, ApprovalSnapshot } from "../../domain/lark-approval.js";
import { PlatformSyncCoordinatorError, type PlatformSyncCoordinator } from "./platform-sync-coordinator.js";

const windowMs = 30 * 24 * 60 * 60_000;
const overlapMs = 5 * 60_000;

export function approvalScopeKey(scope: ApprovalScope): string {
  return "approvals:" + createHash("sha256").update(JSON.stringify([scope.tenantKey, scope.approvalCode])).digest("hex");
}

export function isApprovalCheckpointPartial(checkpoint: PlatformSyncCheckpoint | undefined): boolean {
  return !checkpoint?.lastSuccessAt || !checkpoint.watermarkUpdatedAt || Boolean(checkpoint.lastError || checkpoint.watermarkTiebreaker);
}

const progressSchema = z.object({
  from: z.iso.datetime(),
  fullUntil: z.iso.datetime().optional(),
  to: z.iso.datetime().optional(),
  pageToken: z.string().min(1).optional(),
  retry: z.array(z.string().min(1)),
});

function resumeCursor(checkpoint: PlatformSyncCheckpoint, start: number, end: number, full = false): z.infer<typeof progressSchema> {
  const completed = checkpoint.watermarkUpdatedAt ? Date.parse(checkpoint.watermarkUpdatedAt) : start;
  if (end < start || end < completed) throw new Error("APPROVAL_INVALID_RANGE");
  if (full || !checkpoint.watermarkTiebreaker) {
    return { fullUntil: full || !checkpoint.lastSuccessAt ? new Date(end).toISOString() : undefined,
      from: new Date(full ? start : Math.max(start, completed - overlapMs)).toISOString(), retry: [] };
  }
  let cursor;
  try {
    cursor = progressSchema.parse(JSON.parse(checkpoint.watermarkTiebreaker));
  } catch {
    throw new Error("APPROVAL_INVALID_CURSOR");
  }
  // Keep a page token bound to its original window, even when the next run is later.
  if (Date.parse(cursor.from) < start || Date.parse(cursor.to ?? cursor.from) > end) throw new Error("APPROVAL_INVALID_RANGE");
  if (!checkpoint.lastSuccessAt) cursor.fullUntil ??= cursor.to ?? cursor.from;
  return cursor;
}

type ApprovalClient = Pick<ReturnType<typeof createLarkApprovalClient>, "list" | "read" | "listStates" | "listTasks">;

interface RunOptions {
  full?: boolean;
  to?: string;
  signal?: AbortSignal;
}

export function approvalSyncErrorCode(error: unknown): string {
  if (error instanceof PlatformSyncCoordinatorError) return error.code === "SYNC_FAILED" ? approvalSyncErrorCode(error.cause) : error.code;
  if (error instanceof Error) {
    const code = "code" in error ? error.code : error.message;
    if (typeof code === "string" && /^APPROVAL_(INVALID_CURSOR|FORBIDDEN|NOT_FOUND|UNAVAILABLE|INVALID_DATA|ABORTED|INVALID_RANGE)$/.test(code)) {
      return code;
    }
  }
  return "APPROVAL_SYNC_FAILED";
}

export function createLarkApprovalSyncService(deps: {
  task: Pick<LarkApprovalTask, "tenantKey" | "approvalCode" | "startAt">;
  events: Pick<PostgresLarkApprovalEventStore, "due" | "complete" | "retry">;
  store: Pick<PostgresLarkApprovalStore, "upsert" | "list" | "listFlows" | "get">;
  checkpointStore: Pick<PostgresPlatformSyncCheckpointStore, "get" | "createIfMissing" | "markProgressIfVersion" | "markSuccessIfVersion">;
  coordinator: Pick<PlatformSyncCoordinator, "runExclusive">;
  createClient: (actionRunId: string) => ApprovalClient;
  now?: () => Date;
}) {
  const { task, store, checkpointStore } = deps;
  const scope = { tenantKey: task.tenantKey, approvalCode: task.approvalCode };
  const key = { platform: "lark" as const, scopeKey: approvalScopeKey(scope) };
  const start = Date.parse(task.startAt);
  const now = deps.now ?? (() => new Date());

  const refFor = (instanceCode: string) => ({ ...scope, kind: "lark-approval" as const, instanceCode });
  async function read(client: ApprovalClient, instanceCode: string) {
    const ref = refFor(instanceCode);
    const snapshot = await client.read(ref);
    if (snapshot.ref.kind !== ref.kind || snapshot.ref.instanceCode !== instanceCode ||
        snapshot.ref.tenantKey !== scope.tenantKey || snapshot.ref.approvalCode !== scope.approvalCode ||
        !Number.isFinite(Date.parse(snapshot.startedAt))) throw new Error("APPROVAL_INVALID_DATA");
    return snapshot;
  }

  // A targeted reload must never claim coverage for the rest of the definition.
  async function refresh(instanceCode: string) {
    return deps.coordinator.runExclusive({
      ...key, trigger: "manual", cleanAfterSync: true, mode: "full",
      execute: async ({ actionRunId, isOwner }) => {
        try {
          const previous = await store.get(refFor(instanceCode));
          if (!previous || Date.parse(previous.startedAt) < start) throw new Error("APPROVAL_NOT_FOUND");
          const snapshot = await read(deps.createClient(actionRunId), instanceCode);
          if (Date.parse(snapshot.startedAt) < start) throw new Error("APPROVAL_INVALID_DATA");
          if (!await isOwner()) throw new PlatformSyncCoordinatorError("SYNC_LEASE_LOST", "SYNC_LEASE_LOST");
          await store.upsert(snapshot);
          return { listed: 1, synced: 1, skippedInactive: 0 };
        } catch (error) {
          if (error instanceof PlatformSyncCoordinatorError) throw error;
          throw new Error(approvalSyncErrorCode(error));
        }
      },
    });
  }

  async function runOnce(options: RunOptions = {}, actionRunId = randomUUID()) {
    const previous = await checkpointStore.get(key.platform, key.scopeKey);
    return deps.coordinator.runExclusive({
      ...key, actionRunId, trigger: "cli", cleanAfterSync: true,
      mode: options.full || !previous?.lastSuccessAt ? "full" : "incremental",
      execute: ({ isOwner }) => scan(options, actionRunId, isOwner),
    });
  }

  async function reconcile(client: ApprovalClient, from: number, end: number,
    sync: (code: string) => Promise<StoredApproval | undefined>, checkAbort: () => void) {
    checkAbort();
    const states = await client.listStates(scope);
    const known = new Map((await store.list(scope)).map(row => [row.ref.instanceCode, row]));
    const pending = new Map((await store.listFlows(scope, true)).map(row => [row.ref.instanceCode, row.tasks]));
    const seen = new Set<string>();
    let inconsistent = false;
    const inRange = (time: string) => Date.parse(time) >= start && Date.parse(time) < end;
    for (const row of states) {
      if (!inRange(row.startedAt)) continue;
      const code = row.instanceCode;
      seen.add(code);
      const old = known.get(code);
      if (!old || old.status !== row.status || old.endedAt !== row.endedAt) {
        const updated = await sync(code);
        if (updated && (updated.status !== row.status || updated.endedAt !== row.endedAt)) inconsistent = true;
        pending.delete(code);
      }
    }
    // A task started months ago can finish today. Compare the complete open set,
    // including disappearances, even if the approval itself is still pending.
    if (pending.size) {
      checkAbort();
      const open = new Map<string, Map<string, string>>();
      for (const { instanceCode, taskId, startedAt } of await client.listTasks(scope)) {
        const tasks = open.get(instanceCode) ?? new Map<string, string>();
        tasks.set(taskId, startedAt);
        open.set(instanceCode, tasks);
      }
      function matchesOpen(code: string, tasks: ApprovalSnapshot["tasks"]) {
        const current = open.get(code);
        const previous = tasks.filter(t => t.status === "PENDING");
        return previous.length === (current?.size ?? 0) &&
          previous.every(t => current?.get(t.taskId) === t.startedAt);
      }
      for (const [code, tasks] of pending) {
        if (!seen.has(code)) continue;
        if (!matchesOpen(code, tasks)) {
          const updated = await sync(code);
          if (updated) {
            if (!matchesOpen(code, updated.tasks)) inconsistent = true;
            pending.set(code, updated.tasks);
          }
        }
      }
      // Short-lived additional nodes may open and finish between two scans.
      // Use source task IDs, as the index may lag behind the last snapshot read.
      for (let at = from; at < end; at += windowMs) {
        checkAbort();
        const window = { from: new Date(at).toISOString(), to: new Date(Math.min(at + windowMs, end)).toISOString() };
        for (const row of await client.listTasks(scope, window)) {
          const code = row.instanceCode;
          const tasks = pending.get(code);
          if (seen.has(code) && tasks && !tasks.some(t => t.taskId === row.taskId)) {
            const updated = await sync(code);
            if (updated) {
              if (!updated.tasks.some(t => t.taskId === row.taskId)) inconsistent = true;
              pending.set(code, updated.tasks);
            }
          }
        }
      }
    }
    // Missing or contradictory summaries can indicate an index delay or a permission gap.
    if (inconsistent) throw new Error("APPROVAL_INVALID_DATA");
    for (const [code, row] of known) {
      if (inRange(row.startedAt) && !seen.has(code)) throw new Error("APPROVAL_INVALID_DATA");
    }
    return seen.size;
  }

  async function scan(options: RunOptions, actionRunId: string, isOwner: () => Promise<boolean>) {
    const begin = now();
    const end = options.to === undefined ? begin.getTime() : Date.parse(options.to);
    if (!Number.isFinite(end) || end > begin.getTime()) throw new Error("APPROVAL_INVALID_RANGE");
    const checkpoint: PlatformSyncCheckpoint = await checkpointStore.get(key.platform, key.scopeKey) ?? key;
    if (checkpoint.version === undefined) await checkpointStore.createIfMissing(key);
    let version = checkpoint.version ?? 0;
    const cursor = resumeCursor(checkpoint, start, end, options.full);
    const { fullUntil } = cursor;
    let { from, to, pageToken } = cursor;
    const retry = new Set(cursor.retry);
    const attempted = new Set<string>();
    let skippedInactive = 0;
    let listed = 0;
    let synced = 0;
    let failure: string | undefined;
    const assertOwner = async () => {
      if (!await isOwner()) throw new PlatformSyncCoordinatorError("SYNC_LEASE_LOST", "SYNC_LEASE_LOST");
    };
    const save = async (lastError?: string) => {
      await assertOwner();
      const updated = await checkpointStore.markProgressIfVersion({
        ...key, watermarkTiebreaker: JSON.stringify({ fullUntil, from, to, pageToken, retry: [...retry] }), lastError,
      }, version, now().toISOString());
      if (!updated) throw new PlatformSyncCoordinatorError("SYNC_CHECKPOINT_CONFLICT", "SYNC_CHECKPOINT_CONFLICT");
      version++;
    };
    const checkAbort = () => {
      if (options.signal?.aborted) throw new Error("APPROVAL_ABORTED");
    };

    try {
      const client = deps.createClient(actionRunId);
      async function sync(instanceCode: string): Promise<StoredApproval | undefined> {
        checkAbort();
        if (attempted.has(instanceCode)) return retry.has(instanceCode) ? undefined : store.get(refFor(instanceCode));
        attempted.add(instanceCode);
        let snapshot: ApprovalSnapshot;
        try {
          snapshot = await read(client, instanceCode);
        } catch (error) {
          failure ??= approvalSyncErrorCode(error);
          retry.add(instanceCode);
          return;
        }
        const started = Date.parse(snapshot.startedAt);
        if (started < start || started >= end) {
          retry.delete(instanceCode);
          skippedInactive++;
          return;
        }
        await assertOwner();
        await store.upsert(snapshot);
        retry.delete(instanceCode);
        synced++;
        return snapshot;
      }

      // Failed details survive page advancement, so a single bad instance cannot starve newer ones.
      for (const code of retry) await sync(code);
      const tokens = new Set<string>();
      while (fullUntil && Date.parse(from) < end) {
        checkAbort();
        to ??= new Date(Math.min(Date.parse(from) + windowMs, end)).toISOString();
        if (Date.parse(to) > end || to <= from) throw new Error("APPROVAL_INVALID_RANGE");
        if (pageToken) tokens.add(pageToken);
        const page = await client.list(scope, { from, to, pageToken });
        const next = page.nextPageToken;
        if (next !== undefined && (!next || tokens.has(next) || !page.instanceCodes.length)) {
          throw new Error("APPROVAL_INVALID_CURSOR");
        }
        listed += page.instanceCodes.length;
        for (const code of page.instanceCodes) await sync(code);
        pageToken = next;
        if (!pageToken) {
          tokens.clear();
          from = to;
          to = undefined;
        }
        await save();
      }

      // An interrupted full import can span days. Reconcile changes to earlier
      // pages since its original cutoff before claiming the new coverage.
      if (!fullUntil || Date.parse(fullUntil) < end) {
        const since = fullUntil ? Math.max(start, Date.parse(fullUntil) - overlapMs) : Date.parse(from);
        listed = await reconcile(client, since, end, sync, checkAbort);
      }
      if (failure) throw new Error(failure);
      await assertOwner();
      if (!await checkpointStore.markSuccessIfVersion({
        ...key, watermarkUpdatedAt: new Date(end).toISOString(), watermarkTiebreaker: "",
      }, version, now().toISOString())) {
        throw new PlatformSyncCoordinatorError("SYNC_CHECKPOINT_CONFLICT", "SYNC_CHECKPOINT_CONFLICT");
      }
      return { listed, synced, skippedInactive };
    } catch (error) {
      if (error instanceof PlatformSyncCoordinatorError) throw error;
      const code = approvalSyncErrorCode(error);
      if (code === "APPROVAL_INVALID_CURSOR") pageToken = undefined;
      await save(code);
      throw new Error(code);
    }
  }

  // This is a separate, targeted path. An event never advances the manual scan cursor.
  async function processDue(signal: AbortSignal, actionRunId: string) {
    return deps.coordinator.runExclusive({
      ...key, actionRunId, trigger: "event", mode: "incremental", cleanAfterSync: true,
      execute: async ({ isOwner }) => {
        try {
          // Read after acquiring the same scope lease used by manual sync.
          const batch = await deps.events.due(scope, now().toISOString(), 100);
          const groups = new Map<string, typeof batch>();
          for (const event of batch) {
            const group = groups.get(event.instanceCode) ?? [];
            group.push(event);
            groups.set(event.instanceCode, group);
          }
          const client = deps.createClient(actionRunId);
          let synced = 0;
          let skippedInactive = 0;
          let failure: string | undefined;
          const assertOwner = async () => {
            if (signal.aborted) throw new Error("APPROVAL_ABORTED");
            if (!await isOwner()) throw new PlatformSyncCoordinatorError("SYNC_LEASE_LOST", "SYNC_LEASE_LOST");
          };
          for (const [code, events] of groups) {
            await assertOwner();
            const ids = events.map(e => e.eventId);
            try {
              const snapshot = await read(client, code);
              const previous = snapshot.status === "PENDING" ? await store.get(snapshot.ref) : undefined;
              await assertOwner();
              if (Date.parse(snapshot.startedAt) < start) {
                skippedInactive++;
              } else {
                if (detailBehindEvent(snapshot, events, previous)) throw new Error("APPROVAL_UNAVAILABLE");
                await store.upsert(snapshot);
                synced++;
              }
              // If interrupted after upsert, replaying the same snapshot is idempotent.
              await assertOwner();
              await deps.events.complete(scope, ids, now().toISOString());
            } catch (error) {
              if (error instanceof PlatformSyncCoordinatorError) throw error;
              await assertOwner();
              const attempts = Math.max(...events.map(e => e.retryCount));
              const backoffMs = Math.min(900_000, 5_000 * 2 ** Math.min(attempts, 8));
              const retryAt = new Date(now().getTime() + backoffMs).toISOString();
              const reason = approvalSyncErrorCode(error);
              await deps.events.retry(scope, ids, retryAt, reason);
              failure ??= reason;
            }
          }
          if (failure) throw new Error(failure);
          return { listed: batch.length, synced, skippedInactive };
        } catch (error) {
          if (error instanceof PlatformSyncCoordinatorError) throw error;
          throw new Error(approvalSyncErrorCode(error));
        }
      },
    });
  }

  return { runOnce, refresh, processDue };
}

// A push can precede visibility in the detail API. A newer flow can also
// supersede a delayed notification. Never project the event as business data.
function detailBehindEvent(snapshot: ApprovalSnapshot, events: ApprovalEvent[], previous?: StoredApproval) {
  // A delayed notification can coincide with a lagging detail replica. Only a
  // later workflow action can reopen a completed instance, never a new comment.
  if (snapshot.status === "PENDING" && previous && previous.status !== "PENDING") {
    const closedAt = previous.endedAt ?? previous.syncedAt;
    const reopened = events.some(e => e.eventType === "approval_instance" && e.status === "OVERTIME_RECOVER" && e.eventTime > closedAt)
      || snapshot.tasks.some(t => t.startedAt && t.startedAt > closedAt)
      || snapshot.timeline.some(t => t.action === "OVERTIME_RECOVER" && t.time && t.time > closedAt);
    if (!reopened) return true;
  }
  const transitions = snapshot.timeline.filter(t =>
    t.action && ["CANCEL", "REJECT", "DELETE", "REVERTED", "OVERTIME_CLOSE", "OVERTIME_RECOVER"].includes(t.action));
  return events.some(event => {
    if (event.eventType === "approval_task") {
      const task = snapshot.tasks.find(t => t.taskId === event.taskId);
      // Another task or a CC cannot explain why this task still looks open.
      if (task) return task.status === "PENDING" && !["PENDING", "OVERTIME_RECOVER"].includes(event.status);
      if (snapshot.status !== "PENDING") return false;
      return !snapshot.tasks.some(t => t.startedAt && t.startedAt > event.eventTime);
    }
    if (event.status === "PENDING" || event.status === snapshot.status) return false;
    if (event.status === "OVERTIME_RECOVER" && snapshot.status === "PENDING") return false;
    if (snapshot.endedAt && snapshot.endedAt > event.eventTime) return false;
    return !transitions.some(t => t.time && t.time > event.eventTime);
  });
}
