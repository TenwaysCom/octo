import { z } from "zod";

const id = z.string().trim().min(1).max(200);
const basic = z.union([z.literal(0), z.literal(1)]);
const extra = z.union([basic, z.literal(2)]);
export const moduleSchema = z.object({
  ticket: extra, approval: basic, github: extra, meegle: basic, data: extra,
  general: basic, kcs: extra, sync: extra, admin: basic,
}).strict();
export type Modules = z.infer<typeof moduleSchema>;
export const emptyModules: Modules = { ticket: 0, approval: 0, github: 0, meegle: 0, data: 0, general: 0, kcs: 0, sync: 0, admin: 0 };
const allModules: Modules = { ticket: 2, approval: 1, github: 2, meegle: 1, data: 2, general: 1, kcs: 2, sync: 2, admin: 1 };
const fields = ["form", "people", "opinions", "comments"] as const;
const attachments = ["form", "timeline", "comment"] as const;
export const aiKeys = ["requestType", "system", "status", "startedAt", "endedAt",
  "form.background", "form.painPoints", "form.goal", "form.expectedBenefits", "form.solution",
  "form.reason", "form.adjustment", "form.impact", "form.urgency", "form.expectedDelivery",
  "form.processChange", "form.affectsOthers"] as const;
const unique = (ids: string[]) => new Set(ids).size === ids.length;
export const policySchema = z.object({
  roles: z.array(z.object({ id, name: z.string().trim().min(1).max(80), enabled: z.boolean(), modules: moduleSchema }).strict()).max(250),
  assignments: z.array(z.object({ userId: id, roleIds: z.array(id).max(250).refine(unique) }).strict()),
  approval: z.object({
    fields: z.array(z.enum(fields)).refine(unique),
    attachments: z.array(z.enum(attachments)).refine(unique),
    aiAllowedFields: z.array(z.enum(aiKeys)).refine(unique),
  }).strict(),
}).strict().refine(({ roles, assignments }) => {
  const ids = new Set(roles.map(r => r.id));
  return ids.size === roles.length && unique(roles.map(r => r.name.toLowerCase())) &&
    unique(assignments.map(a => a.userId)) && assignments.every(a => a.roleIds.every(i => ids.has(i)));
}, "角色、名称或分配重复，或引用了不存在的角色");
export type Policy = z.infer<typeof policySchema>;
export interface WorkspacePolicy extends Policy { revision: number; teamId: string }
export type WebWorkspaceAccess = {
  teamId: string; revision: number; roles: string[]; modules: Modules;
  dataQuery: boolean;
};
export function effectiveAccess(policy: WorkspacePolicy | undefined, userId: string): WebWorkspaceAccess {
  const ids = new Set(policy?.assignments.find(a => a.userId === userId)?.roleIds);
  const roles = policy?.roles.filter(r => r.enabled && ids.has(r.id)) ?? [];
  const modules = { ...emptyModules };
  for (const role of roles) {
    for (const key of Object.keys(modules) as (keyof Modules)[]) {
      if (role.modules[key] > modules[key]) Object.assign(modules, { [key]: role.modules[key] });
    }
  }
  if (modules.admin) Object.assign(modules, allModules);
  return {
    revision: policy?.revision ?? 0, teamId: policy?.teamId ?? "", roles: roles.map(r => r.name), modules,
    dataQuery: !!modules.data,
  };
}

export type ApprovalScope = Policy["approval"];
export function approvalScope(access: WebWorkspaceAccess, policy?: WorkspacePolicy): ApprovalScope {
  return {
    fields: access.modules.admin ? [...fields] : policy?.approval.fields ?? [],
    attachments: access.modules.admin ? [...attachments] : policy?.approval.attachments ?? [],
    aiAllowedFields: policy?.approval.aiAllowedFields ?? [],
  };
}

export function modulesFor(identity: { workspaceAccess?: WebWorkspaceAccess }) {
  return identity.workspaceAccess?.modules ?? emptyModules;
}

export const searchModules = { "lark-tickets": "ticket", "github-pull-requests": "github", "meegle-workitems": "meegle" } as const;
