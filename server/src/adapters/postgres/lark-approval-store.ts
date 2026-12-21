import type { Kysely } from "kysely";
import type { ApprovalFlow, ApprovalRef, ApprovalScope, ApprovalSnapshot, ApprovalSummary } from "../../domain/lark-approval.js";
import type { DatabaseSchema } from "./schema.js";

export type StoredApproval = Omit<ApprovalSnapshot, "raw">;
type ReadScope = ApprovalScope & { startAt?: string };

export class PostgresLarkApprovalStore {
  constructor(private readonly db: Kysely<DatabaseSchema>) {}

  async upsert(snapshot: ApprovalSnapshot): Promise<void> {
    const { raw, form, tasks, timeline, comments, attachments, ...summary } = snapshot;
    const { tenantKey, approvalCode, instanceCode } = summary.ref;
    const fields = {
      status: summary.status, started_at: summary.startedAt, synced_at: summary.syncedAt,
      summary_json: JSON.stringify(summary), form_json: JSON.stringify(form),
      detail_json: JSON.stringify({ tasks, timeline, comments, attachments }),
      raw_json: JSON.stringify(raw),
    };
    await this.db.insertInto("lark_approval_syncs").values({
      tenant_key: tenantKey, approval_code: approvalCode, instance_code: instanceCode, ...fields,
    }).onConflict(conflict => conflict.columns(["tenant_key", "approval_code", "instance_code"])
      .doUpdateSet(fields).where("lark_approval_syncs.synced_at", "<=", summary.syncedAt)).execute();
  }

  private scoped(scope: ReadScope) {
    const query = this.db.selectFrom("lark_approval_syncs")
      .where("tenant_key", "=", scope.tenantKey).where("approval_code", "=", scope.approvalCode);
    // The configured lower bound can move after older snapshots have already been stored.
    return scope.startAt ? query.where("started_at", ">=", new Date(scope.startAt).toISOString()) : query;
  }

  async listFlows(scope: ReadScope, pendingOnly = false): Promise<ApprovalFlow[]> {
    const rows = await this.scoped(scope).select(["summary_json", "detail_json"])
      .$if(pendingOnly, q => q.where("status", "=", "PENDING")).execute();
    return rows.map(row => {
      const { ref, serialNumber, status, startedAt, endedAt }: ApprovalSummary = JSON.parse(row.summary_json);
      const { tasks, timeline }: ApprovalFlow = JSON.parse(row.detail_json);
      return { ref, serialNumber, status, startedAt, endedAt, tasks, timeline };
    });
  }

  async list(scope: ReadScope, includeForm = false): Promise<(ApprovalSummary & { form?: StoredApproval["form"] })[]> {
    const rows = await this.scoped(scope).select("summary_json").$if(includeForm, q => q.select("form_json"))
      .orderBy("started_at", "desc").orderBy("instance_code").execute();
    return rows.map(row => ({
      ...JSON.parse(row.summary_json),
      ...(row.form_json ? { form: JSON.parse(row.form_json) } : {}),
    }));
  }

  async get(ref: ApprovalRef, startAt?: string): Promise<StoredApproval | undefined> {
    const row = await this.scoped({ ...ref, startAt }).select(["summary_json", "detail_json", "form_json"])
      .where("instance_code", "=", ref.instanceCode).executeTakeFirst();
    if (!row) return undefined;
    return { ...JSON.parse(row.summary_json), ...JSON.parse(row.detail_json), form: JSON.parse(row.form_json) };
  }
}
