import type { PlatformSyncCheckpoint } from "../../adapters/postgres/platform-sync-checkpoint-store.js";
import type { LarkApprovalTask } from "../../config/platform-sync-config.js";
import type { ApprovalFlow } from "../../domain/lark-approval.js";
import { approvalSourceHealth, type ApprovalEventHealth } from "./approval-event-health.js";

const flowActions = new Set([
  "START", "PASS", "TRANSFER", "ROLLBACK_SELECTED", "REMOVE_REPEAT", "CANCEL", "REJECT", "DELETE",
  "ADD_APPROVER_BEFORE", "ADD_APPROVER_AFTER", "ADD_APPROVER",
]);

export function approvalFlowChanges({ task, checkpoint, events, flows, hours, to, now = Date.now() }: {
  task: Pick<LarkApprovalTask, "enabled" | "startAt" | "intervalMinutes">;
  checkpoint: PlatformSyncCheckpoint | undefined;
  events?: ApprovalEventHealth;
  flows: ApprovalFlow[];
  hours: number;
  to?: string;
  now?: number;
}) {
  const watermarkUpdatedAt = checkpoint?.lastSuccessAt ? checkpoint.watermarkUpdatedAt ?? null : null;
  if (!watermarkUpdatedAt && !task.enabled) throw new Error("APPROVAL_SYNC_REQUIRED");
  const covered = watermarkUpdatedAt ? Date.parse(watermarkUpdatedAt) : undefined;
  const start = Date.parse(task.startAt);
  const end = to ? Date.parse(to) : task.enabled ? now : covered!;
  const from = end - hours * 3_600_000;
  if ((covered !== undefined && !Number.isFinite(covered)) || !Number.isFinite(new Date(from).getTime()) || from >= end || end > now) {
    throw new Error("APPROVAL_INVALID_RANGE");
  }

  // Within one source there is one snapshot per instance. updatedAt can also reflect independent comments.
  const items = flows.flatMap(flow => {
    if (Date.parse(flow.startedAt) < start) return [];
    const times = [
      flow.startedAt, flow.endedAt,
      ...flow.tasks.flatMap(t => [t.startedAt, t.endedAt]),
      ...flow.timeline.filter(t => t.action && flowActions.has(t.action)).map(t => t.time),
    ];
    let latest: number | undefined;
    for (const time of times) {
      if (!time) continue;
      const at = Date.parse(time);
      if (at >= from && at < end && (latest === undefined || at > latest)) latest = at;
    }
    if (latest === undefined) return [];
    return [{ instanceCode: flow.ref.instanceCode, serialNumber: flow.serialNumber,
      status: flow.status, changedAt: new Date(latest).toISOString() }];
  }).sort((a, b) => b.changedAt.localeCompare(a.changedAt) || a.instanceCode.localeCompare(b.instanceCode));

  const health = approvalSourceHealth(task, checkpoint, events, now);
  const withinBatch = covered !== undefined && end <= covered;
  return {
    mode: "changes", from: new Date(from).toISOString(), to: new Date(end).toISOString(),
    watermarkUpdatedAt,
    partial: health.partial || from < start || (!withinBatch && (!task.enabled || health.stale)),
    stale: health.stale,
    total: items.length, items,
  };
}
