import type { LarkContactDepartment, LarkContactStore } from "../../adapters/lark/contact-store.js";
import type {
  LarkContactDirectoryClient,
  LarkContactUser,
} from "../../adapters/lark/contact-client.js";
import { logger } from "../../logger.js";

const syncLogger = logger.child({ module: "lark-contact-sync-service" });

export interface SyncLarkContactsRequest {
  client: LarkContactDirectoryClient;
  store: LarkContactStore;
  rootDepartmentId?: string;
  pageSize?: number;
  includeChildDepartments?: boolean;
}

export interface SyncLarkContactsResult {
  departmentsScanned: number;
  usersScanned: number;
  contactsUpserted: number;
  contactsSkipped: number;
}

export async function syncLarkContacts(request: SyncLarkContactsRequest): Promise<SyncLarkContactsResult> {
  const rootDepartmentId = request.rootDepartmentId ?? "0";
  const rootDepartment = await request.client.getDepartment({ departmentId: rootDepartmentId });
  const departments = request.includeChildDepartments === false
    ? [{ openDepartmentId: rootDepartmentId, name: normalizeString(rootDepartment.name) ?? null }]
    : await listDepartments(request.client, rootDepartmentId, rootDepartment.name, request.pageSize);
  const scannedDepartmentIds = new Set(departments.map((department) => department.openDepartmentId));
  const contactsByOpenId = new Map<string, {
    openId: string;
    email: string | null;
    name: string | null;
    departments: LarkContactDepartment[];
  }>();

  const result: SyncLarkContactsResult = {
    departmentsScanned: departments.length,
    usersScanned: 0,
    contactsUpserted: 0,
    contactsSkipped: 0,
  };

  for (const department of departments) {
    const departmentId = department.openDepartmentId;
    let pageToken: string | undefined;
    do {
      const page = await request.client.listUsersByDepartment({
        departmentId,
        pageToken,
        pageSize: request.pageSize,
      });

      for (const user of page.users) {
        result.usersScanned += 1;
        const contact = normalizeContact(user);
        if (!contact) {
          result.contactsSkipped += 1;
          continue;
        }

        const existing = contactsByOpenId.get(contact.openId);
        if (existing) {
          if (!existing.departments.some((item) => item.openDepartmentId === departmentId)) {
            existing.departments.push(department);
          }
        } else {
          contactsByOpenId.set(contact.openId, { ...contact, departments: [department] });
        }
      }

      pageToken = requireNextPageToken(page.hasMore, page.nextPageToken, "users", departmentId);
    } while (pageToken);
  }

  const contacts = Array.from(contactsByOpenId.values());
  for (const contact of contacts) {
    const existing = await request.store.getByOpenId(contact.openId);
    contact.email ??= existing?.email ?? null;
    contact.name ??= existing?.name ?? null;
    if (rootDepartmentId !== "0" || request.includeChildDepartments === false) {
      contact.departments.push(...(existing?.departments ?? []).filter(
        (department) => !scannedDepartmentIds.has(department.openDepartmentId),
      ));
    }
  }

  for (const contact of contacts) {
    contact.departments = Array.from(new Map(
      contact.departments.map((department) => [department.openDepartmentId, department]),
    ).values()).sort((left, right) => left.openDepartmentId.localeCompare(right.openDepartmentId));
    await request.store.upsert(contact);
    result.contactsUpserted += 1;
  }

  syncLogger.info(result, "LARK_CONTACT_SYNC_COMPLETED");
  return result;
}

async function listDepartments(
  client: LarkContactDirectoryClient,
  rootDepartmentId: string,
  rootDepartmentName: string | null,
  pageSize?: number,
): Promise<LarkContactDepartment[]> {
  const seen = new Set<string>([rootDepartmentId]);
  const departments = [{ openDepartmentId: rootDepartmentId, name: normalizeString(rootDepartmentName) ?? null }];
  const pendingDepartmentIds = [rootDepartmentId];

  for (let index = 0; index < pendingDepartmentIds.length; index += 1) {
    const parentDepartmentId = pendingDepartmentIds[index];
    let pageToken: string | undefined;

    do {
      const page = await client.listChildDepartments({
        departmentId: parentDepartmentId,
        pageToken,
        pageSize,
      });

      for (const department of page.departments) {
        const departmentId = normalizeString(department.openDepartmentId);
        if (departmentId && !seen.has(departmentId)) {
          seen.add(departmentId);
          departments.push({ openDepartmentId: departmentId, name: normalizeString(department.name) ?? null });
          pendingDepartmentIds.push(departmentId);
        }
      }

      pageToken = requireNextPageToken(page.hasMore, page.nextPageToken, "departments", parentDepartmentId);
    } while (pageToken);
  }

  return departments;
}

function normalizeContact(user: LarkContactUser): {
  openId: string;
  email: string | null;
  name: string | null;
} | undefined {
  const openId = normalizeString(user.openId);
  if (!openId) {
    return undefined;
  }

  return {
    openId,
    email: normalizeString(user.email) ?? null,
    name: normalizeString(user.name) ?? null,
  };
}

function normalizeString(value: string | null | undefined): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }

  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
}

function requireNextPageToken(
  hasMore: boolean,
  nextPageToken: string | undefined,
  resource: string,
  ownerId: string,
): string | undefined {
  if (!hasMore) {
    return undefined;
  }

  if (!nextPageToken) {
    throw new Error(`Lark contact ${resource} page for ${ownerId} has more data but no next page token`);
  }

  return nextPageToken;
}
