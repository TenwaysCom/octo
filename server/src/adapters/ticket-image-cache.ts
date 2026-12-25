import { constants } from "node:fs";
import { lstat, mkdir, open, realpath, rename, rm, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, sep } from "node:path";
import { randomUUID } from "node:crypto";
import { setTimeout as pause } from "node:timers/promises";
import { z } from "zod";
import { kcsImageType, kcsVisionEvidence, kcsVisionInput, MAX_KCS_IMAGE_BASE64, MAX_KCS_IMAGE_BYTES } from "../domain/kcs-image-evidence.js";
import { imageDigest } from "../domain/ticket-images.js";

export function imageDirectory() {
  const dir = process.env.OCTO_TICKET_IMAGE_DIR?.trim();
  if ((dir && !isAbsolute(dir)) || (!dir && (process.env.OCTO_TICKET_ORIGINALS_DIR || process.env.OCTO_TICKET_ORIGINALS_MODE))) {
    throw new Error("TICKET_IMAGE_DIR_INVALID");
  }
  return dir;
}

// Only the original store may be shared. Locks and observations stay private.
async function originalStore(local: string) {
  const root = process.env.OCTO_TICKET_ORIGINALS_DIR?.trim();
  const mode = process.env.OCTO_TICKET_ORIGINALS_MODE?.trim();
  if (root === undefined && mode === undefined) return { root: local, readOnly: false };
  if (!root || !isAbsolute(root) || (mode !== undefined && mode !== "read-only" && mode !== "writer")) {
    throw new Error("TICKET_IMAGE_SHARED_CONFIG_INVALID");
  }
  const [a, b] = await Promise.all([realpath(local), realpath(root)]);
  if (a === b || a.startsWith(b + sep) || b.startsWith(a + sep) || a === sep || b === sep
    || !(await lstat(local)).isDirectory() || !(await lstat(root)).isDirectory()) {
    throw new Error("TICKET_IMAGE_SHARED_CONFIG_INVALID");
  }
  return { root, readOnly: mode !== "writer" };
}

export class OriginalPending extends Error {
  constructor() { super("TICKET_IMAGE_PENDING"); }
}

function file(dir: string, bucket: string, id: string, ext = ".json") {
  if (!/^[a-f0-9]{64}$/.test(id)) throw new Error("INVALID_IMAGE_ID");
  return join(dir, bucket, id + ext);
}

async function folder(dir: string, bucket: string) {
  for (const path of [dir, join(dir, bucket)]) {
    await mkdir(path, { recursive: true, mode: 0o700 });
    if (!(await lstat(path)).isDirectory()) throw new Error("UNSAFE_IMAGE_DIRECTORY");
  }
}

async function read(path: string, limit: number) {
  try {
    for (const parent of [dirname(dirname(path)), dirname(path)]) {
      if (!(await lstat(parent)).isDirectory()) throw new Error("UNSAFE_IMAGE_DIRECTORY");
    }
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.size > limit) return;
      return await handle.readFile();
    } finally { await handle.close(); }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

async function json(path: string, limit = 32_768): Promise<unknown> {
  const data = await read(path, limit);
  if (data) {
    try { return JSON.parse(data.toString("utf8")); } catch { return; }
  }
}

async function write(path: string, data: string | Buffer) {
  const temp = path + "." + randomUUID();
  try {
    await writeFile(temp, data, { flag: "wx", mode: 0o600 });
    await rename(temp, path);
  } finally { await rm(temp, { force: true }); }
}

// CLI, Web and worker share one private local filesystem. Recover abandoned locks after a crash.
async function exclusive<T>(dir: string, id: string, run: () => Promise<T>): Promise<T> {
  await folder(dir, "locks");
  const lock = file(dir, "locks", id, ".lock");
  const deadline = Date.now() + 75_000;
  for (;;) {
    try { await writeFile(lock, "", { flag: "wx", mode: 0o600 }); break; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST" || Date.now() >= deadline) throw error;
      const info = await lstat(lock).catch(() => undefined);
      if (info && Date.now() - info.mtimeMs > 180_000) await rm(lock, { force: true });
      else await pause(150);
    }
  }
  try { return await run(); } finally { await rm(lock, { force: true }); }
}

function original(bytes: Buffer) {
  const mediaType = kcsImageType(bytes);
  if (!mediaType) throw new Error("TICKET_IMAGE_UNSUPPORTED");
  return { bytes, mediaType, sha256: imageDigest(bytes) };
}
export type Original = ReturnType<typeof original>;

async function readOriginal(dir: string, source: string) {
  const entry = z.object({ sha256: z.string().regex(/^[a-f0-9]{64}$/) }).safeParse(await json(file(dir, "refs", source)));
  if (entry.success) {
    const sha = entry.data.sha256;
    const bytes = await read(file(dir, "blobs", sha, ""), MAX_KCS_IMAGE_BYTES);
    if (bytes && imageDigest(bytes) === sha && kcsImageType(bytes)) return original(bytes);
  }
}

async function readLegacy(dir: string, source: string) {
  const legacy = await json(file(dir, "sources", source), MAX_KCS_IMAGE_BASE64 + 512);
  const record = z.object({ sha256: z.string(), media_type: z.string(), data_base64: z.string() }).safeParse(legacy);
  if (!record.success) return;
  const parsed = kcsVisionInput.safeParse({ media_type: record.data.media_type, data_base64: record.data.data_base64 });
  if (parsed.success && record.data.sha256 === imageDigest(parsed.data.bytes)) return parsed.data.bytes;
}

export async function cacheOriginal(local: string, source: string, download: () => Promise<Buffer>) {
  const { root: dir, readOnly } = await originalStore(local);
  const existing = await readOriginal(dir, source);
  if (existing) return existing;
  if (readOnly) {
    const legacy = await readLegacy(dir, source);
    if (legacy) return original(legacy);
    throw new OriginalPending();
  }
  return exclusive(local, source, async () => {
    const cached = await readOriginal(dir, source);
    if (cached) return cached;
    // A writer can adopt its existing pre-split KCS cache without fetching again.
    const priorLocal = dir !== local ? await readOriginal(local, source) : undefined;
    const bytes = priorLocal?.bytes ?? await readLegacy(dir, source)
      ?? (dir !== local ? await readLegacy(local, source) : undefined) ?? await download();
    const result = original(bytes);
    await folder(dir, "blobs");
    await folder(dir, "refs");
    const target = file(dir, "blobs", result.sha256, "");
    const prior = await read(target, MAX_KCS_IMAGE_BYTES);
    if (!prior || imageDigest(prior) !== result.sha256) await write(target, result.bytes);
    await write(file(dir, "refs", source), JSON.stringify({ sha256: result.sha256 }));
    return result;
  });
}

export function visionModelName() {
  return z.string().regex(/^[A-Za-z0-9_.-]{1,128}$/).parse(process.env.KCS_VISION_MODEL?.trim() || "glm-4.6v");
}
type Evidence = z.output<typeof kcsVisionEvidence> & { model: string };

export async function cachedEvidence(dir: string, sha: string, model: string, inspect?: () => Promise<Evidence>) {
  await originalStore(dir); // Reject overlapping roots before reading or writing observations.
  const id = imageDigest(JSON.stringify(["kcs-image-v1", model, sha]));
  const path = file(dir, "observations", id);
  const load = async () => {
    const data = await json(path);
    const cached = z.object({
      model: z.literal(model), observation: z.string().trim().min(1).max(1200),
      visible_text: z.array(z.string().trim().min(1).max(200)).max(6), limitations: z.string().trim().min(1).max(400),
    }).strict().safeParse(data);
    if (cached.success) {
      const result = kcsVisionEvidence.safeParse(cached.data);
      if (result.success) return { ...result.data, model };
    }
  };
  const existing = await load();
  if (existing || !inspect) return existing;
  return exclusive(dir, id, async () => {
    const cached = await load();
    if (cached) return cached;
    const result = await inspect();
    if (result.model !== model) throw new Error("TICKET_IMAGE_MODEL_CHANGED");
    await folder(dir, "observations");
    await write(path, JSON.stringify(result));
    return result;
  });
}
