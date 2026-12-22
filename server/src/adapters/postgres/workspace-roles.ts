import { sql, type Kysely } from "kysely";
import type { DatabaseSchema } from "./schema.js";
import { effectiveAccess, policySchema, type Policy, type WorkspacePolicy } from "../../modules/lark-auth/web-workspace-access.js";

export class RoleChangeError extends Error {}

// Each Octo deployment serves one team. Never take a workspace selector from a client.
export const workspaceTeam = () => process.env.OCTO_WORKSPACE_TEAM_ID?.trim() || "";

export class WorkspaceRoles {
  constructor(private readonly db: Kysely<DatabaseSchema>, private readonly teamId = workspaceTeam()) {}

  async read(tenant: string): Promise<WorkspacePolicy | undefined> {
    if (!tenant || !this.teamId) return;
    const row = (await sql<{ revision: number; policy: unknown }>`
      SELECT revision, policy FROM workspace_role_revisions
      WHERE tenant_key = ${tenant} AND team_id = ${this.teamId} ORDER BY revision DESC LIMIT 1
    `.execute(this.db)).rows[0];
    if (row) return { ...policySchema.parse(row.policy), revision: row.revision, teamId: this.teamId };
  }

  async users(tenant: string) {
    return this.db.selectFrom("users").select(["id", "lark_name as name", "status"])
      .where("lark_tenant_key", "=", tenant).orderBy("id").execute();
  }

  async save(tenant: string, actor: string, expected: number, input: Policy) {
    if (!this.teamId || !tenant) throw new RoleChangeError("WORKSPACE_NOT_CONFIGURED");
    const policy = policySchema.parse(input);
    const current = await this.read(tenant);
    if ((current?.revision ?? 0) !== expected) throw new RoleChangeError("REVISION_CONFLICT");
    if (current && !effectiveAccess(current, actor).modules.admin) throw new RoleChangeError("ADMIN_REQUIRED");
    const users = new Map((await this.users(tenant)).map(u => [u.id, u.status]));
    if (users.get(actor) !== "active") throw new RoleChangeError("ADMIN_REQUIRED");
    if (policy.assignments.some(a => !users.has(a.userId))) throw new RoleChangeError("UNKNOWN_USER");
    const next = { ...policy, teamId: this.teamId, revision: expected + 1 };
    if (!next.assignments.some(a => users.get(a.userId) === "active" && effectiveAccess(next, a.userId).modules.admin)) {
      throw new RoleChangeError("LAST_ADMIN_REQUIRED");
    }
    // A team has one tenant. The unique sequence also serializes concurrent edits.
    try {
      await sql`INSERT INTO workspace_role_revisions (tenant_key,team_id,revision,policy,changed_by)
        VALUES (${tenant},${this.teamId},${next.revision},${JSON.stringify(policy)}::jsonb,${actor})`.execute(this.db);
    } catch (error) {
      if ((error as { code?: string }).code === "23505") throw new RoleChangeError("REVISION_CONFLICT");
      throw error;
    }
    return next.revision;
  }
}
