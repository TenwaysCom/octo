import type { Kysely } from "kysely";
import { PostgresLarkApprovalEventStore } from "../../adapters/postgres/lark-approval-event-store.js";
import { PostgresPlatformSyncCheckpointStore, type PlatformSyncCheckpoint } from "../../adapters/postgres/platform-sync-checkpoint-store.js";
import type { DatabaseSchema } from "../../adapters/postgres/schema.js";
import type { LarkApprovalTask } from "../../config/platform-sync-config.js";
import type { ApprovalScope } from "../../domain/lark-approval.js";
import { approvalScopeKey, isApprovalCheckpointPartial } from "./lark-approval-sync.service.js";

export interface ApprovalEventHealth {
  connectedSince?: string;
  heartbeatAt?: string;
  offline: boolean;
  pending: boolean;
}

export function createApprovalEventHealth(db: Kysely<DatabaseSchema>, scope: ApprovalScope) {
  const checkpoints = new PostgresPlatformSyncCheckpointStore(db);
  const events = new PostgresLarkApprovalEventStore(db);
  // A heartbeat never advances the manual scan or clears its interrupted page.
  const key = { platform: "lark" as const, scopeKey: approvalScopeKey(scope) + ":events" };
  return {
    async heartbeat(connectedSince: string, now: string) {
      const status = { ...key, watermarkUpdatedAt: connectedSince, lastSuccessAt: now };
      if (!await checkpoints.createIfMissing(status, now)) await checkpoints.markSuccess(status, now);
    },
    async offline(now: string) {
      await checkpoints.markFailure(key.platform, key.scopeKey, "APPROVAL_EVENTS_OFFLINE", now);
    },
    async read(): Promise<ApprovalEventHealth> {
      const [connection, next] = await Promise.all([checkpoints.get(key.platform, key.scopeKey), events.nextAt(scope)]);
      return {
        connectedSince: connection?.watermarkUpdatedAt, heartbeatAt: connection?.lastSuccessAt,
        offline: !connection || !!connection.lastError, pending: next !== undefined,
      };
    },
  };
}

export function approvalSourceHealth(
  task: Pick<LarkApprovalTask, "enabled" | "intervalMinutes">,
  checkpoint: PlatformSyncCheckpoint | undefined, events: ApprovalEventHealth | undefined, now = Date.now(),
) {
  const covered = Date.parse(checkpoint?.watermarkUpdatedAt ?? "");
  const partial = isApprovalCheckpointPartial(checkpoint) || !Number.isFinite(covered);
  if (!task.enabled) return { partial, stale: now - covered > task.intervalMinutes * 2 * 60_000 };

  // After a disconnect, a new connection alone cannot prove coverage across the gap.
  const since = Date.parse(events?.connectedSince ?? "");
  const heartbeat = Date.parse(events?.heartbeatAt ?? "");
  const continuous = since <= covered && since <= heartbeat && heartbeat >= now - 120_000;
  return { partial: partial || !events || events.pending, stale: !continuous || !!events?.offline };
}
