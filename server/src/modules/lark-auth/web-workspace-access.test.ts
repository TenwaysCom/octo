import { describe, it, expect } from "vitest";
import { approvalScope, emptyModules, effectiveAccess, policySchema, type WorkspacePolicy } from "./web-workspace-access.js";
import { WorkspaceRoles } from "../../adapters/postgres/workspace-roles.js";
import { createTestPostgresDatabase } from "../../adapters/postgres/test-db.js";

function sample(): WorkspacePolicy {
  return { teamId: "primary", revision: 1,
    approval: { fields: ["form"], attachments: [], aiAllowedFields: ["form.goal"] },
    roles: [
      { id: "one", name: "Admin", enabled: true, modules: { ...emptyModules, ticket: 1, approval: 1 } },
      { id: "two", name: "Blue", enabled: true, modules: { ...emptyModules, ticket: 2, data: 1 } },
      { id: "three", name: "Green", enabled: true, modules: { ...emptyModules, admin: 1 } },
      { id: "four", name: "Empty", enabled: true, modules: emptyModules },
    ],
    assignments: [{ userId: "u", roleIds: ["one", "two"] }, { userId: "owner", roleIds: ["three"] }, { userId: "empty", roleIds: ["four"] }],
  };
}
describe("Octo workspace roles", () => {
  it("unions levels without role-name rules and drops only the last grant", () => {
    const p = sample();
    const current = () => effectiveAccess(p, "u");
    expect(current().modules).toEqual({ ...emptyModules, ticket: 2, data: 1, approval: 1 });
    p.assignments[0]!.roleIds.reverse();
    p.roles[0]!.name = "other";
    expect(current().modules).toEqual({ ...emptyModules, ticket: 2, data: 1, approval: 1 });
    p.roles[1]!.enabled = false;
    expect(current().modules).toEqual({ ...emptyModules, ticket: 1, approval: 1 });
    p.assignments[0]!.roleIds = [];
    expect(current().roles).toEqual([]);
    expect(effectiveAccess(p, "empty").roles).toEqual(["Empty"]);
    expect(effectiveAccess(undefined, "owner").modules).toEqual(emptyModules);
  });
  it("expands Admin without extending AI fields", () => {
    const p = sample();
    const access = effectiveAccess(p, "owner");
    expect(access.modules).toEqual({ ticket: 2, github: 2, approval: 1, data: 2, sync: 2, kcs: 2, meegle: 1, admin: 1, general: 1 });
    expect(approvalScope(access, p)).toEqual({ fields: ["form", "people", "opinions", "comments"], attachments: ["form", "timeline", "comment"], aiAllowedFields: ["form.goal"] });
    expect(approvalScope(effectiveAccess(p,"u"), p)).toEqual(p.approval);
    p.roles[2]!.modules.admin = 0;
    expect(effectiveAccess(p,"owner").modules).toEqual(emptyModules);
  });
  it("isolates revisions, rejects stale writes, foreign users and final admin removal", async () => {
    const { db } = await createTestPostgresDatabase();
    try {
      for (const id of ["owner", "u", "empty"]) await db.insertInto("users").values({
        id, status: "active", lark_tenant_key: "tenant", lark_id: id, lark_email: null, lark_name: null,
        lark_avatar_url: null, meegle_base_url: null, meegle_user_key: null, github_id: null, role: "admin",
        created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
      }).execute();
      const store = new WorkspaceRoles(db, "primary");
      const { roles, assignments, approval } = sample();
      const policy = policySchema.parse({ roles, assignments, approval });
      expect(await store.save("tenant", "owner", 0, policy)).toBe(1);
      expect(await store.read("tenant")).toEqual(sample());
      expect(await store.read("foreign")).toBeUndefined();
      expect(await new WorkspaceRoles(db, "other").read("tenant")).toBeUndefined();
      await expect(store.save("tenant","u",1,policy)).rejects.toThrow("ADMIN_REQUIRED");
      await expect(store.save("tenant","owner",0,policy)).rejects.toThrow("REVISION_CONFLICT");
      await expect(store.save("tenant","owner",1,{ ...policy, assignments: [] })).rejects.toThrow("LAST_ADMIN_REQUIRED");
      await expect(store.save("tenant","owner",1,{ ...policy, assignments: [{ userId:"other", roleIds:["three"] }] })).rejects.toThrow("UNKNOWN_USER");
      const results = await Promise.allSettled([store.save("tenant","owner",1,policy), store.save("tenant","owner",1,policy)]);
      expect(results.filter(r => r.status === "fulfilled")).toHaveLength(1);
      const rejected = results.find(r => r.status === "rejected");
      expect(rejected?.reason.message).toBe("REVISION_CONFLICT");
      expect((await store.read("tenant"))?.revision).toBe(2);
    } finally { await db.destroy(); }
  });
});
