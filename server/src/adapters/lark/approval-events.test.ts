import { once } from "node:events";
import { type Agent, request } from "node:https";
import { Duplex } from "node:stream";
import { Domain, EventDispatcher, WSClient } from "@larksuiteoapi/node-sdk";
import type { ApprovalEvent } from "../../domain/lark-approval.js";
import { createApprovalEventListener } from "./approval-events.js";

const scope = { tenantKey: "tenant", approvalCode: "definition" };
const app = { appId: "cli_0123456789abcdef", appSecret: "test-secret", baseUrl: "https://open.larksuite.com" };
const frame = {
  type: "event_callback", ts: "1767225600.75", uuid: "delivery-1", token: "secret",
  event: {
    type: "approval_instance", app_id: app.appId, tenant_key: scope.tenantKey, approval_code: scope.approvalCode,
    uuid: "custom-id", instance_code: "instance-1", status: "PENDING", instance_operate_time: "1767225600100",
    operate_time: 1767225600000, open_id: "private",
  },
};
const task = {
  ...frame, uuid: "delivery-2", event: {
    ...frame.event, type: "approval_task", instance_operate_time: undefined,
    status: "TRANSFERRED", operate_time: "1767225600200", task_id: "9007199254740993123",
  },
};

function fixture(accept = vi.fn<(event: ApprovalEvent) => Promise<void>>().mockResolvedValue(undefined)) {
  const stop = new AbortController();
  const connection = vi.fn();
  const gap = vi.fn();
  const start = vi.fn<WSClient["start"]>().mockResolvedValue(undefined);
  const close = vi.fn<WSClient["close"]>();
  const createSocket = vi.fn((_options: ConstructorParameters<typeof WSClient>[0]) => ({ start, close }));
  const listen = createApprovalEventListener(scope, { ...app, createSocket });
  const running = listen(stop.signal, accept, connection, gap);
  const options = createSocket.mock.calls[0]![0];
  const dispatcher = start.mock.calls[0]![0].eventDispatcher;
  const push = (event: unknown) => dispatcher.invoke(event, { needCheck: false });
  return { stop, connection, gap, start, close, accept, dispatcher, push, options, running };
}

describe("approval event adapter with real SDK dispatch and simulated transport", () => {
  it("accepts V1 approval events, keeps only required data and uses the delivery uuid", async () => {
    const f = fixture();
    expect(f.dispatcher).toBeInstanceOf(EventDispatcher);
    await f.push(frame);
    await f.push(task);
    await f.push({ ...frame, uuid: "delivery-3", event: { ...frame.event, instance_operate_time: undefined } });
    await f.push({ ...frame, uuid: "delivery-4", event: { ...frame.event, instance_operate_time: undefined, operate_time: undefined } });
    expect(f.accept.mock.calls.map(([event]) => event)).toEqual([
      { eventId: "delivery-1", eventType: "approval_instance", instanceCode: "instance-1",
        taskId: null, status: "PENDING", eventTime: "2026-01-01T00:00:00.100Z" },
      { eventId: "delivery-2", eventType: "approval_task", instanceCode: "instance-1",
        taskId: "9007199254740993123", status: "TRANSFERRED", eventTime: "2026-01-01T00:00:00.200Z" },
      expect.objectContaining({ eventTime: "2026-01-01T00:00:00.000Z" }),
      expect.objectContaining({ eventTime: "2026-01-01T00:00:00.750Z" }),
    ]);
    f.stop.abort();
    await f.running;
  });

  it("ignores foreign sources and non-approval messages without disrupting coverage", async () => {
    const f = fixture();
    for (const changes of [
      { type: "comment" }, { app_id: "other" }, { tenant_key: "other" }, { approval_code: "other" },
      { tenant_key: "other", instance_code: "" },
    ]) await f.push({ ...frame, event: { ...frame.event, ...changes } });
    await f.push({ ...frame, type: "different" });
    await f.push({ header: { event_type: "approval_instance" }, event: frame.event });
    expect(f.gap).not.toHaveBeenCalled();
    expect(f.accept).not.toHaveBeenCalled();
    f.stop.abort();
    await f.running;
  });

  it("rejects malformed changes from the configured definition and records a gap", async () => {
    const f = fixture();
    const malformed = [
      { ...frame, uuid: undefined },
      { ...frame, ts: undefined, event: { ...frame.event, instance_operate_time: undefined, operate_time: undefined } },
      ...[
        { instance_code: "../foreign" }, { instance_code: "" }, { status: "" },
        { instance_operate_time: "invalid" }, { type: "approval_task" }, { type: "approval_task", task_id: 42 },
      ].map(changes => ({ ...frame, event: { ...frame.event, ...changes } })),
    ];
    for (const message of malformed) await expect(f.push(message)).rejects.toThrow("APPROVAL_INVALID_DATA");
    expect(f.gap).toHaveBeenCalledTimes(malformed.length);
    expect(f.accept).not.toHaveBeenCalled();
    f.stop.abort();
    await f.running;
  });

  it("acknowledges only after persistence, draining writes and declining new ones on shutdown", async () => {
    let saved!: () => void;
    const f = fixture(vi.fn(() => new Promise<void>(resolve => { saved = resolve; })));
    const ack = vi.fn();
    const done = vi.fn();
    const write = f.push(frame).then(ack);
    f.stop.abort();
    const closed = f.running.then(done);
    await expect(f.push(task)).rejects.toThrow("APPROVAL_SOCKET_CLOSED");
    expect(ack).not.toHaveBeenCalled();
    expect(done).not.toHaveBeenCalled();
    saved();
    await Promise.all([write, closed]);
    expect(ack).toHaveBeenCalledOnce();
    expect(done).toHaveBeenCalledOnce();
    expect(f.accept).toHaveBeenCalledOnce();
    expect(f.close).toHaveBeenCalledOnce();
  });

  it("rejects failed saves for SDK redelivery without leaking the database error", async () => {
    const f = fixture();
    f.accept.mockRejectedValueOnce(new Error("private data"));
    await expect(f.push(frame)).rejects.toThrow(/^APPROVAL_EVENT_SAVE_FAILED$/);
    await f.push(frame);
    expect(f.accept).toHaveBeenCalledTimes(2);
    f.stop.abort();
    await f.running;
  });

  it("reports connection transitions, suppresses raw SDK logs and closes on terminal failure", async () => {
    const f = fixture();
    expect(f.options).toMatchObject({ domain: Domain.Lark, autoReconnect: true, wsConfig: { pingTimeout: 30 } });
    expect(f.options.logger).toBeDefined();
    expect(f.connection).not.toHaveBeenCalled();
    f.options.onReady!();
    f.options.onReconnecting!();
    f.options.onReconnected!();
    f.options.onError!(new Error("sensitive URL"));
    await expect(f.running).rejects.toThrow(/^APPROVAL_SOCKET_FAILED$/);
    expect(f.connection.mock.calls.flat()).toEqual([true, false, true, false]);
    expect(f.close).toHaveBeenCalledWith({ force: true });
    f.options.onReady!();
    expect(f.connection.mock.calls.flat()).toEqual([true, false, true, false]);
    expect(f.close).toHaveBeenCalledTimes(2);
  });

  it("fails closed before starting with invalid credentials or an unsupported origin", async () => {
    const createSocket = vi.fn();
    const stop = new AbortController();
    for (const overrides of [{ appId: "bad" }, { appSecret: "" }, { baseUrl: "https://foreign.invalid" }]) {
      const listen = createApprovalEventListener(scope, { ...app, ...overrides, createSocket });
      await expect(listen(stop.signal, vi.fn(), vi.fn())).rejects.toThrow("APPROVAL_SOCKET_CONFIG");
    }
    stop.abort();
    await createApprovalEventListener(scope, { ...app, createSocket })(stop.signal, vi.fn(), vi.fn());
    expect(createSocket).not.toHaveBeenCalled();
  });

  it("prevents handshake redirects and stops retries if shutdown occurs during connection setup", async () => {
    const f = fixture();
    const http = f.options.httpInstance!;
    const response = { code: 0, data: { URL: "wss://example.invalid" } };
    // Exercise the actual HTTP interceptors with an in-memory Axios adapter.
    const request = { url: "https://example.invalid", adapter: vi.fn(async (_config: unknown) => ({ data: response })) };
    await expect(http.request(request)).resolves.toEqual(response);
    expect(request.adapter).toHaveBeenCalledWith(expect.objectContaining({ maxRedirects: 0, signal: f.stop.signal }));
    const connecting = http.request(request);
    f.stop.abort();
    await expect(connecting).resolves.toMatchObject({ code: -1, msg: "APPROVAL_SOCKET_CLOSED" });
    await f.running;
  });

  it("terminates stalled upgrade requests safely and stops watching after an upgrade", async () => {
    vi.useFakeTimers();
    const f = fixture();
    try {
      expect(f.options.handshakeTimeoutMs).toBeUndefined();
      const agent: Agent = f.options.agent;
      // A writable, silent transport holds each real ClientRequest before the upgrade.
      vi.spyOn(agent, "createConnection").mockImplementation(() =>
        new Duplex({ read() {}, write(_data, _encoding, done) { done(); } }));
      const pending = async () => {
        const req = request("https://example.invalid", { agent });
        req.end();
        await once(req, "socket");
        return req;
      };
      const stalled = await pending();
      const failed = once(stalled, "error");
      await vi.advanceTimersByTimeAsync(15_000);
      expect((await failed)[0].message).toBe("APPROVAL_SOCKET_TIMEOUT");
      const upgraded = await pending();
      upgraded.emit("upgrade");
      await vi.advanceTimersByTimeAsync(15_000);
      expect(upgraded.destroyed).toBe(false);
      const stopping = await pending();
      const interrupted = vi.fn();
      stopping.once("error", interrupted);
      f.stop.abort();
      await f.running;
      expect(interrupted).toHaveBeenCalledWith(expect.objectContaining({ message: "APPROVAL_SOCKET_CLOSED" }));
      expect(interrupted).toHaveBeenCalledBefore(f.close);
      expect(upgraded.destroyed).toBe(false);
      upgraded.on("error", () => undefined);
      upgraded.destroy();
    } finally {
      f.stop.abort();
      await f.running;
      vi.useRealTimers();
    }
  });

  it("clears the SDK cache interval without touching other timers even when startup fails", async () => {
    const start = vi.spyOn(WSClient.prototype, "start").mockRejectedValue(new Error("secret"));
    const unrelated = setInterval(() => undefined, 10_000);
    const timers = process.getActiveResourcesInfo().filter(type => type === "Timeout").length;
    try {
      const listen = createApprovalEventListener(scope, app);
      await expect(listen(new AbortController().signal, vi.fn(), vi.fn())).rejects.toThrow(/^APPROVAL_SOCKET_FAILED$/);
      expect(start).toHaveBeenCalledOnce();
      expect(unrelated.hasRef()).toBe(true);
      expect(process.getActiveResourcesInfo().filter(type => type === "Timeout")).toHaveLength(timers);
    } finally {
      clearInterval(unrelated);
      start.mockRestore();
    }
  });
});
