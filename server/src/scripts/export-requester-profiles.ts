/** Explicit, read-only Octo export. This module never discovers or opens a database on import. */
import { createHash } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse as parseEnv } from 'dotenv'
import { Client } from 'pg'
import { z } from 'zod'
import { ticketKey, ticketSchema, requesterProfileTicketFingerprint, type Ticket } from '../domain/requester-profile-artifact.js'
import { prepareTicketThread, redactSupportText } from '../domain/support-ticket-analysis.js'
import { buildLarkTicketCleaningProjection } from '../application/services/lark-ticket-cleaning.js'
import { LARK_TICKET_FIELD_CANDIDATES } from '../domain/lark-ticket-fields.js'
import { parseLarkTicketShadowAi } from '../domain/lark-ticket-ai.js'
import { REQUESTER_PROFILE_MAX_TOP, REQUESTER_PROFILE_DEFAULT_MODE, requesterProfileAnalysisModeSchema, requesterProfileTopSchema } from '../domain/requester-profile.js'

import { prepareRequesterProfileSubject, validateBundle } from '../application/services/requester-profile-analysis.js'

const text = z.string().trim().min(1)
const path = text.refine(value => isAbsolute(value) && !value.includes('\0'))
export const exportScopesSchema = z.array(z.strictObject({ baseId: text, tableId: text })).min(1).max(100)
type Scope = z.infer<typeof exportScopesSchema>[number]
const selectionSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('requester'), requesterId: text }),
  z.strictObject({ kind: z.literal('top'), limit: requesterProfileTopSchema }),
])
type Selection = z.infer<typeof selectionSchema>
const optionsSchema = z.strictObject({ databaseEnvFile: path, scopesFile: path, outputDir: path, selection: selectionSchema, mode: requesterProfileAnalysisModeSchema.default(REQUESTER_PROFILE_DEFAULT_MODE) })
export function parseExportArgs(args: string[]) {
  const values = new Map<string, string>()
  const accepted = new Set(['--database-env-file', '--scopes', '--output-dir', '--requester-id', '--top', '--mode'])
  for (let i = 0; i < args.length; i += 2) {
    const flag = args[i], value = args[i + 1]
    if (!flag || !accepted.has(flag) || !value || value.startsWith('--') || values.has(flag)) throw new Error('EXPORT_ARGUMENT_INVALID')
    values.set(flag, value)
  }
  if (values.has('--requester-id') === values.has('--top')) throw new Error('EXPORT_SELECTION_REQUIRED')
  const top = values.get('--top')
  if (top !== undefined && (!/^\d+$/.test(top) || !requesterProfileTopSchema.safeParse(Number(top)).success)) throw new Error('EXPORT_TOP_INVALID')
  return optionsSchema.parse({
    mode: values.get('--mode'), databaseEnvFile: values.get('--database-env-file'),
    scopesFile: values.get('--scopes'), outputDir: values.get('--output-dir'),
    selection: values.has('--requester-id') ? { kind: 'requester', requesterId: values.get('--requester-id') }
      : { kind: 'top', limit: Number(values.get('--top')) },
  })
}
export function validateExportScopes(value: unknown, selection: Selection): Scope[] {
  const scopes = exportScopesSchema.parse(value)
  if (new Set(scopes.map(scope => JSON.stringify([scope.baseId, scope.tableId]))).size !== scopes.length) throw new Error('EXPORT_DUPLICATE_SCOPE')
  if (selection.kind === 'requester' && scopes.length !== 1) throw new Error('EXPORT_SINGLE_REQUESTER_REQUIRES_ONE_SCOPE')
  return scopes
}

// Metadata priority is shared with Octo's field projection. Field names and IDs remain parameters.
const peopleExpression = `(SELECT entry.value FROM jsonb_each(s.fields_json::jsonb) entry
  WHERE entry.key = ANY($2::text[]) AND entry.value NOT IN ('null'::jsonb, '""'::jsonb)
  ORDER BY array_position($2::text[], entry.key) LIMIT 1)`
const visible = `FROM lark_base_ticket_syncs s
LEFT JOIN lark_base_ticket_octo o USING (base_id, table_id, record_id)
WHERE o.deleted_at IS NULL AND EXISTS (
 SELECT 1 FROM jsonb_to_recordset($1::jsonb) scope("baseId" text, "tableId" text)
 WHERE scope."baseId" = s.base_id AND scope."tableId" = s.table_id)`
export function requesterRankingQuery(scopes: Scope[], requesterFields: string[], selection: Selection) {
  selection = selectionSchema.parse(selection)
  validateExportScopes(scopes, selection)
  const candidates = z.array(text).min(1).parse(requesterFields)
  return { text: `WITH visible AS (SELECT s.base_id, s.table_id, s.record_id, ${peopleExpression} AS people ${visible})
SELECT base_id, table_id, person->>'id' AS person_id, count(DISTINCT record_id)::int AS tickets
FROM visible CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(people)='array' THEN people ELSE '[]'::jsonb END) person
WHERE nullif(trim(person->>'id'), '') IS NOT NULL AND ($3::text IS NULL OR person->>'id'=$3)
GROUP BY base_id, table_id, person->>'id'
ORDER BY tickets DESC, base_id, table_id, person->>'id' LIMIT $4`,
  values: [JSON.stringify(scopes), candidates, selection.kind === 'requester' ? selection.requesterId : null, selection.kind === 'top' ? selection.limit : 1] }
}
const requiredColumns = {
  lark_base_ticket_syncs: ['base_id', 'table_id', 'record_id', 'title', 'fields_json', 'created_time', 'synced_at', 'source_updated_at', 'stale', 'ticket_number', 'ticket_status', 'responsible', 'priority', 'issue_type', 'detail_description'],
  lark_base_ticket_octo: ['base_id', 'table_id', 'record_id', 'deleted_at', 'shadow_ai'],
  lark_ticket_thread_syncs: ['base_id', 'table_id', 'record_id', 'messages_json', 'snapshot_version', 'thread_id', 'history_complete', 'dirty'],
}
export const schemaPreflightQuery = `SELECT table_name, column_name FROM information_schema.columns WHERE table_schema=current_schema() AND table_name = ANY($1::text[])`
export function validateSourceColumns(rows: unknown) {
  const columns = z.array(z.object({ table_name: text, column_name: text })).parse(rows)
  for (const [table, names] of Object.entries(requiredColumns)) {
    const actual = new Set(columns.filter(row => row.table_name === table).map(row => row.column_name))
    if (names.some(name => !actual.has(name))) throw new Error('EXPORT_SOURCE_SCHEMA_MISMATCH')
  }
}

const nullableText = z.string().nullish()
const rawMessageSchema = z.object({ messageId: text, senderId: z.string().optional(), senderType: z.string().optional(), createdAt: z.string().optional(), deleted: z.boolean().optional(), content: z.string().optional() }).passthrough()
const preparedMessageSchema = z.object({ messageId: text, text: z.string(), createdAt: z.string().optional() }).passthrough()
const rowSchema = z.object({
  base_id: text, table_id: text, record_id: text, title: z.string(), fields_json: z.unknown(),
  synced_at: z.unknown(), created_time: z.unknown().optional(), source_updated_at: z.unknown().optional(),
  stale: z.boolean(), ticket_number: nullableText, ticket_status: nullableText, responsible: nullableText,
  priority: nullableText, issue_type: nullableText, detail_description: nullableText,
  messages_json: z.unknown().optional(), snapshot_version: z.number().int().nonnegative().nullish(),
  shadow_ai: z.unknown().optional(),
  thread_id: nullableText, history_complete: z.boolean().nullish(), dirty: z.boolean().nullish(),
})
export const requesterGroupSchema = z.object({ base_id: text, table_id: text, person_id: text, tickets: z.number().int().positive().max(10_000) })
type Group = z.infer<typeof requesterGroupSchema>
export type RequesterProfileNameObserver = (identity: { baseId: string; tableId: string; requesterId: string }, name: string) => void
const personSchema = z.object({ id: text.optional(), name: z.string().optional(), en_name: z.string().optional(), email: z.string().optional() }).passthrough()
const projectionSchema = z.object({ createdAt: z.string().optional(), closedAt: z.string().optional(), businessLine: z.string().optional(), solution: z.string().optional() })
interface OctoExportAdapters {
  requesterFields: string[]; responsibleFields: string[]
  prepare(messages: z.infer<typeof rawMessageSchema>[]): unknown
  project(fields: Record<string, unknown>, created?: string): unknown
  redact(value: string): string
  shadow(value: unknown): unknown
}
function json(value: unknown): unknown {
  try { return typeof value === 'string' ? JSON.parse(value) : value } catch { throw new Error('EXPORT_SOURCE_JSON_INVALID') }
}
function date(value: unknown): string | undefined {
  if (value === undefined || value === null || value === '') return undefined
  if (value instanceof Date) return z.iso.datetime().parse(value.toISOString())
  const raw = z.union([z.string(), z.number()]).parse(value)
  const parsed = new Date(/^\d+$/.test(String(raw)) ? Number(raw) : raw)
  if (!Number.isFinite(parsed.getTime()) || parsed.getTime() <= 0) throw new Error('EXPORT_SOURCE_DATE_INVALID')
  return z.iso.datetime().parse(parsed.toISOString())
}
function pick(fields: Record<string, unknown>, names: string[]): unknown { return names.map(name => fields[name]).find(value => value !== undefined && value !== null && value !== '') }
function people(fields: Record<string, unknown>, names: string[]) { const value = pick(fields, names); return value === undefined ? [] : z.array(personSchema).parse(value) }
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')

/** Use explicit mention metadata only; ordinary free text is not a source of guessed identities. */
function collectMentionIdentities(value: unknown, identities: Set<string>): void {
  const pending: unknown[] = [value]
  const add = (candidate: unknown) => { if (typeof candidate === 'string' && candidate.trim()) identities.add(candidate) }
  while (pending.length) {
    const current = pending.pop()
    if (Array.isArray(current)) { pending.push(...current); continue }
    if (current === null || typeof current !== 'object') continue
    const record = z.record(z.string(), z.unknown()).parse(current)
    if (record.tag === 'at') { add(record.user_name); add(record.user_id) }
    if (Array.isArray(record.mentions)) for (const entry of record.mentions) {
      const mention = z.record(z.string(), z.unknown()).safeParse(entry)
      if (!mention.success) continue
      for (const key of ['name', 'user_name', 'user_id', 'open_id', 'union_id']) add(mention.data[key])
      const id = mention.data.id
      if (typeof id === 'string') add(id)
      else {
        const ids = z.record(z.string(), z.unknown()).safeParse(id)
        if (ids.success) for (const key of ['user_id', 'open_id', 'union_id']) add(ids.data[key])
      }
    }
    pending.push(...Object.values(record))
  }
}

/** Transform selected records; the optional runtime name observer never enters the redacted output. */
export function buildRequesterProfileExport(input: { groups: Group[]; rows: unknown[]; observedAt: string; adapters: OctoExportAdapters; onRequesterName?: RequesterProfileNameObserver }) {
  const observedAt = z.iso.datetime({ offset: true }).parse(input.observedAt)
  const groups = z.array(requesterGroupSchema).min(1).max(REQUESTER_PROFILE_MAX_TOP).parse(input.groups)
  if (new Set(groups.map(group => JSON.stringify([group.base_id, group.table_id, group.person_id]))).size !== groups.length) throw new Error('EXPORT_DUPLICATE_REQUESTER')
  const rows = z.array(rowSchema).max(10_000).parse(input.rows)
  const { adapters } = input
  const rowKeys = rows.map(row => JSON.stringify([row.base_id, row.table_id, row.record_id]))
  if (new Set(rowKeys).size !== rowKeys.length) throw new Error('EXPORT_DUPLICATE_TICKET')
  const fieldsByKey = new Map(rows.map((row, i) => [rowKeys[i], z.record(z.string(), z.unknown()).parse(json(row.fields_json))]))
  const identities = new Set<string>()
  for (const fields of fieldsByKey.values()) for (const person of [...people(fields, adapters.requesterFields), ...people(fields, adapters.responsibleFields)]) {
    for (const item of [person.id, person.name, person.en_name, person.email]) if (item && item.length > 1) identities.add(item)
  }
  for (const row of rows) {
    if (row.messages_json == null) continue
    const document = z.object({ schemaVersion: z.literal(1), messages: z.array(rawMessageSchema).max(100_000) }).parse(json(row.messages_json))
    for (const message of document.messages) {
      collectMentionIdentities(message, identities)
      // Legacy plain text remains valid; decode only structured wire content when it is JSON.
      let content: unknown
      try { content = JSON.parse(message.content ?? '') } catch { continue }
      collectMentionIdentities(content, identities)
    }
  }
  const orderedIdentities = [...identities].sort((a, b) => b.length - a.length)
  const redact = (value: string) => {
    let result = adapters.redact(value)
    for (const identity of orderedIdentities) result = result.split(identity).join('[person]')
    return result.replace(/https?:\/\/\S+/g, '[link]').replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, '[EMAIL]')
      .replace(/\b(?:ou_|on_|om_)[A-Za-z0-9_-]+\b/g, '[id]').replace(/<at\b[^>]*>.*?<\/at>/gi, '[person]')
      .replace(/@[A-Za-z][A-Za-z_-]*(?:[ .][A-Z][A-Za-z_-]*){0,2}\b/g, '@[person]')
      .replace(/(?<!\w)\+?\d[\d ().-]{8,}\d(?!\w)/g, '[PHONE]')
  }
  const aliases = new Map(groups.map((group, index) => [group.person_id, `提问人${index + 1}`]))
  const aliasPeople = (value: ReturnType<typeof people>) => value.map(person => person.id ? { userId: person.id, name: `同事${hash(person.id).slice(0, 6)}` } : { name: '[person]' })
  const requesterNames = input.onRequesterName ? new Map<string, { identity: Parameters<RequesterProfileNameObserver>[0]; name: string }>() : undefined
  const selectedRequesters = new Set(groups.map(group => JSON.stringify([group.base_id, group.table_id, group.person_id])))
  const sourceFingerprints: Array<{ ref: { baseId: string; tableId: string; recordId: string }; fingerprint: string }> = []
  const tickets: Ticket[] = rows.map((row, index) => {
    const fields = fieldsByKey.get(rowKeys[index])
    if (!fields) throw new Error('EXPORT_SOURCE_FIELDS_MISSING')
    const created = date(row.created_time)
    const projection = projectionSchema.parse(adapters.project(fields, created))
    const rawRequesters = people(fields, adapters.requesterFields), rawResponsible = people(fields, adapters.responsibleFields)
    if (requesterNames) for (const person of rawRequesters) {
      const key = JSON.stringify([row.base_id, row.table_id, person.id])
      const name = person.name?.trim() || person.en_name?.trim()
      if (person.id && name && selectedRequesters.has(key) && !requesterNames.has(key)) requesterNames.set(key, { identity: { baseId: row.base_id, tableId: row.table_id, requesterId: person.id }, name })
    }
    const rawPeople = (values: ReturnType<typeof people>) => values.map(person => ({ ...(person.id ? { userId: person.id } : {}), name: person.name ?? person.en_name ?? '' }))
    const ref = { baseId: row.base_id, tableId: row.table_id, recordId: row.record_id }
    // Match the current Ticket API projection: platform-sync-store omits stale, so DSH hashes it as false.
    // Keep the actual database flag on the private snapshot below, where it remains part of semanticVersion.
    const sourceTicket = ticketSchema.parse({ ...ref, title: row.title, ticketNumber: row.ticket_number ?? undefined, ticketStatus: row.ticket_status ?? undefined,
      issueType: row.issue_type ?? undefined, priority: row.priority ?? undefined, businessLine: projection.businessLine,
      requesterPeople: rawPeople(rawRequesters), responsiblePeople: rawPeople(rawResponsible), responsible: row.responsible ?? undefined,
      detailDescription: row.detail_description ?? undefined, solution: projection.solution, createdAt: date(projection.createdAt), closedAt: date(projection.closedAt),
      syncedAt: date(row.synced_at), sourceUpdatedAt: date(row.source_updated_at), shadowAi: adapters.shadow(row.shadow_ai),
    })
    sourceFingerprints.push({ ref, fingerprint: requesterProfileTicketFingerprint(sourceTicket) })
    const requesterPeople = aliasPeople(rawRequesters), responsiblePeople = aliasPeople(rawResponsible)
    return ticketSchema.parse({ baseId: row.base_id, tableId: row.table_id, recordId: row.record_id,
      title: redact(row.title), ticketNumber: row.ticket_number ?? undefined, ticketStatus: row.ticket_status ?? undefined,
      issueType: row.issue_type ?? undefined, priority: row.priority ?? undefined, businessLine: projection.businessLine ? redact(projection.businessLine) : undefined,
      requesterPeople, responsiblePeople, requester: requesterPeople.map(person => person.name).join('、'),
      responsible: responsiblePeople.map(person => person.name).join('、') || (row.responsible ? '[person]' : undefined),
      detailDescription: row.detail_description ? redact(row.detail_description) : undefined, solution: projection.solution ? redact(projection.solution) : undefined,
      createdAt: date(projection.createdAt), closedAt: date(projection.closedAt), syncedAt: date(row.synced_at), sourceUpdatedAt: date(row.source_updated_at), stale: row.stale,
    })
  })
  const sourceFingerprintByKey = new Map(sourceFingerprints.map(source => [JSON.stringify([source.ref.baseId, source.ref.tableId, source.ref.recordId]), source.fingerprint]))
  const subjects = groups.map((group, index) => {
    const selected = tickets.filter(ticket => ticket.baseId === group.base_id && ticket.tableId === group.table_id && ticket.requesterPeople?.some(person => person.userId === group.person_id))
    if (selected.length !== group.tickets) throw new Error('EXPORT_SOURCE_COUNT_MISMATCH')
    const evidence: Array<{ id: string; ticketKey: string; kind: 'message' | 'ticket_field'; role: 'requester' | 'other' | 'unknown'; text: string; version: string }> = []
    const evidenceIndex: Array<Record<string, unknown>> = [], ticketIndex: Array<Record<string, unknown>> = []
    const limitations = ['仅包含 Octo 已保存的获准来源快照，不代表完整 Lark 历史。', '图片、附件及未展开转发未读取；自由文本中的姓名仍需人工复核。', '原始 senderType=user 且 senderId 完全匹配才认定为本人；缓存未保存 id_type。', '没有 thread_id 的记录无法可靠合并跨票事件，不应据此扩张重复观察。']
    const inputTickets: Array<{ key: string; semanticVersion: string }> = []
    let completeThreads = 0, presentThreads = 0
    for (const [i, ticket] of selected.entries()) {
      const row = rows.find(row => JSON.stringify([row.base_id, row.table_id, row.record_id]) === ticketKey(ticket))
      if (!row) throw new Error('EXPORT_SOURCE_TICKET_MISSING')
      const key = `T${i + 1}`, ref = { baseId: ticket.baseId, tableId: ticket.tableId, recordId: ticket.recordId }
      const snapshotFingerprint = requesterProfileTicketFingerprint(ticket)
      const sourceFingerprint = sourceFingerprintByKey.get(ticketKey(ticket))
      if (!sourceFingerprint) throw new Error('EXPORT_SOURCE_FINGERPRINT_MISSING')
      const eventKey = 'E-' + hash([row.base_id, row.table_id, row.thread_id ? ['thread', row.thread_id] : ['record', row.record_id]]).slice(0, 20)
      const version = hash({ ticket: snapshotFingerprint, source: sourceFingerprint, thread: row.snapshot_version ?? null, complete: row.history_complete ?? false, dirty: row.dirty ?? false })
      const field = { id: `${key}.fields`, ticketKey: key, kind: 'ticket_field', role: 'unknown', text: `event: ${eventKey}\ntitle: ${ticket.title}\ndescription: ${ticket.detailDescription ?? ''}\nbusiness: ${ticket.businessLine ?? ''}\nsolution: ${ticket.solution ?? ''}\ncreated: ${ticket.createdAt ?? 'unknown'}`, version } satisfies typeof evidence[number]
      evidence.push(field); evidenceIndex.push({ ...field, ref, eventKey })
      const document = row.messages_json == null ? undefined : z.object({ schemaVersion: z.literal(1), messages: z.array(rawMessageSchema).max(100_000) }).parse(json(row.messages_json))
      const rawMessages = document?.messages ?? []
      if (document && row.snapshot_version == null) throw new Error('EXPORT_THREAD_VERSION_MISSING')
      if (new Set(rawMessages.map(message => message.messageId)).size !== rawMessages.length) throw new Error('EXPORT_DUPLICATE_MESSAGE')
      rawMessages.forEach(message => date(message.createdAt))
      const prepared = z.array(preparedMessageSchema).parse(adapters.prepare(rawMessages))
      const rawById = new Map(rawMessages.map(message => [message.messageId, message]))
      if (new Set(prepared.map(message => message.messageId)).size !== prepared.length || prepared.length !== rawMessages.filter(message => !message.deleted).length) throw new Error('EXPORT_PREPARED_COVERAGE_MISMATCH')
      if (document) { presentThreads++; if (row.history_complete && !row.dirty) completeThreads++ }
      for (const [j, message] of prepared.entries()) {
        const original = rawById.get(message.messageId)
        if (!original || original.deleted) throw new Error('EXPORT_PREPARED_MESSAGE_MISMATCH')
        const createdAt = date(message.createdAt)
        if (!message.text.trim()) continue
        const role = original.senderType === 'user' && original.senderId ? original.senderId === group.person_id ? 'requester' : 'other' : 'unknown'
        const item = { id: `${key}.M${j + 1}`, ticketKey: key, kind: 'message', role, text: redact(message.text), version: String(row.snapshot_version) } satisfies typeof evidence[number]
        evidence.push(item); evidenceIndex.push({ ...item, ref, eventKey, messageId: message.messageId, ...(createdAt ? { createdAt } : {}) })
      }
      if (evidence.length > 100_000) throw new Error('EXPORT_EVIDENCE_LIMIT_EXCEEDED')
      inputTickets.push({ key, semanticVersion: version })
      ticketIndex.push({ key, ref, number: ticket.ticketNumber, ...ticket, ...(ticket.createdAt ? {} : date(row.created_time) ? { createdAt: date(row.created_time) } : {}), eventKey, snapshotFingerprint, sourceFingerprint, threadVersion: row.snapshot_version ?? undefined, threadPresent: row.snapshot_version !== null && row.snapshot_version !== undefined, historyComplete: row.history_complete ?? false, threadDirty: row.dirty ?? false })
    }
    limitations.push(`已保存线程 ${presentThreads}/${selected.length}，其中历史完整且非 dirty ${completeThreads}；stale 或线程缺口不表示当前业务状态。`)
    return { displayName: `提问人${index + 1}`, identity: { baseId: group.base_id, tableId: group.table_id, userId: group.person_id }, input: { subjectKey: `User-${index + 1}`, accessScope: `source-${index + 1}`, methodVersion: 'v3-draft', windowPolicy: 'all-recorded-history-at-readonly-snapshot', tickets: inputTickets, evidence, limitations }, ticketIndex, evidenceIndex }
  })
  const selectedKeys = new Set(subjects.flatMap(subject => subject.ticketIndex.map(item => JSON.stringify(item.ref))))
  if (tickets.some(ticket => !selectedKeys.has(JSON.stringify({ baseId: ticket.baseId, tableId: ticket.tableId, recordId: ticket.recordId })))) throw new Error('EXPORT_UNSELECTED_TICKET')
  const latestSyncedAt = tickets.map(ticket => ticket.syncedAt).sort().at(-1)
  const source = { label: 'Octo 数据库脱敏只读快照', observedAt, ...(latestSyncedAt ? { latestSyncedAt } : {}), limitations: ['只读事务内取得固定快照；导出未修改工单、数据库结构或运行模型。'] }
  const scopes = [...new Map(groups.map(group => [JSON.stringify([group.base_id, group.table_id]), { baseId: group.base_id, tableId: group.table_id }])).values()]
  if (input.onRequesterName && requesterNames) for (const { identity, name } of requesterNames.values()) input.onRequesterName(identity, name)
  return { bundle: { schemaVersion: 'requester-profile-source/v1', source, subjects }, snapshot: { exportedAt: observedAt, source: source.label, transactionReadOnly: true, databaseReadOnlyDefault: true, scopes, tickets, sourceFingerprints } }
}

export function requesterProfileExportAdapters(): OctoExportAdapters {
  const candidates = z.object({ requester: z.array(text).min(1), responsible: z.array(text).min(1) }).parse(LARK_TICKET_FIELD_CANDIDATES)
  return { requesterFields: candidates.requester, responsibleFields: candidates.responsible,
    prepare: messages => prepareTicketThread(messages), project: (values, created) => buildLarkTicketCleaningProjection(values, created), redact: redactSupportText,
    shadow: value => parseLarkTicketShadowAi(typeof value === 'string' ? value : value == null ? undefined : JSON.stringify(value)) }
}
interface ReadOnlyDatabase { query(sql: string, values?: unknown[]): Promise<{ rows: unknown[] }> }
/** Own one fixed read transaction; rollback on success and failure before returning any export. */
export async function readRequesterProfileSnapshot(db: ReadOnlyDatabase, options: { scopes: Scope[]; selection: Selection; adapters: OctoExportAdapters; observedAt: string; includeMessages?: boolean; onRequesterName?: RequesterProfileNameObserver }) {
  const ranking = requesterRankingQuery(options.scopes, options.adapters.requesterFields, options.selection)
  await db.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY')
  try {
    const flags = z.object({ tx: z.literal('on'), def: z.literal('on') }).safeParse((await db.query("SELECT current_setting('transaction_read_only') AS tx, current_setting('default_transaction_read_only') AS def")).rows[0])
    if (!flags.success) throw new Error('EXPORT_READONLY_NOT_ENFORCED')
    validateSourceColumns((await db.query(schemaPreflightQuery, [Object.keys(requiredColumns)])).rows)
    const groups = z.array(requesterGroupSchema).max(options.selection.kind === 'top' ? options.selection.limit : 1).parse((await db.query(ranking.text, ranking.values)).rows)
    if (!groups.length) throw Object.assign(new Error("EXPORT_REQUESTER_NOT_FOUND"), { code: "EXPORT_REQUESTER_NOT_FOUND" });
    const result = await db.query(`SELECT s.*, o.shadow_ai, ${options.includeMessages === false ? "NULL::jsonb AS messages_json" : "t.messages_json"}, t.snapshot_version, t.thread_id, t.history_complete, t.dirty
FROM lark_base_ticket_syncs s LEFT JOIN lark_base_ticket_octo o USING (base_id, table_id, record_id)
LEFT JOIN lark_ticket_thread_syncs t USING (base_id, table_id, record_id)
WHERE o.deleted_at IS NULL AND EXISTS (SELECT 1 FROM jsonb_to_recordset($1::jsonb) selected("base_id" text,"table_id" text,"person_id" text)
 WHERE selected.base_id=s.base_id AND selected.table_id=s.table_id AND EXISTS (
  SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(${peopleExpression})='array' THEN ${peopleExpression} ELSE '[]'::jsonb END) person WHERE person->>'id'=selected.person_id))
ORDER BY s.base_id, s.table_id, s.record_id LIMIT 10001`, [JSON.stringify(groups), options.adapters.requesterFields])
    return buildRequesterProfileExport({ groups, rows: result.rows, observedAt: options.observedAt, adapters: options.adapters, onRequesterName: options.onRequesterName })
  } finally { await db.query('ROLLBACK') }
}
export async function exportRequesterProfiles(args: string[]) {
  const options = parseExportArgs(args)
  const scopes = validateExportScopes(JSON.parse(await readFile(options.scopesFile, 'utf8')), options.selection)
  const adapters = requesterProfileExportAdapters()
  const env = z.record(z.string(), z.string()).parse(parseEnv(await readFile(options.databaseEnvFile, 'utf8')))
  const connectionString = env.POSTGRES_URI || env.DATABASE_URL
  if (!connectionString) throw new Error('EXPORT_DATABASE_CONFIG_MISSING')
  const db = new Client({ connectionString, application_name: 'octo-requester-profile-readonly-export', connectionTimeoutMillis: 10_000, options: '-c default_transaction_read_only=on -c statement_timeout=20000 -c lock_timeout=3000' })
  let rawOutput: ReturnType<typeof buildRequesterProfileExport>
  try {
    await db.connect()
    rawOutput = await readRequesterProfileSnapshot(db, { scopes, selection: options.selection, adapters, observedAt: new Date().toISOString() })
  } finally { await db.end() }
  const fullBundle = validateBundle(rawOutput.bundle)
  const output = { ...rawOutput, bundle: { ...fullBundle, subjects: fullBundle.subjects.map(subject => prepareRequesterProfileSubject(subject, fullBundle.source, options.mode)) } }
  // A run owns a fresh private output directory; earlier runs are never overwritten.
  await mkdir(options.outputDir, { recursive: false, mode: 0o700 })
  const files = [{ name: 'tickets.snapshot.private.json', value: output.snapshot }, { name: 'source-bundle.private.json', value: output.bundle }]
  for (const { name, value } of files) {
    const temporary = join(options.outputDir, `.${name}.${process.pid}.tmp`)
    await writeFile(temporary, JSON.stringify(value, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
    await rename(temporary, join(options.outputDir, name))
  }
  return { status: 'exported', mode: options.mode, readOnly: true, subjects: output.bundle.subjects.length, tickets: output.snapshot.tickets.length, evidence: output.bundle.subjects.reduce((sum, subject) => sum + subject.input.evidence.length, 0), outputDir: options.outputDir }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2)
  if (args.length === 1 && (args[0] === '--help' || args[0] === '-h')) {
    process.stdout.write('node dist/scripts/export-requester-profiles.js --database-env-file <absolute-env-file> --scopes <absolute-json-file> --output-dir <new-absolute-directory> (--requester-id <original-id> | --top <1..49>) [--mode incremental|full]\nReads only the explicitly provided database configuration and source scopes. Exports a fixed, read-only snapshot without calling a model.\n')
  } else exportRequesterProfiles(args).then(result => process.stdout.write(JSON.stringify(result) + '\n')).catch(error => {
    const code = error instanceof Error && /^[A-Z][A-Z0-9_]+$/.test(error.message) ? error.message : 'REQUESTER_PROFILE_EXPORT_FAILED'
    process.stderr.write(JSON.stringify({ status: 'failed', errorCode: code }) + '\n'); process.exitCode = 1
  })
}
