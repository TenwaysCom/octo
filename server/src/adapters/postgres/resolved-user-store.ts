import { WorkspaceRoles } from "./workspace-roles.js";
import { randomUUID } from "node:crypto";
import type { Kysely, Selectable } from "kysely";
import { getSharedDatabase } from "./database.js";
import type { DatabaseSchema } from "./schema.js";

export interface ResolvedUserRecord {
  id: string;
  status: "pending_lark_identity" | "active" | "conflict";
  larkTenantKey: string | null;
  larkId: string | null;
  larkEmail: string | null;
  larkName: string | null;
  larkAvatarUrl: string | null;
  meegleBaseUrl: string | null;
  meegleUserKey: string | null;
  githubId: string | null;
  role: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ResolvedUserStore {
  workspacePolicy?: WorkspaceRoles["read"];
  getById(id: string): Promise<ResolvedUserRecord | undefined>;
  getByLarkId(larkId: string): Promise<ResolvedUserRecord | undefined>;
  getByLarkIdentity(larkTenantKey: string, larkId: string): Promise<ResolvedUserRecord | undefined>;
  getByGithubId(githubId: string): Promise<ResolvedUserRecord | undefined>;
  getByMeegleIdentity(
    meegleBaseUrl: string,
    meegleUserKey: string,
  ): Promise<ResolvedUserRecord | undefined>;
  create(input: {
    status: ResolvedUserRecord["status"];
    larkTenantKey?: string;
    larkId?: string;
    larkEmail?: string;
    larkName?: string;
    larkAvatarUrl?: string;
    meegleBaseUrl?: string;
    meegleUserKey?: string;
    githubId?: string;
    role?: string;
  }): Promise<ResolvedUserRecord>;
  update(input: ResolvedUserRecord): Promise<ResolvedUserRecord>;
}

function toRecord(
  row: Selectable<DatabaseSchema["users"]> | undefined,
): ResolvedUserRecord | undefined {
  if (!row) {
    return undefined;
  }

  return {
    id: row.id,
    status:
      row.status === "active" || row.status === "conflict"
        ? row.status
        : "pending_lark_identity",
    larkTenantKey: row.lark_tenant_key,
    larkId: row.lark_id,
    larkEmail: row.lark_email,
    larkName: row.lark_name,
    larkAvatarUrl: row.lark_avatar_url,
    meegleBaseUrl: row.meegle_base_url,
    meegleUserKey: row.meegle_user_key,
    githubId: row.github_id,
    role: row.role,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export class PostgresResolvedUserStore implements ResolvedUserStore {
  constructor(private readonly db?: Kysely<DatabaseSchema>) {}

  workspacePolicy(tenant: string) {
    return new WorkspaceRoles(this.db ?? getSharedDatabase()).read(tenant);
  }

  private get database(): Kysely<DatabaseSchema> {
    return this.db ?? getSharedDatabase();
  }

  async getById(id: string): Promise<ResolvedUserRecord | undefined> {
    return toRecord(
      await this.database.selectFrom("users")
        .selectAll()
        .where("id", "=", id)
        .executeTakeFirst(),
    );
  }

  async getByLarkId(larkId: string): Promise<ResolvedUserRecord | undefined> {
    return toRecord(
      await this.database.selectFrom("users")
        .selectAll()
        .where("lark_id", "=", larkId)
        .executeTakeFirst(),
    );
  }

  async getByLarkIdentity(
    larkTenantKey: string,
    larkId: string,
  ): Promise<ResolvedUserRecord | undefined> {
    return toRecord(
      await this.database.selectFrom("users")
        .selectAll()
        .where("lark_tenant_key", "=", larkTenantKey)
        .where("lark_id", "=", larkId)
        .executeTakeFirst(),
    );
  }

  async getByGithubId(githubId: string): Promise<ResolvedUserRecord | undefined> {
    const rows = await this.database.selectFrom("users")
      .selectAll()
      .where((eb) => eb(eb.fn<string>("lower", ["github_id"]), "=", githubId.toLowerCase()))
      .limit(2)
      .execute();
    return rows.length === 1 ? toRecord(rows[0]) : undefined;
  }

  async getByMeegleIdentity(
    meegleBaseUrl: string,
    meegleUserKey: string,
  ): Promise<ResolvedUserRecord | undefined> {
    return toRecord(
      await this.database.selectFrom("users")
        .selectAll()
        .where("meegle_base_url", "=", meegleBaseUrl)
        .where("meegle_user_key", "=", meegleUserKey)
        .executeTakeFirst(),
    );
  }

  async create(input: {
    status: ResolvedUserRecord["status"];
    larkTenantKey?: string;
    larkId?: string;
    larkEmail?: string;
    larkName?: string;
    larkAvatarUrl?: string;
    meegleBaseUrl?: string;
    meegleUserKey?: string;
    githubId?: string;
    role?: string;
  }): Promise<ResolvedUserRecord> {
    const now = new Date().toISOString();
    const id = randomUUID();

    await this.database.insertInto("users").values({
      id,
      status: input.status,
      lark_tenant_key: input.larkTenantKey ?? null,
      lark_id: input.larkId ?? null,
      lark_email: input.larkEmail ?? null,
      lark_name: input.larkName ?? null,
      lark_avatar_url: input.larkAvatarUrl ?? null,
      meegle_base_url: input.meegleBaseUrl ?? null,
      meegle_user_key: input.meegleUserKey ?? null,
      github_id: input.githubId ?? null,
      role: input.role ?? null,
      created_at: now,
      updated_at: now,
    }).execute();

    return {
      id,
      status: input.status,
      larkTenantKey: input.larkTenantKey ?? null,
      larkId: input.larkId ?? null,
      larkEmail: input.larkEmail ?? null,
      larkName: input.larkName ?? null,
      larkAvatarUrl: input.larkAvatarUrl ?? null,
      meegleBaseUrl: input.meegleBaseUrl ?? null,
      meegleUserKey: input.meegleUserKey ?? null,
      githubId: input.githubId ?? null,
      role: input.role ?? null,
      createdAt: now,
      updatedAt: now,
    };
  }

  async update(input: ResolvedUserRecord): Promise<ResolvedUserRecord> {
    const updatedAt = new Date().toISOString();

    await this.database.updateTable("users").set({
      status: input.status,
      lark_tenant_key: input.larkTenantKey,
      lark_id: input.larkId,
      lark_email: input.larkEmail,
      lark_name: input.larkName,
      lark_avatar_url: input.larkAvatarUrl,
      meegle_base_url: input.meegleBaseUrl,
      meegle_user_key: input.meegleUserKey,
      github_id: input.githubId,
      role: input.role,
      updated_at: updatedAt,
    }).where("id", "=", input.id)
      .execute();

    return {
      ...input,
      updatedAt,
    };
  }
}

let defaultStore: ResolvedUserStore | undefined;

export function configureResolvedUserStore(store: ResolvedUserStore): void {
  defaultStore = store;
}

export function getResolvedUserStore(): ResolvedUserStore {
  if (!defaultStore) {
    defaultStore = new PostgresResolvedUserStore();
  }

  return defaultStore;
}

type DirectoryBinding = { id: string; tenant: string; openId: string; userKey: string; baseUrl: string };
export async function bindDirectoryIdentity(pair: DirectoryBinding, db = getSharedDatabase()) {
  // A concurrent bind or a directory change must never replace a user's identity.
  const result = await db.updateTable("users")
    .set({ meegle_base_url: pair.baseUrl, meegle_user_key: pair.userKey, updated_at: new Date().toISOString() })
    .where("id", "=", pair.id).where("status", "=", "active")
    .where("lark_tenant_key", "=", pair.tenant).where("lark_id", "=", pair.openId)
    .where("meegle_user_key", "is", null).where("meegle_base_url", "is", null)
    .where("lark_id", "in", db.selectFrom("lark_contacts").select("open_id").where("meegle_user_key", "=", pair.userKey))
    .executeTakeFirst();
  return result.numUpdatedRows === 1n;
}
