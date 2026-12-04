/** Pure source conversion and injected read-only SQL orchestration; no real database or model. */
import { buildRequesterProfileExport, parseExportArgs, readRequesterProfileSnapshot, requesterRankingQuery, schemaPreflightQuery, validateExportScopes } from './export-requester-profiles.js'
import { requesterProfileTicketFingerprint, ticketSchema } from '../domain/requester-profile-artifact.js'
import { validateBundle } from '../application/services/requester-profile-analysis.js'
import { prepareTicketThread } from '../domain/support-ticket-analysis.js'

const scopes = [{ baseId: 'synthetic-base', tableId: 'synthetic-table' }]
const group = { base_id: 'synthetic-base', table_id: 'synthetic-table', person_id: 'ou_privateA', tickets: 2 }
const observedAt = '2026-12-02T03:00:00.000Z'
const adapters = {
  requesterFields: ['需求人', 'Requester', 'Requestor'], responsibleFields: ['Responsible', '负责人'],
  prepare: (messages: Array<{ messageId: string; content?: string; createdAt?: string; deleted?: boolean }>) => messages.filter(message => !message.deleted).map(message => ({ messageId: message.messageId, text: message.content ?? '', ...(message.createdAt ? { createdAt: message.createdAt } : {}) })),
  project: (fields: Record<string, unknown>, created?: string) => ({ createdAt: created, closedAt: fields.closed, solution: fields.solution, businessLine: fields.business }),
  redact: (value: string) => value,
  shadow: (value: unknown) => value,
}
function row(recordId: string, patch: Record<string, unknown> = {}) {
  return { base_id: group.base_id, table_id: group.table_id, record_id: recordId,
    title: 'Alice asks Bob to check inventory', fields_json: { Requester: [{ id: group.person_id, name: 'Alice', email: 'alice@example.com' }, { name: 'Missing identity' }], Responsible: [{ id: 'ou_privateB', name: 'Bob' }], solution: 'Bob reviewed the result', business: 'Warehouse' },
    synced_at: new Date('2026-12-01T00:00:00.000Z'), source_updated_at: '2026-11-30T00:00:00.000Z', created_time: '1764547200000', stale: false,
    ticket_number: recordId, ticket_status: 'Finish', responsible: 'Bob', priority: 'P2', issue_type: 'Question', detail_description: 'Contact Alice at alice@example.com or +31 123 456 7890. https://private.example.com/',
    messages_json: { schemaVersion: 1, messages: [
      { messageId: recordId + '-self', senderType: 'user', senderId: group.person_id, createdAt: '2026-11-29T00:00:00Z', content: 'Alice needs the next step. @Bob ou_privateA alice@example.com https://internal.example.com/' },
      { messageId: recordId + '-other', senderType: 'user', senderId: 'ou_privateB', content: 'Bob says complete.' },
      { messageId: recordId + '-unknown', senderType: 'user', content: 'No verified ID' },
      { messageId: recordId + '-bot', senderType: 'bot', senderId: group.person_id, content: 'Bot, not requester' },
      { messageId: recordId + '-deleted', senderType: 'user', senderId: group.person_id, deleted: true, content: 'Deleted content must not enter evidence' },
    ] }, snapshot_version: 4, thread_id: 'shared-thread', history_complete: true, dirty: false, ...patch }
}
function output(rows: unknown[] = [row('record-1'), row('record-2')]) { return buildRequesterProfileExport({ groups: [group], rows, observedAt, adapters }) }

it('CLI requires explicit absolute paths and a bounded, exclusive selection', () => {
  const base = ['--database-env-file', '/private/test.env', '--scopes', '/private/scopes.json', '--output-dir', '/private/new-run']
  expect(parseExportArgs([...base, '--top', '1']).mode).toBe('incremental')
  expect(parseExportArgs([...base, '--top', '1', '--mode', 'full']).mode).toBe('full')
  expect(() => parseExportArgs([...base, '--top', '1', '--mode', 'unknown'])).toThrow()
  for (const limit of [1, 3, 20, 49]) expect(parseExportArgs([...base, '--top', String(limit)]).selection).toEqual({ kind: 'top', limit })
  expect(parseExportArgs([...base, '--requester-id', 'ou_original']).selection).toEqual({ kind: 'requester', requesterId: 'ou_original' })
  for (const args of [base, [...base, '--top', '50'], [...base, '--top', '0'], [...base, '--top', '1.5'], [...base, '--top', '1', '--requester-id', 'ou_original'], ['--top', '1'], [...base, '--top', '1', '--top', '2']]) expect(() => parseExportArgs(args)).toThrow()
  for (const top of ['0', '-1', '1.5', '50', '200', 'no', '']) expect(() => parseExportArgs([...base, '--top', top])).toThrow()
  for (const top of ['0', '-1', '1.5', '50', '200', 'no']) expect(() => parseExportArgs([...base, '--top', top])).toThrow('EXPORT_TOP_INVALID')
  expect(() => parseExportArgs([...base.map(value => value === '/private/test.env' ? './relative.env' : value), '--top', '1'])).toThrow()
  expect(() => validateExportScopes([...scopes, { baseId: 'other', tableId: 'other' }], { kind: 'requester', requesterId: 'ou_original' })).toThrow(/ONE_SCOPE/)
  expect(() => validateExportScopes([...scopes, ...scopes], { kind: 'top', limit: 1 })).toThrow(/DUPLICATE_SCOPE/)
})

it('ranking counts exact record identities within scopes, excludes deletion and keeps field priority parameterized', () => {
  const query = requesterRankingQuery(scopes, adapters.requesterFields, { kind: 'requester', requesterId: "x'); DROP TABLE anything;--" })
  expect(query.text).toMatch(/count\(DISTINCT record_id\)/)
  expect(query.text).toMatch(/o\.deleted_at IS NULL/)
  expect(query.text).toMatch(/ORDER BY tickets DESC, base_id, table_id, person->>'id'/)
  expect(query.text).toMatch(/array_position\(\$2::text\[\], entry\.key\)/)
  expect(query.text).toMatch(/entry\.value NOT IN \('null'::jsonb, '""'::jsonb\)/)
  expect(query.text).toMatch(/scope\."baseId" = s\.base_id/)
  expect(query.text).not.toMatch(/DROP TABLE|ticket_status|stale\s*=/)
  expect(query.values).toEqual([JSON.stringify(scopes), adapters.requesterFields, "x'); DROP TABLE anything;--", 1])
})

it('all selected Tickets and original messages are retained, while model input loses private identities', () => {
  const { bundle, snapshot } = output()
  expect(snapshot.tickets.length).toBe(2)
  const subject = bundle.subjects[0]!
  expect(subject.ticketIndex.length).toBe(2)
  expect(subject.input.evidence.length).toBe(10)
  expect(subject.input.evidence.slice(1, 5).map(item => item.role)).toEqual(['requester', 'other', 'unknown', 'unknown'])
  expect(subject.evidenceIndex.filter(item => item.messageId).length).toBe(8)
  expect(JSON.stringify(subject.input)).not.toMatch(/Alice|Bob|Missing identity|ou_private|alice@example|https?:\/\/|Deleted content|31 123/)
  expect(subject.identity.userId).toBe(group.person_id)
  expect(snapshot.tickets[0]!.requesterPeople?.[0]?.userId).toBe(group.person_id)
  expect(snapshot.tickets[0]!.createdAt).toBe('2025-12-01T00:00:00.000Z')
  expect(snapshot.tickets[0]!.syncedAt).toBe('2026-12-01T00:00:00.000Z')
  expect(() => validateBundle(bundle)).not.toThrow()
})

it('redacts explicit post mentions and mention entities across languages without guessing free Chinese text', () => {
  const messages = [
    { messageId: 'post-requester', senderType: 'user', senderId: group.person_id, messageType: 'post', content: JSON.stringify({
      title: '分类说明', content: [[{ tag: 'at', user_name: '王小明', user_id: 'ou_chinese' }, { tag: 'text', text: '请检查分类说明。' },
        { tag: 'at', user_name: 'Emily Stone', user_id: 'ou_english' }, { tag: 'text', text: '继续核对。' }]],
    }) },
    { messageId: 'text-other', senderType: 'user', senderId: 'ou_other', messageType: 'text', mentions: [{ name: '陈大伟', id: { open_id: 'ou_mention' } }],
      content: JSON.stringify({ text: '陈大伟已反馈。普通中文分类说明保持。' }) },
    { messageId: 'post-fallback', senderType: 'user', senderId: 'ou_other', messageType: 'post', content: JSON.stringify({
      content: [], content_v2: [[{ tag: 'at', user_name: '李四', user_id: 'ou_fallback' }, { tag: 'text', text: '请继续处理。' }]],
    }) },
  ]
  const result = buildRequesterProfileExport({ groups: [{ ...group, tickets: 1 }], rows: [row('record-1', { messages_json: { schemaVersion: 1, messages } })],
    observedAt, adapters: { ...adapters, prepare: prepareTicketThread } })
  const evidence = result.bundle.subjects[0]!.input.evidence.filter(item => item.kind === 'message')
  expect(evidence.map(item => item.role)).toEqual(['other', 'requester', 'other'])
  expect(JSON.stringify(result.bundle.subjects[0]!.input)).not.toMatch(/王小明|Emily Stone|陈大伟|李四|ou_chinese|ou_english|ou_mention|ou_fallback/)
  expect(evidence.map(item => item.text).join('\n')).toContain('@[person]请检查分类说明。@[person]继续核对。')
  expect(evidence.map(item => item.text).join('\n')).toContain('[person]已反馈。普通中文分类说明保持。')
  expect(evidence.map(item => item.text).join('\n')).toContain('@[person]请继续处理。')
})

it('source fingerprints correspond exactly to output Tickets; thread identity merges split Tickets', () => {
  const { bundle, snapshot } = output()
  const subject = bundle.subjects[0]!
  expect(subject.ticketIndex[0]!.snapshotFingerprint).toBe(requesterProfileTicketFingerprint(snapshot.tickets[0]!))
  expect(subject.ticketIndex[0]!.eventKey).toBe(subject.ticketIndex[1]!.eventKey)
  const changed = buildRequesterProfileExport({ groups: [{ ...group, person_id: 'ou_different' }], rows: ['record-1', 'record-2'].map(id => row(id, { fields_json: { Requester: [{ id: 'ou_different', name: 'Alice' }] } })), observedAt, adapters })
  expect(changed.bundle.subjects[0]!.input.tickets[0]!.semanticVersion).not.toBe(subject.input.tickets[0]!.semanticVersion)
})

it('changed requester identity or source counts cannot silently produce a partial export', () => {
  expect(() => output([row('record-1')])).toThrow(/COUNT_MISMATCH/)
  expect(() => output([row('record-1'), row('record-2', { fields_json: { Requester: [{ id: 'ou_different', name: 'Alice' }] } })])).toThrow(/COUNT_MISMATCH/)
  expect(() => output([row('record-1'), row('record-1')])).toThrow(/DUPLICATE_TICKET/)
  expect(() => buildRequesterProfileExport({ groups: [group, group], rows: [row('record-1'), row('record-2')], observedAt, adapters })).toThrow(/DUPLICATE_REQUESTER/)
})

it('source hashes retain the exact raw semantics without exporting raw bodies or Shadow analysis', () => {
  const first = row('record-1', { shadow_ai: { status: 'ok', snapshotVersion: 7, summary: 'Private original Shadow body' } })
  const { bundle, snapshot } = output([first, row('record-2')])
  const rawTicket = ticketSchema.parse({ baseId: first.base_id, tableId: first.table_id, recordId: first.record_id,
    title: first.title, ticketNumber: first.ticket_number, ticketStatus: first.ticket_status, issueType: first.issue_type, priority: first.priority,
    businessLine: 'Warehouse', requesterPeople: [{ userId: group.person_id, name: 'Alice' }, { name: 'Missing identity' }], responsible: 'Bob',
    detailDescription: first.detail_description, solution: 'Bob reviewed the result', createdAt: '2025-12-01T00:00:00.000Z', syncedAt: '2026-12-01T00:00:00.000Z',
    sourceUpdatedAt: first.source_updated_at, stale: false, shadowAi: { status: 'ok', snapshotVersion: 7, summary: 'Private original Shadow body' } })
  const fingerprint = requesterProfileTicketFingerprint(rawTicket)
  expect(snapshot.sourceFingerprints[0]!.fingerprint).toBe(fingerprint)
  expect(bundle.subjects[0]!.ticketIndex[0]!.sourceFingerprint).toBe(fingerprint)
  expect(fingerprint).not.toBe(bundle.subjects[0]!.ticketIndex[0]!.snapshotFingerprint)
  expect(JSON.stringify(snapshot)).not.toMatch(/Alice|Bob|Private original Shadow body/)
})

it('source fingerprints match the API when stale is omitted while snapshot versions retain database freshness', () => {
  const first = row('record-1', { stale: true })
  const stale = output([first, row('record-2')]), fresh = output()
  const apiTicket = ticketSchema.parse({ baseId: first.base_id, tableId: first.table_id, recordId: first.record_id,
    title: first.title, ticketNumber: first.ticket_number, ticketStatus: first.ticket_status, issueType: first.issue_type, priority: first.priority,
    businessLine: 'Warehouse', requesterPeople: [{ userId: group.person_id, name: 'Alice' }, { name: 'Missing identity' }], responsible: 'Bob',
    detailDescription: first.detail_description, solution: 'Bob reviewed the result', createdAt: '2025-12-01T00:00:00.000Z', syncedAt: '2026-12-01T00:00:00.000Z',
    sourceUpdatedAt: first.source_updated_at })
  const subject = stale.bundle.subjects[0]!, snapshotTicket = stale.snapshot.tickets[0]!
  expect(apiTicket.stale).toBeUndefined()
  expect(stale.snapshot.sourceFingerprints[0]!.fingerprint).toBe(requesterProfileTicketFingerprint(apiTicket))
  expect(subject.ticketIndex[0]!.sourceFingerprint).toBe(fresh.bundle.subjects[0]!.ticketIndex[0]!.sourceFingerprint)
  expect(snapshotTicket.stale).toBe(true)
  expect(subject.ticketIndex[0]!.snapshotFingerprint).toBe(requesterProfileTicketFingerprint(snapshotTicket))
  expect(subject.ticketIndex[0]!.snapshotFingerprint).not.toBe(requesterProfileTicketFingerprint({ ...snapshotTicket, stale: false }))
  expect(subject.ticketIndex[0]!.snapshotFingerprint).not.toBe(subject.ticketIndex[0]!.sourceFingerprint)
  expect(subject.input.tickets[0]!.semanticVersion).not.toBe(fresh.bundle.subjects[0]!.input.tickets[0]!.semanticVersion)
})

it('invalid JSON, dates, thread versions and prepared-message coverage fail explicitly', () => {
  for (const patch of [{ fields_json: '{bad' }, { messages_json: '{bad' }, { created_time: 'not-a-date' }, { synced_at: 'not-a-date' }, { messages_json: { schemaVersion: 1, messages: [{ messageId: 'bad-date', createdAt: 'not-a-date' }] } }, { snapshot_version: null }]) expect(() => output([row('record-1', patch), row('record-2')])).toThrow()
  expect(() => buildRequesterProfileExport({ groups: [group], rows: [row('record-1'), row('record-2')], observedAt, adapters: { ...adapters, prepare: () => [] } })).toThrow(/COVERAGE_MISMATCH/)
})

it('missing threads remain an explicit limitation and never gain synthetic message dates', () => {
  const { bundle } = output([row('record-1', { messages_json: null, thread_id: null, snapshot_version: null, history_complete: null }), row('record-2', { thread_id: null })])
  const subject = bundle.subjects[0]!
  expect(subject.ticketIndex[0]!.eventKey).not.toBe(subject.ticketIndex[1]!.eventKey)
  expect(subject.input.limitations.some(value => value.includes('1/2'))).toBeTruthy()
  expect(subject.evidenceIndex.find(item => item.id === 'T2.M2')?.createdAt).toBe(undefined)
})

it('database orchestration verifies read-only flags and always rolls back before returning', async () => {
  const queries: string[] = []
  const db = { async query(sql: string) { queries.push(sql); return { rows: sql.startsWith('SELECT current_setting') ? [{ tx: 'off', def: 'on' }] : [] } } }
  await expect(readRequesterProfileSnapshot(db, { scopes, selection: { kind: 'top', limit: 1 }, adapters, observedAt })).rejects.toThrow(/READONLY_NOT_ENFORCED/)
  expect(queries.map(sql => sql.split(' ')[0])).toEqual(['BEGIN', 'SELECT', 'ROLLBACK'])
  expect(queries[0]!).toMatch(/REPEATABLE READ READ ONLY/)
  expect(schemaPreflightQuery).toMatch(/information_schema\.columns/)
})


it('exports and validates all 49 selected requester groups, including subjects beyond the previous Top20 cap', () => {
  const ids = Array.from({ length: 49 }, (_, i) => `ou_synthetic_${String(i).padStart(2, '0')}`)
  const groups = ids.map(person_id => ({ ...group, person_id, tickets: 1 }))
  const rows = ids.map((id, i) => row(`record-${i}`, { fields_json: { Requester: [{ id, name: `Synthetic ${i}` }] }, messages_json: null, thread_id: null, snapshot_version: null, history_complete: null }))
  const result = buildRequesterProfileExport({ groups, rows, observedAt, adapters })
  expect(validateBundle(result.bundle).subjects.map(subject => subject.identity?.userId)).toEqual(ids)
  expect(result.snapshot.tickets).toHaveLength(49)
  expect(requesterRankingQuery(scopes, adapters.requesterFields, { kind: 'top', limit: 49 }).values[3]).toBe(49)
  expect(() => buildRequesterProfileExport({ groups: [...groups, { ...group, person_id: 'ou_50', tickets: 1 }], rows, observedAt, adapters })).toThrow()
})

it('rejects an invalid runtime selection before beginning any database operation', async () => {
  const query = vi.fn(async () => ({ rows: [] }))
  for (const limit of [0, -1, 1.5, 50, Number.NaN]) await expect(readRequesterProfileSnapshot({ query }, { scopes, selection: { kind: 'top', limit }, adapters, observedAt })).rejects.toThrow()
  expect(query).not.toHaveBeenCalled()
})


it('keeps selected requester names in an opt-in observer only, keyed by exact scope and identity', () => {
  const groups = [group, { ...group, base_id: 'other-base', table_id: 'other-table', tickets: 1 }, { ...group, person_id: 'ou_nameless', tickets: 1 }]
  const rows = [
    row('record-1', { fields_json: { Requester: [{ id: group.person_id, name: '  ', en_name: '  English fallback  ' }, { id: 'ou_unselected', name: 'Unselected private name' }] } }),
    row('record-2', { fields_json: { Requester: [{ id: group.person_id, name: 'Later private name' }] } }),
    row('record-other', { base_id: 'other-base', table_id: 'other-table', fields_json: { Requester: [{ id: group.person_id, name: '  Other scoped name  ' }] } }),
    row('record-nameless', { fields_json: { Requester: [{ id: 'ou_nameless', name: ' ', en_name: '' }] } }),
  ]
  const onRequesterName = vi.fn()
  const result = buildRequesterProfileExport({ groups, rows, observedAt, adapters, onRequesterName })
  expect(onRequesterName.mock.calls).toEqual([
    [{ baseId: group.base_id, tableId: group.table_id, requesterId: group.person_id }, 'English fallback'],
    [{ baseId: 'other-base', tableId: 'other-table', requesterId: group.person_id }, 'Other scoped name'],
  ])
  expect(result).toEqual(buildRequesterProfileExport({ groups, rows, observedAt, adapters }))
  expect(JSON.stringify(result)).not.toMatch(/English fallback|Later private name|Other scoped name|Unselected private name/)
  expect(JSON.stringify(result.bundle.subjects.map(subject => subject.input))).not.toMatch(/English fallback|Other scoped name/)
})
