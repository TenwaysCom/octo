import type { ApprovalEvent } from "../../domain/lark-approval.js";
import { PostgresLarkApprovalEventStore } from "./lark-approval-event-store.js";
import { createTestPostgresDatabase } from "./test-db.js";

const scope = { tenantKey: "tenant", approvalCode: "definition" };
const received = "2026-01-01T00:00:00.000Z";
const ready = "2026-01-01T00:00:01.000Z";
const later = "2026-01-01T00:01:00.000Z";
const event: ApprovalEvent = {
  eventId: "one", instanceCode: "instance", eventType: "approval_instance", eventTime: received,
  status: "PENDING", taskId: null,
};

describe("approval event persistence", () => {
  let fixture: Awaited<ReturnType<typeof createTestPostgresDatabase>>;
  let store: PostgresLarkApprovalEventStore;
  beforeEach(async () => {
    fixture = await createTestPostgresDatabase();
    store = new PostgresLarkApprovalEventStore(fixture.db);
  });
  afterEach(async () => {
    await fixture.db.destroy();
    await fixture.pool.end();
  });

  it("deduplicates within the approval definition, including after completion, and isolates writes", async () => {
    const otherTenant = { ...scope, tenantKey: "second" };
    const otherDefinition = { ...scope, approvalCode: "second" };
    for (const source of [scope, otherTenant, otherDefinition]) await store.enqueue(source, event, received, ready);
    await store.enqueue(scope, { ...event, status: "APPROVED" }, ready, later);
    expect(await store.due(scope, ready, 10)).toEqual([{ ...event, retryCount: 0 }]);
    await store.complete(scope, [event.eventId], ready);
    await store.enqueue(scope, event, later, later);
    await store.retry(scope, [event.eventId], later, "APPROVAL_UNAVAILABLE");
    await store.complete(scope, [event.eventId], later);
    expect(await store.nextAt(scope)).toBeUndefined();
    expect(await store.due(scope, later, 10)).toEqual([]);
    for (const source of [otherTenant, otherDefinition]) {
      expect(await store.due(source, ready, 10)).toEqual([{ ...event, retryCount: 0 }]);
    }
    const rows = await fixture.db.selectFrom("lark_approval_events").selectAll().execute();
    expect(rows).toHaveLength(3);
    expect(rows).toContainEqual(expect.objectContaining({ processed_at: ready, received_at: received, retry_count: 0 }));
  });

  it("orders due rows, limits batches and leaves a newly received task on the same instance pending", async () => {
    for (const [eventId, available] of [["c", ready], ["b", ready], ["a", later], ["d", received]]) {
      await store.enqueue(scope, { ...event, eventId }, received, available);
    }
    const batch = await store.due(scope, ready, 2);
    expect(batch.map(row => row.eventId)).toEqual(["d", "b"]);
    const task = { ...event, eventType: "approval_task" as const, eventId: "new", taskId: "9007199254740993123" };
    await store.enqueue(scope, task, ready, ready);
    await store.complete(scope, batch.map(row => row.eventId), ready);
    await store.complete(scope, [], ready);
    await store.retry(scope, [], later, "APPROVAL_UNAVAILABLE");
    expect(await store.nextAt(scope)).toBe(ready);
    expect(await store.due(scope, ready, 5)).toEqual([
      { ...event, eventId: "c", retryCount: 0 }, { ...task, retryCount: 0 },
    ]);
  });

  it("recovers deferred events after restart without storing external error strings or resetting retries", async () => {
    await store.enqueue(scope, event, received, received);
    await store.retry(scope, [event.eventId], ready, "sensitive payload");
    const row = () => fixture.db.selectFrom("lark_approval_events").selectAll().executeTakeFirstOrThrow();
    expect((await row()).last_error_code).toBe("APPROVAL_SYNC_FAILED");
    await store.retry(scope, [event.eventId], later, "APPROVAL_UNAVAILABLE");
    await store.retry(scope, [event.eventId], later, "APPROVAL_UNAVAILABLE");
    const restarted = new PostgresLarkApprovalEventStore(fixture.db);
    await restarted.enqueue(scope, event, ready, ready);
    expect(await restarted.nextAt(scope)).toBe(later);
    expect(await restarted.due(scope, ready, 10)).toEqual([]);
    expect(await restarted.due(scope, later, 10)).toEqual([{ ...event, retryCount: 2 }]);
    expect((await row()).last_error_code).toBe("APPROVAL_UNAVAILABLE");
    await restarted.complete(scope, [event.eventId], later);
    expect(await row()).toMatchObject({ processed_at: later, retry_count: 2, last_error_code: null });
  });
});
