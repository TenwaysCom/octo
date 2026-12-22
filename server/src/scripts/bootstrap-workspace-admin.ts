import "dotenv/config";
import { randomUUID } from "node:crypto";
import { closeSharedDatabase, ensureSharedDatabase } from "../adapters/postgres/database.js";
import { WorkspaceRoles, workspaceTeam } from "../adapters/postgres/workspace-roles.js";
import { emptyModules } from "../modules/lark-auth/web-workspace-access.js";

const [tenant, userId] = process.argv.slice(2);
if (!tenant || !userId || !workspaceTeam()) throw new Error("Set OCTO_WORKSPACE_TEAM_ID and supply tenant and active Octo user ID");
const id = randomUUID();
try {
  const roles = new WorkspaceRoles(await ensureSharedDatabase());
  await roles.save(tenant, userId, 0, {
    roles: [{ id, name: "工作台管理员", enabled: true, modules: { ...emptyModules, admin: 1 } }],
    assignments: [{ userId, roleIds: [id] }],
    approval: { fields: [], attachments: [], aiAllowedFields: [] },
  });
  process.stdout.write("Initial workspace administrator provisioned.\n");
} finally {
  await closeSharedDatabase();
}
