import type { LarkContactRecord, LarkContactStore } from "../../adapters/lark/contact-store.js";
import type { LarkContactDirectoryClient } from "../../adapters/lark/contact-client.js";
import { syncLarkContacts } from "./lark-contact-sync.service.js";

class MemoryLarkContactStore implements LarkContactStore {
  readonly records = new Map<string, LarkContactRecord>();
  readonly upserts: Array<Parameters<LarkContactStore["upsert"]>[0]> = [];

  constructor(private readonly events: string[] = []) {}

  async getByOpenId(openId: string): Promise<LarkContactRecord | undefined> {
    return this.records.get(openId);
  }

  async getByEmail(email: string): Promise<LarkContactRecord | undefined> {
    return Array.from(this.records.values()).find((record) => record.email === email);
  }

  async getByMeegleUserKey(meegleUserKey: string): Promise<LarkContactRecord | undefined> {
    return Array.from(this.records.values()).find((record) => record.meegleUserKey === meegleUserKey);
  }

  async upsert(input: Parameters<LarkContactStore["upsert"]>[0]): Promise<LarkContactRecord> {
    this.events.push(`upsert:${input.openId}`);
    this.upserts.push(input);
    const existing = this.records.get(input.openId);
    const record = {
      openId: input.openId,
      email: input.email ?? null,
      name: input.name ?? null,
      meegleUserKey: existing?.meegleUserKey ?? null,
      departments: input.departments ?? existing?.departments ?? [],
      createdAt: existing?.createdAt ?? "2026-06-18T00:00:00.000Z",
      updatedAt: "2026-06-18T00:00:00.000Z",
    };
    this.records.set(input.openId, record);
    return record;
  }
}

describe("lark-contact-sync.service", () => {
  it("loads all departments before merging all department users into contacts", async () => {
    const events: string[] = [];
    const store = new MemoryLarkContactStore(events);
    const departmentCalls: Array<{ departmentId: string; pageToken?: string }> = [];
    const userCalls: Array<{ departmentId: string; pageToken?: string }> = [];

    const client: LarkContactDirectoryClient = {
      async getDepartment({ departmentId }) {
        expect(departmentId).toBe("0");
        events.push("department:0");
        return { openDepartmentId: "0", name: "Root" };
      },
      async listChildDepartments(input) {
        events.push(`departments:${input.departmentId}:${input.pageToken ?? "first"}`);
        departmentCalls.push({
          departmentId: input.departmentId,
          pageToken: input.pageToken,
        });

        if (input.departmentId === "0" && input.pageToken === "departments-page-2") {
          return {
            departments: [{ openDepartmentId: "od_b", name: "Dept B" }],
            hasMore: false,
          };
        }

        if (input.departmentId === "od_a") {
          return {
            departments: [{ openDepartmentId: "od_a_child", name: "Dept A Child" }],
            hasMore: false,
          };
        }

        if (input.departmentId === "od_b" || input.departmentId === "od_a_child") {
          return {
            departments: [],
            hasMore: false,
          };
        }

        return {
          departments: [{ openDepartmentId: "od_a", name: "Dept A" }],
          hasMore: true,
          nextPageToken: "departments-page-2",
        };
      },
      async listUsersByDepartment(input) {
        events.push(`users:${input.departmentId}:${input.pageToken ?? "first"}`);
        userCalls.push({
          departmentId: input.departmentId,
          pageToken: input.pageToken,
        });

        if (input.departmentId === "0" && !input.pageToken) {
          return {
            users: [
              { openId: "ou_1", email: "one@example.com", name: "One" },
              { openId: "ou_2", email: "two@example.com", name: "Two" },
            ],
            hasMore: true,
            nextPageToken: "users-page-2",
          };
        }

        if (input.departmentId === "0" && input.pageToken === "users-page-2") {
          return {
            users: [{ openId: "", email: "missing-open-id@example.com", name: "Missing" }],
            hasMore: false,
          };
        }

        if (input.departmentId === "od_a") {
          return {
            users: [{ openId: "ou_2", email: "duplicate@example.com", name: "Duplicate" }],
            hasMore: false,
          };
        }

        if (input.departmentId === "od_a_child") {
          return {
            users: [{ openId: "ou_4", email: "four@example.com", name: "Four" }],
            hasMore: false,
          };
        }

        return {
          users: [{ openId: "ou_3", email: null, name: "Three" }],
          hasMore: false,
        };
      },
    };

    const result = await syncLarkContacts({ client, store });

    expect(departmentCalls).toEqual([
      { departmentId: "0", pageToken: undefined },
      { departmentId: "0", pageToken: "departments-page-2" },
      { departmentId: "od_a", pageToken: undefined },
      { departmentId: "od_b", pageToken: undefined },
      { departmentId: "od_a_child", pageToken: undefined },
    ]);
    expect(userCalls).toEqual([
      { departmentId: "0", pageToken: undefined },
      { departmentId: "0", pageToken: "users-page-2" },
      { departmentId: "od_a", pageToken: undefined },
      { departmentId: "od_b", pageToken: undefined },
      { departmentId: "od_a_child", pageToken: undefined },
    ]);
    expect(store.upserts).toEqual([
      { openId: "ou_1", email: "one@example.com", name: "One", departments: [{ openDepartmentId: "0", name: "Root" }] },
      { openId: "ou_2", email: "two@example.com", name: "Two", departments: [
        { openDepartmentId: "0", name: "Root" }, { openDepartmentId: "od_a", name: "Dept A" },
      ] },
      { openId: "ou_3", email: null, name: "Three", departments: [{ openDepartmentId: "od_b", name: "Dept B" }] },
      { openId: "ou_4", email: "four@example.com", name: "Four", departments: [{ openDepartmentId: "od_a_child", name: "Dept A Child" }] },
    ]);
    expect(events).toEqual([
      "department:0",
      "departments:0:first",
      "departments:0:departments-page-2",
      "departments:od_a:first",
      "departments:od_b:first",
      "departments:od_a_child:first",
      "users:0:first",
      "users:0:users-page-2",
      "users:od_a:first",
      "users:od_b:first",
      "users:od_a_child:first",
      "upsert:ou_1",
      "upsert:ou_2",
      "upsert:ou_3",
      "upsert:ou_4",
    ]);
    expect(result).toEqual({
      departmentsScanned: 4,
      usersScanned: 6,
      contactsUpserted: 4,
      contactsSkipped: 1,
    });
  });

  it("can sync only the requested department without reading child departments", async () => {
    const store = new MemoryLarkContactStore();
    const client: LarkContactDirectoryClient = {
      async getDepartment({ departmentId }) {
        return { openDepartmentId: departmentId, name: null };
      },
      async listChildDepartments() {
        throw new Error("should not list child departments");
      },
      async listUsersByDepartment(input) {
        expect(input.departmentId).toBe("od_limited");
        return {
          users: [{ openId: "ou_limited", email: "limited@example.com", name: "Limited" }],
          hasMore: false,
        };
      },
    };

    const result = await syncLarkContacts({
      client,
      store,
      rootDepartmentId: "od_limited",
      includeChildDepartments: false,
    });

    expect(store.upserts).toEqual([
      { openId: "ou_limited", email: "limited@example.com", name: "Limited", departments: [
        { openDepartmentId: "od_limited", name: null },
      ] },
    ]);
    expect(result).toEqual({
      departmentsScanned: 1,
      usersScanned: 1,
      contactsUpserted: 1,
      contactsSkipped: 0,
    });
  });

  it("deduplicates and sorts memberships and refreshes moves and names on a full rerun", async () => {
    const store = new MemoryLarkContactStore();
    let moved = false;
    const user = { openId: "ou_member", email: "member@example.com", name: "Member" };
    const client: LarkContactDirectoryClient = {
      async getDepartment() {
        return { openDepartmentId: "0", name: "Root" };
      },
      async listChildDepartments({ departmentId }) {
        return {
          departments: departmentId === "0" ? [
            { openDepartmentId: "od_b", name: moved ? "Renamed B" : "Dept B" },
            { openDepartmentId: "od_a", name: "Dept A" },
          ] : [],
          hasMore: false,
        };
      },
      async listUsersByDepartment({ departmentId }) {
        return {
          users: departmentId === "od_b" || (departmentId === "od_a" && !moved) ? [user, user] : [],
          hasMore: false,
        };
      },
    };

    await syncLarkContacts({ client, store });
    expect(store.records.get(user.openId)?.departments).toEqual([
      { openDepartmentId: "od_a", name: "Dept A" },
      { openDepartmentId: "od_b", name: "Dept B" },
    ]);

    moved = true;
    await syncLarkContacts({ client, store });
    await syncLarkContacts({ client, store });
    expect(store.records.get(user.openId)?.departments).toEqual([
      { openDepartmentId: "od_b", name: "Renamed B" },
    ]);
  });

  it("refreshes a direct department while preserving memberships outside the scan", async () => {
    const store = new MemoryLarkContactStore();
    await store.upsert({
      openId: "ou_member",
      departments: [
        { openDepartmentId: "od_outside", name: "Outside" },
        { openDepartmentId: "od_limited", name: "Old name" },
        { openDepartmentId: "od_child", name: "Unscanned child" },
      ],
    });
    const client: LarkContactDirectoryClient = {
      async getDepartment({ departmentId }) {
        return { openDepartmentId: departmentId, name: "New name" };
      },
      async listChildDepartments() {
        throw new Error("direct scan must not read children");
      },
      async listUsersByDepartment() {
        return { users: [{ openId: "ou_member", email: null, name: "Member" }], hasMore: false };
      },
    };

    await syncLarkContacts({ client, store, rootDepartmentId: "od_limited", includeChildDepartments: false });

    expect(store.records.get("ou_member")?.departments).toEqual([
      { openDepartmentId: "od_child", name: "Unscanned child" },
      { openDepartmentId: "od_limited", name: "New name" },
      { openDepartmentId: "od_outside", name: "Outside" },
    ]);
  });

  it("replaces only scanned memberships when a user moves within a limited subtree", async () => {
    const store = new MemoryLarkContactStore();
    await store.upsert({ openId: "ou_member", departments: [
      { openDepartmentId: "od_a", name: "Old team" },
      { openDepartmentId: "od_outside", name: "Outside" },
    ] });
    const client: LarkContactDirectoryClient = {
      async getDepartment({ departmentId }) {
        return { openDepartmentId: departmentId, name: "Limited" };
      },
      async listChildDepartments({ departmentId }) {
        return {
          departments: departmentId === "od_limited" ? [
            { openDepartmentId: "od_a", name: "Team A" },
            { openDepartmentId: "od_b", name: "Team B" },
          ] : [],
          hasMore: false,
        };
      },
      async listUsersByDepartment({ departmentId }) {
        return {
          users: departmentId === "od_b" ? [{ openId: "ou_member", email: null, name: "Member" }] : [],
          hasMore: false,
        };
      },
    };

    await syncLarkContacts({ client, store, rootDepartmentId: "od_limited" });

    expect(store.records.get("ou_member")?.departments).toEqual([
      { openDepartmentId: "od_b", name: "Team B" },
      { openDepartmentId: "od_outside", name: "Outside" },
    ]);
  });

  it("does not write contacts when a later user page fails", async () => {
    const store = new MemoryLarkContactStore();
    const client: LarkContactDirectoryClient = {
      async getDepartment({ departmentId }) {
        return { openDepartmentId: departmentId, name: null };
      },
      async listChildDepartments() {
        return { departments: [], hasMore: false };
      },
      async listUsersByDepartment({ pageToken }) {
        if (pageToken) throw new Error("user page unavailable");
        return {
          users: [{ openId: "ou_member", email: null, name: "Member" }],
          hasMore: true,
          nextPageToken: "page-2",
        };
      },
    };

    await expect(syncLarkContacts({ client, store })).rejects.toThrow("user page unavailable");
    expect(store.upserts).toEqual([]);
    expect(store.records.size).toBe(0);
  });

  it("keeps cached identity fields when a directory response does not expose them", async () => {
    const store = new MemoryLarkContactStore();
    await store.upsert({ openId: "ou_member", email: "known@example.com", name: "Known member" });
    const client: LarkContactDirectoryClient = {
      async getDepartment({ departmentId }) {
        return { openDepartmentId: departmentId, name: null };
      },
      async listChildDepartments() {
        return { departments: [], hasMore: false };
      },
      async listUsersByDepartment() {
        return { users: [{ openId: "ou_member", email: null, name: null }], hasMore: false };
      },
    };

    await syncLarkContacts({ client, store });

    expect(store.records.get("ou_member")).toMatchObject({
      email: "known@example.com", name: "Known member", departments: [{ openDepartmentId: "0", name: null }],
    });
  });

  it("finishes reading cached contacts before performing the first write", async () => {
    const store = new MemoryLarkContactStore();
    vi.spyOn(store, "getByOpenId").mockImplementation(async (openId) => {
      if (openId === "ou_second") throw new Error("cache unavailable");
      return undefined;
    });
    const client: LarkContactDirectoryClient = {
      async getDepartment({ departmentId }) {
        return { openDepartmentId: departmentId, name: null };
      },
      async listChildDepartments() {
        return { departments: [], hasMore: false };
      },
      async listUsersByDepartment() {
        return { users: [
          { openId: "ou_first", email: null, name: "First" },
          { openId: "ou_second", email: null, name: "Second" },
        ], hasMore: false };
      },
    };

    await expect(syncLarkContacts({ client, store })).rejects.toThrow("cache unavailable");
    expect(store.upserts).toEqual([]);
  });
});
