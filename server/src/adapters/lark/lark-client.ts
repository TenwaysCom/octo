/**
 * Lark Bitable API Client
 *
 * Uses @larksuiteoapi/node-sdk for official Lark API integration
 * Provides access to Lark Bitable (multidimensional table) records
 * Used for reading A1 support tickets and A2 requirements
 */

import { addAbortSignal } from "node:stream";
import * as lark from "@larksuiteoapi/node-sdk";
import { z } from "zod";
import { logger } from "../../logger.js";
import { normalizeLarkTimestamp } from "./lark-timestamp.js";

const clientLogger = logger.child({ module: "lark-client" });
const imageTimeoutMs = 60_000;
const documentTimeoutMs = 2_000;
const defaultLarkHttp: lark.HttpInstance = lark.defaultHttpInstance;
const larkHttpInstance: lark.HttpInstance = {
  ...defaultLarkHttp,
  request: (options) => {
    const isImageStream = options.responseType === "stream" && options.params?.type === "image"
      && /\/im\/v1\/messages\/[^/]+\/resources\/[^/]+$/.test(options.url ?? "");
    if (/\/(?:wiki\/v2\/spaces\/get_node|docx\/v1\/documents\/[^/]+\/raw_content)$/.test(options.url ?? "")) {
      return lark.defaultHttpInstance.request({ ...options, timeout: documentTimeoutMs, signal: AbortSignal.timeout(documentTimeoutMs) });
    }
    return lark.defaultHttpInstance.request(isImageStream
      ? { ...options, timeout: imageTimeoutMs, signal: AbortSignal.timeout(imageTimeoutMs) }
      : options);
  },
};

// ==================== Data Types ====================

export interface LarkBitableRecord {
  record_id: string;
  fields: Record<string, unknown>;
  created_time?: string;
  updated_time?: string;
  shared_url?: string;
}

export interface LarkMessageReaction {
  reaction_id?: string;
  operator?: { operator_id: string; operator_type: "app" | "user" };
  reaction_type?: { emoji_type: string };
}

type LarkRawBitableRecord = {
  record_id?: string;
  fields?: Record<string, unknown>;
  created_time?: unknown;
  /** Bitable's canonical record modification time. */
  last_modified_time?: unknown;
  /** Legacy compatibility for existing mocked/older responses. */
  updated_time?: unknown;
  shared_url?: string;
};

export interface LarkBitableTable {
  table_id: string;
  name: string;
}

export interface LarkBitableFieldOption {
  id?: string;
  name: string;
}

export interface LarkBitableField {
  field_id: string;
  field_name: string;
  type?: number;
  ui_type?: string;
  /** Populated for single/multi select fields; empty for other field types. */
  options?: LarkBitableFieldOption[];
}

export interface LarkBitableBase {
  base_id: string;
  name: string;
}

export interface LarkThreadMessage {
  message_id: string;
  chat_id?: string;
  root_id?: string;
  parent_id?: string;
  thread_id?: string;
  msg_type?: string;
  create_time?: string;
  update_time?: string;
  deleted?: boolean;
  updated?: boolean;
  sender?: {
    id?: string;
    id_type?: string;
    sender_type?: string;
  };
  content?: string;
}

export interface ListLarkThreadMessagesOptions {
  pageSize?: number;
  pageToken?: string;
  startTime?: string;
  endTime?: string;
  sortType?: "ByCreateTimeAsc" | "ByCreateTimeDesc";
}

type RawLarkMessage = {
  message_id?: string;
  chat_id?: string;
  root_id?: string;
  parent_id?: string;
  thread_id?: string;
  msg_type?: string;
  create_time?: unknown;
  update_time?: unknown;
  deleted?: boolean;
  updated?: boolean;
  sender?: {
    id?: string;
    id_type?: string;
    sender_type?: string;
  };
  body?: { content?: string };
  content?: string;
};

function normalizeMessageTime(value: unknown): string | undefined {
  if (typeof value !== "string" && typeof value !== "number") return undefined;
  const text = String(value).trim();
  if (!text) return undefined;
  if (/^\d+$/.test(text)) {
    const numeric = Number(text);
    const milliseconds = text.length <= 10 ? numeric * 1000 : numeric;
    return Number.isFinite(milliseconds) ? new Date(milliseconds).toISOString() : undefined;
  }
  const parsed = Date.parse(text);
  return Number.isNaN(parsed) ? undefined : new Date(parsed).toISOString();
}

function normalizeMessage(item: RawLarkMessage): LarkThreadMessage {
  return {
    message_id: item.message_id || "",
    chat_id: item.chat_id,
    root_id: item.root_id,
    parent_id: item.parent_id,
    thread_id: item.thread_id,
    msg_type: item.msg_type,
    create_time: normalizeMessageTime(item.create_time),
    update_time: normalizeMessageTime(item.update_time),
    deleted: item.deleted,
    updated: item.updated,
    sender: item.sender,
    content: item.body?.content ?? item.content,
  };
}

// ==================== Error Types ====================

export class LarkAPIError extends Error {
  statusCode?: number;
  response?: Record<string, unknown>;

  constructor(
    message: string,
    statusCode?: number,
    response?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "LarkAPIError";
    this.statusCode = statusCode;
    this.response = response;
  }
}

export class LarkAuthenticationError extends LarkAPIError {
  constructor(
    message: string,
    statusCode = 401,
    response?: Record<string, unknown>,
  ) {
    super(message, statusCode, response);
    this.name = "LarkAuthenticationError";
  }
}

type LarkImageErrorCode = "LARK_IMAGE_AUTH_REQUIRED" | "LARK_IMAGE_STREAM_INVALID" | "LARK_IMAGE_TOO_LARGE"
  | "LARK_IMAGE_DOWNLOAD_FAILED" | "LARK_IMAGE_TIMEOUT";

export class LarkImageDownloadError extends Error {
  constructor(
    readonly code: LarkImageErrorCode,
    readonly httpStatus?: number,
    readonly providerErrorCode?: number,
  ) {
    super("Lark message image could not be downloaded.");
  }
}

const larkImageSdkError = z.object({
  code: z.enum(["ABORT_ERR", "ECONNABORTED", "ETIMEDOUT", "ERR_CANCELED"]).optional().catch(undefined),
  response: z.object({
    status: z.int().min(100).max(599).optional().catch(undefined),
    data: z.object({ code: z.int().min(1).max(99999999).optional().catch(undefined) }).optional().catch(undefined),
  }).optional().catch(undefined),
});

export class LarkNotFoundError extends LarkAPIError {
  constructor(
    message: string,
    statusCode = 404,
    response?: Record<string, unknown>,
  ) {
    super(message, statusCode, response);
    this.name = "LarkNotFoundError";
  }
}

/** A generic HTTP 404 does not prove that a particular Base record was deleted. */
export function classifyLarkRecordError(error: unknown): "record-not-found" | "forbidden" | "auth-required" | "resource-not-found" | undefined {
  if (!(error instanceof LarkAPIError)) return undefined;
  const code = error.statusCode;
  if (code === 1254043) return "record-not-found";
  if ([1254040, 1254041].includes(code ?? 0)) return "resource-not-found";
  if ([403, 99991672, 99991676].includes(code ?? 0)) return "forbidden";
  if (error instanceof LarkAuthenticationError || [401, 99991661, 99991663, 99991668, 99991677, 99991679].includes(code ?? 0)) return "auth-required";
  return undefined;
}

/** Only known rejections prove that a write was not accepted. */
export function isLarkWriteDefinitelyRejected(error: unknown): boolean {
  if (!(error instanceof LarkAPIError)) return false;
  return error instanceof LarkAuthenticationError || error instanceof LarkNotFoundError
    || [400, 401, 403, 404, 422, 429, 99991004, 99991002, 99991672, 99991400, 99991401, 99991403]
      .includes(error.statusCode ?? 0);
}

export class LarkBatchCreateError extends Error {
  constructor(
    message: string,
    readonly createdRecords: LarkBitableRecord[],
  ) {
    super(message);
    this.name = "LarkBatchCreateError";
  }
}

// ==================== Client Options ====================

export type LarkClientOptions = {
  baseUrl?: string;
  actionRunId?: string;
} & (
  | { accessToken: string; appId?: never; appSecret?: never }
  | { accessToken?: never; appId: string; appSecret: string }
);

type LarkMessageReceiveIdType = "open_id" | "chat_id";

export interface BatchGetRecordsOptions {
  withSharedUrl?: boolean;
  /** Include Bitable's created_time and last_modified_time system fields. */
  automaticFields?: boolean;
}

export interface BatchGetRecordsResult {
  records: LarkBitableRecord[];
  forbidden_record_ids: string[];
  absent_record_ids: string[];
}

/**
 * Local-development override: point the Lark OpenAPI at a stand-in server.
 * Ignored in production so a stray variable cannot redirect real traffic.
 */
function resolveLarkDomain(baseUrl: string): lark.Domain {
  const override = process.env.LARK_OPENAPI_DOMAIN_OVERRIDE;
  if (override && process.env.NODE_ENV !== "production") {
    // The SDK only concatenates the domain with request paths, so a plain URL works.
    return override as unknown as lark.Domain;
  }
  return baseUrl.includes("feishu") ? lark.Domain.Feishu : lark.Domain.Lark;
}

// ==================== LarkClient Class ====================

export class LarkClient {
  private readonly log: typeof clientLogger;
  private client: lark.Client;
  private accessToken?: string;
  private baseUrl: string;

  constructor(options: LarkClientOptions) {
    this.log = clientLogger.child({ actionRunId: options.actionRunId, layer: "adapter" });
    this.accessToken = options.accessToken;
    this.baseUrl = options.baseUrl || "https://open.feishu.cn";

    // Application clients use the SDK's cached tenant token. User clients
    // continue to pass their explicit user token on every request.
    this.client = new lark.Client({
      appId: options.appId ?? "dummy",
      appSecret: options.appSecret ?? "dummy",
      appType: lark.AppType.SelfBuild,
      domain: resolveLarkDomain(this.baseUrl),
      httpInstance: larkHttpInstance,
      // SDK Axios errors can include the raw Authorization header. All request
      // diagnostics are emitted by this adapter using safe summaries below.
      loggerLevel: lark.LoggerLevel.fatal,
      logger: {
        error: () => undefined,
        warn: () => undefined,
        info: () => undefined,
        debug: () => undefined,
        trace: () => undefined,
      },
    });
  }

  // ==================== Generic Request Method ====================

  private async request<T>(
    method: string,
    url: string,
    data?: Record<string, unknown>,
    params?: Record<string, unknown>,
  ): Promise<T> {
    this.log.debug({ method, url, stage: "adapter.lark.request" }, "LARK_REQUEST_START");
    try {
      const response = await this.client.request({
        method: method as "GET" | "POST" | "PUT" | "DELETE",
        url,
        data,
        params,
      }, this.accessToken ? lark.withUserAccessToken(this.accessToken) : undefined);

      if (response.code !== 0) {
        this.log.warn({ method, url, stage: "adapter.lark.response", errorCode: "LARK_PLATFORM_REJECTED", code: response.code }, "LARK_REQUEST_ERROR");
        throw this.createError(response.msg, response.code, response.data);
      }

      return response.data as T;
    } catch (error) {
      const axiosError = error as {
        message?: string;
        response?: {
          status?: number;
          data?: Record<string, unknown>;
        };
      };
      const httpStatus = axiosError.response?.status;
      const responseData = axiosError.response?.data;
      this.log.warn(
        {
          method,
          url,
          httpStatus,
          stage: "adapter.lark.response",
          errorCode: "LARK_REQUEST_FAILED",
          platformCode: typeof responseData?.code === "number" ? responseData.code : undefined,
        },
        "LARK_REQUEST_CATCH",
      );
      throw this.handleRequestError(error);
    }
  }

  /** Resolve only user-readable docx documents, including Wiki nodes. Never fetch a supplied URL. */
  async readDocumentText(kind: "docx" | "wiki", token: string): Promise<string | undefined> {
    const validToken = /^[a-zA-Z0-9_-]{1,128}$/;
    if (!this.accessToken || !validToken.test(token)) return undefined;
    const auth = lark.withUserAccessToken(this.accessToken);
    let documentId = token;
    if (kind === "wiki") {
      const response = await this.client.wiki.space.getNode({ params: { token } }, auth);
      const node = response.data?.node;
      if (response.code !== 0 || node?.obj_type !== "docx" || !node.obj_token || !validToken.test(node.obj_token)) return undefined;
      documentId = node.obj_token;
    }
    const response = await this.client.docx.document.rawContent({ path: { document_id: documentId } }, auth);
    return response.code === 0 ? response.data?.content : undefined;
  }

  async downloadMessageImage({ messageId, imageKey, maxBytes }: {
    messageId: string;
    imageKey: string;
    maxBytes: number;
  }): Promise<Buffer> {
    const operation = "downloadMessageImage";
    try {
      if (!this.accessToken) throw new LarkImageDownloadError("LARK_IMAGE_AUTH_REQUIRED");
      const resource = await this.client.im.messageResource.get({
        path: { message_id: messageId, file_key: imageKey },
        params: { type: "image" },
      }, lark.withUserAccessToken(this.accessToken));
      const stream = addAbortSignal(AbortSignal.timeout(imageTimeoutMs), resource.getReadableStream());
      try {
        const chunks: Buffer[] = [];
        let size = 0;
        for await (const chunk of stream) {
          if (!Buffer.isBuffer(chunk)) throw new LarkImageDownloadError("LARK_IMAGE_STREAM_INVALID");
          size += chunk.length;
          if (size > maxBytes) throw new LarkImageDownloadError("LARK_IMAGE_TOO_LARGE");
          chunks.push(chunk);
        }
        return Buffer.concat(chunks, size);
      } finally {
        stream.destroy();
      }
    } catch (error) {
      // The SDK error may contain user credentials and the resource key.
      const sdk = larkImageSdkError.safeParse(error).data;
      const failure = error instanceof LarkImageDownloadError ? error : new LarkImageDownloadError(
        sdk?.code ? "LARK_IMAGE_TIMEOUT" : "LARK_IMAGE_DOWNLOAD_FAILED",
        sdk?.response?.status, sdk?.response?.data?.code,
      );
      this.log.warn({ operation, stage: "adapter.lark.response", errorCode: failure.code,
        httpStatus: failure.httpStatus, providerErrorCode: failure.providerErrorCode }, failure.code);
      throw failure;
    }
  }

  // ==================== Bitable App Methods ====================

  /**
   * Get list of bases (apps)
   */
  async getBases(pageToken?: string, pageSize = 50): Promise<{ items: LarkBitableBase[]; hasMore: boolean; nextPageToken?: string }> {
    const data = await this.request<{
      items: Array<{ app_id: string; name: string }>;
      has_more: boolean;
      page_token?: string;
    }>("GET", "/open-apis/bitable/v1/apps", undefined, {
      page_size: pageSize,
      page_token: pageToken,
    });

    const items = data.items || [];

    return {
      items: items.map((item) => ({
        base_id: item.app_id,
        name: item.name,
      })),
      hasMore: data.has_more,
      nextPageToken: data.page_token,
    };
  }

  /**
   * Get base info
   */
  async getBaseInfo(baseId: string): Promise<LarkBitableBase> {
    const data = await this.request<{ app_id: string; name: string }>(
      "GET",
      `/open-apis/bitable/v1/apps/${baseId}`,
    );

    return {
      base_id: data.app_id || baseId,
      name: data.name || "",
    };
  }

  // ==================== Bitable Table Methods ====================

  /**
   * Get list of tables in a base
   */
  async getTables(baseId: string): Promise<LarkBitableTable[]> {
    const data = await this.request<{
      items: Array<{ table_id: string; name: string }>;
    }>("GET", `/open-apis/bitable/v1/apps/${baseId}/tables`);

    return (data.items || []).map((item) => ({
      table_id: item.table_id,
      name: item.name,
    }));
  }

  async getFields(baseId: string, tableId: string): Promise<LarkBitableField[]> {
    const fields: LarkBitableField[] = [];
    const seenTokens = new Set<string>();
    let pageToken: string | undefined;
    do {
      const data = await this.request<{
        has_more?: boolean;
        page_token?: string;
        items?: Array<{
          field_id: string;
          field_name: string;
          type?: number;
          ui_type?: string;
          property?: {
            options?: Array<{ id?: string; name?: unknown }>;
          };
        }>;
      }>("GET", `/open-apis/bitable/v1/apps/${baseId}/tables/${tableId}/fields`, undefined, { page_size: 100, page_token: pageToken });
      fields.push(...(data.items || []).map((field) => ({
        field_id: field.field_id,
        field_name: field.field_name,
        ...(field.type === undefined ? {} : { type: field.type }),
        ...(field.ui_type === undefined ? {} : { ui_type: field.ui_type }),
        ...(field.property?.options?.length
          ? {
            options: field.property.options
              .filter((option) => typeof option?.name === "string" && option.name.trim() !== "")
              .map((option) => ({
                name: option.name as string,
                ...(option.id === undefined ? {} : { id: option.id }),
              })),
          }
          : {}),
      })));
      if (!data.has_more) return fields;
      if (!data.page_token || seenTokens.has(data.page_token) || seenTokens.size >= 1000) throw new LarkAPIError("LARK_FIELD_PAGINATION_INVALID");
      seenTokens.add(data.page_token);
      pageToken = data.page_token;
    } while (pageToken);
    return fields;
  }

  // ==================== Bitable Record Methods ====================

  /**
   * Get record by ID
   */
  async getRecord(baseId: string, tableId: string, recordId: string): Promise<LarkBitableRecord> {
    const data = await this.request<{
      record?: LarkRawBitableRecord;
    }>("GET", `/open-apis/bitable/v1/apps/${baseId}/tables/${tableId}/records/${recordId}`, undefined, {
      automatic_fields: true,
    });

    clientLogger.debug({ baseId, tableId, recordId }, "GET_RECORD raw response");

    return this.mapRecord(data.record, recordId);
  }

  /**
   * List records with filtering and pagination
   */
  async listRecords(
    baseId: string,
    tableId: string,
    options?: {
      pageNum?: number;
      pageSize?: number;
      pageToken?: string;
      filter?: string;
      sort?: string;
      fieldNames?: string[];
      /** Include Bitable's created_time and last_modified_time system fields. */
      automaticFields?: boolean;
    },
  ): Promise<{ records: LarkBitableRecord[]; hasMore: boolean; nextPageToken?: string }> {
    const { pageNum = 1, pageSize = 50 } = options || {};

    const data = await this.request<{
      items: LarkRawBitableRecord[];
      has_more: boolean;
      page_token?: string;
    }>("GET", `/open-apis/bitable/v1/apps/${baseId}/tables/${tableId}/records`, undefined, {
      page_size: pageSize,
      page_num: pageNum,
      page_token: options?.pageToken,
      filter: options?.filter,
      sort: options?.sort,
      ...(options?.fieldNames ? { field_names: JSON.stringify(options.fieldNames) } : {}),
      automatic_fields: options?.automaticFields ? true : undefined,
    });

    const records = (data.items || []).map((item) => this.mapRecord(item));

    return {
      records,
      hasMore: data.has_more,
      nextPageToken: data.page_token,
    };
  }

  /**
   * List records from a specific view via bitable/v1.
   */
  async listRecordsByView(
    baseId: string,
    tableId: string,
    viewId: string,
    options?: {
      pageSize?: number;
      pageToken?: string;
    },
  ): Promise<{ records: LarkBitableRecord[]; hasMore: boolean; nextPageToken?: string }> {
    const data = await this.request<{
      items: LarkRawBitableRecord[];
      has_more: boolean;
      page_token?: string;
    }>("GET", `/open-apis/bitable/v1/apps/${baseId}/tables/${tableId}/records`, undefined, {
      view_id: viewId,
      page_size: options?.pageSize ?? 100,
      page_token: options?.pageToken,
    });

    return {
      records: (data.items || []).map((item) => this.mapRecord(item)),
      hasMore: data.has_more,
      nextPageToken: data.page_token,
    };
  }

  /**
   * Create a new record
   */
  async createRecord(
    baseId: string,
    tableId: string,
    fields: Record<string, unknown>,
    options?: { clientToken?: string },
  ): Promise<LarkBitableRecord> {
    const data = await this.request<{
      record?: {
        record_id: string;
        fields: Record<string, unknown>;
        shared_url?: string;
      };
    }>("POST", `/open-apis/bitable/v1/apps/${baseId}/tables/${tableId}/records`, {
      fields,
    }, options?.clientToken ? { client_token: options.clientToken } : undefined);

    return this.mapRecord(data.record);
  }

  async batchCreateRecords(
    baseId: string,
    tableId: string,
    records: Array<Record<string, unknown>>,
  ): Promise<LarkBitableRecord[]> {
    const created: LarkBitableRecord[] = [];
    for (let index = 0; index < records.length; index += 200) {
      const batch = records.slice(index, index + 200);
      try {
        const data = await this.request<{
          records?: Array<{
            record_id: string;
            fields: Record<string, unknown>;
            shared_url?: string;
          }>;
        }>("POST", `/open-apis/bitable/v1/apps/${baseId}/tables/${tableId}/records/batch_create`, {
          records: batch.map((fields) => ({ fields })),
        });
        created.push(...(data.records || []).map((record) => this.mapRecord(record)));
      } catch (error) {
        throw new LarkBatchCreateError(
          error instanceof Error ? error.message : String(error),
          created,
        );
      }
    }
    return created;
  }

  /**
   * Update a record
   */
  async updateRecord(
    baseId: string,
    tableId: string,
    recordId: string,
    fields: Record<string, unknown>,
  ): Promise<LarkBitableRecord> {
    const data = await this.request<{
      record?: {
        record_id: string;
        fields: Record<string, unknown>;
        shared_url?: string;
      };
    }>("PUT", `/open-apis/bitable/v1/apps/${baseId}/tables/${tableId}/records/${recordId}`, {
      fields,
    });

    return this.mapRecord(data.record, recordId);
  }

  /**
   * Delete a record
   */
  async deleteRecord(baseId: string, tableId: string, recordId: string): Promise<void> {
    await this.request<void>(
      "DELETE",
      `/open-apis/bitable/v1/apps/${baseId}/tables/${tableId}/records/${recordId}`,
    );
  }

  /**
   * Batch get records
   */
  async batchGetRecords(
    baseId: string,
    tableId: string,
    recordIds: string[],
    options?: BatchGetRecordsOptions,
  ): Promise<BatchGetRecordsResult> {
    const data = await this.request<{
      records?: LarkRawBitableRecord[];
      forbidden_record_ids?: string[];
      absent_record_ids?: string[];
    }>(
      "POST",
      `/open-apis/bitable/v1/apps/${baseId}/tables/${tableId}/records/batch_get`,
      {
        record_ids: recordIds,
        with_shared_url: options?.withSharedUrl,
        automatic_fields: options?.automaticFields,
      },
    );

    return {
      records: (data.records || []).map((record) => this.mapRecord(record)),
      forbidden_record_ids: data.forbidden_record_ids || [],
      absent_record_ids: data.absent_record_ids || [],
    };
  }

  // ==================== IM Message Methods ====================

  /** Send a message to a chat or an Open ID. */
  async sendMessage(
    receiveIdType: LarkMessageReceiveIdType,
    receiveId: string,
    msgType: "text" | "post" | "image" | "file" | "interactive",
    content: string,
  ): Promise<{ message_id: string }> {
    const data = await this.request<{
      message_id?: string;
    }>("POST", "/open-apis/im/v1/messages", {
      receive_id: receiveId,
      msg_type: msgType,
      content,
    }, {
      receive_id_type: receiveIdType,
    });

    return {
      message_id: data.message_id || "",
    };
  }

  /**
   * Reply to a specific message
   */
  async replyToMessage(
    messageId: string,
    msgType: "text" | "post" | "image" | "file" | "interactive",
    content: string,
    options?: { reply_in_thread?: boolean; uuid?: string },
  ): Promise<{ message_id: string }> {
    const data = await this.request<{
      message_id?: string;
    }>("POST", `/open-apis/im/v1/messages/${messageId}/reply`, {
      msg_type: msgType,
      content,
      reply_in_thread: options?.reply_in_thread ?? false,
      ...(options?.uuid ? { uuid: options.uuid } : {}),
    });

    return {
      message_id: data.message_id || "",
    };
  }

  /**
   * Get a message by ID
   */
  async getMessage(messageId: string): Promise<LarkThreadMessage> {
    const data = await this.request<RawLarkMessage & { items?: RawLarkMessage[] }>(
      "GET",
      `/open-apis/im/v1/messages/${messageId}`,
    );
    return normalizeMessage(data.items?.[0] ?? data);
  }

  /** The XOR relation is empirical. Never use its result without API verification. */
  async resolveClientThreadId(root: Pick<LarkThreadMessage, "message_id" | "chat_id" | "thread_id">): Promise<string> {
    if (!root.chat_id || !/^omt_[0-9a-f]{16}$/i.test(root.thread_id ?? "")) {
      throw new Error("LARK_THREAD_TICKET_CLIENT_ID_UNVERIFIED");
    }
    const candidate = (BigInt(`0x${root.thread_id!.slice(4)}`) ^ 0x736588c9260f175cn).toString();
    const page = await this.getThreadMessages(candidate, { pageSize: 1, sortType: "ByCreateTimeAsc" });
    const first = page.items[0];
    if (!first || first.thread_id !== root.thread_id || first.chat_id !== root.chat_id
      || (first.root_id || first.message_id) !== root.message_id || first.deleted) {
      throw new Error("LARK_THREAD_TICKET_CLIENT_ID_UNVERIFIED");
    }
    return candidate;
  }

  /** List chat messages for new-thread discovery; timestamps are Unix seconds. */
  async getChatMessages(chatId: string, options: ListLarkThreadMessagesOptions = {}): Promise<{
    items: LarkThreadMessage[];
    hasMore: boolean;
    pageToken?: string;
  }> {
    const data = await this.request<{
      items?: RawLarkMessage[];
      has_more?: boolean;
      page_token?: string;
    }>("GET", "/open-apis/im/v1/messages", undefined, {
      container_id_type: "chat",
      container_id: chatId,
      page_size: Math.min(Math.max(options.pageSize ?? 50, 1), 50),
      page_token: options.pageToken,
      start_time: options.startTime,
      end_time: options.endTime,
      sort_type: options.sortType ?? "ByCreateTimeAsc",
    });
    return { items: (data.items || []).map(normalizeMessage), hasMore: data.has_more ?? false, pageToken: data.page_token };
  }

  /**
   * Get messages in a thread
   */
  async getThreadMessages(threadId: string, options: ListLarkThreadMessagesOptions = {}): Promise<{
    items: LarkThreadMessage[];
    hasMore: boolean;
    pageToken?: string;
  }> {
    const data = await this.request<{
      items?: RawLarkMessage[];
      has_more?: boolean;
      page_token?: string;
    }>("GET", "/open-apis/im/v1/messages", undefined, {
      container_id_type: "thread",
      container_id: threadId,
      page_size: Math.min(Math.max(options.pageSize ?? 50, 1), 50),
      page_token: options.pageToken,
      start_time: options.startTime,
      end_time: options.endTime,
      sort_type: options.sortType,
    });

    return {
      items: (data.items || []).map(normalizeMessage),
      hasMore: data.has_more ?? false,
      pageToken: data.page_token,
    };
  }

  /**
   * Add a reaction to a message
   */
  async addMessageReaction(messageId: string, emojiType: string): Promise<void> {
    await this.createMessageReaction(messageId, emojiType);
  }

  async createMessageReaction(messageId: string, emojiType: string): Promise<LarkMessageReaction> {
    return this.request<LarkMessageReaction>("POST", `/open-apis/im/v1/messages/${messageId}/reactions`, {
      reaction_type: {
        emoji_type: emojiType,
      },
    });
  }

  async listMessageReactions(messageId: string, options: { emojiType?: string; pageToken?: string } = {}) {
    const data = await this.request<{ items?: LarkMessageReaction[]; has_more?: boolean; page_token?: string }>(
      "GET", `/open-apis/im/v1/messages/${messageId}/reactions`, undefined,
      { reaction_type: options.emojiType, page_token: options.pageToken, page_size: 50 },
    );
    return { items: data.items ?? [], hasMore: data.has_more ?? false, pageToken: data.page_token };
  }

  // ==================== Error Handling ====================

  private createError(
    message: string,
    statusCode?: number,
    response?: Record<string, unknown>,
  ): LarkAPIError {
    if (statusCode === 99991004 || statusCode === 401) {
      return new LarkAuthenticationError(message, statusCode, response);
    }

    if (statusCode === 99991002 || statusCode === 404) {
      return new LarkNotFoundError(message, statusCode, response);
    }

    return new LarkAPIError(message, statusCode, response);
  }

  private handleRequestError(error: unknown): LarkAPIError {
    if (error instanceof LarkAPIError) {
      return error;
    }

    const axiosError = error as {
      message?: string;
      response?: {
        status?: number;
        data?: Record<string, unknown>;
      };
    };

    const responseData = axiosError.response?.data;
    const statusCode =
      (typeof responseData?.code === "number" ? responseData.code : undefined) ??
      axiosError.response?.status;
    const message =
      (typeof responseData?.msg === "string" ? responseData.msg : undefined) ??
      (typeof responseData?.error === "string" ? responseData.error : undefined) ??
      axiosError.message ??
      "Lark API request failed";

    return this.createError(message, statusCode, responseData);
  }

  private mapRecord(
    record?: LarkRawBitableRecord,
    fallbackRecordId = "",
  ): LarkBitableRecord {
    return {
      record_id: record?.record_id || fallbackRecordId,
      fields: record?.fields || {},
      created_time: normalizeLarkTimestamp(record?.created_time),
      updated_time: normalizeLarkTimestamp(record?.last_modified_time ?? record?.updated_time),
      shared_url: record?.shared_url,
    };
  }
}
