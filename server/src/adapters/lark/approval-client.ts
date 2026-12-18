import { z } from "zod";
import type { ApprovalAttachment, ApprovalRef, ApprovalScope } from "../../domain/lark-approval.js";
import { parseApprovalSnapshot } from "./approval-snapshot.js";
import { normalizeLarkTimestamp } from "./lark-timestamp.js";

type ErrorCode = "APPROVAL_INVALID_CURSOR" | "APPROVAL_FORBIDDEN" | "APPROVAL_NOT_FOUND" |
  "APPROVAL_UNAVAILABLE" | "APPROVAL_INVALID_DATA" | "APPROVAL_FILE_UNAVAILABLE";

export class LarkApprovalError extends Error {
  constructor(readonly code: ErrorCode, readonly actionRunId?: string) {
    super(code);
  }
}

const envelope = z.object({
  code: z.number(), data: z.unknown().optional(), tenant_access_token: z.string().min(1).optional(), expire: z.number().optional(),
});
const page = z.object({
  instance_code_list: z.array(z.string().min(1)), has_more: z.boolean(), page_token: z.string().optional(),
});
const timestamp = z.string().regex(/^[1-9]\d*$/).transform(normalizeLarkTimestamp).pipe(z.string());
const stateRow = z.object({
  approval: z.object({ code: z.string().min(1) }),
  instance: z.object({
    code: z.string().min(1), status: z.string().min(1).toUpperCase(),
    start_time: timestamp, end_time: z.union([z.literal("0").transform(() => null), timestamp]),
  }),
});
const taskRow = stateRow.extend({
  task: z.object({ task_id: z.string().min(1), status: z.string().min(1).toUpperCase(), start_time: timestamp }),
});
const searchPage = z.object({
  count: z.number().int().nonnegative(), has_more: z.boolean(), page_token: z.string().optional(),
  instance_list: z.array(stateRow).optional(), task_list: z.array(taskRow).optional(),
});
const maxBytes = 50 * 1024 * 1024;

export function createLarkApprovalClient(deps: {
  actionRunId?: string; appId?: string; appSecret?: string; fetchImpl?: typeof fetch;
} = {}) {
  const request = deps.fetchImpl ?? fetch;
  const error = (code: ErrorCode) => new LarkApprovalError(code, deps.actionRunId);
  const appId = deps.appId ?? process.env.LARK_APP_ID;
  const appSecret = deps.appSecret ?? process.env.LARK_APP_SECRET;
  const base = process.env.LARK_AUTH_BASE_URL || "https://open.larksuite.com";
  let token: { value: string; expiresAt: number } | undefined;
  let refreshing: Promise<string> | undefined;

  async function send(path: string, init: RequestInit, cursor = false) {
    try {
      const response = await request(new URL("/open-apis/" + path, base), {
        ...init, redirect: "error", signal: AbortSignal.timeout(15000),
      });
      if (response.status === 401 || response.status === 403) {
        token = undefined;
        throw error("APPROVAL_FORBIDDEN");
      }
      if (response.status === 404) throw error("APPROVAL_NOT_FOUND");
      const result = envelope.parse(await response.json());
      if (response.ok && result.code === 0) return result;
      if (cursor && result.code === 1390001) throw error("APPROVAL_INVALID_CURSOR");
      if (result.code === 1390002 || result.code === 1390003) throw error("APPROVAL_NOT_FOUND");
      if ([1390009, 99991663, 99991668, 99991671, 99991672].includes(result.code)) {
        token = undefined;
        throw error("APPROVAL_FORBIDDEN");
      }
    } catch (cause) {
      if (cause instanceof LarkApprovalError) throw cause;
    }
    throw error("APPROVAL_UNAVAILABLE");
  }

  async function issueToken() {
    if (!appId || !appSecret) throw error("APPROVAL_FORBIDDEN");
    const { tenant_access_token: value, expire } = await send("auth/v3/tenant_access_token/internal", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ app_id: appId, app_secret: appSecret }),
    });
    if (!value || !expire) throw error("APPROVAL_UNAVAILABLE");
    token = { value, expiresAt: Date.now() + (expire - 60) * 1000 };
    return value;
  }

  async function authorization() {
    const value = token && token.expiresAt > Date.now() ? token.value
      : await (refreshing ??= issueToken().finally(() => { refreshing = undefined; }));
    return { Authorization: "Bearer " + value };
  }

  async function get(path: string, cursor = false) {
    return (await send("approval/v4/instances" + path, { headers: await authorization() }, cursor)).data;
  }

  async function list(scope: ApprovalScope, input: { from: string; to: string; pageToken?: string }):
    Promise<{ instanceCodes: string[]; nextPageToken?: string }> {
    const query = new URLSearchParams({
      approval_code: scope.approvalCode, start_time: String(Date.parse(input.from)),
      end_time: String(Date.parse(input.to)), page_size: "100",
    });
    if (input.pageToken) query.set("page_token", input.pageToken);
    const result = page.safeParse(await get("?" + query, !!input.pageToken));
    if (!result.success) throw error("APPROVAL_INVALID_DATA");
    const { instance_code_list: instanceCodes, has_more, page_token } = result.data;
    if (has_more && (!page_token || page_token === input.pageToken)) throw error("APPROVAL_INVALID_CURSOR");
    return { instanceCodes, nextPageToken: has_more ? page_token : undefined };
  }

  async function search<T extends z.infer<typeof stateRow> | z.infer<typeof taskRow>>(
    scope: ApprovalScope, path: "instances/query" | "tasks/search",
    select: (data: z.infer<typeof searchPage>) => T[] | undefined, filters: Record<string, string> = {},
  ) {
    const body = JSON.stringify({ approval_code: scope.approvalCode, with_revoked_instance: true, ...filters });
    const query = new URLSearchParams({ page_size: "100", user_id_type: "open_id" });
    const rows = new Map<string, T>();
    const tokens = new Set<string>();
    let count: number | undefined;
    for (;;) {
      const response = await send("approval/v4/" + path + "?" + query, {
        method: "POST", headers: { ...await authorization(), "Content-Type": "application/json" }, body,
      }, tokens.size > 0);
      const result = searchPage.safeParse(response.data);
      if (!result.success) throw error("APPROVAL_INVALID_DATA");
      const data = result.data;
      const items = select(data) ?? [];
      count ??= data.count;
      if (data.count !== count || (count && !items.length)) throw error("APPROVAL_INVALID_DATA");
      for (const item of items) {
        const id = "task" in item ? item.task.task_id : item.instance.code;
        if (item.approval.code !== scope.approvalCode || rows.has(id)) throw error("APPROVAL_INVALID_DATA");
        rows.set(id, item);
      }
      if (!data.has_more) {
        if (rows.size !== count) throw error("APPROVAL_INVALID_DATA");
        return [...rows.values()];
      }
      if (!data.page_token || tokens.has(data.page_token)) throw error("APPROVAL_INVALID_CURSOR");
      if (rows.size >= count) throw error("APPROVAL_INVALID_DATA");
      tokens.add(data.page_token);
      query.set("page_token", data.page_token);
    }
  }

  async function listStates(scope: ApprovalScope) {
    const rows = await search(scope, "instances/query", data => data.instance_list);
    return rows.map(({ instance }) => ({
      instanceCode: instance.code, status: instance.status === "CLEARED" ? "DELETED" : instance.status,
      startedAt: instance.start_time, endedAt: instance.end_time,
    }));
  }

  async function listTasks(scope: ApprovalScope, window?: { from: string; to: string }) {
    const rows = await search(scope, "tasks/search", data => data.task_list, window ? {
      task_start_time_from: String(Date.parse(window.from)), task_start_time_to: String(Date.parse(window.to)),
    } : { task_status: "PENDING" });
    // Pending searches can include completed tasks from revoked instances.
    return rows.filter(({ instance, task }) => window || (instance.status === "PENDING" && task.status === "PENDING"))
      .map(({ instance, task }) => ({ instanceCode: instance.code, taskId: task.task_id, startedAt: task.start_time }));
  }

  async function detail(ref: ApprovalRef) {
    const raw = await get("/" + encodeURIComponent(ref.instanceCode) + "?locale=zh-CN");
    try {
      return parseApprovalSnapshot(ref, raw);
    } catch {
      throw error("APPROVAL_INVALID_DATA");
    }
  }

  async function download(ref: ApprovalRef, attachment: ApprovalAttachment) {
    // Always re-read with app credentials. CDN requests never receive these credentials.
    for (let attempt = 0; attempt < 2; attempt++) {
      const { snapshot, urls } = await detail(ref);
      const url = urls.get(attachment.attachmentId);
      const file = snapshot.attachments.find(a => a.attachmentId === attachment.attachmentId);
      if (!file || file.ownerType !== attachment.ownerType || file.ownerId !== attachment.ownerId
        || file.name !== attachment.name) throw error("APPROVAL_NOT_FOUND");
      if (!url || url.protocol !== "https:" || url.port || url.username || url.password
        || !/^(lf\d+-approval-file|p\d+-approval)-sign\.larksuitecdn\.com$/.test(url.hostname)
        || (file.size ?? 0) > maxBytes) throw error("APPROVAL_FILE_UNAVAILABLE");
      try {
        const response = await request(url, { redirect: "error", signal: AbortSignal.timeout(60000) });
        if (response.status === 401 || response.status === 403 || response.status >= 500) {
          await response.body?.cancel();
          continue;
        }
        if (response.status !== 200 || !response.body || Number(response.headers.get("content-length")) > maxBytes) {
          await response.body?.cancel();
          break;
        }
        const chunks: Uint8Array[] = [];
        let length = 0;
        for await (const chunk of response.body) {
          length += chunk.byteLength;
          if (length > maxBytes) throw error("APPROVAL_FILE_UNAVAILABLE");
          chunks.push(chunk);
        }
        if (!length || (file.size !== null && file.size !== length)) break;
        const mimeType = response.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
        return { bytes: Buffer.concat(chunks, length), mimeType: mimeType || "application/octet-stream" };
      } catch (cause) {
        if (attempt === 0 && !(cause instanceof LarkApprovalError)) continue;
        break;
      }
    }
    throw error("APPROVAL_FILE_UNAVAILABLE");
  }
  return { list, listStates, listTasks, read: async (ref: ApprovalRef) => (await detail(ref)).snapshot, download };
}
