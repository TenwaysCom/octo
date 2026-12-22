import { parsePlatformSyncConfig, resolveLarkApprovalTask } from "../config/platform-sync-config.js";
import { approvalFlowChanges } from "../application/services/approval-flow-changes.js";
import { approvalOptions } from "./lark-approvals.js";

describe("approval command and source validation", () => {
  it("uses manual coverage when the scheduler is off even if the task is enabled", () => {
    const to = "2026-01-02T04:00:00.000Z";
    const { scheduler } = parsePlatformSyncConfig({ scheduler: { enabled: false, tasks: { larkApprovals: {
      tenantKey: "tenant", approvalCode: "definition", startAt: "2026-01-01T00:00:00Z",
      enabled: true, readers: [{ masterUserId: "reader", sources: ["lark-approval"] }],
    } } } });
    const task = resolveLarkApprovalTask(scheduler)!;
    expect(task.readers).toHaveLength(1);
    expect(approvalFlowChanges({ task, hours: 3, flows: [], now: Date.parse(to) + 60_000,
      checkpoint: { platform: "lark", scopeKey: "scope", watermarkUpdatedAt: to, lastSuccessAt: to },
    })).toMatchObject({ to, stale: false, partial: false });
    expect(resolveLarkApprovalTask({ ...scheduler, enabled: true })?.enabled).toBe(true);
  });

  it("defaults to preview, requires explicit operations and rejects incompatible combinations", () => {
    expect(approvalOptions([])).toEqual({ mode: "preview" });
    expect(approvalOptions(["--mode", "preview", "--read-meegle"])).toEqual({ mode: "preview", "read-meegle": true });
    expect(() => approvalOptions(["--mode", "apply"])).toThrow();
    expect(approvalOptions(["--mode", "full", "--to", "2026-01-01T00:00:00Z"]).mode).toBe("full");
    for (const args of [["--to", "2026-01-01T00:00:00Z"], ["--mode", "sync", "--read-meegle"],
      ["--mode", "sync", "--to", "2026-01-01"], ["--mode", "reset"], ["--apply"]]) {
      expect(() => approvalOptions(args)).toThrow();
    }
  });

  it("keeps single-instance refresh and read-only change queries separate from history and sync", () => {
    const to = "2026-01-01T13:00:00+08:00";
    expect(approvalOptions(["--mode", "refresh", "--instance-code", "request-1"]))
      .toEqual({ mode: "refresh", "instance-code": "request-1" });
    expect(approvalOptions(["--mode", "changes"])).toEqual({ mode: "changes", hours: 3 });
    expect(approvalOptions(["--mode", "changes", "--hours", "6", "--to", to]))
      .toEqual({ mode: "changes", hours: 6, to });
    for (const args of [
      ["--mode", "refresh"], ["--mode", "refresh", "--instance-code", "../other"],
      ["--mode", "refresh", "--instance-code", "one", "--to", to],
      ["--mode", "changes", "--instance-code", "one"], ["--mode", "changes", "--read-meegle"],
      ["--mode", "changes", "--hours", "0"], ["--mode", "changes", "--hours", "1.5"],
      ["--mode", "changes", "--to", "2026-01-01"], ["--mode", "full", "--hours", "3"],
      ["--instance-code", "one"],
    ]) {
      expect(() => approvalOptions(args)).toThrow();
    }
  });

  it("does not silently grant a second source or accept unconfigured Ticket and Meegle targets", () => {
    const reader = { masterUserId: "reader", sources: ["lark-approval"] };
    const parse = (extra: object) => parsePlatformSyncConfig({
      larkBase: [{ baseId: "base", tableId: "table" }], meegle: [{ projectKey: "p", workItemTypeKeys: ["story"] }],
      scheduler: { tasks: { larkApprovals: { tenantKey: "tenant", approvalCode: "definition", startAt: "2026-01-01T00:00:00Z", ...extra } } },
    });
    expect(parse({ readers: [reader] }).scheduler.tasks.larkApprovals?.readers[0]).toMatchObject({
      ...reader, fields: [], attachments: [], aiAllowedFields: [],
    });
    expect(() => parse({ readers: [reader, reader] })).toThrow();
    expect(() => parse({ tickets: { baseId: "base", tableId: "other" } })).toThrow();
    expect(() => parse({ meegle: [{ projectKey: "p", workItemTypeKeys: ["task"] }] })).toThrow();
  });
});
