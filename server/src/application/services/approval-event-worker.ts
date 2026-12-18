import { randomUUID } from "node:crypto";
import type { PostgresLarkApprovalEventStore } from "../../adapters/postgres/lark-approval-event-store.js";
import type { ApprovalEvent, ApprovalScope } from "../../domain/lark-approval.js";
import { logger } from "../../logger.js";
import { approvalSyncErrorCode } from "./lark-approval-sync.service.js";

const log = logger.child({ module: "lark-approval-events", layer: "server" });

type Listener = (signal: AbortSignal, accept: (event: ApprovalEvent) => Promise<void>,
  connection: (connected: boolean) => void, onGap: () => void) => Promise<void>;

interface WorkerDeps {
  scope: ApprovalScope;
  events: Pick<PostgresLarkApprovalEventStore, "enqueue" | "nextAt">;
  health: {
    heartbeat(connectedSince: string, now: string): Promise<void>;
    offline(now: string): Promise<void>;
  };
  listen: Listener;
  processDue(signal: AbortSignal, actionRunId: string): Promise<{ listed: number; synced: number }>;
}

function wait(signal: AbortSignal, ms?: number) {
  return new Promise<void>(resolve => {
    if (signal.aborted) return resolve();
    const timer = ms === undefined ? undefined : setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
    function done() {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
  });
}

export function createApprovalEventWorker(deps: WorkerDeps) {
  async function run(signal: AbortSignal) {
    if (signal.aborted) return;
    let wake = new AbortController();
    let connectedSince: string | undefined;
    let healthWrite = Promise.resolve();

    // Serialize state transitions so a late heartbeat cannot undo a disconnect.
    function report() {
      const since = connectedSince;
      const at = new Date().toISOString();
      healthWrite = healthWrite.then(() => since ? deps.health.heartbeat(since, at) : deps.health.offline(at))
        .catch(() => log.warn({ stage: "approval.health", errorCode: "APPROVAL_HEALTH_FAILED" }, "APPROVAL_HEALTH_FAILED"));
    }
    function connection(connected: boolean) {
      if (connected === !!connectedSince) return;
      connectedSince = connected ? new Date().toISOString() : undefined;
      report();
      if (connected) wake.abort();
      else if (!signal.aborted) {
        log.warn({ stage: "approval.connection", errorCode: "APPROVAL_DISCONNECTED" }, "APPROVAL_DISCONNECTED");
      }
    }

    // Redelivery is finite. A failed receive needs reconciliation even if the queue drains.
    function recordGap(errorCode: string) {
      if (connectedSince) {
        connectedSince = new Date().toISOString();
        report();
      }
      log.warn({ stage: "approval.receive", errorCode }, errorCode);
    }

    async function accept(event: ApprovalEvent) {
      if (signal.aborted) throw new Error("APPROVAL_ABORTED");
      const now = new Date().toISOString();
      // Resolve to the SDK only after the insert commits. No platform reads on the ACK path.
      try {
        await deps.events.enqueue(deps.scope, event, now, now);
      } catch {
        recordGap("APPROVAL_EVENT_SAVE_FAILED");
        throw new Error("APPROVAL_EVENT_SAVE_FAILED");
      }
      wake.abort();
    }

    async function receive() {
      while (!signal.aborted) {
        try {
          await deps.listen(signal, accept, connection, () => recordGap("APPROVAL_INVALID_DATA"));
        } catch {
          if (!signal.aborted) log.warn({ stage: "approval.listen", errorCode: "APPROVAL_SOCKET_FAILED" }, "APPROVAL_SOCKET_FAILED");
        } finally {
          connection(false);
        }
        // Normal reconnects are owned by the SDK. Restart only after terminal failure.
        if (!signal.aborted) await wait(signal, 30_000);
      }
    }

    async function consume() {
      while (!signal.aborted) {
        // Arm before reading so a concurrent insert cannot be missed when going idle.
        wake = new AbortController();
        const actionRunId = randomUUID();
        try {
          const at = await deps.events.nextAt(deps.scope);
          if (signal.aborted) break;
          if (!at || Date.parse(at) > Date.now()) {
            await wait(AbortSignal.any([signal, wake.signal]), at ? Date.parse(at) - Date.now() : undefined);
            continue;
          }
          // Gather instance and task notifications for the same change into one read.
          await wait(signal, 300);
          if (signal.aborted) break;
          const { listed, synced } = await deps.processDue(signal, actionRunId);
          log.info({ actionRunId, stage: "approval.process", listed, synced }, "APPROVAL_EVENTS_PROCESSED");
        } catch (error) {
          if (signal.aborted) break;
          log.warn({ actionRunId, stage: "approval.process", errorCode: approvalSyncErrorCode(error) }, "APPROVAL_EVENTS_FAILED");
          // Persisted per-instance backoff governs failed reads. Also throttle DB/lease errors.
          await wait(AbortSignal.any([signal, wake.signal]), 1_000);
        }
      }
    }

    const heartbeat = setInterval(() => {
      if (connectedSince) report();
      // Recover durable work left by a stopped receiver. Only the local due index is checked.
      wake.abort();
    }, 60_000);
    try {
      await Promise.all([receive(), consume()]);
    } finally {
      clearInterval(heartbeat);
      await healthWrite;
    }
  }
  return { run };
}
