import { effectiveAccess, emptyModules, type Modules, type WorkspacePolicy } from "./web-workspace-access.js";

export function testPolicy(userId: string, modules: Partial<Modules>): WorkspacePolicy {
  return { teamId: "team", revision: 1,
    roles: [{ id: "sample", name: "Sample", enabled: true, modules: { ...emptyModules, ...modules } }],
    assignments: [{ userId, roleIds: ["sample"] }],
    approval: { fields: [], attachments: [], aiAllowedFields: [] },
  };
}
export const testAccess = (modules: Partial<Modules>) => effectiveAccess(testPolicy("operator", modules), "operator");
