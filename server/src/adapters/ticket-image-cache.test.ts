import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { imageDigest, imageSource } from "../domain/ticket-images.js";
import { cacheOriginal, cachedEvidence, imageDirectory, OriginalPending } from "./ticket-image-cache.js";

const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
const sha = imageDigest(png);
const ref = { baseId: "base", tableId: "table", recordId: "record" };
const source = imageSource(ref, "message", "img_1");

describe("Ticket images shared with Guide", () => {
  let dir: string;
  beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), "ticket-image-")); });
  afterEach(async () => { vi.unstubAllEnvs(); await rm(dir, { recursive: true, force: true }); });

  it("validates a legacy original and deduplicates concurrent misses and identical content", async () => {
    const download = vi.fn(async () => png);
    await mkdir(join(dir, "sources"));
    const legacy = { media_type: "image/png", data_base64: png.toString("base64"), sha256: sha };
    await writeFile(join(dir, "sources", source + ".json"), JSON.stringify(legacy));
    expect((await cacheOriginal(dir, source, download)).bytes).toEqual(png);
    expect(download).not.toHaveBeenCalled();
    const second = imageSource(ref, "reply", "img_1");
    await writeFile(join(dir, "sources", second + ".json"), JSON.stringify({ ...legacy, sha256: "0".repeat(64) }));
    await Promise.all([cacheOriginal(dir, second, download), cacheOriginal(dir, second, download)]);
    expect(download).toHaveBeenCalledTimes(1);
    expect(await readdir(join(dir, "blobs"))).toEqual([sha]);
    expect((await readdir(join(dir, "refs"))).sort()).toEqual([source + ".json", second + ".json"].sort());
    await writeFile(join(dir, "blobs", sha), "corrupt");
    expect((await cacheOriginal(dir, second, download)).bytes).toEqual(png);
    expect(download).toHaveBeenCalledTimes(2);
  });

  it("never initiates recognition on cache-only reads or mixes evidence across models", async () => {
    const evidence = { model: "glm-4.6v", observation: "pending action", visible_text: ["pending"], limitations: "cropped" };
    const inspect = vi.fn(async () => evidence);
    expect(await cachedEvidence(dir, sha, evidence.model)).toBeUndefined();
    await Promise.all([1, 2].map(() => cachedEvidence(dir, sha, evidence.model, inspect)));
    expect(inspect).toHaveBeenCalledTimes(1);
    expect(await cachedEvidence(dir, sha, evidence.model)).toEqual(evidence);
    expect(await cachedEvidence(dir, sha, "other")).toBeUndefined();
    await expect(cachedEvidence(dir, sha, "other", inspect)).rejects.toThrow("TICKET_IMAGE_MODEL_CHANGED");
    expect(await cachedEvidence(dir, sha, "other")).toBeUndefined();
  });

  async function splitStore() {
    const shared = join(dir, "shared"), writer = join(dir, "writer"), reader = join(dir, "reader");
    await Promise.all([shared, writer, reader].map(path => mkdir(path)));
    vi.stubEnv("OCTO_TICKET_ORIGINALS_DIR", shared);
    vi.stubEnv("OCTO_TICKET_ORIGINALS_MODE", "read-only");
    return { shared, writer, reader };
  }

  it("waits for the single writer and never downloads, locks or repairs originals on the reader", async () => {
    const { shared, writer, reader } = await splitStore();
    const download = vi.fn(async () => png);
    await expect(cacheOriginal(reader, source, download)).rejects.toBeInstanceOf(OriginalPending);
    expect(await readdir(shared)).toEqual([]);
    expect(await readdir(reader)).toEqual([]);
    expect(download).not.toHaveBeenCalled();
    vi.stubEnv("OCTO_TICKET_ORIGINALS_MODE", "writer");
    await Promise.all([1, 2].map(() => cacheOriginal(writer, source, download)));
    expect(download).toHaveBeenCalledTimes(1);
    vi.stubEnv("OCTO_TICKET_ORIGINALS_MODE", undefined);
    expect((await cacheOriginal(reader, source, download)).sha256).toBe(sha);
    expect(await readdir(reader)).toEqual([]);
    expect((await readdir(shared)).sort()).toEqual(["blobs", "refs"]);
    const blob = join(shared, "blobs", sha);
    await writeFile(blob, "bad");
    await expect(cacheOriginal(reader, source, download)).rejects.toBeInstanceOf(OriginalPending);
    expect(await readFile(blob, "utf8")).toBe("bad");
    expect(download).toHaveBeenCalledTimes(1);
  });

  it("uses only authorized shared sources, including legacy records, without local fallback", async () => {
    const { shared, reader } = await splitStore();
    const legacy = JSON.stringify({ media_type: "image/png", data_base64: png.toString("base64"), sha256: sha });
    const download = vi.fn(async () => png);
    await mkdir(join(reader, "sources"));
    await writeFile(join(reader, "sources", source + ".json"), legacy);
    await expect(cacheOriginal(reader, source, download)).rejects.toBeInstanceOf(OriginalPending);
    await mkdir(join(shared, "sources"));
    await writeFile(join(shared, "sources", source + ".json"), legacy);
    expect((await cacheOriginal(reader, source, download)).bytes).toEqual(png);
    expect(await readdir(shared)).toEqual(["sources"]);
    expect(download).not.toHaveBeenCalled();
  });

  it("isolates observations even for identical content, model and rules", async () => {
    const { shared, writer, reader } = await splitStore();
    const first = { model: "vision", observation: "first", visible_text: [], limitations: "fixture" };
    const second = { ...first, observation: "second" };
    vi.stubEnv("OCTO_TICKET_ORIGINALS_MODE", "writer");
    await cachedEvidence(writer, sha, first.model, async () => first);
    vi.stubEnv("OCTO_TICKET_ORIGINALS_MODE", "read-only");
    expect(await cachedEvidence(reader, sha, first.model)).toBeUndefined();
    await cachedEvidence(reader, sha, first.model, async () => second);
    expect(await cachedEvidence(reader, sha, first.model)).toEqual(second);
    expect(await cachedEvidence(writer, sha, first.model)).toEqual(first);
    expect(await readdir(shared)).toEqual([]);
  });

  it("rejects unsafe shared settings and aliases before touching either cache", async () => {
    const { shared, reader } = await splitStore();
    const download = vi.fn(async () => png);
    vi.stubEnv("OCTO_TICKET_IMAGE_DIR", undefined);
    expect(() => imageDirectory()).toThrow("TICKET_IMAGE_DIR_INVALID");
    await mkdir(join(shared, "nested"));
    const alias = join(dir, "alias");
    await symlink(shared, alias);
    for (const bad of [shared, dir, join(shared, "nested"), alias]) {
      await expect(cacheOriginal(bad, source, download)).rejects.toThrow("TICKET_IMAGE_SHARED_CONFIG_INVALID");
      await expect(cachedEvidence(bad, sha, "vision")).rejects.toThrow("TICKET_IMAGE_SHARED_CONFIG_INVALID");
    }
    vi.stubEnv("OCTO_TICKET_ORIGINALS_MODE", "read-onyl");
    await expect(cacheOriginal(reader, source, download)).rejects.toThrow("TICKET_IMAGE_SHARED_CONFIG_INVALID");
    vi.stubEnv("OCTO_TICKET_ORIGINALS_DIR", undefined);
    vi.stubEnv("OCTO_TICKET_ORIGINALS_MODE", "read-only");
    await expect(cacheOriginal(reader, source, download)).rejects.toThrow("TICKET_IMAGE_SHARED_CONFIG_INVALID");
    expect(download).not.toHaveBeenCalled();
  });
});
