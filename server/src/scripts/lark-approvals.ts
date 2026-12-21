import "dotenv/config";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { z } from "zod";
import { MeegleShellClient } from "../adapters/meegle/meegle-shell-client.js";
import { createPostgresDatabase, getDefaultPostgresUri } from "../adapters/postgres/database.js";
import { PostgresLarkApprovalStore } from "../adapters/postgres/lark-approval-store.js";
import { PostgresPlatformSyncCheckpointStore } from "../adapters/postgres/platform-sync-checkpoint-store.js";
import { preparePostgresConnection } from "../adapters/postgres/ssh-tunnel.js";
import { createApprovalEventHealth } from "../application/services/approval-event-health.js";
import { approvalFlowChanges } from "../application/services/approval-flow-changes.js";
import { backfillApprovalLinks } from "../application/services/approval-links.js";
import { createLarkApprovalSyncRuntime } from "../application/services/lark-approval-sync.factory.js";
import { approvalScopeKey, isApprovalCheckpointPartial } from "../application/services/lark-approval-sync.service.js";
import { DEFAULT_PLATFORM_SYNC_CONFIG_PATH, readPlatformSyncConfig, resolveLarkApprovalTask } from "../config/platform-sync-config.js";

export function approvalOptions(args: string[]) {
  const { values } = parseArgs({ args, options: {
    mode: { type: "string", default: "preview" }, to: { type: "string" },
    hours: { type: "string" }, "instance-code": { type: "string" },
    "read-meegle": { type: "boolean" },
  } });
  const to = z.iso.datetime({ offset: true }).optional();
  return z.discriminatedUnion("mode", [
    z.strictObject({ mode: z.enum(["preview", "apply"]), "read-meegle": z.boolean().optional() }),
    z.strictObject({ mode: z.literal("sync"), to }),
    z.strictObject({ mode: z.literal("full"), to }),
    z.strictObject({ mode: z.literal("refresh"), "instance-code": z.string().max(200).regex(/^[a-zA-Z0-9_-]+$/) }),
    z.strictObject({ mode: z.literal("changes"), to,
      hours: z.string().regex(/^[1-9]\d*$/).pipe(z.coerce.number<string>().int()).default(3) }),
  ]).parse(values);
}

async function main() {
  const options = approvalOptions(process.argv.slice(2));
  const config = await readPlatformSyncConfig(process.env.PLATFORM_SYNC_CONFIG_PATH || DEFAULT_PLATFORM_SYNC_CONFIG_PATH);
  const task = resolveLarkApprovalTask(config.scheduler);
  if (!task || !getDefaultPostgresUri()) throw new Error("APPROVAL_CONFIG_REQUIRED");
  const connection = await preparePostgresConnection(getDefaultPostgresUri());
  const db = createPostgresDatabase(connection.postgresUri);
  try {
    // In particular, preview must not trigger schema initialization.
    if (options.mode === "full" || options.mode === "sync") {
      return await createLarkApprovalSyncRuntime({ db, config }).runOnce({ full: options.mode === "full", to: options.to });
    }
    if (options.mode === "refresh") {
      return await createLarkApprovalSyncRuntime({ db, config }).refresh(options["instance-code"]);
    }
    const checkpoint = await new PostgresPlatformSyncCheckpointStore(db).get("lark", approvalScopeKey(task));
    const store = new PostgresLarkApprovalStore(db);
    if (options.mode === "changes") {
      const events = task.enabled ? await createApprovalEventHealth(db, task).read().catch(() => undefined) : undefined;
      return approvalFlowChanges({ task, checkpoint, events, flows: await store.listFlows(task), hours: options.hours, to: options.to });
    }
    if (!task.historyBefore || !task.tickets) throw new Error("HISTORY_SCOPE_REQUIRED");
    const apply = options.mode === "apply";
    const incomplete = isApprovalCheckpointPartial(checkpoint) ||
      Date.parse(checkpoint!.watermarkUpdatedAt!) < Date.parse(task.historyBefore);
    if (apply && incomplete) throw new Error("INCOMPLETE_HISTORY_SOURCES");
    const approvals = await store.list(task);
    const result = await backfillApprovalLinks({ db, config: task, approvals, apply,
      meegleClient: options["read-meegle"] ? new MeegleShellClient() : undefined });
    return { mode: options.mode, totals: result.totals, unresolvedTickets: result.unresolvedTickets,
      partial: incomplete || result.partial, stale: result.stale };
  } finally {
    await db.destroy();
    await connection.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then(result => process.stdout.write(JSON.stringify(result) + "\n")).catch(error => {
    const allowed = ["APPROVAL_CONFIG_REQUIRED", "HISTORY_SCOPE_REQUIRED", "INCOMPLETE_HISTORY_SOURCES",
      "APPROVAL_INVALID_RANGE", "APPROVAL_SYNC_REQUIRED"];
    const code = allowed.includes(error.message) ? error.message : error instanceof z.ZodError ? "INVALID_OPTIONS" : "APPROVAL_COMMAND_FAILED";
    process.stderr.write(code + "\n");
    process.exitCode = 1;
  });
}
