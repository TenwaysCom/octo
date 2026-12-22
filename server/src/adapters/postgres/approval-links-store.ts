import type { Kysely } from "kysely";
import type { TicketRef } from "../../domain/lark-approval.js";
import type { DatabaseSchema } from "./schema.js";

type TicketSource = Pick<TicketRef, "baseId" | "tableId">;

export class ApprovalLinksStore {
  constructor(private readonly db: Kysely<DatabaseSchema>) {}

  tickets(source: TicketSource) {
    return this.db.selectFrom("lark_base_ticket_syncs as s")
      .leftJoin("lark_base_ticket_octo as o", join => join.onRef("s.base_id", "=", "o.base_id")
        .onRef("s.table_id", "=", "o.table_id").onRef("s.record_id", "=", "o.record_id"))
      .where("s.base_id", "=", source.baseId).where("s.table_id", "=", source.tableId)
      .select(["s.record_id", "s.title", "s.ticket_status", "s.ticket_number", "s.source_updated_at", "s.stale",
        "s.fields_json", "s.shared_url", "o.shared_url as octo_url", "o.deleted_at"])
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
}
