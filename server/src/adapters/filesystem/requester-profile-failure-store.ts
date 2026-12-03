import { createHash, randomUUID } from "node:crypto";
import { chmod, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { requesterProfileDiagnosticSchema } from "../../domain/requester-profile-error.js";

const failureSchema = z.strictObject({
  schemaVersion: z.literal(1),
  attemptedAt: z.iso.datetime(),
  diagnostic: requesterProfileDiagnosticSchema,
  modelCall: z.strictObject({
    prompt: z.string(),
    response: z.strictObject({ content: z.string(), model: z.string() }).optional(),
  }).optional(),
});
export type RequesterProfileFailure = z.infer<typeof failureSchema>;
type FailureKey = { scopeKey: string; requesterId: string };

/** One private diagnostic per requester and scope, independent of temporary analysis caches. */
export class RequesterProfileFailureFileStore {
  constructor(private readonly directory = join(process.cwd(), "logs", "requester-profile-failures")) {}

  private path(key: FailureKey): string {
    const hash = createHash("sha256").update(JSON.stringify([key.scopeKey, key.requesterId])).digest("hex");
    return join(this.directory, hash + ".private.json");
  }

  async save(input: FailureKey & Omit<RequesterProfileFailure, "schemaVersion">): Promise<void> {
    const failure = failureSchema.parse({ schemaVersion: 1, attemptedAt: input.attemptedAt, diagnostic: input.diagnostic, ...(input.modelCall ? { modelCall: input.modelCall } : {}) });
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    await chmod(this.directory, 0o700);
    const path = this.path(input);
    const temporary = path + "." + randomUUID() + ".tmp";
    try {
      await writeFile(temporary, JSON.stringify(failure, null, 2) + "\n", { mode: 0o600, flag: "wx" });
      await rename(temporary, path);
    } finally { await rm(temporary, { force: true }); }
  }

  async clear(key: FailureKey): Promise<void> { await rm(this.path(key), { force: true }); }
}
