import type { ApprovalFlow } from "../../domain/lark-approval.js";
import { approvalFlowChanges } from "./approval-flow-changes.js";

const earlier = "2026-01-01T12:00:00.000Z";
const from = "2026-01-02T02:00:00.000Z";
const inside = "2026-01-02T03:30:00.000Z";
const to = "2026-01-02T05:00:00.000Z";
const checkpoint = { platform: "lark" as const, scopeKey: "scope", watermarkUpdatedAt: to, lastSuccessAt: "2026-01-02T05:01:00.000Z" };
const task = { enabled: false, startAt: "2026-01-01T00:00:00.000Z", intervalMinutes: 10 };
const query = { checkpoint, task, hours: 3, now: Date.parse(checkpoint.lastSuccessAt), flows: [] };
const flow = (instanceCode: string): ApprovalFlow => ({
  ref: { kind: "lark-approval", tenantKey: "tenant", approvalCode: "definition", instanceCode },
  serialNumber: null, status: "PENDING", startedAt: earlier, endedAt: null, tasks: [], timeline: [],
});
const node = { taskId: "id", node: "review", handler: "private", status: "APPROVED", startedAt: earlier, endedAt: inside };
const event = { id: "e", action: "TRANSFER", handler: "private", taskId: "id", time: inside, opinion: "private" };

describe("approval flow changes", () => {
  it("includes old nodes completed in the window, deduplicates events and excludes the upper bound", () => {
    const flows = [
      { ...flow("started"), startedAt: from },
      { ...flow("ended"), endedAt: to, status: "APPROVED" },
      { ...flow("node"), tasks: [node, { ...node, taskId: "next", startedAt: to, endedAt: null }] },
      { ...flow("transfer"), timeline: [event, { ...event, time: from }] },
    ];
    expect(approvalFlowChanges({ ...query, flows })).toEqual({
      mode: "changes", from, to, watermarkUpdatedAt: to, stale: false, partial: false, total: 3,
      items: [
        { instanceCode: "node", serialNumber: null, status: "PENDING", changedAt: inside },
        { instanceCode: "transfer", serialNumber: null, status: "PENDING", changedAt: inside },
        { instanceCode: "started", serialNumber: null, status: "PENDING", changedAt: from },
      ],
    });
  });

  it("uses business event times for historical windows and ignores comments, CC and sync timestamps", () => {
    const flows = [
      { ...flow("comment"), updatedAt: inside, syncedAt: inside, comments: [{ time: inside }],
        timeline: [{ ...event, action: "CC" }, { ...event, action: "COMMENT" }] },
      { ...flow("closed"), status: "CANCELED", endedAt: inside },
      { ...flow("new-node"), tasks: [{ ...node, startedAt: from, endedAt: null }] },
      { ...flow("out-of-scope"), startedAt: "2025-12-01T00:00:00Z", endedAt: inside },
    ];
    const result = approvalFlowChanges({ ...query, flows, to: "2026-01-02T13:00:00+08:00",
      now: Date.parse(to) + 3_600_000, checkpoint: { ...checkpoint, watermarkUpdatedAt: "2026-01-02T06:00:00Z" } });
    expect(result.items.map(row => row.instanceCode)).toEqual(["closed", "new-node"]);
    expect(result).toMatchObject({ from, to, partial: false, stale: false });
  });

  it("rejects missing coverage or invalid ranges and flags failed, stale or uncovered snapshots", () => {
    expect(() => approvalFlowChanges({ ...query, checkpoint: undefined })).toThrow("APPROVAL_SYNC_REQUIRED");
    expect(() => approvalFlowChanges({ ...query, checkpoint: { ...checkpoint, lastSuccessAt: undefined } }))
      .toThrow("APPROVAL_SYNC_REQUIRED");
    expect(() => approvalFlowChanges({ ...query, to: "2026-01-03T00:00:00Z" })).toThrow("APPROVAL_INVALID_RANGE");
    expect(approvalFlowChanges({ ...query, checkpoint: { ...checkpoint, lastError: "failed" } }).partial).toBe(true);
    expect(approvalFlowChanges({ ...query, to: checkpoint.lastSuccessAt }).partial).toBe(true);
    expect(approvalFlowChanges({ ...query, hours: 30 }).partial).toBe(true);
    expect(approvalFlowChanges({ ...query, now: Date.parse(to) + 20 * 60_000 }).stale).toBe(false);
    expect(approvalFlowChanges({ ...query, now: Date.parse(to) + 20 * 60_000 + 1 }).stale).toBe(true);
  });

  it("uses wall time for live events without advancing the last manual watermark", () => {
    const now = Date.parse("2026-01-02T12:00:00.000Z");
    const events = { connectedSince: earlier, heartbeatAt: new Date(now - 120_000).toISOString(), offline: false, pending: false };
    const changedAt = new Date(now - 60_000).toISOString();
    const live = { ...query, task: { ...task, enabled: true }, now, events,
      flows: [{ ...flow("new"), startedAt: changedAt }, { ...flow("old"), startedAt: inside }] };
    expect(approvalFlowChanges(live)).toMatchObject({
      from: "2026-01-02T09:00:00.000Z", to: new Date(now).toISOString(), watermarkUpdatedAt: to,
      stale: false, partial: false, total: 1, items: [{ instanceCode: "new", changedAt }],
    });
    expect(approvalFlowChanges({ ...live, events: { ...events, pending: true } })).toMatchObject({ partial: true, stale: false });
    expect(approvalFlowChanges({ ...live, checkpoint: undefined })).toMatchObject({ watermarkUpdatedAt: null, partial: true });
    expect(approvalFlowChanges({ ...live, now: now + 1 })).toMatchObject({ partial: true, stale: true });
    for (const interrupted of [undefined, { ...events, offline: true }, { ...events, connectedSince: checkpoint.lastSuccessAt }]) {
      expect(approvalFlowChanges({ ...live, events: interrupted })).toMatchObject({ partial: true, stale: true });
    }
    expect(approvalFlowChanges({ ...live, events: { ...events, offline: true }, to })).toMatchObject({
      from, to, watermarkUpdatedAt: to, stale: true, partial: false, total: 1, items: [{ instanceCode: "old" }],
    });
  });
});
