import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { REQUESTER_PROFILE_DEFAULT_MODE, requesterProfileAnalysisModeSchema } from "../domain/requester-profile.js";

export const DEFAULT_PLATFORM_SYNC_CONFIG_PATH = fileURLToPath(
  new URL("../../config/platform-sync.local.json", import.meta.url),
);

const syncTaskToggleSchema = z.object({
  enabled: z.boolean().default(true),
  intervalMinutes: z.number().int().min(1).max(1440).optional(),
});

const shadowTaskSchema = z.object({
  enabled: z.boolean().default(false),
  intervalMinutes: z.number().int().min(1).max(1440).optional(),
  settleMinutes: z.number().int().min(1).max(10080).optional(),
  batchLimit: z.number().int().min(1).max(50).optional(),
  summaryTimeoutSeconds: z.number().int().min(30).max(1800).optional(),
  // Backward-compatible reads for existing local configs. New configs use
  // summaryTimeoutSeconds because the shared Ticket Summary provider is
  // selectable between DeepSeek and ZCode.
  deepSeekTimeoutSeconds: z.number().int().min(30).max(1800).optional(),
  acpTimeoutSeconds: z.number().int().min(30).max(1800).optional(),
});

export const larkThreadTicketsTaskSchema = z.object({
  enabled: z.boolean().default(false),
  intervalMinutes: z.number().int().min(1).max(1440).default(1),
  batchLimit: z.number().int().min(1).max(50).default(5),
  sources: z.array(z.object({
    chatId: z.string().trim().min(1),
    clientChatId: z.string().regex(/^[1-9]\d*$/).optional(),
    baseId: z.string().trim().min(1),
    tableId: z.string().trim().min(1),
    // Omit for new topics only, starting at the first worker scan.
    startAt: z.iso.datetime({ offset: true }).optional(),
  })).default([]),
});

export const larkTicketDoneReactionTaskSchema = z.object({
  enabled: z.boolean().default(false),
  intervalMinutes: z.number().int().min(1).max(1440).default(10),
  overlapMinutes: z.number().int().min(0).max(1440).default(5),
  targetStatus: z.string().trim().min(1).max(120).default("Finish"),
});

const odooShTaskSchema = z.object({
  enabled: z.boolean().default(true),
  notificationEnvironments: z.array(z.enum(["eu", "uk", "us"])).default(["eu"]),
  intervalMinutes: z.number().int().min(1).max(1440).default(30),
  chatId: z.string().trim().min(1).default("oc_a50cf5c83845e52e007b0394ad3e4470"),
  syncFailureThreshold: z.number().int().positive().default(3),
  authFailureNotification: z.object({
    enabled: z.boolean().default(false),
    chatId: z.string().trim().min(1).optional(),
    recipientGithubLogins: z.array(z.string().trim().min(1)).default([]),
  }).default({ enabled: false, recipientGithubLogins: [] }),
});
const messageDeliveryTaskSchema = z.object({
  enabled: z.boolean().default(true),
  pollIntervalSeconds: z.number().int().min(1).max(3600).default(30),
  maxAttempts: z.number().int().min(1).max(20).default(3),
  retryDelaySeconds: z.number().int().min(1).max(86400).default(60),
  sendTimeoutSeconds: z.number().int().min(1).max(300).default(10),
  batchSize: z.number().int().min(1).max(1000).default(10),
});

export const requesterProfilesTaskSchema = z.object({
  mode: requesterProfileAnalysisModeSchema.default(REQUESTER_PROFILE_DEFAULT_MODE),
  enabled: z.boolean().default(false),
  scopeKey: z.string().trim().min(1).max(200),
  baseId: z.string().trim().min(1),
  tableId: z.string().trim().min(1),
}).strict();

const sourceId = z.string().trim().min(1).max(200);
export const larkApprovalTaskSchema = z.object({
  enabled: z.boolean().default(false),
  intervalMinutes: z.number().int().min(1).max(1440).default(10),
  tenantKey: sourceId,
  approvalCode: sourceId,
  startAt: z.iso.datetime({ offset: true }),
  historyBefore: z.iso.datetime({ offset: true }).optional(),
  tickets: z.object({ baseId: sourceId, tableId: sourceId }).strict().optional(),
  meegle: z.array(z.object({ projectKey: sourceId, workItemTypeKeys: z.array(sourceId).min(1) }).strict()).default([]),
  // Accept old deployments during cutover, but discard personal grants before use.
  readers: z.unknown().optional(),
}).strict().transform(({ readers: _legacy, ...task }) => task);
export type LarkApprovalTask = z.infer<typeof larkApprovalTaskSchema>;

const platformSyncSchedulerSchema = z.object({
  enabled: z.boolean().default(false),
  pollIntervalSeconds: z.number().int().min(5).max(300).default(30),
  concurrency: z.number().int().min(1).max(8).default(2),
  leaseSeconds: z.number().int().min(60).max(3600).default(1200),
  intervalsMinutes: z.object({
    lark: z.number().int().min(1).max(1440).default(10),
    meegle: z.number().int().min(1).max(1440).default(15),
    github: z.number().int().min(1).max(1440).default(10),
  }).default({ lark: 10, meegle: 15, github: 10 }),
  tasks: z.object({
    lark: syncTaskToggleSchema.default({ enabled: true }),
    meegle: syncTaskToggleSchema.default({ enabled: true }),
    github: syncTaskToggleSchema.default({ enabled: true }),
    shadow: shadowTaskSchema.default({ enabled: false }),
    requesterProfiles: requesterProfilesTaskSchema.optional(),
    larkThreadTickets: larkThreadTicketsTaskSchema.optional(),
    larkTicketDoneReaction: larkTicketDoneReactionTaskSchema.optional(),
    larkApprovals: larkApprovalTaskSchema.optional(),
    odooSh: odooShTaskSchema.optional(),
    messageDelivery: messageDeliveryTaskSchema.optional(),
  }).default({
    lark: { enabled: true },
    meegle: { enabled: true },
    github: { enabled: true },
    shadow: { enabled: false },
  }),
}).default({
  enabled: false,
  pollIntervalSeconds: 30,
  concurrency: 2,
  leaseSeconds: 1200,
  intervalsMinutes: { lark: 10, meegle: 15, github: 10 },
  tasks: {
    lark: { enabled: true },
    meegle: { enabled: true },
    github: { enabled: true },
    shadow: { enabled: false },
  },
});

const platformSyncConfigSchema = z.object({
  meegle: z.array(z.object({
    projectKey: z.string().min(1),
    workItemTypeKeys: z.array(z.string().min(1)).min(1).optional(),
    sourceUpdatedAtMqlFieldNames: z.record(z.string().min(1), z.string().min(1)).default({}),
  })).default([]),
  github: z.array(z.object({
    owner: z.string().min(1),
    repo: z.string().min(1),
  })).default([]),
  larkBase: z.array(z.object({
    baseId: z.string().min(1),
    tableId: z.string().min(1),
    larkBaseUrl: z.string().url().optional(),
    titleFieldName: z.string().min(1).optional(),
    statusFieldName: z.string().min(1).optional(),
    sourceUpdatedAtFieldName: z.string().min(1).default("最后更新时间"),
  })).default([]),
  scheduler: platformSyncSchedulerSchema,
}).superRefine((value, context) => {
  const approvals = value.scheduler.tasks.larkApprovals;
  if (value.meegle.length + value.github.length + value.larkBase.length === 0 && !approvals) {
    context.addIssue({
      code: "custom",
      message: "At least one Meegle, GitHub, or Lark Base target is required",
    });
  }
  if (approvals?.tickets && !value.larkBase.some(t =>
    t.baseId === approvals.tickets!.baseId && t.tableId === approvals.tickets!.tableId)) {
    context.addIssue({ code: "custom", message: "Approval tickets require a configured Lark Base target" });
  }
  if (approvals?.meegle.some(m => !value.meegle.some(t =>
    t.projectKey === m.projectKey && m.workItemTypeKeys.every(k => !t.workItemTypeKeys || t.workItemTypeKeys.includes(k))))) {
    context.addIssue({ code: "custom", message: "Approval work items require a configured Meegle scope" });
  }
  const requesterProfiles = value.scheduler.tasks.requesterProfiles;
  if (requesterProfiles && !value.larkBase.some(target => target.baseId === requesterProfiles.baseId && target.tableId === requesterProfiles.tableId)) {
    context.addIssue({ code: "custom", path: ["scheduler", "tasks", "requesterProfiles"], message: "Requester profiles require an explicitly configured Lark Base target" });
  }
  const task = value.scheduler.tasks.larkThreadTickets;
  if (value.scheduler.tasks.larkTicketDoneReaction?.enabled && value.larkBase.length === 0) {
    context.addIssue({ code: "custom", path: ["scheduler", "tasks", "larkTicketDoneReaction"], message: "Done reactions require a Lark Base target" });
  }
  if (task?.enabled && task.sources.length === 0) {
    context.addIssue({ code: "custom", path: ["scheduler", "tasks", "larkThreadTickets", "sources"], message: "Enabled thread intake requires a source chat and Base target" });
  }
  const chats = new Set<string>();
  for (const source of task?.sources ?? []) {
    if (chats.has(source.chatId) || !value.larkBase.some((target) => target.baseId === source.baseId && target.tableId === source.tableId)) {
      context.addIssue({ code: "custom", path: ["scheduler", "tasks", "larkThreadTickets", "sources"], message: "Each chat must have one configured Lark Base target" });
    }
    chats.add(source.chatId);
  }
});

export type PlatformSyncConfig = z.infer<typeof platformSyncConfigSchema>;


export async function readPlatformSyncConfig(path: string): Promise<PlatformSyncConfig> {
  let source: string;
  try {
    source = await readFile(path, "utf8");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Unable to read platform sync config at ${path}: ${message}`);
  }

  try {
    return parsePlatformSyncConfig(JSON.parse(source));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Invalid platform sync config at ${path}: ${message}`);
  }
}

/** The team's Ticket tables. Deployment configuration owns this scope, never a request; a missing or invalid file throws. */
export async function readTicketTables(path = process.env.PLATFORM_SYNC_CONFIG_PATH || DEFAULT_PLATFORM_SYNC_CONFIG_PATH) {
  return (await readPlatformSyncConfig(path)).larkBase.map(({ baseId, tableId }) => ({ baseId, tableId }));
}

// Server needs only scheduler settings, including deployments without platform targets.
export async function readPlatformSyncSchedulerConfig(path = process.env.PLATFORM_SYNC_CONFIG_PATH || DEFAULT_PLATFORM_SYNC_CONFIG_PATH) {
  let source: string;
  try {
    source = await readFile(path, "utf8");
  } catch (error) {
    if (path === DEFAULT_PLATFORM_SYNC_CONFIG_PATH && !process.env.PLATFORM_SYNC_CONFIG_PATH
      && (error as NodeJS.ErrnoException).code === "ENOENT") {
      return platformSyncSchedulerSchema.parse({ enabled: false });
    }
    throw error;
  }
  return z.object({ scheduler: platformSyncSchedulerSchema }).parse(JSON.parse(source)).scheduler;
}

export function resolveLarkApprovalTask(scheduler: PlatformSyncConfig["scheduler"]) {
  const task = scheduler.tasks.larkApprovals;
  // A disabled listener still supports authenticated reads and explicit sync commands.
  return task && { ...task, enabled: scheduler.enabled && task.enabled };
}

export function resolveBackgroundTaskConfig(scheduler: PlatformSyncConfig["scheduler"]) {
  const odooSh = odooShTaskSchema.parse(scheduler.tasks.odooSh ?? {});
  const messageDelivery = messageDeliveryTaskSchema.parse(scheduler.tasks.messageDelivery ?? {});
  return {
    odooSh: {
      ...odooSh,
      enabled: scheduler.enabled && odooSh.enabled,
      authFailureNotification: {
        ...odooSh.authFailureNotification,
        enabled: scheduler.enabled && odooSh.enabled && odooSh.authFailureNotification.enabled,
        chatId: odooSh.authFailureNotification.chatId ?? odooSh.chatId,
      },
    },
    messageDelivery: { ...messageDelivery, enabled: scheduler.enabled && messageDelivery.enabled },
  };
}


export function parsePlatformSyncConfig(input: unknown): PlatformSyncConfig {
  return platformSyncConfigSchema.parse(input);
}
