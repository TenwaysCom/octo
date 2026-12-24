import { z } from "zod";

const timestampQuerySchema = z.string().trim().min(1).max(80)
  .refine((value) => !Number.isNaN(Date.parse(value)), "Expected an ISO-8601 timestamp.")
  .transform((value) => new Date(value).toISOString());

const stringListQuerySchema = z.preprocess((value) => {
  if (value === undefined) return undefined;
  const values = Array.isArray(value) ? value : [value];
  return values.flatMap((item) => typeof item === "string" ? item.split(",") : [item]);
}, z.array(z.string().trim().min(1).max(200)).min(1).max(50).optional())
  .transform((values) => values && [...new Set(values)]);

export const platformDataListQuerySchema = z.object({
  q: z.string().trim().min(1).max(200).optional(),
  limit: z.coerce.number().int().min(1).max(1000).optional().default(1000),
  offset: z.coerce.number().int().min(0).max(1_000_000).optional().default(0),
  status: stringListQuerySchema,
  sprint: stringListQuerySchema,
  project: stringListQuerySchema,
  priority: stringListQuerySchema,
  responsible: stringListQuerySchema,
  requester: stringListQuerySchema,
  relatedPerson: stringListQuerySchema,
  workitemType: stringListQuerySchema,
  quickFilter: z.enum(["in-progress", "unclassified", "unsynced", "ai-output", "ai-missing", "my-evals"]).optional(),
  hasAiOutput: z.enum(["true"]).optional().transform((value) => value === "true"),
  subscribed: z.enum(["true"]).optional().transform((value) => value === "true"),
  withoutSprint: z.enum(["true"]).optional().transform((value) => value === "true"),
  createdAfter: timestampQuerySchema.optional(),
  createdBefore: timestampQuerySchema.optional(),
  sourceUpdatedAtAfter: timestampQuerySchema.optional(),
  sourceUpdatedAtBefore: timestampQuerySchema.optional(),
  issueType: stringListQuerySchema,
  repo: stringListQuerySchema,
  label: stringListQuerySchema,
  reviewer: stringListQuerySchema,
}).superRefine((value, context) => {
  if (value.createdAfter && value.createdBefore && value.createdAfter > value.createdBefore) {
    context.addIssue({ code: "custom", message: "createdAfter must not be later than createdBefore.", path: ["createdAfter"] });
  }
  if (value.sourceUpdatedAtAfter && value.sourceUpdatedAtBefore && value.sourceUpdatedAtAfter > value.sourceUpdatedAtBefore) {
    context.addIssue({ code: "custom", message: "sourceUpdatedAtAfter must not be later than sourceUpdatedAtBefore.", path: ["sourceUpdatedAtAfter"] });
  }
});

export type PlatformDataListQuery = z.infer<typeof platformDataListQuerySchema>;

export const githubPullRequestPreviewQuerySchema = z.object({
  owner: z.string().trim().min(1).max(100).regex(/^[A-Za-z0-9_.-]+$/),
  repo: z.string().trim().min(1).max(100).regex(/^[A-Za-z0-9_.-]+$/),
  pullNumber: z.coerce.number().int().positive(),
});

const meegleWorkitemRefSchema = z.object({
  projectKey: z.string().trim().min(1).max(200),
  workItemTypeKey: z.string().trim().min(1).max(200),
  workItemId: z.string().trim().regex(/^\d+$/).max(40),
});

export const meeglePullRequestCandidatesQuerySchema = meegleWorkitemRefSchema;

export const linkMeeglePullRequestBodySchema = meegleWorkitemRefSchema.extend({
  owner: z.string().trim().min(1).max(100).regex(/^[A-Za-z0-9_.-]+$/),
  repo: z.string().trim().min(1).max(100).regex(/^[A-Za-z0-9_.-]+$/),
  pullNumber: z.number().int().positive(),
  actionRunId: z.string().trim().min(1).max(128),
});

const platformDataPagerSchema = z.object({
  offset: z.number().int().nonnegative(),
  limit: z.number().int().positive(),
  total: z.number().int().nonnegative(),
  hasMore: z.boolean(),
  nextOffset: z.number().int().nonnegative().optional(),
});

const platformDataItemsSchema = z.object({
  items: z.array(z.unknown()),
  pager: platformDataPagerSchema,
});

const odooShBuildSchema = z.object({
  environment: z.enum(["eu", "uk", "us"]),
  status: z.string(),
  result: z.string(),
});

const meeglePullRequestCandidateSchema = z.object({
  owner: z.string(),
  repo: z.string(),
  pullNumber: z.number().int().positive(),
  title: z.string(),
  htmlUrl: z.string().url(),
  state: z.literal("open"),
  isDraft: z.boolean(),
  authorLogin: z.string().optional(),
  headRef: z.string().optional(),
  baseRef: z.string().optional(),
});

export const meeglePullRequestCandidatesResponseSchema = z.object({
  repository: z.object({ owner: z.string(), repo: z.string() }),
  candidates: z.array(meeglePullRequestCandidateSchema.extend({ linked: z.boolean() })),
});

export const linkMeeglePullRequestResponseSchema = z.object({
  actionRunId: z.string(),
  marker: z.string(),
  titleUpdated: z.boolean(),
  pullRequest: meeglePullRequestCandidateSchema,
});

const githubLinkedMeegleWorkitemSchema = z.object({
  projectKey: z.string(),
  projectName: z.string().optional(),
  workItemTypeKey: z.string(),
  workItemId: z.string(),
  workItemKey: z.string().optional(),
  title: z.string(),
  workItemType: z.string().optional(),
  status: z.string().optional(),
  sprint: z.string().optional(),
  version: z.string().optional(),
});

const meegleRelatedPeopleSchema = z.array(z.object({
  roleKey: z.string(),
  roleName: z.string(),
  members: z.array(z.object({
    memberKey: z.string(),
    name: z.string(),
  })),
}));

const meegleRelatedPersonOptionsSchema = z.array(z.object({
  memberKey: z.string(),
  name: z.string(),
  roleNames: z.array(z.string()),
}));

const meegleDateOrDateTimeSchema = z.union([
  z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  z.string().datetime(),
]);
const meegleSourceUpdatedAtSchema = z.union([
  z.string().regex(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/),
  z.string().datetime(),
]);

const meegleWorkitemSchema = z.object({
  projectKey: z.string(),
  projectName: z.string().optional(),
  workItemTypeKey: z.string(),
  workItemId: z.string(),
  workItemKey: z.string().optional(),
  title: z.string(),
  workItemType: z.string().optional(),
  statusKey: z.string().optional(),
  status: z.string().optional(),
  subStageKey: z.string().optional(),
  subStage: z.string().optional(),
  sprintId: z.string().optional(),
  sprint: z.string().optional(),
  version: z.string().optional(),
  system: z.string().optional(),
  bugs: z.array(z.string()).optional(),
  relatedPeople: meegleRelatedPeopleSchema.default([]),
  githubPullRequests: z.array(z.object({
    owner: z.string(),
    repo: z.string(),
    pullNumber: z.number().int().positive(),
    title: z.string(),
    htmlUrl: z.string().url(),
    headRef: z.string().optional(),
    baseRef: z.string().optional(),
    state: z.string(),
    isDraft: z.boolean(),
    odooShBuilds: z.array(odooShBuildSchema),
  })),
  assignee: z.string().optional(),
  priority: z.string().optional(),
  createdAt: z.string().datetime().optional(),
  addToCycleTime: z.string().datetime().optional(),
  currentNodeStartTime: z.string().datetime().optional(),
  itemStartTime: meegleDateOrDateTimeSchema.optional(),
  itemFinishTime: meegleDateOrDateTimeSchema.optional(),
  sourceUpdatedAt: meegleSourceUpdatedAtSchema.optional(),
  syncedAt: z.string(),
});

const includeSource = z.literal("true").optional().transform((value) => value === "true");
export const meegleWorkitemPreviewQuerySchema = meegleWorkitemRefSchema.extend({
  projectKey: z.string().max(200).regex(/^[a-zA-Z0-9_-]+$/),
  workItemTypeKey: z.string().max(200).regex(/^[a-zA-Z0-9_-]+$/),
  comments: includeSource,
  tickets: includeSource,
  documents: includeSource,
}).strict();

export const meegleDocumentQuerySchema = meegleWorkitemPreviewQuerySchema
  .omit({ comments: true, tickets: true, documents: true })
  .extend({ mode: z.enum(["access", "visible", "scan"]) }).strict();

export const meegleDocumentResponseSchema = z.union([
  meegleWorkitemRefSchema.extend({ mode: z.enum(["access", "visible"]) }).strict(),
  meegleWorkitemRefSchema.extend({
    mode: z.literal("scan"),
    partial: z.boolean(),
    truncated: z.literal(true).optional(),
    links: z.array(z.object({
      url: z.string().url().max(4096), label: z.string().max(160),
      sources: z.array(z.enum(["description", "prd", "comment"])).min(1).max(3),
    })).max(50),
  }).strict(),
]);

export const meegleWorkitemPreviewResponseSchema = meegleWorkitemSchema.extend({
  githubPullRequests: z.array(meegleWorkitemSchema.shape.githubPullRequests.element.omit({ odooShBuilds: true })),
  detail: z.object({
    source: z.enum(["live", "snapshot"]),
    url: z.string().url(),
    systemLabels: z.array(z.string()),
    regions: z.array(z.enum(["eu", "uk", "us"])),
    description: z.string().optional(),
    storySummary: z.string().optional(),
    acceptanceCriteria: z.string().optional(),
    techSummary: z.string().optional(),
    stepsToReproduce: z.string().optional(),
    expectedResult: z.string().optional(),
    actualResult: z.string().optional(),
    comments: z.array(z.object({
      text: z.string(), createdAt: z.string().optional(), author: z.string().optional(),
    })).optional(),
    tickets: z.array(z.object({
      baseId: z.string(), tableId: z.string(), recordId: z.string(), ticketNumber: z.string().optional(),
      title: z.string(), status: z.string().optional(), description: z.string().optional(), syncedAt: z.string(),
    })).optional(),
    documents: z.array(z.object({ url: z.string().url(), text: z.string() })).optional(),
    unavailable: z.array(z.string()).optional(),
    truncated: z.array(z.string()).optional(),
    linkOnly: z.array(z.string()).optional(),
  }),
});

const meegleSprintDetailsSchema = z.array(z.object({
    projectKey: z.string(),
    projectName: z.string().optional(),
    sprintId: z.string(),
    name: z.string(),
    statusKey: z.string().optional(),
    status: z.string().optional(),
    description: z.string().optional(),
    startAt: z.string().datetime().optional(),
    endAt: z.string().datetime().optional(),
    sourceUpdatedAt: meegleSourceUpdatedAtSchema.optional(),
    syncedAt: z.string().datetime(),
  }));

const meegleSprintWorkitemsSchema = z.array(meegleWorkitemSchema.extend({
    sprintId: z.string(),
    sprint: z.string(),
    membershipRemovedAt: z.string().datetime().optional(),
    membershipSource: z.enum(["historical_inferred", "incremental_observed"]),
    membershipClass: z.enum(["carryover", "planned", "after_cycle", "unknown"]),
    membershipClassEstimated: z.boolean(),
    carryoverToSprintId: z.string().optional(),
    carryoverToSprintName: z.string().optional(),
    carriedOverFromSprintId: z.string().optional(),
    carriedOverFromSprintName: z.string().optional(),
  }));

export const meegleWorkitemListResponseSchema = z.object({
  items: z.array(meegleWorkitemSchema),
  sprints: z.array(z.string()),
  relatedPersonOptions: meegleRelatedPersonOptionsSchema.default([]),
  pager: platformDataPagerSchema,
});

export const meegleSprintHistoryResponseSchema = z.object({
  sprintDetails: meegleSprintDetailsSchema,
  sprintWorkitems: meegleSprintWorkitemsSchema,
});

export const githubPullRequestListResponseSchema = z.object({
  items: z.array(z.object({
    owner: z.string(),
    repo: z.string(),
    pullNumber: z.number().int().positive(),
    title: z.string(),
    state: z.string(),
    htmlUrl: z.string().url(),
    authorLogin: z.string().optional(),
    mergedBy: z.string().optional(),
    reviewers: z.array(z.string()).optional(),
    labels: z.array(z.string()).optional(),
    headRef: z.string().optional(),
    baseRef: z.string().optional(),
    isDraft: z.boolean(),
    meegleIds: z.array(z.string()),
    sourceUpdatedAt: z.string().optional(),
    syncedAt: z.string(),
    odooShBuildState: z.enum(["ready", "refreshing", "unavailable", "unmapped"]).optional(),
    odooShBuildStale: z.boolean().optional(),
    odooShBuilds: z.array(odooShBuildSchema),
  })),
  pager: platformDataPagerSchema,
});

export const githubPullRequestPreviewResponseSchema = z.object({
  owner: z.string(),
  repo: z.string(),
  pullNumber: z.number().int().positive(),
  title: z.string(),
  description: z.string().optional(),
  state: z.string(),
  htmlUrl: z.string().url(),
  authorLogin: z.string().optional(),
  mergedBy: z.string().optional(),
  reviewers: z.array(z.string()).optional(),
  labels: z.array(z.string()).optional(),
  headRef: z.string().optional(),
  baseRef: z.string().optional(),
  isDraft: z.boolean(),
  meegleIds: z.array(z.string()),
  meegleWorkitems: z.array(githubLinkedMeegleWorkitemSchema),
  sourceUpdatedAt: z.string().optional(),
  syncedAt: z.string(),
  odooShBuildState: z.enum(["ready", "refreshing", "unavailable", "unmapped"]).optional(),
  odooShBuildStale: z.boolean().optional(),
  odooShBuilds: z.array(odooShBuildSchema),
});

export function parsePlatformDataListResponse(kind: "lark-tickets" | "meegle-workitems" | "github-pull-requests", data: unknown) {
  if (kind === "meegle-workitems") {
    return meegleWorkitemListResponseSchema.parse(data);
  }
  if (kind === "github-pull-requests") {
    return githubPullRequestListResponseSchema.parse(data);
  }
  return platformDataItemsSchema.parse(data);
}
