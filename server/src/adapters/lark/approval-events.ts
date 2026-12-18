import { createHook } from "node:async_hooks";
import type { ClientRequest } from "node:http";
import { Agent, type RequestOptions } from "node:https";
import { setImmediate } from "node:timers/promises";
import { defaultHttpInstance, Domain, EventDispatcher, LoggerLevel, WSClient } from "@larksuiteoapi/node-sdk";
import { z } from "zod";
import type { ApprovalEvent, ApprovalScope } from "../../domain/lark-approval.js";
import { normalizeLarkTimestamp } from "./lark-timestamp.js";

type SocketOptions = ConstructorParameters<typeof WSClient>[0];
type Socket = Pick<WSClient, "start" | "close">;
const noop = () => undefined;
// Both the connection URL and SDK diagnostics can contain credentials or event data.
const quiet = { loggerLevel: LoggerLevel.fatal, logger: { error: noop, warn: noop, info: noop, debug: noop, trace: noop } };

function connectionHttp(signal: AbortSignal) {
  // This POST includes the app secret. Never forward it on redirects. The SDK
  // treats rejected requests as retryable, even after close during startup.
  const http = defaultHttpInstance.create({ signal, maxRedirects: 0 });
  const stopped = { code: -1, data: {}, msg: "APPROVAL_SOCKET_CLOSED" };
  http.interceptors.response.use(
    response => signal.aborted ? stopped : response.data,
    error => signal.aborted ? stopped : Promise.reject(error),
  );
  return http;
}

// SDK 1.64.0's handshake timer removes the socket's error handler before
// terminating it. Abort the HTTPS upgrade instead so ws can report the error.
function handshakeAgent(signal: AbortSignal) {
  const agent = new Agent() as Agent & { addRequest(req: ClientRequest, options: RequestOptions): void };
  const send = agent.addRequest.bind(agent);
  agent.addRequest = (req, options) => {
    send(req, options);
    const abort = () => req.destroy(new Error("APPROVAL_SOCKET_CLOSED"));
    if (signal.aborted) return void abort();
    const timer = setTimeout(() => req.destroy(new Error("APPROVAL_SOCKET_TIMEOUT")), 15_000);
    signal.addEventListener("abort", abort, { once: true });
    function finish() {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
    }
    req.once("upgrade", finish).once("close", finish);
  };
  return agent;
}

function createSocket(options: SocketOptions): Socket {
  // SDK 1.64.0 creates a 10s DataCache interval in its constructor but does
  // not release it on close. Capture only that synchronous allocation.
  let cacheTimer: NodeJS.Timeout | undefined;
  const hook = createHook({ init(_id, type, _trigger, resource) {
    const timer = resource as NodeJS.Timeout & { _repeat?: number };
    if (type === "Timeout" && timer._repeat === 10_000) cacheTimer = timer;
  } });
  hook.enable();
  try {
    const client = new WSClient(options);
    return {
      start: input => client.start(input),
      close: input => { clearInterval(cacheTimer); client.close(input); },
    };
  } catch (error) {
    clearInterval(cacheTimer);
    throw error;
  } finally {
    hook.disable();
  }
}

const id = z.string().regex(/^[A-Za-z0-9_-]{1,200}$/);
const millis = z.union([z.string().regex(/^[1-9]\d{12}$/), z.number().int().min(1e12).max(1e13 - 1)]);
const envelope = z.object({
  type: z.literal("event_callback"), uuid: id, ts: z.string().regex(/^\d{10}(\.\d+)?$/).optional(),
  event: z.object({
    app_id: z.string(), tenant_key: z.string(), approval_code: z.string(),
    type: z.enum(["approval_instance", "approval_task"]), instance_code: id,
    status: z.string().regex(/^[A-Z][A-Z_]{0,63}$/), task_id: id.optional(),
    instance_operate_time: millis.optional(), operate_time: millis.optional(),
  }),
});
const source = z.object({ type: envelope.shape.type, event: envelope.shape.event.pick({
  app_id: true, tenant_key: true, approval_code: true, type: true,
}) });

// Validate the V1 envelope before SDK flattening. Only the outer uuid identifies
// the delivery. An instance can have its own unrelated, caller-provided uuid.
class ApprovalDispatcher extends EventDispatcher {
  constructor(private readonly scope: ApprovalScope, private readonly appId: string, private readonly onGap: () => void) {
    super(quiet);
  }

  override async invoke(data: unknown, params?: { needCheck?: boolean }) {
    const identity = source.safeParse(data);
    if (!identity.success) return;
    const { event } = identity.data;
    if (event.app_id !== this.appId || event.tenant_key !== this.scope.tenantKey || event.approval_code !== this.scope.approvalCode) return;
    const parsed = envelope.safeParse(data);
    if (!parsed.success) {
      // A malformed change for this definition must not silently acknowledge a gap.
      this.onGap();
      throw new Error("APPROVAL_INVALID_DATA");
    }
    return super.invoke(parsed.data, params);
  }
}
type Message = z.infer<typeof envelope>;
type Flattened = Pick<Message, "uuid" | "ts"> & Omit<Message["event"], "type">;

export function createApprovalEventListener(scope: ApprovalScope, deps: {
  appId?: string; appSecret?: string; baseUrl?: string; createSocket?: (options: SocketOptions) => Socket;
} = {}) {
  return async (signal: AbortSignal, accept: (event: ApprovalEvent) => Promise<void>, connection: (connected: boolean) => void,
    onGap: () => void = noop) => {
    if (signal.aborted) return;
    const appId = deps.appId ?? process.env.LARK_APP_ID;
    const appSecret = deps.appSecret ?? process.env.LARK_APP_SECRET;
    const base = (deps.baseUrl ?? (process.env.LARK_AUTH_BASE_URL || "https://open.larksuite.com")).replace(/\/$/, "");
    if (!appId || !/^cli_[0-9a-fA-F]{16}$/.test(appId) || !appSecret?.trim() ||
        !["https://open.larksuite.com", "https://open.feishu.cn"].includes(base)) throw new Error("APPROVAL_SOCKET_CONFIG");

    const pending = new Set<Promise<void>>();
    let closed = false;
    const receive = (eventType: ApprovalEvent["eventType"]) => async (msg: Flattened) => {
      const eventTime = normalizeLarkTimestamp(msg.instance_operate_time ?? msg.operate_time ?? msg.ts);
      if (!eventTime || (eventType === "approval_task" && !msg.task_id)) {
        onGap();
        throw new Error("APPROVAL_INVALID_DATA");
      }
      if (closed || signal.aborted) throw new Error("APPROVAL_SOCKET_CLOSED");
      let write: Promise<void> | undefined;
      try {
        write = accept({ eventId: msg.uuid, eventType, eventTime, instanceCode: msg.instance_code,
          taskId: eventType === "approval_task" ? msg.task_id ?? null : null, status: msg.status });
        pending.add(write);
        await write;
      } catch {
        // WSClient sends a failure response only if the handler rejects.
        throw new Error("APPROVAL_EVENT_SAVE_FAILED");
      } finally {
        if (write) pending.delete(write);
      }
    };
    const eventDispatcher = new ApprovalDispatcher(scope, appId, onGap).register({
      approval_instance: receive("approval_instance"), approval_task: receive("approval_task"),
    });
    let socket: Socket | undefined;
    let stop: () => void = noop;
    const connected = () => {
      if (closed || signal.aborted) socket?.close({ force: true });
      else connection(true);
    };
    try {
      await new Promise<void>((resolve, reject) => {
        stop = resolve;
        const fail = () => reject(new Error("APPROVAL_SOCKET_FAILED"));
        socket = (deps.createSocket ?? createSocket)({
          ...quiet, appId, appSecret, domain: base === "https://open.feishu.cn" ? Domain.Feishu : Domain.Lark,
          httpInstance: connectionHttp(signal), agent: handshakeAgent(signal), autoReconnect: true, wsConfig: { pingTimeout: 30 },
          onReady: connected, onReconnected: connected, onError: fail,
          onReconnecting: () => { if (!closed) connection(false); },
        });
        signal.addEventListener("abort", stop, { once: true });
        // start() resolves before the handshake, readiness comes from onReady.
        void socket.start({ eventDispatcher }).catch(fail);
      });
    } catch {
      throw new Error("APPROVAL_SOCKET_FAILED");
    } finally {
      closed = true;
      signal.removeEventListener("abort", stop);
      try {
        // A canceled upgrade emits its error on the next tick. Let the SDK
        // schedule its reconnect before close clears that timer.
        if (signal.aborted) await setImmediate();
        socket?.close({ force: true });
      } catch {
        throw new Error("APPROVAL_SOCKET_FAILED");
      } finally {
        connection(false);
        await Promise.allSettled(pending);
      }
    }
  };
}
