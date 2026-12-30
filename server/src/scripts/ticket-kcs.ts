import { randomUUID } from "node:crypto";
import { readSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { config } from "dotenv";
import { sql } from "kysely";
import { z } from "zod";
import { createTicketSummaryJsonCompletionClient } from "../adapters/ai/ticket-summary-client.js";
import type { LarkClient } from "../adapters/lark/lark-client.js";
import { createPostgresDatabase } from "../adapters/postgres/database.js";
import { preparedMessagesDocument, readThreadMessages } from "../adapters/postgres/lark-ticket-thread-sync-store.js";
import { createZcodeChatClient } from "../adapters/zcode/zcode-chat-client.js";
import {
  kcsImageKey, kcsImageType, kcsVisionInput, MAX_KCS_IMAGE_BASE64, MAX_KCS_IMAGE_BYTES,
} from "../domain/kcs-image-evidence.js";
import { threadImages, imageSource } from "../domain/ticket-images.js";
import { cacheOriginal, cachedEvidence, imageDirectory } from "../adapters/ticket-image-cache.js";
import { configuredImageTarget } from "../application/services/ticket-images.js";
import { VISION_PROMPT, parseVision, createLarkImageClient } from "../application/services/ticket-image-provider.js";
import { buildLarkTicketCleaningProjection } from "../application/services/lark-ticket-cleaning.js";
import { redactSupportText } from "../domain/support-ticket-analysis.js";
import {
  createImageTrace, createKcsImageLogger, imageLogId, imageLogMetadata, KcsImageError, type ImageTrace,
} from "./kcs-image-log.js";

const identity = z.string().regex(/^[A-Za-z0-9_-]+$/);
const syncScope = z.tuple([identity, identity, z.iso.datetime({ offset: true })]);
const ticketScope = z.tuple([identity, identity, identity]);
const imageScope = z.tuple([identity, identity, identity, identity, kcsImageKey]);
const visionModel = z.string().regex(/^[A-Za-z0-9_.-]{1,128}$/);
const syncReadinessScope = z.tuple([identity, identity, z.coerce.number().int().min(1).max(1440)]);
const databaseFields = z.record(z.string(), z.unknown());
const draftSchema = z.discriminatedUnion("record", [
  z.object({
    record: z.literal(false),
    reason: z.string().optional(),
    markdown: z.string().max(16000).optional(),
  }).strict(),
  z.object({
    record: z.literal(true),
    title: z.string().trim().min(1).max(200),
    environments: z.array(z.enum(["EU Odoo 17", "UK Odoo 17", "US Odoo 18", "待确认"])).max(4),
    markdown: z.string().trim().min(1).max(16000),
  }).strict(),
]);

const findingText = z.string().trim().min(1).max(500);
const auditSchema = z.object({
  decision: z.enum(["pass", "revise", "manual"]),
  issues: z.array(z.object({
    kind: z.enum(["fix", "manual"]),
    claim: findingText,
    sources: z.array(z.string().regex(/^(?:M[1-9][0-9]{0,7}|F1)$/)).min(1).max(20),
    problem: findingText,
    suggestion: findingText,
  }).strict()).max(16),
}).strict().refine(({ decision, issues }) => {
  if (issues.some(issue => issue.kind === "manual")) return decision === "manual";
  return decision === (issues.length ? "revise" : "pass");
});
const revisionSchema = z.object({ markdown: z.string().trim().min(1).max(16000) }).strict();

interface TicketKcsCliDeps {
  openDatabase: () => ReturnType<typeof createPostgresDatabase>;
  createCompletionClient: () => ReturnType<typeof createTicketSummaryJsonCompletionClient>;
  readPrompt: (maxBytes: number) => string;
  createVisionClient?: (model: string) => ReturnType<typeof createZcodeChatClient>;
  createImageClient?: (db: ReturnType<typeof createPostgresDatabase>, actionRunId: string) => Promise<Pick<LarkClient, "downloadMessageImage">>;
  imageLogContext?: string;
  imageLogger?: ReturnType<typeof createKcsImageLogger>["logger"];
  now: () => number;
  write: (line: string) => void;
  writeError: (line: string) => void;
}

function readDatabaseFields(value: string) {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return undefined;
  }
  const fields = databaseFields.safeParse(parsed);
  return fields.success ? fields.data : undefined;
}

async function listSnapshots([baseId, tableId, selector]: [string, string, string], single: boolean, deps: TicketKcsCliDeps): Promise<0 | 1> {
  const cutoff = single ? 0 : Date.parse(selector);
  if (!Number.isFinite(cutoff)) throw new Error("Invalid activation time.");
  const db = deps.openDatabase();
  try {
    const rows = await db.transaction().setAccessMode("read only").execute((trx) =>
      trx.selectFrom("lark_base_ticket_syncs as ticket")
        .leftJoin("lark_ticket_thread_syncs as thread", (join) => join
          .onRef("thread.base_id", "=", "ticket.base_id")
          .onRef("thread.table_id", "=", "ticket.table_id")
          .onRef("thread.record_id", "=", "ticket.record_id"))
        .select([
          "ticket.base_id", "ticket.table_id", "ticket.record_id", "ticket.ticket_number",
          "ticket.title", "ticket.issue_type", "ticket.ticket_status", "ticket.fields_json",
          "ticket.shared_url", "ticket.source_updated_at", "ticket.created_time",
          "thread.thread_id", "thread.snapshot_version", "thread.history_complete",
          "thread.last_successful_sync_at", "thread.prepared_messages_json", "thread.messages_json",
        ])
        .where("ticket.base_id", "=", baseId)
        .where("ticket.table_id", "=", tableId)
        .where("ticket.stale", "=", false)
        .$if(single, (query) => query.where("ticket.record_id", "=", selector))
        .where(sql<boolean>`lower(btrim(ticket.ticket_status)) = 'finish'`)
        .orderBy("ticket.record_id").execute());
    const now = deps.now();
    let exported = false;
    let invalidFields = 0;
    for (const row of rows) {
      const fields = readDatabaseFields(row.fields_json);
      if (!fields) {
        if (single) {
          deps.writeError("ticket-kcs failed. The selected snapshot has invalid fields_json.\n");
          return 1;
        }
        invalidFields += 1;
        continue;
      }
      const projection = buildLarkTicketCleaningProjection(fields, row.created_time ?? undefined);
      const closedAt = projection.closedAt;
      if (!closedAt || Date.parse(closedAt) <= cutoff || Date.parse(closedAt) > now) continue;
      if (!row.ticket_number?.trim() || !identity.safeParse(row.ticket_number).success) continue;
      const { messages_json, prepared_messages_json, snapshot_version } = row;
      const thread = snapshot_version !== null && messages_json !== null
        ? readThreadMessages({ messages_json, prepared_messages_json, snapshot_version })
        : undefined;
      const preparedMessages = thread && snapshot_version !== null
        ? preparedMessagesDocument(thread.preparedMessages, snapshot_version) : null;
      const images = thread ? readImageReferences(thread) : [];
      const snapshot = {
        base_id: row.base_id,
        table_id: row.table_id,
        record_id: row.record_id,
        ticket_no: row.ticket_number,
        title: redactSupportText(row.title),
        issue_type: row.issue_type ?? "",
        ticket_status: "Finish",
        closed_at: closedAt,
        source_updated_at: row.source_updated_at,
        shared_url: row.shared_url,
        _created_time: projection.createdAt,
        _ticket_fields: {
          "Business line": redactSupportText(projection.businessLine),
          "解决方案": redactSupportText(projection.solution),
        },
        thread: {
          thread_id: row.thread_id,
          snapshot_version: row.snapshot_version,
          history_complete: preparedMessages ? row.history_complete === true && preparedMessages.messages.length > 0 : null,
          last_successful_sync_at: row.last_successful_sync_at,
          prepared_messages: preparedMessages,
        },
        image_manifest_version: 1,
        ...(images.length ? {
          images,
          image_counts: Object.fromEntries(images.map((image) => [image.message_index, image.image_index])),
        } : {}),
      };
      deps.write(JSON.stringify(snapshot) + "\n");
      exported = true;
    }
    if (single && !exported) throw new Error("No eligible closed ticket snapshot found.");
    if (invalidFields) {
      const label = invalidFields === 1 ? "snapshot" : "snapshots";
      deps.writeError(`ticket-kcs skipped ${invalidFields} ${label} with invalid fields_json.\n`);
    }
    return 0;
  } finally {
    await db.destroy();
  }
}

function readImageReferences({ messages, preparedMessages }: ReturnType<typeof readThreadMessages>) {
  return threadImages({ messages, preparedMessages }).map(ref => ({
    message_id: ref.messageId, message_index: ref.messageIndex, image_index: ref.imageIndex, image_key: ref.key,
  }));
}

async function downloadImage(
  args: string[], deps: TicketKcsCliDeps, trace: ImageTrace,
) {
  let db: ReturnType<TicketKcsCliDeps["openDatabase"]> | undefined;
  try {
    const dir = imageDirectory();
    const { database, messageId, imageKey, source, target } = await trace.stage("scope", "KCS_IMAGE_SCOPE_CHECK_FAILED", async () => {
      const parsed = imageScope.safeParse(args);
      if (!parsed.success) throw new KcsImageError("KCS_IMAGE_SCOPE_INVALID");
      const [baseId, tableId, recordId, messageId, imageKey] = parsed.data;
      const target = dir ? await configuredImageTarget({ baseId, tableId, recordId }) : undefined;
      if (dir && !target) throw new KcsImageError("KCS_IMAGE_SCOPE_INVALID");
      const database = deps.openDatabase();
      db = database;
      const row = await database.transaction().setAccessMode("read only").execute((trx) =>
        trx.selectFrom("lark_ticket_thread_syncs as thread")
          .innerJoin("lark_base_ticket_syncs as ticket", (join) => join
            .onRef("thread.base_id", "=", "ticket.base_id")
            .onRef("thread.table_id", "=", "ticket.table_id")
            .onRef("thread.record_id", "=", "ticket.record_id"))
          .select(["thread.messages_json", "thread.prepared_messages_json", "thread.snapshot_version", "ticket.ticket_number"])
          .where("ticket.base_id", "=", baseId)
          .where("ticket.table_id", "=", tableId)
          .where("ticket.record_id", "=", recordId)
          .where(dir ? sql<boolean>`NOT thread.dirty AND thread.last_error IS NULL AND thread.message_link=ticket.lark_message_link
            AND NOT EXISTS (SELECT 1 FROM lark_base_ticket_octo o WHERE o.base_id=ticket.base_id
              AND o.table_id=ticket.table_id AND o.record_id=ticket.record_id AND o.deleted_at IS NOT NULL)` : sql<boolean>`true`)
          .where("ticket.stale", "=", false)
          .where(sql<boolean>`lower(btrim(ticket.ticket_status)) = 'finish'`)
          .executeTakeFirst());
      if (!row) throw new KcsImageError("KCS_IMAGE_SCOPE_INVALID");
      const references = readImageReferences(readThreadMessages(row)).filter((reference) =>
        reference.message_id === messageId && reference.image_key === imageKey);
      const reference = references.find((reference) => reference.message_index === trace.position.messageIndex
        && reference.image_index === trace.position.imageIndex) ?? references[0];
      if (!reference) throw new KcsImageError("KCS_IMAGE_SCOPE_INVALID");
      trace.addDetails({
        ticketNo: imageLogId.safeParse(row.ticket_number).data,
        messageIndex: reference.message_index,
        imageIndex: reference.image_index,
      });
      return { database, messageId, imageKey, target, source: imageSource({ baseId, tableId, recordId }, messageId, imageKey) };
    });
    const { bytes, mediaType, sha256 } = await trace.stage("download", "KCS_IMAGE_DOWNLOAD_FAILED", async () => {
      const download = async () => {
        const client = deps.createImageClient
          ? await deps.createImageClient(database, trace.actionRunId)
          : await createLarkImageClient(database, trace.actionRunId, target?.larkBaseUrl);
        return client.downloadMessageImage({ messageId, imageKey, maxBytes: MAX_KCS_IMAGE_BYTES });
      };
      const bytes = dir ? (await cacheOriginal(dir, source, download)).bytes : await download();
      const mediaType = kcsImageType(bytes);
      const metadata = imageLogMetadata(bytes, mediaType);
      trace.addDetails(metadata);
      return { bytes, mediaType, sha256: metadata.sha256 };
    });
    await trace.stage("output_validation", "KCS_IMAGE_BYTES_INVALID", () => {
      if (!mediaType) throw new KcsImageError("KCS_IMAGE_BYTES_INVALID");
    });
    deps.write(JSON.stringify({ media_type: mediaType, sha256,
      data_base64: bytes.toString("base64") }) + "\n");
  } finally {
    await db?.destroy();
  }
}

async function inspectImage(args: string[], deps: TicketKcsCliDeps, trace: ImageTrace) {
  const requestedModel = visionModel.safeParse(process.env.KCS_VISION_MODEL?.trim() || "glm-4.6v").data;
  trace.addDetails({ requestedModel });
  await trace.stage("scope", "KCS_IMAGE_SCOPE_INVALID", () => {
    if (args.length) throw new KcsImageError("KCS_IMAGE_SCOPE_INVALID");
  });
  const { imageDataUri, sha256 } = await trace.stage("input_validation", "KCS_IMAGE_INPUT_INVALID", () => {
    const image = kcsVisionInput.parse(JSON.parse(deps.readPrompt(MAX_KCS_IMAGE_BASE64 + 256)));
    const metadata = imageLogMetadata(image.bytes, image.mediaType);
    trace.addDetails(metadata);
    return { imageDataUri: image.imageDataUri, sha256: metadata.sha256 };
  });
  const inspect = async () => {
    const result = await trace.stage("recognition", "KCS_IMAGE_RECOGNITION_FAILED", async () => {
      if (!requestedModel) throw new KcsImageError("KCS_VISION_MODEL_INVALID");
      const client = deps.createVisionClient?.(requestedModel) ?? createZcodeChatClient({ model: requestedModel, timeoutMs: 60_000 });
      const result = await client.createJsonCompletion({
        prompt: VISION_PROMPT, imageDataUri, actionRunId: trace.actionRunId, collectDiagnostics: true,
      });
      const timing = result.diagnostics;
      trace.addDetails({
        responseModel: visionModel.safeParse(result.model).data, httpStatus: timing?.httpStatus,
        responseHeadersMs: timing?.responseHeadersMs, providerDurationMs: timing?.totalMs,
        promptTokens: timing?.promptTokens, completionTokens: timing?.completionTokens,
        totalTokens: timing?.totalTokens, reasoningTokens: timing?.reasoningTokens,
      });
      return result;
    });
    const output = await trace.stage("output_validation", "KCS_IMAGE_OUTPUT_INVALID", () => {
      if (result.model !== requestedModel) throw new KcsImageError("KCS_IMAGE_OUTPUT_INVALID");
      const evidence = parseVision(result.content);
      return { ...evidence, model: result.model };
    });
    return output;
  };
  const dir = imageDirectory();
  const output = dir && requestedModel ? await cachedEvidence(dir, sha256, requestedModel, inspect) : await inspect();
  deps.write(JSON.stringify(output) + "\n");
}

function readStdin(maxBytes: number) {
  const chunks: Buffer[] = [];
  const buffer = Buffer.alloc(65536);
  let size = 0;
  for (;;) {
    const count = readSync(0, buffer);
    if (count === 0) return Buffer.concat(chunks, size).toString("utf8");
    size += count;
    if (size > maxBytes) throw new Error("KCS stdin exceeds the size limit.");
    chunks.push(Buffer.from(buffer.subarray(0, count)));
  }
}

async function checkSyncReadiness([baseId, tableId, maxAgeMinutes]: [string, string, number], deps: TicketKcsCliDeps) {
  const scopeKey = `${baseId}/${tableId}`;
  const db = deps.openDatabase();
  try {
    const latest = await db.transaction().setAccessMode("read only").execute((trx) =>
      trx.selectFrom("platform_sync_runs")
        .select(["status", "completed_at"])
        .where("platform", "=", "lark")
        .where("scope_key", "=", scopeKey)
        .where("mode", "in", ["incremental", "full"])
        .where("status", "in", ["queued", "running", "succeeded", "failed"])
        .orderBy("started_at", "desc")
        .executeTakeFirst());
    const completedAt = latest?.completed_at ?? null;
    const age = completedAt ? deps.now() - Date.parse(completedAt) : Number.NaN;
    const ready = latest?.status === "succeeded" && age >= 0 && age <= maxAgeMinutes * 60000;
    deps.write(JSON.stringify({ stage: "octo_sync", ready, status: latest?.status ?? "missing", completed_at: completedAt }) + "\n");
    return ready ? 0 : 3;
  } finally {
    await db.destroy();
  }
}

async function complete(deps: TicketKcsCliDeps, schema: z.ZodType) {
  const prompt = deps.readPrompt(360000).trim();
  if (!prompt || prompt.length > 90000) throw new Error("Invalid KCS prompt.");
  const result = await deps.createCompletionClient().createJsonCompletion({
    prompt, actionRunId: randomUUID(), reasoningEffort: "low",
  });
  deps.write(JSON.stringify(schema.parse(JSON.parse(result.content))) + "\n");
}

export async function runTicketKcs(argv: string[], deps: TicketKcsCliDeps): Promise<0 | 1 | 3> {
  const [action, ...args] = argv;
  try {
    if (action === "snapshots") return await listSnapshots(syncScope.parse(args), false, deps);
    else if (action === "snapshot") return await listSnapshots(ticketScope.parse(args), true, deps);
    else if (action === "sync-ready") return await checkSyncReadiness(syncReadinessScope.parse(args), deps);
    else if (action === "image" || action === "inspect-image") {
      const trace = createImageTrace(action, args, deps.imageLogContext, deps.imageLogger);
      if (action === "image") await downloadImage(args, deps, trace);
      else await inspectImage(args, deps, trace);
    } else if (action === "render" && !args.length) await complete(deps, draftSchema);
    else if (action === "audit" && !args.length) await complete(deps, auditSchema);
    else if (action === "revise" && !args.length) await complete(deps, revisionSchema);
    else throw new Error("Unknown ticket-kcs action.");
    return 0;
  } catch {
    if (action === "image") {
      deps.writeError("ticket-kcs image failed. Check the synced image reference, Lark user authorization, and PNG/JPEG size.\n");
    } else if (action === "inspect-image") {
      deps.writeError("ticket-kcs inspect-image failed. Check PNG/JPEG data and the GLM vision model configuration.\n");
    } else {
      deps.writeError("ticket-kcs failed. Check command arguments, source connection, and the Ticket Summary provider configuration.\n");
    }
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  config({ quiet: true });
  const args = process.argv.slice(2);
  const writeError = (line: string) => process.stderr.write(line);
  const imageLog = args[0] === "image" || args[0] === "inspect-image"
    ? createKcsImageLogger(process.env.KCS_IMAGE_LOG_DIR?.trim() || "./logs", writeError) : undefined;
  process.exitCode = await runTicketKcs(args, {
    openDatabase: createPostgresDatabase,
    createCompletionClient: createTicketSummaryJsonCompletionClient,
    readPrompt: readStdin,
    imageLogContext: process.env.KCS_IMAGE_LOG_CONTEXT,
    imageLogger: imageLog?.logger,
    now: Date.now,
    write: (line) => process.stdout.write(line),
    writeError,
  });
  await imageLog?.close();
}
