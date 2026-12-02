import type { RequesterProfileLastUpdate } from "../../domain/requester-profile.js";

/** Calendar calculations are independent of the host timezone. Missed starts catch up. */
export function requesterProfileMonth(now: Date): { key: string; dueAt: string; due: boolean } {
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit" }).formatToParts(now);
  const year = parts.find(part => part.type === "year")?.value;
  const month = parts.find(part => part.type === "month")?.value;
  if (!year || !month) throw new Error("PROFILE_CALENDAR_INVALID");
  const dueAt = new Date(`${year}-${month}-01T01:00:00+08:00`).toISOString();
  return { key: `${year}-${month}`, dueAt, due: now.getTime() >= Date.parse(dueAt) };
}
export function shouldRefreshRequesterProfile(now: Date, periodStart: string, last?: RequesterProfileLastUpdate): boolean {
  if (!last || Date.parse(last.attemptedAt) < Date.parse(periodStart)) return true;
  return last.status === "succeeded" || now.getTime() - Date.parse(last.attemptedAt) >= 60 * 60 * 1000;
}
export interface RequesterProfileWorkerDeps {
  enabled: boolean;
  maintain(): Promise<void>;
  refresh(periodStart: string): Promise<void>;
  now?: () => Date;
  onError(error: unknown): void;
  pollIntervalMs?: number;
}
export class RequesterProfileWorker {
  constructor(private readonly deps: RequesterProfileWorkerDeps) {}
  async tick(): Promise<void> {
    await this.deps.maintain();
    const period = requesterProfileMonth((this.deps.now ?? (() => new Date()))());
    if (this.deps.enabled && period.due) await this.deps.refresh(period.dueAt);
  }
  async run(signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      try { await this.tick(); } catch (error) { this.deps.onError(error); }
      if (signal.aborted) break;
      await new Promise<void>(resolve => {
        const done = () => { clearTimeout(timer); signal.removeEventListener("abort", done); resolve(); };
        const timer = setTimeout(done, this.deps.pollIntervalMs ?? 60_000);
        signal.addEventListener("abort", done, { once: true });
      });
    }
  }
}
