import type { ApprovalRef } from "../../domain/lark-approval.js";
import { createLarkApprovalClient } from "./approval-client.js";

const ref: ApprovalRef = { kind: "lark-approval", tenantKey: "tenant", approvalCode: "definition", instanceCode: "one" };
const range = { from: "2026-01-01T08:00:00+08:00", to: "2026-02-01T08:00:00+08:00" };
const token = () => Response.json({ code: 0, expire: 7200, tenant_access_token: "test-token" });
const success = (data: unknown) => Response.json({ code: 0, data });
const cdn = "https://lf16-approval-file-sign.larksuitecdn.com/files/abc";
const origin = (host: string) => "https://" + host + ".larksuitecdn.com/file";
const item = (name: string, value: unknown) => ({ name, value, id: name, type: "input" });

function detail(link = cdn + "?k=1&x-signature=old", configuration = false) {
  return {
    instance_code: ref.instanceCode, approval_code: ref.approvalCode, serial_number: "A", status: "PENDING",
    approval_name: "Request", open_id: "applicant", start_time: "1767225600000", end_time: "0",
    form: JSON.stringify([
      item("需求类型", configuration ? "配置调整" : "新功能"),
      { ...item("需求人", ["internal"]), open_ids: ["requester"] },
      item("需求部门", [{ name: "Dept" }]), item(configuration ? "System" : "系统", ["ERP", "CRM"]),
      item("Lark System Support 群组需求单链接", "topic"),
      item(configuration ? "配置调整需求描述" : "需求背景/关联场景", "details"),
      item("用户登录邮箱", "unshared"), item("unknown", "unshared"),
      { ...item("upload", [link]), type: "attachmentV2", ext: "same.png" },
    ]).replaceAll("&", "\\u0026"),
    task_list: ["1", "2"].map(id => ({ id, status: "PENDING", node_name: "Team", open_id: "staff-" + id })),
    timeline: [{ type: "PASS", task_id: "3", create_time: "1767225601000", comment: "opinion",
      files: [{ url: origin("p16-approval-sign"), title: "same.png", file_size: 3 }] }],
    comment_list: [{ id: "reply", open_id: "reviewer", create_time: "1767225602000", comment: "message",
      files: [{ url: origin("p16-approval-sign"), title: "same.png", file_size: 3 }] }],
  };
}

function setup() {
  const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(token());
  const client = createLarkApprovalClient({ appId: "test", appSecret: "secret", actionRunId: "run", fetchImpl });
  return { client, fetchImpl };
}

describe("Lark approval reads", () => {
  it("does not project attachment widgets as text, even with duplicate business labels", async () => {
    const { client, fetchImpl } = setup();
    const raw = detail();
    raw.form = JSON.stringify(["当前方案", "系统"].map(name => ({ ...item(name, [cdn + "?x-signature=secret"]), type: "image" })));
    raw.comment_list[0].comment = "here " + cdn + "?x-signature=secret";
    fetchImpl.mockResolvedValueOnce(success(raw));
    const snapshot = await client.read(ref);
    expect(snapshot.system).toBeNull();
    expect(snapshot.form).toEqual({});
    expect(JSON.stringify(snapshot)).not.toContain("x-signature");
  });

  it("passes both exclusive-end window boundaries and resumes the page with one shared app token", async () => {
    const { client, fetchImpl } = setup();
    fetchImpl.mockResolvedValueOnce(success({ instance_code_list: ["one"], has_more: true, page_token: "next+" }))
      .mockResolvedValueOnce(success({ instance_code_list: [], has_more: false }));
    const result = await client.list(ref, range);
    expect(result).toEqual({ instanceCodes: ["one"], nextPageToken: "next+" });
    expect(await client.list(ref, { ...range, pageToken: result.nextPageToken })).toEqual({ instanceCodes: [] });
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    const [url, init] = fetchImpl.mock.calls[2];
    expect(Object.fromEntries(new URL(String(url)).searchParams)).toEqual({
      approval_code: ref.approvalCode, start_time: "1767225600000", end_time: "1769904000000", page_size: "100", page_token: "next+",
    });
    expect(init).toMatchObject({ redirect: "error", headers: { Authorization: "Bearer test-token" } });
  });

  it("rejects missing, repeating or expired cursors and never forwards provider errors", async () => {
    const { client, fetchImpl } = setup();
    fetchImpl.mockResolvedValueOnce(success({ instance_code_list: [], has_more: true }))
      .mockResolvedValueOnce(success({ instance_code_list: ["one"], has_more: true, page_token: "cursor" }))
      .mockResolvedValueOnce(Response.json({ code: 1390001, msg: "private" }, { status: 400 }));
    for (let i = 0; i < 3; i++) {
      await expect(client.list(ref, { ...range, pageToken: "cursor" })).rejects.toMatchObject({
        message: "APPROVAL_INVALID_CURSOR", code: "APPROVAL_INVALID_CURSOR", actionRunId: "run",
      });
    }
  });

  it("only returns a complete matching instance and normalizes errors without secrets", async () => {
    const { client, fetchImpl } = setup();
    for (const change of [{ instance_code: "other" }, { approval_code: "other" }, { form: "{invalid" }, { timeline: undefined }]) {
      fetchImpl.mockResolvedValueOnce(success({ ...detail(), ...change }));
      await expect(client.read(ref)).rejects.toThrow("APPROVAL_INVALID_DATA");
    }
    fetchImpl.mockRejectedValueOnce(new Error("private link"))
      .mockResolvedValueOnce(Response.json({ code: 99991672, msg: "private" }, { status: 400 }))
      .mockResolvedValueOnce(token()).mockResolvedValueOnce(new Response("", { status: 404 }))
      .mockResolvedValueOnce(Response.json({ code: 1390003, msg: "private" }, { status: 400 }));
    await expect(client.read(ref)).rejects.toThrow("APPROVAL_UNAVAILABLE");
    await expect(client.read(ref)).rejects.toThrow("APPROVAL_FORBIDDEN");
    await expect(client.read(ref)).rejects.toThrow("APPROVAL_NOT_FOUND");
    await expect(client.read(ref)).rejects.toThrow("APPROVAL_NOT_FOUND");
  });

  it.each([true, false])("separates application, actors, opinions and messages (configuration=%s)", async configuration => {
    const { client, fetchImpl } = setup();
    fetchImpl.mockResolvedValueOnce(success(detail(undefined, configuration)));
    const { raw, ...snapshot } = await client.read(ref);
    expect(snapshot).toMatchObject({
      ref, title: "details", requestType: configuration ? "configuration" : "feature", system: "ERP,CRM", applicant: "applicant",
      department: "Dept", requester: "requester", supportLink: "topic", currentNodes: ["Team"], endedAt: null,
      updatedAt: "2026-01-01T00:00:02.000Z", form: configuration ? { adjustment: "details" } : { background: "details" },
      tasks: [{ handler: "staff-1" }, { handler: "staff-2" }], timeline: [{ opinion: "opinion", taskId: "3" }],
      comments: [{ id: "reply", author: "reviewer", content: "message" }],
    });
    expect(new URL(snapshot.sourceUrl!).searchParams.get("path")).toBe("pc/pages/in-process/index?instanceId=one");
    expect(snapshot.attachments.map(a => a.ownerId)).toEqual(["upload", snapshot.timeline[0].id, "reply"]);
    expect(new Set(snapshot.attachments.map(a => a.attachmentId)).size).toBe(3);
    expect(JSON.stringify(raw)).toContain("unshared");
    expect(JSON.stringify(snapshot)).not.toContain("unshared");
    expect(JSON.stringify({ snapshot, raw })).not.toMatch(/x-signature|larksuitecdn/);
  });
});

describe("Lark approval status and task queries", () => {
  const approval = { code: ref.approvalCode };
  const pending = { code: "one", status: "pending", start_time: "1767225600000", end_time: "0" };
  const cleared = { ...pending, code: "two", status: "cleared", end_time: "1767225602000" };
  const task = { task_id: "9007199254740993123", status: "pending", start_time: "1767225601000", update_time: "0" };
  const filters = { approval_code: ref.approvalCode, with_revoked_instance: true };

  it("reads short pages through has_more and normalizes state and timestamps to match details", async () => {
    const { client, fetchImpl } = setup();
    fetchImpl.mockResolvedValueOnce(success({
      count: 2, has_more: true, page_token: "next+", instance_list: [{ approval, instance: pending }],
    })).mockResolvedValueOnce(success({ count: 2, has_more: false, instance_list: [{ approval, instance: cleared }] }));
    expect(await client.listStates(ref)).toEqual([
      { instanceCode: "one", status: "PENDING", startedAt: "2026-01-01T00:00:00.000Z", endedAt: null },
      { instanceCode: "two", status: "DELETED", startedAt: "2026-01-01T00:00:00.000Z", endedAt: "2026-01-01T00:00:02.000Z" },
    ]);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    const [url, init] = fetchImpl.mock.calls[2];
    const query = new URL(String(url));
    expect(query.pathname).toBe("/open-apis/approval/v4/instances/query");
    expect(Object.fromEntries(query.searchParams)).toEqual({ page_size: "100", user_id_type: "open_id", page_token: "next+" });
    expect(init).toMatchObject({ method: "POST", redirect: "error", headers: { Authorization: "Bearer test-token" } });
    expect(JSON.parse(String(init?.body))).toEqual(filters);
  });

  it("retains task ids as strings and separates actual pending tasks from tasks started in a window", async () => {
    const { client, fetchImpl } = setup();
    const done = { approval, instance: cleared, task: { ...task, task_id: "other", status: "done" } };
    fetchImpl.mockResolvedValueOnce(success({ count: 2, has_more: true, page_token: "token", task_list: [done] }))
      .mockResolvedValueOnce(success({ count: 2, has_more: false, task_list: [{ approval, instance: pending, task }] }))
      .mockResolvedValueOnce(success({ count: 1, has_more: false, task_list: [done] }))
      .mockResolvedValueOnce(success({ count: 0, has_more: false }));
    expect(await client.listTasks(ref)).toEqual([
      { instanceCode: "one", taskId: task.task_id, startedAt: "2026-01-01T00:00:01.000Z" },
    ]);
    expect(await client.listTasks(ref, range)).toEqual([
      { instanceCode: "two", taskId: "other", startedAt: "2026-01-01T00:00:01.000Z" },
    ]);
    expect(await client.listTasks(ref)).toEqual([]);
    expect(String(fetchImpl.mock.calls[2][0])).toContain("/approval/v4/tasks/search?");
    expect(JSON.parse(String(fetchImpl.mock.calls[2][1]?.body))).toEqual({ ...filters, task_status: "PENDING" });
    expect(JSON.parse(String(fetchImpl.mock.calls[3][1]?.body))).toEqual({
      ...filters, task_start_time_from: "1767225600000", task_start_time_to: "1769904000000",
    });
  });

  it("rejects incomplete, duplicate, malformed and foreign results before exposing summaries", async () => {
    const { client, fetchImpl } = setup();
    const row = { approval, instance: pending };
    for (const data of [
      { count: 1 }, { count: 2, instance_list: [row] }, { count: 2, instance_list: [row, row] },
      { count: 1, instance_list: [{ approval: { code: "foreign" }, instance: pending }] },
      { count: 1, instance_list: [{ approval, instance: { ...pending, start_time: "invalid" } }] },
    ]) {
      fetchImpl.mockResolvedValueOnce(success({ ...data, has_more: false }));
      await expect(client.listStates(ref)).rejects.toThrow("APPROVAL_INVALID_DATA");
    }
    fetchImpl.mockResolvedValueOnce(success({ count: 1, has_more: false, task_list: [{ ...row, task: { ...task, task_id: 9 } }] }));
    await expect(client.listTasks(ref)).rejects.toThrow("APPROVAL_INVALID_DATA");
  });

  it("rejects missing and cyclic query cursors", async () => {
    const { client, fetchImpl } = setup();
    for (const [index, page_token] of [undefined, "a", "b", "a"].entries()) {
      const instance = { ...pending, code: String(index) };
      fetchImpl.mockResolvedValueOnce(success({ count: 4, has_more: true, page_token, instance_list: [{ approval, instance }] }));
    }
    await expect(client.listStates(ref)).rejects.toThrow("APPROVAL_INVALID_CURSOR");
    await expect(client.listStates(ref)).rejects.toThrow("APPROVAL_INVALID_CURSOR");
  });
});

describe("Lark approval files", () => {
  it("revalidates the owner before retrying a transient transfer error", async () => {
    const { client, fetchImpl } = setup();
    fetchImpl.mockResolvedValueOnce(success(detail())).mockResolvedValueOnce(success(detail()))
      .mockRejectedValueOnce(new Error("connection reset")).mockResolvedValueOnce(success(detail()))
      .mockResolvedValueOnce(new Response("abc"));
    const file = (await client.read(ref)).attachments[1];
    expect((await client.download(ref, file)).bytes.toString()).toBe("abc");
    expect(fetchImpl).toHaveBeenCalledTimes(6);
  });

  it("resolves a fresh source, retries an expired signature and never sends API credentials to CDN", async () => {
    const { client, fetchImpl } = setup();
    fetchImpl.mockResolvedValueOnce(success(detail())).mockResolvedValueOnce(success(detail()))
      .mockResolvedValueOnce(new Response("", { status: 403 }))
      .mockResolvedValueOnce(success(detail(cdn.replace("lf16", "lf19") + "?x-signature=new")))
      .mockResolvedValueOnce(new Response("png", { headers: { "content-type": "image/png; charset=utf-8" } }));
    const file = (await client.read(ref)).attachments[0];
    expect(await client.download(ref, file)).toEqual({ bytes: Buffer.from("png"), mimeType: "image/png" });
    const [url, init] = fetchImpl.mock.calls.at(-1)!;
    expect(String(url)).toBe(cdn.replace("lf16", "lf19") + "?x-signature=new");
    expect(init?.headers).toBeUndefined();
    expect(init?.redirect).toBe("error");
  });

  it("refuses moved owners, cross-instance ids and same-name replacements before fetching bytes", async () => {
    const { client, fetchImpl } = setup();
    fetchImpl.mockResolvedValueOnce(success(detail())).mockResolvedValueOnce(success(detail()))
      .mockResolvedValueOnce(success({ ...detail(), instance_code: "other" }))
      .mockResolvedValueOnce(success(detail(cdn + "-replacement")));
    const file = (await client.read(ref)).attachments[0];
    await expect(client.download(ref, { ...file, ownerId: "reply" })).rejects.toThrow("APPROVAL_NOT_FOUND");
    await expect(client.download({ ...ref, instanceCode: "other" }, file)).rejects.toThrow("APPROVAL_NOT_FOUND");
    await expect(client.download(ref, file)).rejects.toThrow("APPROVAL_NOT_FOUND");
    expect(fetchImpl).toHaveBeenCalledTimes(5);
  });

  it.each(["invalid", "http://localhost/file", cdn.replace(".com/", ".com.invalid/"), cdn.replace(".com/", ".com:8080/")])(
    "rejects untrusted destinations without making a CDN request (%s)", async link => {
      const { client, fetchImpl } = setup();
      fetchImpl.mockResolvedValueOnce(success(detail(link))).mockResolvedValueOnce(success(detail(link)));
      await expect(client.download(ref, (await client.read(ref)).attachments[0])).rejects.toThrow("APPROVAL_FILE_UNAVAILABLE");
      expect(fetchImpl).toHaveBeenCalledTimes(3);
    },
  );

  it("rejects oversized, truncated and redirect responses", async () => {
    const { client, fetchImpl } = setup();
    fetchImpl.mockResolvedValueOnce(success(detail()));
    const file = (await client.read(ref)).attachments[1];
    for (const response of [
      new Response("abc", { headers: { "content-length": "60000000" } }), new Response("ab"),
      new Response("", { status: 302, headers: { location: "https://invalid.example/" } }),
    ]) {
      fetchImpl.mockResolvedValueOnce(success(detail())).mockResolvedValueOnce(response);
      await expect(client.download(ref, file)).rejects.toThrow("APPROVAL_FILE_UNAVAILABLE");
    }
  });
});
