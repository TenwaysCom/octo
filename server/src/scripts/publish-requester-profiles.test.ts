/** Synthetic publication checks exercise identity, provenance and preservation of existing saved profiles. */
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import { requesterProfileArtifactSchema, requesterProfileTicketFingerprint, ticketSchema, type Ticket } from '../domain/requester-profile-artifact.js'
import { fingerprint, prepareRequesterProfileSubject, validateBundle } from '../application/services/requester-profile-analysis.js'
import { buildRequesterProfileArtifact, publishRequesterProfileArtifact, publishRequesterProfiles, readRequesterProfileAnalysisTraits } from './publish-requester-profiles.js'

function ticket(overrides: Partial<z.input<typeof ticketSchema>> = {}): Ticket {
  return ticketSchema.parse({ baseId: 'base-a', tableId: 'table-a', recordId: 'record-a', title: 'Invoice question', issueType: 'Question', ticketStatus: 'open', syncedAt: '2026-11-04T00:00:00Z', ...overrides })
}

const now = new Date('2026-12-02T12:00:00Z')
function fixture() {
  const identity = { baseId: 'base-a', tableId: 'table-a', userId: 'requester-a' }
  const tickets = ['record-a', 'record-b'].map(recordId => ticket({ ...identity, recordId, requesterPeople: [{ userId: identity.userId, name: '合成提问人' }], createdAt: '2026-11-20T00:00:00Z' }))
  const evidence = tickets.map((_, index) => ({ id: `M${index + 1}`, ticketKey: `T${index + 1}`, kind: 'message', role: 'requester', text: '请提供可执行的操作步骤。', version: 'thread-v1' }))
  const ticketIndex = tickets.map((row, index) => ({ key: `T${index + 1}`, ref: { baseId: row.baseId, tableId: row.tableId, recordId: row.recordId }, snapshotFingerprint: requesterProfileTicketFingerprint(row) }))
  const evidenceIndex = evidence.map((item, index) => ({ ...item, ref: ticketIndex[index]!.ref, messageId: `message-${index}`, eventKey: `independent-${index}`, createdAt: '2026-11-20T00:00:00Z' }))
  const input = { subjectKey: 'User-1', accessScope: 'configured-source', methodVersion: 'v3-draft', windowPolicy: 'all-saved-history', tickets: ticketIndex.map(row => ({ key: row.key, semanticVersion: row.snapshotFingerprint })), evidence, limitations: ['讨论来自保存快照'] }
  const source = { label: '合成只读快照', observedAt: '2026-12-01T00:00:00Z', latestSyncedAt: '2026-11-30T00:00:00Z', limitations: ['附件未读取'] }
  const subject = { displayName: '合成提问人', identity, input, ticketIndex, evidenceIndex }
  const analysis = {
    subjectKey: input.subjectKey, identity: structuredClone(identity), status: 'complete', generatedAt: '2026-12-01T02:00:00Z', inputFingerprint: fingerprint({ ...input, limitations: [...new Set([...source.limitations, ...input.limitations])] }),
    ticketIndex: structuredClone(ticketIndex), evidenceIndex: structuredClone(evidenceIndex), coverage: { selectedTicketCount: 2, coveredTicketCount: 2, evidenceCount: 2, allInputIncluded: true },
    traits: { claims: [{ id: 'C1', kind: 'communication', statement: '在多起事项中要求具体操作步骤。', scope: '合成工单', basis: 'repeated', status: 'supported', evidenceIds: ['M1', 'M2'], counterEvidenceIds: [] }], limitations: ['合成语义检查'] }, limitations: [], models: ['actual-recorded-model'], configuredModel: 'configuration-is-not-execution', stages: [{ model: 'actual-recorded-model', status: 'ready' }],
  }
  return { bundle: { schemaVersion: 'requester-profile-source/v1', source, subjects: [subject] }, snapshot: { tickets, source: 'synthetic-test' }, analysis }
}
function build(value = fixture()) {
  return buildRequesterProfileArtifact({ mode: 'full', sourceBundle: value.bundle, sourceRaw: JSON.stringify(value.bundle), snapshot: value.snapshot, analysis: value.analysis, subjectKey: 'User-1', now })
}
function align(value: ReturnType<typeof fixture>) {
  const subject = value.bundle.subjects[0]!
  value.analysis.identity = structuredClone(subject.identity)
  value.analysis.ticketIndex = structuredClone(subject.ticketIndex)
  value.analysis.evidenceIndex = structuredClone(subject.evidenceIndex)
  value.analysis.inputFingerprint = fingerprint({ ...subject.input, limitations: [...new Set([...value.bundle.source.limitations, ...subject.input.limitations])] })
}
function sourceFixture() {
  const value = fixture(), subject = value.bundle.subjects[0]!
  const rawTickets = value.snapshot.tickets.map(row => ({ ...row, detailDescription: '包含原始称呼的合成资料；脱敏快照正文不同。', responsible: '原始合成负责人' }))
  const sourceFingerprints = rawTickets.map(row => ({ ref: { baseId: row.baseId, tableId: row.tableId, recordId: row.recordId }, fingerprint: requesterProfileTicketFingerprint(row) }))
  const ticketIndex = subject.ticketIndex.map((item, index) => ({ ...item, sourceFingerprint: sourceFingerprints[index]!.fingerprint }))
  return { bundle: { ...value.bundle, subjects: [{ ...subject, ticketIndex }] }, snapshot: { ...value.snapshot, sourceFingerprints }, analysis: { ...value.analysis, ticketIndex: structuredClone(ticketIndex) }, rawTickets }
}

it('rejects offline needs inferred from someone else and more than three claims per kind', () => {
  const value = fixture()
  const subject = value.bundle.subjects[0]!
  subject.input.evidence[1]!.role = 'other'
  subject.evidenceIndex[1]!.role = 'other'
  const claim = value.analysis.traits.claims[0]!
  claim.kind = 'needs'
  claim.basis = 'explicit'
  align(value)
  expect(() => build(value)).toThrow(/PROFILE_ROLE_UNVERIFIED/)

  const excessive = fixture()
  excessive.analysis.traits.claims = Array.from({ length: 4 }, (_, index) => ({ ...claim, id: 'C' + (index + 1), statement: '具体观察' + index }))
  expect(() => build(excessive)).toThrow(/PROFILE_OUTPUT_SCHEMA_INVALID/)
})

it('single-person publication retains exact originals and all source fingerprints without storing Ticket bodies', () => {
  const value = fixture()
  const artifact = build(value)
  const profile = artifact.profiles[0]
  expect(profile).toBeTruthy()
  expect(artifact.profiles.length).toBe(1)
  expect(profile.model).toBe('actual-recorded-model')
  expect(profile.generatedAt).toBe(value.analysis.generatedAt)
  expect(profile.evidence[0]?.excerpt).toBe(value.bundle.subjects[0]?.input.evidence[0]?.text)
  expect(profile.evidence[0]?.messageId).toBe('message-0')
  expect(profile.sources.length).toBe(2)
  expect(Object.keys(profile.sources[0]!).sort()).toEqual(['fingerprint', 'ref'])
  expect(profile.limitations).toEqual(['附件未读取', '讨论来自保存快照'])
})

it('keeps final and chunk quarantine in stored analysis while portable profiles contain accepted traits only', () => {
  const value = fixture()
  const rejected = { id: 'C2', claim: { summary: 17, statement: 'private-rejected-trait' }, errors: [{ stage: 'output_schema', errorCode: 'PROFILE_OUTPUT_SCHEMA_INVALID' }] }
  const analysis = { ...value.analysis, traits: { ...value.analysis.traits, failedClaims: [rejected] }, intermediateFailedClaims: [{ ...rejected, id: 'chunk-1:C2' }] }
  const artifact = build({ ...value, analysis })
  expect(artifact.profiles[0].claims.map(claim => claim.id)).toEqual(['C1'])
  expect('failedClaims' in artifact.profiles[0]).toBe(false)
  expect(JSON.stringify(artifact)).not.toContain('private-rejected-trait')
  expect(readRequesterProfileAnalysisTraits(analysis, 'User-1').failedClaims.map(claim => claim.id)).toEqual(['chunk-1:C2', 'C2'])
})

it('publication binds private source identity, references, actual snapshot and complete history', () => {
  const differentPerson = fixture(); differentPerson.bundle.subjects[0]!.identity.userId = 'other-person'; align(differentPerson)
  expect(() => build(differentPerson)).toThrow(/SOURCE_REQUESTER_MISMATCH/)
  const wrongRef = fixture(); wrongRef.bundle.subjects[0]!.evidenceIndex[0]!.ref = wrongRef.bundle.subjects[0]!.ticketIndex[1]!.ref; align(wrongRef)
  expect(() => build(wrongRef)).toThrow(/EVIDENCE_REF_MISMATCH/)
  const changedTicket = fixture(); changedTicket.snapshot.tickets[0]!.detailDescription = '已修改原始资料'
  expect(() => build(changedTicket)).toThrow(/SOURCE_SNAPSHOT_FINGERPRINT_MISMATCH/)
  const missingHistory = fixture(); missingHistory.snapshot.tickets.push(ticket({ recordId: 'record-c', requesterPeople: [{ userId: 'requester-a', name: '合成提问人' }] }))
  expect(() => build(missingHistory)).toThrow(/SOURCE_HISTORY_INCOMPLETE/)
  const duplicate = fixture(); duplicate.snapshot.tickets.push(duplicate.snapshot.tickets[0]!)
  expect(() => build(duplicate)).toThrow(/SNAPSHOT_TICKET_DUPLICATE/)
})

it('publication refuses altered originals, unverified roles, missing message IDs and invalid dates', () => {
  const changedOriginal = fixture(); changedOriginal.bundle.subjects[0]!.evidenceIndex[0]!.text = '不同的原文'
  expect(() => build(changedOriginal)).toThrow(/SOURCE_EVIDENCE_INDEX_INVALID/)
  const changedVersion = fixture(); changedVersion.bundle.subjects[0]!.evidenceIndex[0]!.version = 'other-version'
  expect(() => build(changedVersion)).toThrow(/SOURCE_EVIDENCE_INDEX_INVALID/)
  const role = fixture(); role.bundle.subjects[0]!.input.evidence[0]!.role = 'other'; role.bundle.subjects[0]!.evidenceIndex[0]!.role = 'other'; align(role)
  expect(() => build(role)).toThrow(/PROFILE_ROLE_UNVERIFIED/)
  const noMessage = fixture(); Reflect.deleteProperty(noMessage.bundle.subjects[0]!.evidenceIndex[0]!, 'messageId'); align(noMessage)
  expect(() => build(noMessage)).toThrow(/EVIDENCE_MESSAGE_ID_REQUIRED/)
  const noDate = fixture(); Reflect.deleteProperty(noDate.bundle.subjects[0]!.evidenceIndex[0]!, 'createdAt'); align(noDate)
  expect(build(noDate).profiles[0]?.evidence[0]?.createdAt).toBe(undefined)
  const future = fixture(); future.bundle.subjects[0]!.evidenceIndex[0]!.createdAt = '2099-01-01T00:00:00Z'; align(future)
  expect(() => build(future)).toThrow(/EVIDENCE_TIME_INVALID/)
  const invalidTicketDate = fixture(); invalidTicketDate.snapshot.tickets[0]!.createdAt = 'not-a-date'
  expect(() => build(invalidTicketDate)).toThrow()
})

it('analysis cannot reuse another input, private index, partial coverage or a configured model name', () => {
  const identity = fixture(); identity.analysis.identity.userId = 'other-person'
  expect(() => build(identity)).toThrow(/ANALYSIS_IDENTITY_MISMATCH/)
  const input = fixture(); input.analysis.inputFingerprint = 'stale'
  expect(() => build(input)).toThrow(/ANALYSIS_INPUT_FINGERPRINT_MISMATCH/)
  const privateIndex = fixture(); privateIndex.analysis.evidenceIndex[0]!.messageId = 'wrong-message'
  expect(() => build(privateIndex)).toThrow(/ANALYSIS_PRIVATE_INDEX_MISMATCH/)
  const partial = fixture(); partial.analysis.coverage.coveredTicketCount = 1
  expect(() => build(partial)).toThrow(/ANALYSIS_COVERAGE_MISMATCH/)
  const noModel = fixture(); noModel.analysis.models = []; noModel.analysis.stages = []
  expect(() => build(noModel)).toThrow(/ANALYSIS_ACTUAL_MODEL_REQUIRED/)
  const failedStage = fixture(); failedStage.analysis.stages[0]!.status = 'failed'
  expect(() => build(failedStage)).toThrow(/ANALYSIS_STAGE_NOT_READY/)
})

it('analysis wrappers bind the exact raw source and cannot publish an incomplete batch', () => {
  const value = fixture(), sourceRaw = JSON.stringify(value.bundle)
  const wrapper = { schemaVersion: 'requester-profile-analysis/v2', sourceFingerprint: fingerprint(sourceRaw), source: value.bundle.source, status: 'complete', profiles: [value.analysis] }
  const run = () => buildRequesterProfileArtifact({ mode: 'full', sourceBundle: value.bundle, sourceRaw, snapshot: value.snapshot, analysis: wrapper, now })
  expect(run().profiles.length).toBe(1)
  wrapper.sourceFingerprint = 'stale-source'
  expect(run).toThrow(/ANALYSIS_SOURCE_FINGERPRINT_MISMATCH/)
  wrapper.sourceFingerprint = fingerprint(sourceRaw); wrapper.status = 'incomplete'
  expect(run).toThrow()
})

it('source target binds raw semantics while snapshot target binds de-identified semantics', () => {
  const value = sourceFixture(), sourceRaw = JSON.stringify(value.bundle)
  const sourceArtifact = buildRequesterProfileArtifact({ mode: 'full', sourceBundle: value.bundle, sourceRaw, snapshot: value.snapshot, analysis: value.analysis, target: 'source', now })
  const snapshotArtifact = buildRequesterProfileArtifact({ mode: 'full', sourceBundle: value.bundle, sourceRaw, snapshot: value.snapshot, analysis: value.analysis, now })
  const sourceHashes = sourceArtifact.profiles[0]!.sources.map(item => item.fingerprint)
  const snapshotHashes = snapshotArtifact.profiles[0]!.sources.map(item => item.fingerprint)
  expect(sourceHashes).toEqual(value.rawTickets.map(requesterProfileTicketFingerprint))
  expect(snapshotHashes).toEqual(value.snapshot.tickets.map(requesterProfileTicketFingerprint))
  expect(sourceHashes.every((hash, index) => hash !== snapshotHashes[index])).toBeTruthy()
})

it('source target refuses absent, incomplete, duplicate, foreign or altered original manifests and unbound analysis indexes', () => {
  const run = (value: ReturnType<typeof sourceFixture>) => buildRequesterProfileArtifact({ mode: 'full', sourceBundle: value.bundle, sourceRaw: JSON.stringify(value.bundle), snapshot: value.snapshot, analysis: value.analysis, target: 'source', now })
  const missing = sourceFixture(); Reflect.deleteProperty(missing.snapshot, 'sourceFingerprints')
  expect(() => run(missing)).toThrow(/SOURCE_FINGERPRINT_MANIFEST_REQUIRED/)
  const incomplete = sourceFixture(); incomplete.snapshot.sourceFingerprints.pop()
  expect(() => run(incomplete)).toThrow(/SOURCE_FINGERPRINT_MANIFEST_MISMATCH/)
  const duplicate = sourceFixture(); duplicate.snapshot.sourceFingerprints.push(duplicate.snapshot.sourceFingerprints[0]!)
  expect(() => run(duplicate)).toThrow(/SOURCE_FINGERPRINT_MANIFEST_DUPLICATE/)
  const foreign = sourceFixture(); foreign.snapshot.sourceFingerprints[0]!.ref.tableId = ticket({ tableId: 'foreign-table' }).tableId
  expect(() => run(foreign)).toThrow(/SOURCE_FINGERPRINT_MANIFEST_MISMATCH/)
  const altered = sourceFixture(); altered.snapshot.sourceFingerprints[0]!.fingerprint = 'a'.repeat(64)
  expect(() => run(altered)).toThrow(/SOURCE_FINGERPRINT_MISMATCH/)
  const noPrivateIndex = sourceFixture(); Reflect.deleteProperty(noPrivateIndex.analysis, 'ticketIndex')
  expect(() => run(noPrivateIndex)).toThrow(/ANALYSIS_PRIVATE_INDEX_REQUIRED/)
  const noOriginalFingerprint = sourceFixture(); Reflect.deleteProperty(noOriginalFingerprint.bundle.subjects[0]!.ticketIndex[0]!, 'sourceFingerprint'); noOriginalFingerprint.analysis.ticketIndex = structuredClone(noOriginalFingerprint.bundle.subjects[0]!.ticketIndex)
  expect(() => run(noOriginalFingerprint)).toThrow(/SOURCE_FINGERPRINT_MISMATCH/)
  const changedInputSnapshot = sourceFixture(); changedInputSnapshot.snapshot.tickets[0]!.detailDescription = '变更脱敏数据'
  expect(() => run(changedInputSnapshot)).toThrow(/SOURCE_SNAPSHOT_FINGERPRINT_MISMATCH/)
})

it('publication requires both analysis indexes and binds message identity, date and event to the analyzed snapshot', () => {
  const missingSnapshotIndex = fixture(); Reflect.deleteProperty(missingSnapshotIndex.analysis, 'evidenceIndex')
  expect(() => build(missingSnapshotIndex)).toThrow(/ANALYSIS_PRIVATE_INDEX_REQUIRED/)
  const sourceRun = (value: ReturnType<typeof sourceFixture>) => buildRequesterProfileArtifact({ mode: 'full', sourceBundle: value.bundle, sourceRaw: JSON.stringify(value.bundle), snapshot: value.snapshot, analysis: value.analysis, target: 'source', now })
  const missingSourceIndex = sourceFixture(); Reflect.deleteProperty(missingSourceIndex.analysis, 'evidenceIndex')
  missingSourceIndex.bundle.subjects[0]!.evidenceIndex[0]!.messageId = 'changed-after-analysis'
  expect(() => sourceRun(missingSourceIndex)).toThrow(/ANALYSIS_PRIVATE_INDEX_REQUIRED/)
  for (const [field, changed] of [['messageId', 'different-message'], ['createdAt', '2026-11-21T00:00:00Z'], ['eventKey', 'different-event']] as const) {
    const value = sourceFixture()
    value.bundle.subjects[0]!.evidenceIndex[0]![field] = changed
    expect(() => sourceRun(value)).toThrow(/ANALYSIS_PRIVATE_INDEX_MISMATCH/)
  }
})

it('validation defaults to no writes and applying one person preserves other saved identities', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'profile-publication-')); onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const output = join(directory, 'profiles.json'), artifact = build()
  const dryRun = await publishRequesterProfileArtifact({ artifact, output })
  expect(dryRun.status).toBe('validated')
  await expect(readFile(output)).rejects.toMatchObject({ code: 'ENOENT' })
  const first = artifact.profiles[0]; expect(first).toBeTruthy()
  const other = requesterProfileArtifactSchema.parse({ ...artifact, profiles: [{ ...first, subject: { ...first.subject, userId: 'another-person' } }] })
  await writeFile(output, JSON.stringify(other), { mode: 0o600 })
  const result = await publishRequesterProfileArtifact({ artifact, output, apply: true })
  expect(result.status).toBe('applied')
  expect(result.artifact.profiles.map(profile => profile.subject.userId).sort()).toEqual(['another-person', 'requester-a'])
  expect(JSON.parse(await readFile(output, 'utf8')).profiles.length).toBe(2)
  if (process.platform !== 'win32') expect((await stat(output)).mode & 0o777).toBe(0o600)
})

it('invalid existing output and another publisher lock never overwrite saved bytes', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'profile-publication-')); onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const output = join(directory, 'profiles.json'), artifact = build(), original = '{invalid existing artifact'
  await writeFile(output, original)
  await expect(publishRequesterProfileArtifact({ artifact, output, apply: true })).rejects.toThrow()
  expect(await readFile(output, 'utf8')).toBe(original)
  await writeFile(output + '.lock', 'another publisher', { mode: 0o600 })
  await expect(publishRequesterProfileArtifact({ artifact, output, apply: true })).rejects.toMatchObject({ code: 'EEXIST' })
  expect(await readFile(output + '.lock', 'utf8')).toBe('another publisher')
  expect(await readFile(output, 'utf8')).toBe(original)
})

it('file publication validates source files before touching existing output and rejects input/output aliasing', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'profile-publication-')); onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const value = fixture(), sourceBundle = join(directory, 'source.json'), snapshot = join(directory, 'snapshot.json'), analysis = join(directory, 'analysis.json'), output = join(directory, 'profiles.json')
  value.analysis.inputFingerprint = 'stale'
  await Promise.all([[sourceBundle, value.bundle], [snapshot, value.snapshot], [analysis, value.analysis]].map(([path, data]) => writeFile(String(path), JSON.stringify(data))))
  await writeFile(output, 'preserve saved bytes')
  await expect(publishRequesterProfiles({ mode: 'full', sourceBundle, snapshot, analysis, output, apply: true })).rejects.toThrow(/ANALYSIS_INPUT_FINGERPRINT_MISMATCH/)
  expect(await readFile(output, 'utf8')).toBe('preserve saved bytes')
  await expect(publishRequesterProfiles({ mode: 'full', sourceBundle, snapshot, analysis, output: analysis, apply: true })).rejects.toThrow(/OUTPUT_INPUT_PATH_CONFLICT/)
})

it('requires an explicit full mode for legacy analysis rather than treating it as an incremental report', () => {
  const value = fixture()
  expect(() => buildRequesterProfileArtifact({ sourceBundle: value.bundle, sourceRaw: JSON.stringify(value.bundle), snapshot: value.snapshot, analysis: value.analysis, now })).toThrow('ANALYSIS_MODE_MISMATCH')
})

it('publishes the exact incremental sample without adding another requester window from the snapshot container', () => {
  const value = fixture()
  const prepared = prepareRequesterProfileSubject(validateBundle(value.bundle).subjects[0]!, value.bundle.source)
  const report = { ...value.analysis, analysisMode: 'incremental', inputFingerprint: fingerprint(prepared.input), ticketIndex: prepared.ticketIndex, evidenceIndex: prepared.evidenceIndex }
  value.snapshot.tickets.push(ticket({ recordId: 'older-shared-ticket', createdAt: '2020-01-01T00:00:00Z', requesterPeople: [{ userId: 'requester-a', name: '合成提问人' }, { userId: 'another-requester', name: '另一提问人' }] }))
  const artifact = buildRequesterProfileArtifact({ sourceBundle: value.bundle, sourceRaw: JSON.stringify(value.bundle), snapshot: value.snapshot, analysis: report, now })
  expect(artifact.profiles[0]!.sources.map(item => item.ref.recordId)).toEqual(['record-a', 'record-b'])
  expect(artifact.profiles[0]!.evidence.map(item => item.id)).toEqual(['M1', 'M2'])
})

it('rejects personality in an offline full report without alias conversion', () => {
  const value = fixture()
  value.analysis.traits.claims[0].kind = 'personality'
  expect(() => buildRequesterProfileArtifact({ sourceBundle: value.bundle, sourceRaw: JSON.stringify(value.bundle), snapshot: value.snapshot, analysis: value.analysis, mode: 'full' })).toThrow()
})
