import { sql, type Kysely } from "kysely";
import type { ApprovalScope, TicketRef } from "../../domain/lark-approval.js";
import type { DatabaseSchema } from "./schema.js";

type TicketSource = Pick<TicketRef, "baseId" | "tableId">;
type HistorySource = ApprovalScope & TicketSource;

export class ApprovalLinksStore {
  constructor(private readonly db: Kysely<DatabaseSchema>) {}

  tickets(source: TicketSource, history: boolean) {
    return this.db.selectFrom("lark_base_ticket_syncs as s")
      .leftJoin("lark_base_ticket_octo as o", join => join.onRef("s.base_id", "=", "o.base_id")
        .onRef("s.table_id", "=", "o.table_id").onRef("s.record_id", "=", "o.record_id"))
      .where("s.base_id", "=", source.baseId).where("s.table_id", "=", source.tableId)
      .$if(!history, query => query.where("o.deleted_at", "is", null))
      .select(["s.record_id", "s.title", "s.ticket_status", "s.ticket_number", "s.source_updated_at", "s.stale",
        sql<unknown>`s.fields_json::jsonb -> 'lark审批单号'`.as("serial"),
        sql<unknown>`s.fields_json::jsonb -> 'meegle链接'`.as("forward"),
        sql<unknown>`s.fields_json::jsonb -> 'Meegle Link'`.as("forward_en"),
        sql<unknown>`s.fields_json::jsonb -> 'meegleLink'`.as("forward_legacy")])
      .$if(history, query => query.select(["s.fields_json", "s.shared_url", "o.shared_url as octo_url", "o.deleted_at"]))
      .orderBy("s.record_id").execute();
  }

  workItems(projectKey: string, workItemTypeKey: string, history: boolean) {
    return this.db.selectFrom("meegle_workitem_syncs")
      .where("project_key", "=", projectKey).where("work_item_type_key", "=", workItemTypeKey)
      .select(["work_item_id", "title", "status", "source_updated_at", "stale"])
      .$if(history, query => query.select("payload_json"))
      .orderBy("work_item_id").execute();
  }

  checkpoint(platform: "lark" | "meegle", scopeKey: string) {
    return this.db.selectFrom("platform_sync_checkpoints")
      .where("platform", "=", platform).where("scope_key", "=", scopeKey)
      .select(["last_success_at", "last_error"]).executeTakeFirst();
  }

  readHistory(source: HistorySource) {
    return this.db.selectFrom("lark_approval_history")
      .where("tenant_key", "=", source.tenantKey).where("approval_code", "=", source.approvalCode)
      .where("base_id", "=", source.baseId).where("table_id", "=", source.tableId)
      .select(["cutoff", "edges_json"]).executeTakeFirst();
  }

  async saveHistory(source: HistorySource, cutoff: string, edges: string) {
    const values = { cutoff, edges_json: edges, computed_at: new Date().toISOString() };
    await this.db.insertInto("lark_approval_history").values({
      tenant_key: source.tenantKey, approval_code: source.approvalCode,
      base_id: source.baseId, table_id: source.tableId, ...values,
    }).onConflict(conflict => conflict.columns(["tenant_key", "approval_code", "base_id", "table_id"])
      .doUpdateSet(values)).execute();
  }
}
