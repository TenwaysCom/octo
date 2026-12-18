import type { Kysely } from "kysely";
import { createLarkApprovalClient } from "../../adapters/lark/approval-client.js";
import { createApprovalEventListener } from "../../adapters/lark/approval-events.js";
import { PostgresLarkApprovalEventStore } from "../../adapters/postgres/lark-approval-event-store.js";
import { PostgresLarkApprovalStore } from "../../adapters/postgres/lark-approval-store.js";
import { PostgresPlatformSyncCheckpointStore } from "../../adapters/postgres/platform-sync-checkpoint-store.js";
import { PostgresPlatformSyncLeaseStore } from "../../adapters/postgres/platform-sync-lease-store.js";
import { PostgresPlatformSyncRunStore } from "../../adapters/postgres/platform-sync-run-store.js";
import type { DatabaseSchema } from "../../adapters/postgres/schema.js";
import { resolveLarkApprovalTask, type PlatformSyncConfig } from "../../config/platform-sync-config.js";
import { createApprovalEventHealth } from "./approval-event-health.js";
import { createApprovalEventWorker } from "./approval-event-worker.js";
import { createLarkApprovalSyncService } from "./lark-approval-sync.service.js";
import { PlatformSyncCoordinator } from "./platform-sync-coordinator.js";

export function createLarkApprovalSyncRuntime({ db, config }: { db: Kysely<DatabaseSchema>; config: PlatformSyncConfig }) {
  const task = resolveLarkApprovalTask(config.scheduler);
  if (!task) throw new Error("APPROVAL_SOURCE_REQUIRED");
  const checkpointStore = new PostgresPlatformSyncCheckpointStore(db);
  const events = new PostgresLarkApprovalEventStore(db);
  const service = createLarkApprovalSyncService({
    events,
    task,
    checkpointStore,
    store: new PostgresLarkApprovalStore(db),
    createClient: (actionRunId) => createLarkApprovalClient({ actionRunId }),
    coordinator: new PlatformSyncCoordinator({
      checkpointStore,
      runStore: new PostgresPlatformSyncRunStore(db),
      leaseStore: new PostgresPlatformSyncLeaseStore(db),
      leaseDurationMs: config.scheduler.leaseSeconds * 1000,
    }),
  });
  return {
    runOnce: service.runOnce,
    refresh: service.refresh,
    startEvents(signal: AbortSignal) {
      if (!task.enabled) return Promise.resolve();
      const scope = { tenantKey: task.tenantKey, approvalCode: task.approvalCode };
      return createApprovalEventWorker({
        scope, events, listen: createApprovalEventListener(scope),
        processDue: service.processDue, health: createApprovalEventHealth(db, scope),
      }).run(signal);
    },
  };
}
