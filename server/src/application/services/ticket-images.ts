import { randomUUID } from "node:crypto";
import { setTimeout as pause } from "node:timers/promises";
import type { Kysely } from "kysely";
import type { DatabaseSchema } from "../../adapters/postgres/schema.js";
import type { LarkTicketThreadRef } from "../../adapters/postgres/lark-ticket-thread-sync-store.js";
import { claimImage, currentThread, imageFailed, imageReady, imageStatuses, indexImageBatch, waitForOriginal } from "../../adapters/postgres/ticket-image-store.js";
import { cacheOriginal, cachedEvidence, imageDirectory, OriginalPending, visionModelName } from "../../adapters/ticket-image-cache.js";
import { DEFAULT_PLATFORM_SYNC_CONFIG_PATH, readPlatformSyncConfig, type PlatformSyncConfig } from "../../config/platform-sync-config.js";
import { MAX_KCS_IMAGE_BYTES } from "../../domain/kcs-image-evidence.js";
import { ticketImages, type TicketImage } from "../../domain/ticket-images.js";
import { logger } from "../../logger.js";
import { createLarkImageClient, inspectOriginal } from "./ticket-image-provider.js";

type Database = Kysely<DatabaseSchema>;
type Targets = PlatformSyncConfig["larkBase"];
type Ref = LarkTicketThreadRef;
type Read = Ref & { id: string; version: number; operation: "original" | "cached-text" | "recognize" };

export async function configuredImageTarget(ref: Ref) {
  const config = await readPlatformSyncConfig(process.env.PLATFORM_SYNC_CONFIG_PATH || DEFAULT_PLATFORM_SYNC_CONFIG_PATH);
  return config.larkBase.find(target => target.baseId === ref.baseId && target.tableId === ref.tableId);
}

function errorCode(error: unknown) {
  const code = error instanceof Error && "code" in error ? error.code : error instanceof Error ? error.message : "";
  return typeof code === "string" && /^(LARK_IMAGE_(TOO_LARGE|TIMEOUT|AUTH_REQUIRED)|TICKET_IMAGE_UNSUPPORTED)$/.test(code)
    ? code : "TICKET_IMAGE_DOWNLOAD_FAILED";
}

async function download(db: Database, dir: string, image: TicketImage, url?: string) {
  const original = await cacheOriginal(dir, image.source, async () => {
    if (!image.key) throw new Error("TICKET_IMAGE_MISSING");
    const client = await createLarkImageClient(db, randomUUID(), url);
    return client.downloadMessageImage({ messageId: image.messageId, imageKey: image.key, maxBytes: MAX_KCS_IMAGE_BYTES });
  });
  await imageReady(db, image.source, original);
  return original;
}

export async function listTicketImages(db: Database, ref: Ref, version: number) {
  if (!imageDirectory() || !await configuredImageTarget(ref)) return;
  const snapshot = await currentThread(db, ref);
  if (!snapshot || snapshot.snapshotVersion !== version) return;
  const statuses = await imageStatuses(db, ref);
  return ticketImages(snapshot).map(({ source, key, messageId: _messageId, ...meta }) => {
    const job = statuses.get(source);
    return { ...meta, state: key ? job?.state ?? "pending" : "failed",
      error: key ? job?.error_code ?? undefined : "TICKET_IMAGE_MISSING" };
  });
}

export async function readTicketImage(db: Database, input: Read) {
  const dir = imageDirectory();
  const target = dir && await configuredImageTarget(input);
  if (!dir || !target) return;
  const lookup = async () => {
    const snapshot = await currentThread(db, input);
    return snapshot?.snapshotVersion === input.version ? ticketImages(snapshot).find(i => i.id === input.id) : undefined;
  };
  const image = await lookup();
  if (!image?.key) return;
  const original = await download(db, dir, image, target.larkBaseUrl).catch(error => {
    if (error instanceof OriginalPending) return undefined;
    throw error;
  });
  if (!(await lookup())) return;
  if (!original) return { pending: true as const };
  if (input.operation === "original") {
    return { mediaType: original.mediaType, data: original.bytes.toString("base64") };
  }
  const model = visionModelName();
  const evidence = await cachedEvidence(dir, original.sha256, model,
    input.operation === "recognize" ? () => inspectOriginal(original, model) : undefined);
  if (!(await lookup())) return;
  return { evidence: evidence ?? null };
}

async function processOne(db: Database, target: Targets[number], dir: string) {
  const job = await claimImage(db, target);
  if (!job) return false;
  try {
    const snapshot = await currentThread(db, job);
    const image = snapshot && ticketImages(snapshot).find(item => item.source === job.source && item.key);
    if (!image) return true;
    await download(db, dir, image, target.larkBaseUrl);
  } catch (error) {
    if (error instanceof OriginalPending) {
      await waitForOriginal(db, job);
      return true;
    }
    const code = errorCode(error);
    await imageFailed(db, job, code);
    logger.warn({ layer: "server", module: "ticket-images", stage: "download", actionRunId: job.claim,
      attempt: job.attempts + 1, errorCode: code }, "TICKET_IMAGE_RETRY");
  }
  return true;
}

export async function runTicketImageWorker(db: Database, targets: Targets, dir: string, signal: AbortSignal) {
  const requestedDelay = Number(process.env.OCTO_TICKET_IMAGE_BATCH_INTERVAL_MS);
  const interval = Number.isSafeInteger(requestedDelay) && requestedDelay >= 1000 && requestedDelay <= 300_000 ? requestedDelay : 1000;
  while (!signal.aborted) {
    let busy = false;
    for (const target of targets) {
      if (signal.aborted) break;
      try {
        const count = await indexImageBatch(db, target);
        const batch = await Promise.allSettled([processOne(db, target, dir), processOne(db, target, dir)]);
        for (const item of batch) {
          if (item.status === "rejected") throw item.reason;
          if (item.value) busy = true;
        }
        if (count) busy = true;
      } catch {
        logger.warn({ layer: "server", module: "ticket-images", stage: "queue", errorCode: "TICKET_IMAGE_BATCH_FAILED" },
          "TICKET_IMAGE_BATCH_FAILED");
      }
    }
    await pause(busy ? interval : Math.max(interval, 10_000), undefined, { signal }).catch(() => {});
  }
}
