import { z } from "zod";

const larkContactDepartmentsSchema = z.array(z.object({
  openDepartmentId: z.string().min(1),
  name: z.string().nullable(),
}));

export type LarkContactDepartment = z.infer<typeof larkContactDepartmentsSchema>[number];

export function parseLarkContactDepartments(value: string | null | undefined): LarkContactDepartment[] {
  if (!value) return [];
  try {
    const parsed = larkContactDepartmentsSchema.safeParse(JSON.parse(value));
    return parsed.success ? parsed.data : [];
  } catch {
    return [];
  }
}

export interface LarkContactRecord {
  openId: string;
  email: string | null;
  name: string | null;
  meegleUserKey: string | null;
  avatarUrl?: string | null;
  avatarSourceSyncedAt?: string | null;
  departments?: LarkContactDepartment[];
  createdAt: string;
  updatedAt: string;
}

export interface LarkContactStore {
  getByOpenId(openId: string): Promise<LarkContactRecord | undefined>;
  getByEmail(email: string): Promise<LarkContactRecord | undefined>;
  getByMeegleUserKey(meegleUserKey: string): Promise<LarkContactRecord | undefined>;
  upsert(input: {
    openId: string;
    email?: string | null;
    name?: string | null;
    meegleUserKey?: string | null;
    departments?: LarkContactDepartment[];
  }): Promise<LarkContactRecord>;
}
