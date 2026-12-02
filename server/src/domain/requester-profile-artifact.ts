/** Server-owned snapshot and artifact boundary for requester profile generation. */
import { createHash } from "node:crypto";
import { z } from "zod";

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
export const requesterProfileClaimSchema = z.strictObject({
  id: text, kind: z.enum(['communication', 'needs', 'personality']), statement: text,
  scope: z.string().optional(), basis: z.enum(['explicit', 'repeated']), status: z.enum(['supported', 'conflicting']),
  evidenceIds: z.array(text).min(1), counterEvidenceIds: z.array(text),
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
  for (const claim of profile.claims) {
    const refs = [...claim.evidenceIds, ...claim.counterEvidenceIds]
    if (new Set(refs).size !== refs.length || refs.some(id => !evidence.has(id))) { invalid('Invalid claim reference'); continue }
    const support = claim.evidenceIds.flatMap(id => { const item = evidence.get(id); return item ? [item] : [] })
    const primary = support.filter(item => item.kind === 'ticket_field' || item.kind === 'message' && item.role === 'requester')
    if ((claim.status === 'conflicting') !== (claim.counterEvidenceIds.length > 0)) invalid('Conflict must include counter evidence')
    if (claim.kind !== 'needs' && refs.some(id => { const item = evidence.get(id); return item?.kind !== 'message' || item.role !== 'requester' || !item.messageId })) invalid('Requester original message required')
    if (claim.kind === 'needs' && !primary.length) invalid('Original request evidence required')
    const repeated = claim.kind === 'needs' ? primary : support
    if (claim.basis === 'repeated' && (new Set(repeated.map(item => item.eventKey)).size < 2 || new Set(repeated.map(item => key(item.ref))).size < 2)) invalid('Independent events required')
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
