import { richText } from "./meegle-rich-text.js";
import { logger } from "../../logger.js";
import { normalizeTimestamp } from "../../utils/normalize-timestamp.js";
import { resolveMeegleSourceUpdatedAt } from "./meegle-source-updated-at.js";

const clientLogger = logger.child({ module: "meegle-client" });

/**
 * Meegle OpenAPI Client
 *
 * TypeScript implementation based on project-oapi-sdk-golang
 * Provides workitem CRUD, catalog discovery, and user operations
 *
 * API Paths and patterns follow: github.com/larksuite/project-oapi-sdk-golang
 */

// ==================== API Path Constants ====================
// Based on project-oapi-sdk-golang/service/workitem/api.go

const API_PATH_CREATE_WORKITEM = "/open_api/:project_key/work_item/create";
const API_PATH_UPDATE_WORKITEM = "/open_api/:project_key/work_item/:work_item_type_key/:work_item_id";
const API_PATH_DELETE_WORKITEM = "/open_api/:project_key/work_item/:work_item_type_key/:work_item_id";
const API_PATH_ABORT_WORKITEM = "/open_api/:project_key/work_item/:work_item_type_key/:work_item_id/abort";
const API_PATH_QUERY_WORKITEM = "/open_api/:project_key/work_item/:work_item_type_key/query";
const API_PATH_FILTER_WORKITEM = "/open_api/:project_key/work_item/filter";
const API_PATH_FILTER_WORKITEM_ACROSS_PROJECT = "/open_api/work_items/filter_across_project";
const API_PATH_GET_WORKITEM_META = "/open_api/:project_key/work_item/:work_item_type_key/meta";
const API_PATH_WORKFLOW_QUERY = "/open_api/:project_key/work_item/:work_item_type_key/:work_item_id/workflow/query";
const API_PATH_WBS_VIEW = "/open_api/:project_key/work_item/:work_item_type_key/:work_item_id/wbs_view";
const API_PATH_NODE_OPERATE = "/open_api/:project_key/workflow/:work_item_type_key/:work_item_id/node/:node_id/operate";
const API_PATH_NODE_UPDATE = "/open_api/:project_key/workflow/:work_item_type_key/:work_item_id/node/:node_id";
const API_PATH_NODE_STATE_CHANGE = "/open_api/:project_key/workflow/:work_item_type_key/:work_item_id/node/state_change";
const API_PATH_CREATE_TASK = "/open_api/:project_key/work_item/:work_item_type_key/:work_item_id/workflow/task";
const API_PATH_GET_TASKS = "/open_api/:project_key/work_item/:work_item_type_key/:work_item_id/workflow/task";
const API_PATH_UPDATE_TASK = "/open_api/:project_key/work_item/:work_item_type_key/:work_item_id/workflow/:node_id/task/:task_id";
const API_PATH_GET_SPACES = "/open_api/projects";
const API_PATH_GET_SPACE_DETAILS = "/open_api/projects/detail";
const API_PATH_GET_USERS = "/open_api/user/query";
const API_PATH_GET_VIEWS = "/open_api/:project_key/fix_view/:view_id";
const API_PATH_UPDATE_FIXED_VIEW = "/open_api/:project_key/story/fix_view/:view_id";
const API_PATH_DELETE_FIXED_VIEW = "/open_api/:project_key/fix_view/:view_id";
const API_PATH_CREATE_FIXED_VIEW = "/open_api/:project_key/story/fix_view";
const API_PATH_LIST_VIEWS = "/open_api/:project_key/view_conf/list";
const API_PATH_COMMENT_CREATE = "/open_api/:project_key/work_item/:work_item_type_key/:work_item_id/comment/create";
const API_PATH_COMMENT_LIST = "/open_api/:project_key/work_item/:work_item_type_key/:work_item_id/comments";
const API_PATH_COMMENT_UPDATE = "/open_api/:project_key/work_item/:work_item_type_key/:work_item_id/comment/:comment_id";
const API_PATH_COMMENT_DELETE = "/open_api/:project_key/work_item/:work_item_type_key/:work_item_id/comment/:comment_id";
const API_PATH_GET_FIELDS = "/open_api/:project_key/field/all";
const API_PATH_GET_WORKFLOW_TEMPLATES = "/open_api/:project_key/template_list/:work_item_type";
const API_PATH_GET_BUSINESS_LINES = "/open_api/:project_key/business/all";
const API_PATH_GET_WORKITEM_TYPES = "/open_api/:project_key/work_item/all-types";
const API_PATH_LIST_WORKITEM_OPERATION_RECORDS = "/open_api/op_record/work_item/list";

// Auth API paths
const API_PATH_GET_AUTH_CODE = "/bff/v2/authen/v1/auth_code";

function replacePathParams(path: string, params: Record<string, string>): string {
  return path.replace(/:(\w+)/g, (match, key) => {
    const value = params[key];
    if (!value) {
      throw new Error(`Missing path parameter: ${key}`);
    }
    return value;
  });
}

// ==================== Data Types ====================

// Based on project-oapi-sdk-golang/service/field/model.go
export interface FieldValuePair {
  field_key: string;
  field_value: unknown;
  target_state?: TargetState;
  field_type_key?: string;
  field_alias?: string;
}

export interface TargetState {
  state_key: string;
  transition_id: number;
}

// Based on project-oapi-sdk-golang/service/common/model.go
export interface UserDetail {
  user_key: string;
  name: string;
  email: string;
  avatar?: string;
  role?: string;
}

// Based on project-oapi-sdk-golang/service/workitem/model.go
export interface WorkItemInfo {
  id: number;
  name: string;
  work_item_type_key: string;
  project_key: string;
  fields: FieldValuePair[];
  created_by: string;
  updated_by: string;
  created_at: number;
  updated_at: number;
}

export interface Pagination {
  page_num: number;
  page_size: number;
  total: number;
  has_more: boolean;
}

// ==================== Request Builders ====================
// Based on project-oapi-sdk-golang/service/workitem/builder.go pattern

interface ApiReq {
  httpMethod: string;
  apiPath: string;
  body?: Record<string, unknown>;
  pathParams: Record<string, string>;
  queryParams: Record<string, string>;
}

interface MeegleServiceContext {
  baseUrl: string;
  userToken: string;
  userKey: string;
  timeout: number;
}

// CreateWorkitem Request Builder
export interface CreateWorkitemRequest {
  projectKey: string;
  workItemTypeKey: string;
  name: string;
  templateId?: number;
  fieldValuePairs?: FieldValuePair[];
  idempotencyKey?: string;
}

function createWorkitemRequestBuilder(input: CreateWorkitemRequest): ApiReq {
  const req: ApiReq = {
    httpMethod: "POST",
    apiPath: API_PATH_CREATE_WORKITEM,
    pathParams: {},
    queryParams: {},
  };

  const body: Record<string, unknown> = {
    work_item_type_key: input.workItemTypeKey,
    name: input.name,
  };

  if (input.templateId !== undefined) {
    body.template_id = input.templateId;
  }

  if (input.fieldValuePairs !== undefined) {
    body.field_value_pairs = input.fieldValuePairs.map((pair) => ({
      field_key: pair.field_key,
      field_value: pair.field_value,
    }));
  }

  req.body = body;
  req.pathParams.project_key = input.projectKey;

  return req;
}

// ==================== Error Types ====================

export class MeegleAPIError extends Error {
  statusCode?: number;
  response?: Record<string, unknown>;

  constructor(
    message: string,
    statusCode?: number,
    response?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "MeegleAPIError";
    this.statusCode = statusCode;
    this.response = response;
  }
}

export class MeegleAuthenticationError extends MeegleAPIError {
  constructor(
    message: string,
    statusCode = 401,
    response?: Record<string, unknown>,
  ) {
    super(message, statusCode, response);
    this.name = "MeegleAuthenticationError";
  }
}

export class MeegleNotFoundError extends MeegleAPIError {
  constructor(
    message: string,
    statusCode = 404,
    response?: Record<string, unknown>,
  ) {
    super(message, statusCode, response);
    this.name = "MeegleNotFoundError";
  }
}

export class MeegleRateLimitError extends MeegleAPIError {
  constructor(
    message: string,
    statusCode = 429,
    response?: Record<string, unknown>,
  ) {
    super(message, statusCode, response);
    this.name = "MeegleRateLimitError";
  }
}

export class MeegleValidationError extends MeegleAPIError {
  constructor(
    message: string,
    statusCode = 422,
    response?: Record<string, unknown>,
  ) {
    super(message, statusCode, response);
    this.name = "MeegleValidationError";
  }
}

// ==================== Client Options ====================

export interface MeegleClientOptions {
  userToken: string;
  userKey: string;
  baseUrl?: string;
  timeout?: number;
  pluginId?: string;
}

export interface MeegleRequestLimiter {
  wait(): Promise<void>;
}

export interface MeegleClientDeps {
  requestLimiter?: MeegleRequestLimiter;
  sleep?: (ms: number) => Promise<void>;
  fetch?: typeof fetch;
  maxRateLimitRetries?: number;
}

export class MeegleMinimumIntervalLimiter implements MeegleRequestLimiter {
  private nextRequestAt = 0;
  private queue = Promise.resolve();

  constructor(
    private readonly minimumIntervalMs: number,
    private readonly now: () => number = Date.now,
    private readonly waitFor: (ms: number) => Promise<void> = delay,
  ) {}

  wait(): Promise<void> {
    const reservation = this.queue.then(async () => {
      const currentTime = this.now();
      const waitMs = Math.max(0, this.nextRequestAt - currentTime);
      this.nextRequestAt = Math.max(this.nextRequestAt, currentTime) + this.minimumIntervalMs;
      if (waitMs > 0) {
        await this.waitFor(waitMs);
      }
    });
    this.queue = reservation.catch(() => undefined);
    return reservation;
  }
}

// ==================== Utility Functions ====================

const DEFAULT_MEEGLE_MIN_REQUEST_INTERVAL_MS = 1_000;
const DEFAULT_MEEGLE_RATE_LIMIT_RETRY_COUNT = 2;
const MAX_MEEGLE_RATE_LIMIT_RETRY_DELAY_MS = 30_000;
let sharedRequestLimiter: MeegleRequestLimiter | undefined;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getPositiveIntegerEnv(name: string, fallback: number): number {
  const value = Number.parseInt(process.env[name] ?? "", 10);
  return Number.isFinite(value) && value >= 0 ? value : fallback;
}

function getSharedRequestLimiter(): MeegleRequestLimiter {
  sharedRequestLimiter ??= new MeegleMinimumIntervalLimiter(
    getPositiveIntegerEnv("MEEGLE_MIN_REQUEST_INTERVAL_MS", DEFAULT_MEEGLE_MIN_REQUEST_INTERVAL_MS),
  );
  return sharedRequestLimiter;
}

function getRetryAfterMs(value: string | null): number | undefined {
  if (!value) {
    return undefined;
  }
  const seconds = Number.parseInt(value, 10);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return seconds * 1_000;
  }
  const timestamp = Date.parse(value);
  return Number.isNaN(timestamp) ? undefined : Math.max(0, timestamp - Date.now());
}

function getRateLimitHeaders(headers: Headers): Record<string, string> {
  return Object.fromEntries(
    ["retry-after", "x-ratelimit-limit", "x-ratelimit-remaining", "x-ratelimit-reset"]
      .flatMap((name) => {
        const value = headers.get(name);
        return value === null ? [] : [[name, value] as const];
      }),
  );
}

function joinUrl(baseUrl: string, path: string): string {
  return new URL(path, `${baseUrl.replace(/\/$/, "")}/`).toString();
}

function generateIdemUUID(): string {
  return crypto.randomUUID();
}

async function parseJson(response: Response): Promise<Record<string, unknown>> {
  try {
    return (await response.json()) as Record<string, unknown>;
  } catch {
    return { text: await response.text() };
  }
}

function handleResponse(response: Response, data: Record<string, unknown>): Record<string, unknown> {
  if (!response.ok) {
    const nestedError = data.err;
    const nestedErrorMessage = typeof nestedError === "object" && nestedError !== null
      ? (nestedError as Record<string, unknown>).msg
      : undefined;
    const error_msg = String(
      data.message ?? data.error ?? data.err_msg ?? nestedErrorMessage ?? `HTTP ${response.status}`,
    );

    if (response.status === 401) {
      throw new MeegleAuthenticationError(error_msg, response.status, data);
    } else if (response.status === 404) {
      throw new MeegleNotFoundError(error_msg, response.status, data);
    } else if (response.status === 429) {
      throw new MeegleRateLimitError(error_msg, response.status, data);
    } else if (response.status === 422) {
      throw new MeegleValidationError(error_msg, response.status, data);
    } else {
      throw new MeegleAPIError(error_msg, response.status, data);
    }
  }

  return data;
}

// ==================== Data Transformers ====================

// Simple data interfaces for response parsing
export interface MeegleUser {
  user_key: string;
  name: string;
  email: string;
  avatar?: string;
  role?: string;
}

export interface MeegleWorkitem {
  id: string;
  key: string;
  name: string;
  type: string;
  workItemType?: string;
  status: string;
  statusKey?: string;
  subStage?: string;
  subStageKey?: string;
  assignee?: string;
  priority?: string;
  createdAt?: string;
  updatedAt?: string;
  fields: Record<string, unknown>;
}

/** `markdown` is for rich-text fields only; Meegle shows Markdown sent as an ordinary value with its raw signs. */
export type MeegleFieldUpdate = { fieldKey: string; fieldValue: unknown } | { fieldKey: string; markdown: string };

export const MEEGLE_CURRENT_OWNER_FIELD_KEY = "current_status_operator";

export interface MeegleOperationRecordContent {
  objectType?: string;
  objectValue?: string;
  objectProperty?: string;
  oldValues: string[];
  newValues: string[];
}

export interface MeegleWorkitemOperationRecord {
  workItemId: string;
  workItemTypeKey: string;
  operationType: string;
  operationTime: string;
  module: string;
  recordContents: MeegleOperationRecordContent[];
}

export type MeegleSyncMappingKind = "workitem_type" | "status" | "sub_stage";

export interface MeegleSyncMapping {
  projectKey: string;
  workItemTypeKey: string;
  kind: MeegleSyncMappingKind;
  sourceKey: string;
  displayValue: string;
}

export interface MeegleComment {
  id: string;
  content: string;
  author: string;
  created_at: string;
}

export interface MeegleSpace {
  project_key: string;
  name: string;
  description?: string;
}

function parseUser(data: Record<string, unknown>): MeegleUser {
  const nameValue = data.name;
  const localizedName = typeof nameValue === "object" && nameValue !== null
    ? (nameValue as Record<string, unknown>).default ||
      (nameValue as Record<string, unknown>).en_us ||
      (nameValue as Record<string, unknown>).zh_cn
    : nameValue;

  return {
    user_key: String(data.user_key || ""),
    name: String(data.name_cn || data.name_en || localizedName || ""),
    email: String(data.email || ""),
    avatar: (data.avatar || data.avatar_url) as string | undefined,
    role: data.role as string | undefined,
  };
}

export function formatMeegleCurrentOwners(value: unknown): string | undefined {
  const record = asRecordValue(value);
  const owners = Array.isArray(value)
    ? value
    : Array.isArray(record?.user_value_list)
      ? record.user_value_list
      : Array.isArray(record?.value)
        ? record.value
        : value === undefined || value === null
          ? []
          : [value];
  const names = owners
    .map(getMeegleUserDisplayName)
    .filter((name): name is string => Boolean(name));
  const uniqueNames = [...new Set(names)];
  return uniqueNames.length > 0 ? uniqueNames.join(", ") : undefined;
}

function getMeegleUserDisplayName(value: unknown): string | undefined {
  if (typeof value === "string" || typeof value === "number") {
    return String(value).trim() || undefined;
  }
  const record = asRecordValue(value);
  if (!record) return undefined;
  for (const candidate of [record.name_cn, record.name_en, record.display_name, record.label]) {
    if (typeof candidate === "string" && candidate.trim()) return candidate.trim();
  }
  if (typeof record.name === "string" && record.name.trim()) return record.name.trim();
  const localizedName = asRecordValue(record.name);
  for (const candidate of [localizedName?.default, localizedName?.zh_cn, localizedName?.en_us]) {
    if (typeof candidate === "string" && candidate.trim()) return candidate.trim();
  }
  return undefined;
}

function findMeegleCurrentOwnerValue(
  data: Record<string, unknown>,
  rawFields: unknown,
): { present: boolean; value?: unknown } {
  const direct = findRecordProperty(data, MEEGLE_CURRENT_OWNER_FIELD_KEY);
  if (direct.present) return direct;

  const rawFieldsRecord = asRecordValue(rawFields);
  if (rawFieldsRecord) {
    const nestedDirect = findRecordProperty(rawFieldsRecord, MEEGLE_CURRENT_OWNER_FIELD_KEY);
    if (nestedDirect.present) return nestedDirect;
  }

  for (const fields of [
    rawFields,
    data.work_item_fields,
    rawFieldsRecord?.work_item_fields,
    rawFieldsRecord?.fields,
  ]) {
    if (!Array.isArray(fields)) continue;
    const field = fields.map(asRecordValue).find((candidate) => (
      candidate?.key === MEEGLE_CURRENT_OWNER_FIELD_KEY
      || candidate?.field_key === MEEGLE_CURRENT_OWNER_FIELD_KEY
    ));
    if (!field) continue;
    return {
      present: true,
      value: Object.prototype.hasOwnProperty.call(field, "value") ? field.value : field.field_value,
    };
  }
  return { present: false };
}

function findRecordProperty(record: Record<string, unknown>, key: string): { present: boolean; value?: unknown } {
  return Object.prototype.hasOwnProperty.call(record, key)
    ? { present: true, value: record[key] }
    : { present: false };
}

function asRecordValue(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

export function parseWorkitem(data: Record<string, unknown>): MeegleWorkitem {
  const id = String(data.id || data.work_item_id || "");
  const key = String(data.key || data.work_item_key || "");
  const name = String(data.name || data.title || "");
  const type = String(data.type || data.work_item_type_key || "");
  const priority = typeof data.priority === "string" ? data.priority : undefined;
  // current_nodes and work_item_status may be nested inside data.fields
  const rawFields = data.fields;
  const rawFieldsRecord = asRecordValue(rawFields);
  const currentOwner = findMeegleCurrentOwnerValue(data, rawFields);
  const assignee = currentOwner.present
    ? formatMeegleCurrentOwners(currentOwner.value)
    : formatMeegleCurrentOwners(data.assignee ?? data.owner);

  // Extract status from multiple possible locations
  // Priority: direct status/state > current_nodes[0].name > work_item_status.state_key
  let status = String(data.status || data.state || "");

  // Try current_nodes[0].name for human-readable status (e.g. "Server Launch")
  if (!status) {
    const currentNodes = (rawFieldsRecord?.current_nodes ?? data.current_nodes) as unknown[] | undefined;
    if (Array.isArray(currentNodes) && currentNodes.length > 0) {
      const firstNode = currentNodes[0] as Record<string, unknown>;
      status = String(firstNode.name || firstNode.id || "");
    }
  }

  // Try work_item_status.state_key as fallback
  if (!status) {
    const workItemStatus = (rawFieldsRecord?.work_item_status ?? data.work_item_status) as Record<string, unknown> | undefined;
    if (workItemStatus && typeof workItemStatus === "object") {
      status = String(workItemStatus.state_key || "");
    }
  }

  // Extract other fields. Meegle detail responses often nest custom fields in
  // data.fields.fields; expose that nested object directly so workflow services
  // can read the field-value-pair array consistently.
  const fields: Record<string, unknown> = {};
  if (Array.isArray(rawFields)) {
    fields.fields = rawFields;
  } else if (rawFieldsRecord) {
    Object.assign(fields, rawFieldsRecord);
  }
  for (const [k, v] of Object.entries(data)) {
    if (!["id", "key", "name", "title", "type", "work_item_type_key", "status", "state", "assignee", "owner", "fields"].includes(k)) {
      fields[k] = v;
    }
  }

  const updatedAt = resolveMeegleSourceUpdatedAt({
    workItemTypeKey: type,
    fields,
    updatedAt: data.updated_at ?? data.updatedAt,
  });
  const workItemAttribute = asRecordValue(rawFieldsRecord?.work_item_attribute ?? data.work_item_attribute);
  const createdAt = normalizeTimestamp(
    data.created_at
      ?? data.createdAt
      ?? data.created
      ?? workItemAttribute?.create_time
      ?? workItemAttribute?.created_at,
  );

  return { id, key, name, type, status, assignee, priority, createdAt, updatedAt, fields };
}

function commentSource(data: Record<string, unknown>) {
  return {
    id: data.id == null ? undefined : String(data.id),
    workItemId: data.work_item_id == null ? undefined : String(data.work_item_id),
    workItemTypeKey: data.work_item_type_key == null ? undefined : String(data.work_item_type_key),
    content: data.content ?? data.body ?? data.comment_content,
    richText: data.doc_rich_text ?? data.rich_text,
  };
}

function parseComment(data: Record<string, unknown>): MeegleComment {
  const authorData = data.author ?? data.creator;
  let author = "";
  if (typeof authorData === "object" && authorData !== null) {
    author = String((authorData as Record<string, unknown>).name || (authorData as Record<string, unknown>).displayName || "");
  } else {
    author = String(authorData || "");
  }

  const created_at = String(data.created_at || data.created || data.createdAt || data.create_time || "");

  return {
    id: String(data.id || ""),
    content: richText(commentSource(data).content),
    author,
    created_at,
  };
}

function parseSpace(data: Record<string, unknown>): MeegleSpace {
  return {
    project_key: String(data.project_key || data.key || ""),
    name: String(data.name || ""),
    description: data.description as string | undefined,
  };
}

/** The error code Meegle puts in the body; 0 is success, undefined means the body has none. */
function responseErrorCode(data: Record<string, unknown>): unknown {
  return data.err_code ?? asRecordValue(data.err)?.code ?? data.code ?? undefined;
}

function checkedItems(data: Record<string, unknown>, keys: string[]): Record<string, unknown>[] {
  const code = responseErrorCode(data);
  if (code !== undefined && Number(code) !== 0) throw new MeegleAPIError("Meegle read denied or failed", 400);
  const payload = data.data ?? data;
  if (!Array.isArray(payload) && !keys.some((key) => Array.isArray(asRecordValue(payload)?.[key]))) {
    throw new MeegleAPIError("Unexpected Meegle response", 502);
  }
  return parseItemsList(payload, keys);
}

function parseItemsList(data: unknown, keys: string[]): Record<string, unknown>[] {
  if (Array.isArray(data)) {
    return data as Record<string, unknown>[];
  }
  if (typeof data === "object" && data !== null) {
    for (const key of keys) {
      const items = (data as Record<string, unknown>)[key];
      if (Array.isArray(items)) {
        return items as Record<string, unknown>[];
      }
    }
  }
  return [];
}

export function parseWorkitemOperationRecord(data: Record<string, unknown>): MeegleWorkitemOperationRecord | undefined {
  const timestamp = normalizeOperationTime(data.operation_time);
  if (!timestamp) return undefined;
  const contents = Array.isArray(data.record_contents) ? data.record_contents : [];
  return {
    workItemId: String(data.work_item_id ?? ""),
    workItemTypeKey: String(data.work_item_type_key ?? ""),
    operationType: String(data.operation_type ?? ""),
    operationTime: timestamp,
    module: String(data.op_record_module ?? ""),
    recordContents: contents.flatMap((content) => {
      if (typeof content !== "object" || content === null || Array.isArray(content)) return [];
      const record = content as Record<string, unknown>;
      const object = typeof record.object === "object" && record.object !== null && !Array.isArray(record.object)
        ? record.object as Record<string, unknown>
        : undefined;
      return [{
        objectType: stringOrUndefined(object?.object_type),
        objectValue: stringOrUndefined(object?.object_value),
        objectProperty: stringOrUndefined(record.object_property),
        oldValues: stringArray(record.old),
        newValues: stringArray(record.new),
      }];
    }),
  };
}

function normalizeOperationTime(value: unknown): string | undefined {
  const timestamp = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(timestamp)) return undefined;
  const date = new Date(timestamp);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.flatMap((item) => typeof item === "string" || typeof item === "number" ? [String(item)] : [])
    : [];
}

function stringOrUndefined(value: unknown): string | undefined {
  return typeof value === "string" || typeof value === "number" ? String(value) : undefined;
}

function recordOrUndefined(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

// ==================== MeegleClient Class ====================
// Based on project-oapi-sdk-golang/client.go pattern

export class MeegleClient {
  private config: MeegleClientOptions;
  private readonly requestLimiter: MeegleRequestLimiter;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly fetchFn: typeof fetch;
  private readonly maxRateLimitRetries: number;

  constructor(options: MeegleClientOptions, deps: MeegleClientDeps = {}) {
    this.config = {
      baseUrl: options.baseUrl || "https://www.meegle.com",
      timeout: options.timeout || 30000,
      userToken: options.userToken,
      userKey: options.userKey,
    };
    this.requestLimiter = deps.requestLimiter ?? getSharedRequestLimiter();
    this.sleep = deps.sleep ?? delay;
    this.fetchFn = deps.fetch ?? fetch;
    this.maxRateLimitRetries = deps.maxRateLimitRetries ?? getPositiveIntegerEnv(
      "MEEGLE_RATE_LIMIT_RETRY_COUNT",
      DEFAULT_MEEGLE_RATE_LIMIT_RETRY_COUNT,
    );
  }

  private getHeaders(
    idempotent = false,
    idempotencyKey?: string,
  ): Record<string, string> {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      "Accept": "application/json",
      "X-PLUGIN-TOKEN": this.config.userToken,
      "X-USER-KEY": this.config.userKey,
    };

    if (idempotent) {
      headers["X-IDEM-UUID"] = idempotencyKey ?? generateIdemUUID();
    }

    return headers;
  }

  private buildUrl(req: ApiReq): string {
    let url = replacePathParams(req.apiPath, req.pathParams);

    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(req.queryParams)) {
      if (value !== undefined && value !== null) {
        params.append(key, String(value));
      }
    }

    const queryString = params.toString();
    if (queryString) {
      url += `?${queryString}`;
    }

    return joinUrl(this.config.baseUrl ?? "https://www.meegle.com", url);
  }

  private async request(
    req: ApiReq,
    idempotent = false,
    idempotencyKey?: string,
  ): Promise<Record<string, unknown>> {
    const url = this.buildUrl(req);
    for (let attempt = 0; ; attempt += 1) {
      await this.requestLimiter.wait();
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), this.config.timeout);

      try {
        clientLogger.debug({ url: url.replace(/\?.*/, ""), method: req.httpMethod, apiPath: req.apiPath, body: req.body, attempt }, "MEEGLE_REQUEST_START");
        const response = await this.fetchFn(url, {
          method: req.httpMethod,
          headers: this.getHeaders(idempotent, idempotencyKey),
          body: req.body ? JSON.stringify(req.body) : undefined,
          signal: controller.signal,
        });

        const data = await parseJson(response);
        clientLogger.debug({
          url: url.replace(/\?.*/, ""),
          statusCode: response.status,
          ok: response.ok,
          attempt,
          rateLimit: getRateLimitHeaders(response.headers),
        }, "MEEGLE_REQUEST_RESPONSE");
        if (response.status === 429 && attempt < this.maxRateLimitRetries) {
          const retryAfterMs = getRetryAfterMs(response.headers.get("retry-after"));
          const waitMs = Math.min(
            retryAfterMs ?? 1_000 * 2 ** attempt,
            MAX_MEEGLE_RATE_LIMIT_RETRY_DELAY_MS,
          );
          clientLogger.warn({
            url: url.replace(/\?.*/, ""),
            apiPath: req.apiPath,
            attempt,
            waitMs,
          }, "MEEGLE_RATE_LIMIT_RETRY");
          await this.sleep(waitMs);
          continue;
        }
        if (!response.ok) {
          clientLogger.warn({ url: url.replace(/\?.*/, ""), statusCode: response.status, response: data }, "MEEGLE_REQUEST_ERROR");
        }
        return handleResponse(response, data);
      } catch (err) {
        if (err instanceof Error && err.name === "AbortError") {
          throw new MeegleAPIError("Request timeout", 408);
        }
        throw err;
      } finally {
        clearTimeout(timeoutId);
      }
    }
  }

  // ==================== Space/Project Methods ====================
  // Based on project-oapi-sdk-golang/service/project/api.go

  async getSpaces(userKey?: string): Promise<MeegleSpace[]> {
    const req: ApiReq = {
      httpMethod: "POST",
      apiPath: API_PATH_GET_SPACES,
      pathParams: {},
      queryParams: {},
      body: { user_key: userKey || this.config.userKey },
    };

    const data = await this.request(req);
    const items = parseItemsList(data.data ?? data, ["items"]);
    return items.map(parseSpace);
  }

  async getSpaceDetails(projectKeys: string[], userKey?: string): Promise<MeegleSpace[]> {
    const req: ApiReq = {
      httpMethod: "POST",
      apiPath: API_PATH_GET_SPACE_DETAILS,
      pathParams: {},
      queryParams: {},
      body: {
        project_keys: projectKeys,
        user_key: userKey || this.config.userKey,
      },
    };

    const data = await this.request(req);
    const items = parseItemsList(data.data ?? data, ["items"]);
    return items.map(parseSpace);
  }

  // ==================== User Methods ====================
  // Based on project-oapi-sdk-golang/service/user/api.go

  async getUsers(userKeys: string[]): Promise<MeegleUser[]> {
    const req: ApiReq = {
      httpMethod: "POST",
      apiPath: API_PATH_GET_USERS,
      pathParams: {},
      queryParams: {},
      body: { user_keys: userKeys },
    };

    const data = await this.request(req);
    const items = parseItemsList(data.data ?? data, ["items"]);
    return items.map(parseUser);
  }

  // ==================== Workitem Methods ====================
  // Based on project-oapi-sdk-golang/service/workitem/api.go

  async createWorkitem(input: CreateWorkitemRequest): Promise<MeegleWorkitem> {
    const req = createWorkitemRequestBuilder(input);
    clientLogger.info({ projectKey: input.projectKey, workItemTypeKey: input.workItemTypeKey, name: input.name, templateId: input.templateId, hasIdempotencyKey: Boolean(input.idempotencyKey) }, "CREATE_WORKITEM START");

    let data: Record<string, unknown>;
    try {
      data = await this.request(req, true, input.idempotencyKey);
    } catch (error) {
      if (error instanceof MeegleRateLimitError) {
        clientLogger.error({
          projectKey: input.projectKey,
          workItemTypeKey: input.workItemTypeKey,
          statusCode: error.statusCode,
          response: error.response,
          message: error.message,
        }, "CREATE_WORKITEM FAIL");
      } else if (error instanceof MeegleAPIError) {
        clientLogger.error({
          projectKey: input.projectKey,
          workItemTypeKey: input.workItemTypeKey,
          statusCode: error.statusCode,
          response: error.response,
          message: error.message,
        }, "CREATE_WORKITEM FAIL");
      } else {
        clientLogger.error({
          projectKey: input.projectKey,
          workItemTypeKey: input.workItemTypeKey,
          message: error instanceof Error ? error.message : String(error),
        }, "CREATE_WORKITEM FAIL");
      }
      throw error;
    }

    // The API returns either:
    // - { data: <number_id> } for create responses (just the workitem ID)
    // - { data: { full_workitem_object } } for other responses
    const responseData = data.data ?? data;

    // If response is just a number (the workitem ID), fetch full details
    if (typeof responseData === "number" || typeof responseData === "string") {
      const workitemId = String(responseData);
      clientLogger.info({ workitemId }, "CREATE_WORKITEM OK numeric_id");
      const workitems = await this.getWorkitemDetails(
        input.projectKey,
        input.workItemTypeKey,
        [workitemId],
      );
      if (workitems.length === 0) {
        throw new Error(`Failed to fetch created workitem ${workitemId}`);
      }
      return workitems[0];
    }

    // Otherwise, parse the full workitem object directly
    const workitemData = responseData as Record<string, unknown>;
    clientLogger.info({ workitemId: workitemData.id ?? workitemData.work_item_id }, "CREATE_WORKITEM OK full_object");
    return parseWorkitem(workitemData);
  }

  /**
   * Throws when Meegle refuses the update, also when it does so with HTTP 200 and an error code in the body.
   * `confirmed` is true only when the answer carries an explicit success code.
   */
  async updateWorkitem(
    projectKey: string,
    workitemType: string,
    workitemId: string,
    updateFields: MeegleFieldUpdate[],
  ): Promise<MeegleWorkitem & { confirmed: boolean }> {
    const req: ApiReq = {
      httpMethod: "PUT",
      apiPath: API_PATH_UPDATE_WORKITEM,
      pathParams: {
        project_key: projectKey,
        work_item_type_key: workitemType,
        work_item_id: workitemId,
      },
      queryParams: {},
      body: {
        update_fields: updateFields.map((f) => ({
          field_key: f.fieldKey,
          ...("markdown" in f ? { field_value_markdown: { markdown: f.markdown } } : { field_value: f.fieldValue }),
        })),
      },
    };

    const data = await this.request(req, true);
    const code = responseErrorCode(data);
    if (code !== undefined && Number(code) !== 0) {
      clientLogger.warn({ projectKey, workitemType, workitemId, response: data }, "UPDATE_WORKITEM REFUSED");
      const reason = asRecordValue(data.err)?.msg || data.err_msg || data.message;
      throw new MeegleAPIError(String(reason || `Meegle error ${String(code)}`), 400, data);
    }
    const workitemData = (data.data ?? data) as Record<string, unknown>;
    return { ...parseWorkitem(workitemData), confirmed: code !== undefined };
  }

  async deleteWorkitem(
    projectKey: string,
    workitemType: string,
    workitemId: string,
  ): Promise<Record<string, unknown>> {
    const req: ApiReq = {
      httpMethod: "DELETE",
      apiPath: API_PATH_DELETE_WORKITEM,
      pathParams: {
        project_key: projectKey,
        work_item_type_key: workitemType,
        work_item_id: workitemId,
      },
      queryParams: {},
    };

    return this.request(req, true);
  }

  async abortWorkitem(
    projectKey: string,
    workitemType: string,
    workitemId: string,
    isAborted: boolean,
    reason?: string,
  ): Promise<Record<string, unknown>> {
    const req: ApiReq = {
      httpMethod: "PUT",
      apiPath: API_PATH_ABORT_WORKITEM,
      pathParams: {
        project_key: projectKey,
        work_item_type_key: workitemType,
        work_item_id: workitemId,
      },
      queryParams: {},
      body: {
        is_aborted: isAborted,
        ...(reason && { reason }),
      },
    };

    return this.request(req, true);
  }

  async getWorkitemDetails(
    projectKey: string,
    workitemType: string,
    workitemIds: string[],
  ): Promise<MeegleWorkitem[]> {
    return this.queryWorkitems(projectKey, workitemType, workitemIds);
  }

  /**
   * The same, and `fields.multi_texts` also holds the document and the Markdown of each rich-text field. Without them
   * Meegle may give only the plain words, which does not show whether there is a picture or a table.
   */
  async getWorkitemsWithRichText(
    projectKey: string,
    workitemType: string,
    workitemIds: string[],
  ): Promise<MeegleWorkitem[]> {
    return this.queryWorkitems(projectKey, workitemType, workitemIds, { need_multi_text: true, need_rich_text_mark_down: true });
  }

  private async queryWorkitems(
    projectKey: string,
    workitemType: string,
    workitemIds: string[],
    expand?: Record<string, boolean>,
  ): Promise<MeegleWorkitem[]> {
    const req: ApiReq = {
      httpMethod: "POST",
      apiPath: API_PATH_QUERY_WORKITEM,
      pathParams: {
        project_key: projectKey,
        work_item_type_key: workitemType,
      },
      queryParams: {},
      body: {
        work_item_ids: workitemIds,
        ...(expand ? { expand } : {}),
      },
    };

    const data = await this.request(req);
    const items = checkedItems(data, ["items", "work_items"]);
    return items.map(parseWorkitem);
  }

  async listWorkitemOperationRecords(
    projectKey: string,
    workitemIds: string[],
  ): Promise<MeegleWorkitemOperationRecord[]> {
    if (workitemIds.length === 0) return [];
    const numericWorkitemIds = workitemIds.map((workitemId) => Number(workitemId));
    if (numericWorkitemIds.some((workitemId) => !Number.isSafeInteger(workitemId))) {
      throw new Error("MEEGLE_OPERATION_RECORD_WORK_ITEM_ID_INVALID");
    }
    const records: MeegleWorkitemOperationRecord[] = [];
    let startFrom: string | undefined;
    for (let page = 0; page < 100; page += 1) {
      const data = await this.request({
        httpMethod: "POST",
        apiPath: API_PATH_LIST_WORKITEM_OPERATION_RECORDS,
        pathParams: {},
        queryParams: {},
        body: {
          project_key: projectKey,
          work_item_ids: numericWorkitemIds,
          op_record_module: ["field_mod", "work_item_mod"],
          page_size: 100,
          ...(startFrom ? { start_from: startFrom } : {}),
        },
      });
      const pageData = (data.data ?? data) as Record<string, unknown>;
      const pageRecords = parseItemsList(pageData, ["op_records"])
        .flatMap((record) => {
          const parsed = parseWorkitemOperationRecord(record);
          return parsed ? [parsed] : [];
        });
      records.push(...pageRecords);
      if (pageData.has_more !== true) return records;
      startFrom = stringOrUndefined(pageData.start_from);
      if (!startFrom) throw new Error("MEEGLE_OPERATION_RECORD_CURSOR_MISSING");
    }
    throw new Error("MEEGLE_OPERATION_RECORD_PAGE_LIMIT_REACHED");
  }

  async filterWorkitems(
    projectKey: string,
    options?: {
      workitemTypeKeys?: string[];
      pageNum?: number;
      pageSize?: number;
      autoPaginate?: boolean;
      sourceUpdatedAfter?: string;
      sourceUpdatedAtMqlFieldNames?: Record<string, string>;
    },
  ): Promise<MeegleWorkitem[]> {
    const {
      workitemTypeKeys,
      pageNum = 1,
      pageSize = 50,
      autoPaginate = false,
    } = options || {};

    if (options?.sourceUpdatedAfter) {
      throw new Error("MEEGLE_SOURCE_UPDATED_AT_FILTER_NOT_SUPPORTED");
    }

    if (autoPaginate) {
      return this.filterWorkitemsPaginated(projectKey, workitemTypeKeys, pageSize);
    }

    return this.filterWorkitemsSinglePage(projectKey, workitemTypeKeys, pageNum, pageSize);
  }

  private async filterWorkitemsSinglePage(
    projectKey: string,
    workitemTypeKeys?: string[],
    pageNum = 1,
    pageSize = 50,
  ): Promise<MeegleWorkitem[]> {
    const req: ApiReq = {
      httpMethod: "POST",
      apiPath: API_PATH_FILTER_WORKITEM,
      pathParams: {
        project_key: projectKey,
      },
      queryParams: {},
      body: {
        page_num: pageNum,
        page_size: pageSize,
        ...(workitemTypeKeys && { work_item_type_keys: workitemTypeKeys }),
      },
    };

    const data = await this.request(req);
    const items = parseItemsList(data.data ?? data, ["items"]);
    return items.map(parseWorkitem);
  }

  private async filterWorkitemsPaginated(
    projectKey: string,
    workitemTypeKeys?: string[],
    pageSize = 50,
    maxPages = 100,
  ): Promise<MeegleWorkitem[]> {
    const allWorkitems: MeegleWorkitem[] = [];
    let pageNum = 1;

    while (pageNum <= maxPages) {
      const workitems = await this.filterWorkitemsSinglePage(
        projectKey,
        workitemTypeKeys,
        pageNum,
        pageSize,
      );

      if (workitems.length === 0) {
        break;
      }

      allWorkitems.push(...workitems);

      if (workitems.length < pageSize) {
        break;
      }

      pageNum++;
    }

    return allWorkitems;
  }

  async filterWorkitemsAcrossProjects(
    options?: {
      workitemTypeKey?: string;
      simpleNames?: string[];
      workItemIds?: number[];
      pageNum?: number;
      pageSize?: number;
    },
  ): Promise<MeegleWorkitem[]> {
    const { workitemTypeKey, simpleNames, workItemIds, pageNum = 1, pageSize = 50 } = options || {};

    const req: ApiReq = {
      httpMethod: "POST",
      apiPath: API_PATH_FILTER_WORKITEM_ACROSS_PROJECT,
      pathParams: {},
      queryParams: {},
      body: {
        ...(workitemTypeKey && { work_item_type_key: workitemTypeKey }),
        ...(simpleNames && { simple_names: simpleNames }),
        ...(workItemIds && workItemIds.length > 0 && { work_item_ids: workItemIds }),
        page_num: pageNum,
        page_size: pageSize,
      },
    };

    const data = await this.request(req);
    const items = parseItemsList(data.data ?? data, ["items"]);
    return items.map(parseWorkitem);
  }

  async getWorkitemMeta(projectKey: string, workitemType: string): Promise<Record<string, unknown>> {
    const req: ApiReq = {
      httpMethod: "GET",
      apiPath: API_PATH_GET_WORKITEM_META,
      pathParams: {
        project_key: projectKey,
        work_item_type_key: workitemType,
      },
      queryParams: {},
    };

    const data = await this.request(req);
    return (data.data ?? data) as Record<string, unknown>;
  }

  // ==================== Workflow Methods ====================

  async getWorkflowDetails(
    projectKey: string,
    workitemType: string,
    workitemId: string,
    flowType = 0,
  ): Promise<Record<string, unknown>> {
    const req: ApiReq = {
      httpMethod: "POST",
      apiPath: API_PATH_WORKFLOW_QUERY,
      pathParams: {
        project_key: projectKey,
        work_item_type_key: workitemType,
        work_item_id: workitemId,
      },
      queryParams: {},
      body: { flow_type: flowType },
    };

    const data = await this.request(req);
    return (data.data ?? data) as Record<string, unknown>;
  }

  async getWbsView(
    projectKey: string,
    workitemType: string,
    workitemId: string,
  ): Promise<Record<string, unknown>> {
    const req: ApiReq = {
      httpMethod: "GET",
      apiPath: API_PATH_WBS_VIEW,
      pathParams: {
        project_key: projectKey,
        work_item_type_key: workitemType,
        work_item_id: workitemId,
      },
      queryParams: {},
    };

    const data = await this.request(req);
    return (data.data ?? data) as Record<string, unknown>;
  }

  async operateWorkflowNode(
    projectKey: string,
    workitemType: string,
    workitemId: string,
    nodeId: string,
    action: string,
  ): Promise<Record<string, unknown>> {
    const req: ApiReq = {
      httpMethod: "POST",
      apiPath: API_PATH_NODE_OPERATE,
      pathParams: {
        project_key: projectKey,
        work_item_type_key: workitemType,
        work_item_id: workitemId,
        node_id: nodeId,
      },
      queryParams: {},
      body: { action },
    };

    return this.request(req, true);
  }

  async updateWorkflowNode(
    projectKey: string,
    workitemType: string,
    workitemId: string,
    nodeId: string,
    options?: {
      nodeOwners?: string[];
      nodeSchedule?: Record<string, unknown>;
    },
  ): Promise<Record<string, unknown>> {
    const payload: Record<string, unknown> = {};
    if (options?.nodeOwners) {
      payload.node_owners = options.nodeOwners;
    }
    if (options?.nodeSchedule) {
      payload.node_schedule = options.nodeSchedule;
    }

    const req: ApiReq = {
      httpMethod: "PUT",
      apiPath: API_PATH_NODE_UPDATE,
      pathParams: {
        project_key: projectKey,
        work_item_type_key: workitemType,
        work_item_id: workitemId,
        node_id: nodeId,
      },
      queryParams: {},
      body: payload,
    };

    return this.request(req, true);
  }

  async changeWorkflowState(
    projectKey: string,
    workitemType: string,
    workitemId: string,
    transitionId: number,
  ): Promise<Record<string, unknown>> {
    const req: ApiReq = {
      httpMethod: "POST",
      apiPath: API_PATH_NODE_STATE_CHANGE,
      pathParams: {
        project_key: projectKey,
        work_item_type_key: workitemType,
        work_item_id: workitemId,
      },
      queryParams: {},
      body: { transition_id: transitionId },
    };

    return this.request(req, true);
  }

  // ==================== Task Methods ====================

  async createTask(
    projectKey: string,
    workitemType: string,
    workitemId: string,
    name: string,
    options?: {
      nodeId?: string;
      note?: string;
      schedule?: Record<string, unknown>;
      roleAssignee?: Record<string, unknown>[];
    },
  ): Promise<Record<string, unknown>> {
    const payload: Record<string, unknown> = { name };
    if (options?.nodeId) {
      payload.node_id = options.nodeId;
    }
    if (options?.note) {
      payload.note = options.note;
    }
    if (options?.schedule) {
      payload.schedule = options.schedule;
    }
    if (options?.roleAssignee) {
      payload.role_assignee = options.roleAssignee;
    }

    const req: ApiReq = {
      httpMethod: "POST",
      apiPath: API_PATH_CREATE_TASK,
      pathParams: {
        project_key: projectKey,
        work_item_type_key: workitemType,
        work_item_id: workitemId,
      },
      queryParams: {},
      body: payload,
    };

    return this.request(req, true);
  }

  async getTasks(
    projectKey: string,
    workitemType: string,
    workitemId: string,
  ): Promise<Record<string, unknown>[]> {
    const req: ApiReq = {
      httpMethod: "GET",
      apiPath: API_PATH_GET_TASKS,
      pathParams: {
        project_key: projectKey,
        work_item_type_key: workitemType,
        work_item_id: workitemId,
      },
      queryParams: {},
    };

    const data = await this.request(req);
    const result = data.data ?? data;
    return Array.isArray(result) ? result : [];
  }

  async updateTask(
    projectKey: string,
    workitemType: string,
    workitemId: string,
    nodeId: string,
    taskId: string,
    options?: {
      name?: string;
      note?: string;
      schedule?: Record<string, unknown>;
      roleAssignee?: Record<string, unknown>[];
    },
  ): Promise<Record<string, unknown>> {
    const payload: Record<string, unknown> = {};
    if (options?.name) {
      payload.name = options.name;
    }
    if (options?.note) {
      payload.note = options.note;
    }
    if (options?.schedule) {
      payload.schedule = options.schedule;
    }
    if (options?.roleAssignee) {
      payload.role_assignee = options.roleAssignee;
    }

    const req: ApiReq = {
      httpMethod: "POST",
      apiPath: API_PATH_UPDATE_TASK,
      pathParams: {
        project_key: projectKey,
        work_item_type_key: workitemType,
        work_item_id: workitemId,
        node_id: nodeId,
        task_id: taskId,
      },
      queryParams: {},
      body: payload,
    };

    return this.request(req, true);
  }

  // ==================== View Methods ====================

  async getViewWorkitems(projectKey: string, viewId: string): Promise<MeegleWorkitem[]> {
    const req: ApiReq = {
      httpMethod: "GET",
      apiPath: API_PATH_GET_VIEWS,
      pathParams: {
        project_key: projectKey,
        fix_view_id: viewId,
      },
      queryParams: {},
    };

    const data = await this.request(req);
    const items = parseItemsList(data.data ?? data, ["items"]);
    return items.map(parseWorkitem);
  }

  async updateFixedView(
    projectKey: string,
    viewId: string,
    addWorkItemIds: number[],
  ): Promise<Record<string, unknown>> {
    const req: ApiReq = {
      httpMethod: "POST",
      apiPath: API_PATH_UPDATE_FIXED_VIEW,
      pathParams: {
        project_key: projectKey,
        fix_view_id: viewId,
      },
      queryParams: {},
      body: { add_work_item_ids: addWorkItemIds },
    };

    return this.request(req, true);
  }

  async deleteFixedView(projectKey: string, viewId: string): Promise<Record<string, unknown>> {
    const req: ApiReq = {
      httpMethod: "DELETE",
      apiPath: API_PATH_DELETE_FIXED_VIEW,
      pathParams: {
        project_key: projectKey,
        fix_view_id: viewId,
      },
      queryParams: {},
    };

    return this.request(req, true);
  }

  async createFixedView(
    projectKey: string,
    name: string,
    workItemIdList: number[],
  ): Promise<Record<string, unknown>> {
    const req: ApiReq = {
      httpMethod: "POST",
      apiPath: API_PATH_CREATE_FIXED_VIEW,
      pathParams: {
        project_key: projectKey,
      },
      queryParams: {},
      body: {
        name,
        work_item_id_list: workItemIdList,
      },
    };

    return this.request(req, true);
  }

  async listViews(
    projectKey: string,
    workitemTypeKey: string,
    options?: {
      createdBy?: string;
      createdAtStart?: number;
      createdAtEnd?: number;
      pageNum?: number;
      pageSize?: number;
    },
  ): Promise<Record<string, unknown>[]> {
    const {
      createdBy,
      createdAtStart,
      createdAtEnd,
      pageNum = 1,
      pageSize = 10,
    } = options || {};

    const payload: Record<string, unknown> = {
      work_item_type_key: workitemTypeKey,
      page_num: pageNum,
      page_size: pageSize,
    };
    if (createdBy) {
      payload.created_by = createdBy;
    }
    if (createdAtStart || createdAtEnd) {
      payload.created_at = {} as Record<string, unknown>;
      if (createdAtStart) {
        (payload.created_at as Record<string, unknown>).start = createdAtStart;
      }
      if (createdAtEnd) {
        (payload.created_at as Record<string, unknown>).end = createdAtEnd;
      }
    }

    const req: ApiReq = {
      httpMethod: "POST",
      apiPath: API_PATH_LIST_VIEWS,
      pathParams: {
        project_key: projectKey,
      },
      queryParams: {},
      body: payload,
    };

    const data = await this.request(req);
    const result = data.data ?? data;
    return Array.isArray(result) ? result : [];
  }

  // ==================== Comment Methods ====================

  async addComment(
    projectKey: string,
    workitemType: string,
    workitemId: string,
    content: string,
  ): Promise<MeegleComment> {
    const req: ApiReq = {
      httpMethod: "POST",
      apiPath: API_PATH_COMMENT_CREATE,
      pathParams: {
        project_key: projectKey,
        work_item_type_key: workitemType,
        work_item_id: workitemId,
      },
      queryParams: {},
      body: { content },
    };

    const data = await this.request(req, true);
    const commentData = (data.data ?? data) as Record<string, unknown>;
    return parseComment(commentData);
  }

  async getComments(
    projectKey: string,
    workitemType: string,
    workitemId: string,
  ): Promise<MeegleComment[]> {
    return (await this.getCommentPage(projectKey, workitemType, workitemId)).items;
  }

  async getCommentPage(projectKey: string, workitemType: string, workitemId: string) {
    const { items, hasMore } = await this.commentPage(projectKey, workitemType, workitemId);
    return { items: items.map(parseComment), hasMore };
  }

  /** Read before converting rich text to preview text. Raw rows stay inside the server. */
  async getCommentSourcePage(projectKey: string, workitemType: string, workitemId: string, pageNum: number) {
    const { items, hasMore } = await this.commentPage(projectKey, workitemType, workitemId, pageNum);
    return { items: items.map(commentSource), hasMore };
  }

  private async commentPage(projectKey: string, workitemType: string, workitemId: string, pageNum?: number) {
    const req: ApiReq = {
      httpMethod: "GET",
      apiPath: API_PATH_COMMENT_LIST,
      pathParams: {
        project_key: projectKey,
        work_item_type_key: workitemType,
        work_item_id: workitemId,
      },
      queryParams: pageNum ? { page_num: String(pageNum), page_size: "50" } : {},
    };

    const data = await this.request(req);
    const items = checkedItems(data, ["items", "comments", "list"]);
    const page = asRecordValue(data.data) ?? data;
    const pagination = asRecordValue(page.pagination) ?? asRecordValue(data.pagination) ?? page;
    const size = Number(pagination.page_size) || (pageNum ? 50 : items.length);
    const offset = ((pageNum ?? 1) - 1) * size;
    const hasMore = pagination.has_more === true || Number(pagination.total) > offset + items.length;
    return { items, hasMore };
  }

  async updateComment(
    projectKey: string,
    workitemType: string,
    workitemId: string,
    commentId: string,
    content: string,
  ): Promise<MeegleComment> {
    const req: ApiReq = {
      httpMethod: "PUT",
      apiPath: API_PATH_COMMENT_UPDATE,
      pathParams: {
        project_key: projectKey,
        work_item_type_key: workitemType,
        work_item_id: workitemId,
        comment_id: commentId,
      },
      queryParams: {},
      body: { content },
    };

    const data = await this.request(req, true);
    const commentData = (data.data ?? data) as Record<string, unknown>;
    return parseComment(commentData);
  }

  async deleteComment(
    projectKey: string,
    workitemType: string,
    workitemId: string,
    commentId: string,
  ): Promise<Record<string, unknown>> {
    const req: ApiReq = {
      httpMethod: "DELETE",
      apiPath: API_PATH_COMMENT_DELETE,
      pathParams: {
        project_key: projectKey,
        work_item_type_key: workitemType,
        work_item_id: workitemId,
        comment_id: commentId,
      },
      queryParams: {},
    };

    return this.request(req);
  }

  // ==================== Field Methods ====================

  async getFields(projectKey: string): Promise<Record<string, unknown>[]> {
    const req: ApiReq = {
      httpMethod: "POST",
      apiPath: API_PATH_GET_FIELDS,
      pathParams: {
        project_key: projectKey,
      },
      queryParams: {},
      body: {},
    };

    const data = await this.request(req);
    return checkedItems(data, ["fields", "list", "items"]);
  }

  // ==================== Workflow Template Methods ====================

  async getWorkflowTemplates(
    projectKey: string,
    workitemType: string,
  ): Promise<Record<string, unknown>[]> {
    const req: ApiReq = {
      httpMethod: "GET",
      apiPath: API_PATH_GET_WORKFLOW_TEMPLATES,
      pathParams: {
        project_key: projectKey,
        work_item_type_key: workitemType,
      },
      queryParams: {},
    };

    const data = await this.request(req);
    const result = data.data ?? data;
    return Array.isArray(result) ? result : [];
  }

  // ==================== Auth Methods ====================

  /**
   * Get auth code for user authorization
   * Uses cookie-based authentication instead of user token
   */
  async getAuthCode(options: {
    baseUrl?: string;
    cookie: string;
    state?: string;
  }): Promise<string> {
    const { baseUrl, cookie, state = "111" } = options;

    if (!this.config.pluginId) {
      throw new Error("Missing pluginId in client configuration");
    }

    const url = joinUrl(baseUrl ?? this.config.baseUrl ?? "https://www.meegle.com", API_PATH_GET_AUTH_CODE);
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), this.config.timeout);

    try {
      const response = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Cookie": cookie,
        },
        body: JSON.stringify({
          plugin_id: this.config.pluginId,
          state,
        }),
        signal: controller.signal,
      });

      clearTimeout(timeoutId);
      const data = await parseJson(response);

      if (!response.ok) {
        throw new Error(`Failed to get auth code: ${response.status} - ${JSON.stringify(data)}`);
      }

      // Check for error in response body
      const errorData = data.error as Record<string, unknown> | undefined;
      if (errorData && typeof errorData.code === "number" && errorData.code !== 0) {
        throw new Error(`Auth code error: ${errorData.msg as string}`);
      }

      const payload = (data.data ?? data) as Record<string, unknown>;
      const authCode = payload.code ?? payload.auth_code;

      if (typeof authCode !== "string") {
        throw new Error("Invalid response: missing auth code");
      }

      return authCode;
    } catch (err) {
      clearTimeout(timeoutId);
      throw err;
    }
  }
}
