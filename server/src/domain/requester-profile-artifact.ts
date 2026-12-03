/** Server-owned snapshot and artifact boundary for requester profile generation. */
import { createHash } from "node:crypto";
import { z } from "zod";
import { requesterProfileClaimSchema, validateRequesterProfileClaims } from "./requester-profile.js";
import { RequesterProfileError } from "./requester-profile-error.js";
export { requesterProfileClaimSchema } from "./requester-profile.js";

const identity = z.string().min(1).max(200);
const timestamp = z.iso.datetime({ offset: true });

export const ticketRefSchema = z.strictObject({
  baseId: identity,
  tableId: identity,
  recordId: identity,
});
const ticketPersonSchema = z.object({
  name: z.string(),
  userId: identity.optional(),
  avatarUrl: z.string().optional(),
}).passthrough();

/** Only the Shadow revision affects the source fingerprint; analysis stays opaque. */
const shadowRevisionSchema = z.object({
  status: z.enum(["ok", "skipped", "error", "invalid"]),
  snapshotVersion: z.number().int().nonnegative().optional(),
}).passthrough();

/** Snapshot fields consumed by generation and DSH's semantic source fingerprint. */
export const ticketSchema = ticketRefSchema.extend({
  title: z.string(),
  ticketNumber: z.string().optional(),
  issueType: z.string().optional(),
  createdAt: timestamp.optional(),
  closedAt: timestamp.optional(),
  sourceUpdatedAt: timestamp.optional(),
  stale: z.boolean().optional(),
  ticketStatus: z.string().optional(),
  responsible: z.string().optional(),
  requester: z.string().optional(),
  priority: z.string().optional(),
  businessLine: z.string().optional(),
  requesterPeople: z.array(ticketPersonSchema).optional(),
  responsiblePeople: z.array(ticketPersonSchema).optional(),
  detailDescription: z.string().optional(),
  solution: z.string().optional(),
  syncedAt: timestamp,
  shadowAi: shadowRevisionSchema.nullish().transform(value => value ?? undefined),
}).passthrough();

export type TicketRef = z.infer<typeof ticketRefSchema>;
export type Ticket = z.infer<typeof ticketSchema>;
export function ticketKey(ref: TicketRef): string {
  return JSON.stringify([ref.baseId, ref.tableId, ref.recordId]);
}

const text = z.string().min(1)
const sourceRef = z.lazy(() => ticketRefSchema)
export const requesterProfileSubjectSchema = z.strictObject({
  baseId: text, tableId: text, userId: text, name: text, avatarUrl: z.string().optional(),
})
export const requesterProfileEvidenceSchema = z.strictObject({
  id: text, ref: sourceRef, kind: z.enum(['ticket_field', 'message', 'shadow']),
  role: z.enum(['requester', 'other', 'unknown']), excerpt: text,
  createdAt: timestamp.optional(), messageId: text.optional(), version: text, eventKey: text,
})
export const requesterProfileSourceSchema = z.strictObject({
  label: text, observedAt: timestamp, latestSyncedAt: timestamp.optional(), limitations: z.array(z.string()),
})
export const savedRequesterProfileSchema = z.strictObject({
  generatedAt: timestamp, model: text, methodVersion: z.literal('v3-draft'),
  source: requesterProfileSourceSchema,
  claims: z.array(requesterProfileClaimSchema).max(20),
  evidence: z.array(requesterProfileEvidenceSchema).max(100_000), limitations: z.array(z.string()),
})
const artifactProfileSchema = savedRequesterProfileSchema.extend({
  subject: requesterProfileSubjectSchema,
  sources: z.array(z.strictObject({ ref: sourceRef, fingerprint: text })).min(1).max(10_000),
}).superRefine((profile, context) => {
  const key = (ref: z.infer<typeof sourceRef>) => JSON.stringify([ref.baseId, ref.tableId, ref.recordId])
  const sources = new Map(profile.sources.map(source => [key(source.ref), source.ref]))
  const evidence = new Map(profile.evidence.map(item => [item.id, item]))
  const invalid = (message: string) => context.addIssue({ code: 'custom', message })
  if (sources.size !== profile.sources.length || evidence.size !== profile.evidence.length || new Set(profile.claims.map(claim => claim.id)).size !== profile.claims.length) invalid('Duplicate profile identities')
  for (const ref of sources.values()) {
    if (ref.baseId !== profile.subject.baseId || ref.tableId !== profile.subject.tableId) invalid('Source scope does not match subject')
  }
  const events = new Map<string, string>()
  for (const item of profile.evidence) {
    const ref = key(item.ref)
    if (!sources.has(ref)) invalid('Evidence source missing')
    const event = events.get(ref)
    if (event !== undefined && event !== item.eventKey) invalid('Conflicting event keys for one Ticket')
    events.set(ref, item.eventKey)
  }
  try {
    validateRequesterProfileClaims(profile.claims, profile.evidence.map(item => ({ ...item, ticketKey: key(item.ref) })), { requireEvents: true, requireMessageId: true })
  } catch (error) {
    if (!(error instanceof RequesterProfileError)) throw error
    const path = error.diagnostic.issues?.[0]?.path.split('.').map(part => /^\d+$/.test(part) ? Number(part) : part) ?? []
    context.addIssue({ code: 'custom', message: error.code, path })
  }
})
export const requesterProfileArtifactSchema = z.strictObject({
  schemaVersion: z.literal(1), generatedAt: timestamp, profiles: z.array(artifactProfileSchema).max(10_000),
}).superRefine((artifact, context) => {
  const identities = artifact.profiles.map(profile => JSON.stringify([profile.subject.baseId, profile.subject.tableId, profile.subject.userId]))
  if (new Set(identities).size !== identities.length) context.addIssue({ code: 'custom', message: 'Duplicate requester profile' })
})
export type RequesterProfileArtifact = z.infer<typeof requesterProfileArtifactSchema>;
export type RequesterProfileEvidence = z.infer<typeof requesterProfileEvidenceSchema>;
export type RequesterProfileClaim = z.infer<typeof requesterProfileClaimSchema>;
export type SavedRequesterProfile = z.infer<typeof savedRequesterProfileSchema>;

const statusKey = (value: string | undefined) => value?.trim().toLocaleLowerCase() ?? "";
const validDate = (value: string | undefined): number | undefined => {
  if (!value?.trim()) return undefined;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
};

/** Byte-compatible with the DSH artifact v1 consumer, including Shadow revisions. */
export function requesterProfileTicketFingerprint(ticket: Ticket): string {
  return createHash("sha256").update(JSON.stringify({
    key: ticketKey(ticket), title: ticket.title, description: ticket.detailDescription ?? "", solution: ticket.solution ?? "",
    requesterIds: [...new Set(ticket.requesterPeople?.flatMap(person => person.userId ? [person.userId] : []) ?? [])].sort(),
    responsible: ticket.responsible ?? "", status: statusKey(ticket.ticketStatus), priority: ticket.priority ?? "",
    businessLine: ticket.businessLine ?? "", issueType: ticket.issueType ?? "",
    createdAt: validDate(ticket.createdAt) ?? null, closedAt: validDate(ticket.closedAt) ?? null,
    sourceUpdatedAt: validDate(ticket.sourceUpdatedAt) ?? null, stale: ticket.stale ?? false,
    shadowVersion: ticket.shadowAi?.status === "ok" ? ticket.shadowAi.snapshotVersion ?? null : null,
  })).digest("hex");
}
