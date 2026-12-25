import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { imageDigest, imageSource } from "../domain/ticket-images.js";
import { cacheOriginal, cachedEvidence } from "./ticket-image-cache.js";

const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
const sha = imageDigest(png);
const ref = { baseId: "base", tableId: "table", recordId: "record" };
const source = imageSource(ref, "message", "img_1");

describe("Ticket images shared with Guide", () => {
  let dir: string;
  beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), "ticket-image-")); });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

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
});
