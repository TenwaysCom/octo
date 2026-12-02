import { requesterProfileMonth, shouldRefreshRequesterProfile, RequesterProfileWorker } from "./requester-profile-worker.js";

it("uses Shanghai month boundaries and the first day 01:00 regardless of host timezone", () => {
  expect(requesterProfileMonth(new Date("2026-11-30T16:30:00Z"))).toEqual({ key: "2026-12", dueAt: "2026-11-30T17:00:00.000Z", due: false });
  expect(requesterProfileMonth(new Date("2026-11-30T17:00:00Z")).due).toBe(true);
  expect(requesterProfileMonth(new Date("2027-01-31T17:00:00Z"))).toEqual({ key: "2027-02", dueAt: "2027-01-31T17:00:00.000Z", due: true });
});
it("catches up a missed monthly start and rate limits failed attempts", () => {
  const now = new Date("2026-12-15T02:00:00Z"), start = "2026-11-30T17:00:00Z";
  expect(shouldRefreshRequesterProfile(now, start)).toBe(true);
  expect(shouldRefreshRequesterProfile(now, start, { status: "failed", attemptedAt: "2026-12-15T01:30:00Z", errorCode: "PROVIDER_TIMEOUT" })).toBe(false);
  expect(shouldRefreshRequesterProfile(now, start, { status: "failed", attemptedAt: "2026-12-15T00:00:00Z", errorCode: "PROVIDER_TIMEOUT" })).toBe(true);
});
it("maintains stored sources without running generation when the task is disabled", async () => {
  let checks = 0, generations = 0;
  await new RequesterProfileWorker({ enabled: false, maintain: async () => { checks++; }, refresh: async () => { generations++; }, onError: () => undefined }).tick();
  expect(checks).toBe(1); expect(generations).toBe(0);
});
it("does not generate before the monthly start but continues source maintenance", async () => {
  let checks = 0, period: string | undefined;
  const deps = { enabled: true, maintain: async () => { checks++; }, refresh: async (value: string) => { period = value; }, onError: () => undefined, now: () => new Date("2026-11-30T16:59:00Z") };
  await new RequesterProfileWorker(deps).tick(); expect(period).toBeUndefined();
  deps.now = () => new Date("2026-11-30T17:00:00Z");
  await new RequesterProfileWorker(deps).tick(); expect(period).toBe("2026-11-30T17:00:00.000Z"); expect(checks).toBe(2);
});
