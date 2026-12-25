import { randomUUID } from "node:crypto";
import { sql, type Kysely } from "kysely";
import type { DatabaseSchema } from "./schema.js";
import { PostgresLarkTicketThreadSyncStore, type LarkTicketThreadRef, type LarkTicketThreadSnapshot } from "./lark-ticket-thread-sync-store.js";
import { ticketImages } from "../../domain/ticket-images.js";
import type { Original } from "../ticket-image-cache.js";

type Target = Pick<LarkTicketThreadRef, "baseId" | "tableId">;
type Ref = LarkTicketThreadRef;
type Database = Kysely<DatabaseSchema>;
type Job = Ref & { source: string; claim: string; attempts: number };
type Status = { source: string; state: "pending" | "downloading" | "ready" | "failed"; error_code: string | null };

const eligible = sql`JOIN lark_base_ticket_syncs t USING (base_id,table_id,record_id)
  LEFT JOIN lark_base_ticket_octo o USING (base_id,table_id,record_id)
  WHERE NOT t.stale AND o.deleted_at IS NULL AND s.message_link=t.lark_message_link AND NOT s.dirty AND s.last_error IS NULL`;

export async function currentThread(db: Database, ref: Ref) {
  const snapshot = await new PostgresLarkTicketThreadSyncStore(db).get(ref);
  if (!snapshot || snapshot.dirty) return;
  const { rows } = await sql`SELECT 1 FROM lark_ticket_thread_syncs s ${eligible}
    AND s.base_id=${ref.baseId} AND s.table_id=${ref.tableId} AND s.record_id=${ref.recordId}
    AND s.snapshot_version=${snapshot.snapshotVersion} AND s.message_link=${snapshot.messageLink}`.execute(db);
  return rows.length ? snapshot : undefined;
}

export async function imageStatuses(db: Database, ref: Ref) {
  const { rows } = await sql<Status>`SELECT source,state,error_code FROM lark_ticket_images
    WHERE base_id=${ref.baseId} AND table_id=${ref.tableId} AND record_id=${ref.recordId}`.execute(db);
  return new Map(rows.map(r => [r.source, r]));
}

// A nullable indexed version doubles as a durable backfill cursor. A new snapshot
// becomes eligible with the same atomic write that makes its messages visible.
export async function indexImageBatch(db: Database, target: Target) {
  const { rows } = await sql<Ref>`SELECT s.base_id AS "baseId",s.table_id AS "tableId",s.record_id AS "recordId"
    FROM lark_ticket_thread_syncs s ${eligible}
    AND s.base_id=${target.baseId} AND s.table_id=${target.tableId}
    AND (s.images_indexed_version IS NULL OR s.images_indexed_version <> s.snapshot_version)
    ORDER BY s.updated_at DESC LIMIT 12`.execute(db);
  for (const ref of rows) {
    await db.transaction().execute(async trx => {
      const lock = await sql`SELECT 1 FROM lark_ticket_thread_syncs WHERE base_id=${ref.baseId}
        AND table_id=${ref.tableId} AND record_id=${ref.recordId}
        AND (images_indexed_version IS NULL OR images_indexed_version <> snapshot_version) FOR UPDATE SKIP LOCKED`.execute(trx);
      if (!lock.rows.length) return;
      const snapshot = await currentThread(trx, ref);
      if (snapshot) await reconcile(trx, snapshot);
    });
  }
  return rows.length;
}

async function reconcile(db: Database, snapshot: LarkTicketThreadSnapshot) {
  const { baseId, tableId, recordId, snapshotVersion } = snapshot;
  const images = ticketImages(snapshot).filter(i => i.key);
  const sources = images.map(i => i.source);
  await sql`DELETE FROM lark_ticket_images WHERE base_id=${baseId} AND table_id=${tableId} AND record_id=${recordId}
    AND NOT (source=ANY(${sources}::text[]))`.execute(db);
  for (const image of images) {
    await sql`INSERT INTO lark_ticket_images (source,base_id,table_id,record_id,message_id,image_index,is_root)
      VALUES (${image.source},${baseId},${tableId},${recordId},${image.messageId},${image.imageIndex},${image.root})
      ON CONFLICT (source) DO UPDATE SET image_index=excluded.image_index,is_root=excluded.is_root`.execute(db);
  }
  await sql`UPDATE lark_ticket_thread_syncs SET images_indexed_version=${snapshotVersion}
    WHERE base_id=${baseId} AND table_id=${tableId} AND record_id=${recordId}`.execute(db);
}

export async function claimImage(db: Database, target: Target) {
  const claim = randomUUID();
  const result = await sql<Job>`WITH candidate AS (
    SELECT j.source FROM lark_ticket_images j JOIN lark_ticket_thread_syncs s USING (base_id,table_id,record_id)
    ${eligible} AND s.images_indexed_version=s.snapshot_version
    AND j.base_id=${target.baseId} AND j.table_id=${target.tableId}
    AND j.state IN ('pending','downloading') AND j.next_try<=now()
    ORDER BY s.updated_at DESC,j.is_root DESC,j.image_index LIMIT 1 FOR UPDATE OF j SKIP LOCKED
  ) UPDATE lark_ticket_images j SET state='downloading',claim=${claim},next_try=now()+interval '3 minutes'
    FROM candidate WHERE candidate.source=j.source
    RETURNING j.base_id AS "baseId",j.table_id AS "tableId",j.record_id AS "recordId",j.source,j.claim,j.attempts`.execute(db);
  return result.rows[0];
}

export async function imageReady(db: Database, source: string, original: Original) {
  await sql`UPDATE lark_ticket_images SET state='ready',error_code=NULL,attempts=0,claim=NULL,
    sha256=${original.sha256},media_type=${original.mediaType},byte_size=${original.bytes.length},downloaded_at=now()
    WHERE source=${source} AND (state<>'ready' OR sha256 IS DISTINCT FROM ${original.sha256})`.execute(db);
}

// Waiting for the writer is not a failed Lark download. Keep the retry budget intact.
export async function waitForOriginal(db: Database, job: Job) {
  await sql`UPDATE lark_ticket_images SET state='pending',claim=NULL,
    next_try=now()+interval '2 minutes',error_code='TICKET_IMAGE_PENDING'
    WHERE source=${job.source} AND claim=${job.claim}`.execute(db);
}

export async function imageFailed(db: Database, job: Job, code: string) {
  const wait = [15, 120, 900][job.attempts];
  await sql`UPDATE lark_ticket_images SET state=${wait ? "pending" : "failed"},attempts=attempts+1,
    next_try=now()+${wait ?? 0}::integer * interval '1 second',error_code=${code},claim=NULL
    WHERE source=${job.source} AND claim=${job.claim}`.execute(db);
}
