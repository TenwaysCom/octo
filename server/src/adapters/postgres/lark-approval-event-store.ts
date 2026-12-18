import type { Kysely } from "kysely";
import type { ApprovalEvent, ApprovalScope } from "../../domain/lark-approval.js";
import type { DatabaseSchema } from "./schema.js";

const retryCodes = new Set([
  "APPROVAL_UNAVAILABLE", "APPROVAL_FORBIDDEN", "APPROVAL_NOT_FOUND", "APPROVAL_INVALID_DATA",
  "SYNC_ALREADY_RUNNING", "SYNC_LEASE_LOST",
]);

export class PostgresLarkApprovalEventStore {
  constructor(private readonly db: Kysely<DatabaseSchema>) {}

  async enqueue(scope: ApprovalScope, event: ApprovalEvent, receivedAt: string, availableAt: string): Promise<void> {
    await this.db.insertInto("lark_approval_events").values({
      tenant_key: scope.tenantKey, approval_code: scope.approvalCode, event_id: event.eventId,
      instance_code: event.instanceCode, event_type: event.eventType, event_time: event.eventTime,
      status: event.status, task_id: event.taskId, received_at: receivedAt, available_at: availableAt,
    }).onConflict(c => c.columns(["tenant_key", "approval_code", "event_id"]).doNothing()).execute();
  }

  private pending(scope: ApprovalScope) {
    return this.db.selectFrom("lark_approval_events")
      .where("tenant_key", "=", scope.tenantKey).where("approval_code", "=", scope.approvalCode)
      .where("processed_at", "is", null).orderBy("available_at").orderBy("event_id");
  }

  async nextAt(scope: ApprovalScope): Promise<string | undefined> {
    const first = await this.pending(scope).select("available_at").limit(1).executeTakeFirst();
    return first?.available_at;
  }

  async due(scope: ApprovalScope, now: string, limit: number): Promise<Array<ApprovalEvent & { retryCount: number }>> {
    return this.pending(scope).select([
      "event_id as eventId", "instance_code as instanceCode", "event_type as eventType", "event_time as eventTime",
      "status", "task_id as taskId", "retry_count as retryCount",
    ]).where("available_at", "<=", now).limit(limit).execute();
  }

  // Events for the same instance may arrive during a read. Only acknowledge the captured IDs.
  private batch(scope: ApprovalScope, eventIds: string[]) {
    return this.db.updateTable("lark_approval_events")
      .where("tenant_key", "=", scope.tenantKey).where("approval_code", "=", scope.approvalCode)
      .where("processed_at", "is", null).where("event_id", "in", eventIds);
  }

  async complete(scope: ApprovalScope, eventIds: string[], now: string): Promise<void> {
    if (!eventIds.length) return;
    await this.batch(scope, eventIds).set({ processed_at: now, last_error_code: null }).execute();
  }

  async retry(scope: ApprovalScope, eventIds: string[], nextAt: string, errorCode: string): Promise<void> {
    if (!eventIds.length) return;
    await this.batch(scope, eventIds).where("available_at", "<", nextAt).set(eb => ({
      available_at: nextAt, retry_count: eb("retry_count", "+", 1),
      last_error_code: retryCodes.has(errorCode) ? errorCode : "APPROVAL_SYNC_FAILED",
    })).execute();
  }
}
