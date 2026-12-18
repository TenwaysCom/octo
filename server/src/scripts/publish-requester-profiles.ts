/** Validate explicit local inputs and publish saved observations; never reads a database or calls a model. */
import { randomUUID } from 'node:crypto'
import { requesterProfileDiagnostic } from '../domain/requester-profile-error.js'
import { lstat, mkdir, open, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { z } from 'zod'
import { requesterProfileArtifactSchema, requesterProfileClaimSchema, requesterProfileSourceSchema, ticketKey, ticketRefSchema, ticketSchema, requesterProfileTicketFingerprint, type RequesterProfileArtifact } from '../domain/requester-profile-artifact.js'
import { analysisWindowSchema, fingerprint, independentEvents, prepareRequesterProfileSubject, validateBundle } from '../application/services/requester-profile-analysis.js'

import { profileOutputSchema, validateGeneratedProfileClaims, validateProfile, type ProfileOutput } from '../domain/user-profile-extractor.js'
import { requesterProfileFailedClaimSchema, REQUESTER_PROFILE_DEFAULT_MODE, requesterProfileAnalysisModeSchema, type RequesterProfileAnalysisMode } from '../domain/requester-profile.js'

const text = z.string().min(1).refine(value => value.trim().length > 0, 'Expected nonblank text')
const timestamp = z.iso.datetime({ offset: true })
const digest = z.string().regex(/^[a-f0-9]{64}$/)
const targetSchema = z.enum(['snapshot', 'source'])
const identitySchema = z.object({ baseId: text, tableId: text, userId: text }).strict()
const evidenceSchema = z.object({ id: text, ticketKey: text, kind: z.enum(['ticket_field', 'message', 'shadow']), role: z.enum(['requester', 'other', 'unknown']), text, version: text }).strict()
const inputSchema = z.object({ subjectKey: text, accessScope: text, methodVersion: z.literal('v3-draft'), windowPolicy: text, tickets: z.array(z.object({ key: text, semanticVersion: text }).strict()).min(1), evidence: z.array(evidenceSchema), limitations: z.array(z.string()) }).strict()
const ticketIndexSchema = z.object({ key: text, ref: ticketRefSchema, snapshotFingerprint: digest, sourceFingerprint: digest.optional() }).passthrough()
const evidenceIndexSchema = evidenceSchema.extend({ ref: ticketRefSchema, eventKey: text, messageId: text.optional(), createdAt: timestamp.optional() }).passthrough()
const subjectSchema = z.object({ displayName: text, identity: identitySchema, analysisWindow: analysisWindowSchema.optional(), input: inputSchema, ticketIndex: z.array(ticketIndexSchema).min(1), evidenceIndex: z.array(evidenceIndexSchema) }).strict()
const sourceSchema = requesterProfileSourceSchema.passthrough()
const bundleSchema = z.object({ schemaVersion: z.literal('requester-profile-source/v1'), source: sourceSchema, subjects: z.array(subjectSchema).min(1) }).strict()
const traitsSchema = profileOutputSchema
const analysisSchema = z.object({
  analysisMode: requesterProfileAnalysisModeSchema.optional(), subjectKey: text, identity: identitySchema, status: z.literal('complete'), inputFingerprint: text,
  generatedAt: timestamp, traits: traitsSchema, intermediateFailedClaims: z.array(requesterProfileFailedClaimSchema).max(100_000).default([]), limitations: z.array(z.string()),
  coverage: z.object({ selectedTicketCount: z.number().int(), coveredTicketCount: z.number().int(), evidenceCount: z.number().int(), allInputIncluded: z.literal(true) }).passthrough(),
  ticketIndex: z.array(z.unknown()).optional(), evidenceIndex: z.array(z.unknown()).optional(),
  models: z.array(text).optional(), stages: z.array(z.object({ model: text.optional(), status: z.string().optional() }).passthrough()).optional(),
}).passthrough()
const analysisWrapperSchema = z.object({ schemaVersion: z.literal('requester-profile-analysis/v2'), sourceFingerprint: text, status: z.literal('complete'), source: z.unknown().optional(), profiles: z.array(analysisSchema).min(1) }).passthrough()
const snapshotTicketSchema = ticketSchema.extend({ syncedAt: timestamp, createdAt: timestamp.optional(), closedAt: timestamp.optional(), sourceUpdatedAt: timestamp.optional() })
const snapshotSchema = z.object({ tickets: z.array(snapshotTicketSchema).min(1), sourceFingerprints: z.array(z.object({ ref: ticketRefSchema, fingerprint: digest }).strict()).optional() }).passthrough()

function fail(code: string): never { throw Object.assign(new Error(code), { code }) }
function same(left: unknown, right: unknown): boolean { return fingerprint(left) === fingerprint(right) }
function unique(values: readonly string[], code: string): void { if (new Set(values).size !== values.length) fail(code) }
function identityKey(subject: z.infer<typeof identitySchema>): string { return JSON.stringify([subject.baseId, subject.tableId, subject.userId]) }

export function readRequesterProfileAnalysisTraits(analysis: unknown, subjectKey: string): ProfileOutput {
  const wrapper = analysisWrapperSchema.safeParse(analysis)
  const reports = wrapper.success ? wrapper.data.profiles : [analysisSchema.parse(analysis)]
  const report = reports.find(item => item.subjectKey === subjectKey)
  if (!report) fail('ANALYSIS_SUBJECT_MISSING')
  return { ...report.traits, failedClaims: [...report.intermediateFailedClaims, ...report.traits.failedClaims] }
}

export function buildRequesterProfileArtifact({ sourceBundle, sourceRaw, snapshot, analysis, subjectKey, target = 'snapshot', mode: requestedMode = REQUESTER_PROFILE_DEFAULT_MODE, now = new Date() }: {
  sourceBundle: unknown; sourceRaw: string; snapshot: unknown; analysis: unknown; subjectKey?: string; target?: z.infer<typeof targetSchema>; now?: Date; mode?: RequesterProfileAnalysisMode;
}): RequesterProfileArtifact {
  const targetMode = targetSchema.parse(target)
  const analysisMode = requesterProfileAnalysisModeSchema.parse(requestedMode)
  if (!same(JSON.parse(sourceRaw), sourceBundle)) fail('SOURCE_RAW_MISMATCH')
  const validBundle = validateBundle(sourceBundle)
  const bundle = bundleSchema.parse(sourceBundle)
  const parsedSnapshot = snapshotSchema.parse(snapshot)
  const tickets = parsedSnapshot.tickets
  unique(tickets.map(ticketKey), 'SNAPSHOT_TICKET_DUPLICATE')
  unique(bundle.subjects.map(subject => identityKey(subject.identity)), 'SOURCE_IDENTITY_DUPLICATE')
  const ticketMap = new Map(tickets.map(ticket => [ticketKey(ticket), ticket]))
  const sourceFingerprints = new Map(parsedSnapshot.sourceFingerprints?.map(item => [ticketKey(item.ref), item.fingerprint]) ?? [])
  if (targetMode === 'source') {
    const manifest = parsedSnapshot.sourceFingerprints
    if (!manifest) fail('SOURCE_FINGERPRINT_MANIFEST_REQUIRED')
    unique(manifest.map(item => ticketKey(item.ref)), 'SOURCE_FINGERPRINT_MANIFEST_DUPLICATE')
    const scopes = new Set(bundle.subjects.map(subject => JSON.stringify([subject.identity.baseId, subject.identity.tableId])))
    if (manifest.length !== tickets.length || manifest.some(item => !ticketMap.has(ticketKey(item.ref)) || !scopes.has(JSON.stringify([item.ref.baseId, item.ref.tableId])))) fail('SOURCE_FINGERPRINT_MANIFEST_MISMATCH')
  }
  const sourceTime = Date.parse(bundle.source.observedAt)
  if (sourceTime > now.getTime() || bundle.source.latestSyncedAt && Date.parse(bundle.source.latestSyncedAt) > sourceTime) fail('SOURCE_TIME_INVALID')
  const selected = subjectKey ? bundle.subjects.filter(subject => subject.input.subjectKey === subjectKey) : bundle.subjects
  if (!selected.length) fail('SUBJECT_NOT_FOUND')
  const wrapper = analysisWrapperSchema.safeParse(analysis)
  const reports = wrapper.success ? wrapper.data.profiles : [analysisSchema.parse(analysis)]
  if (wrapper.success) {
    if (wrapper.data.sourceFingerprint !== fingerprint(sourceRaw)) fail('ANALYSIS_SOURCE_FINGERPRINT_MISMATCH')
    if (wrapper.data.source !== undefined && !same(wrapper.data.source, bundle.source)) fail('ANALYSIS_SOURCE_MISMATCH')
  }
  unique(reports.map(report => report.subjectKey), 'ANALYSIS_SUBJECT_DUPLICATE')
  const profiles = selected.map(fullSubject => {
    const controlled = validBundle.subjects.find(item => item.input.subjectKey === fullSubject.input.subjectKey)
    if (!controlled) fail('SUBJECT_NOT_FOUND')
    const subject = subjectSchema.parse(prepareRequesterProfileSubject(controlled, validBundle.source, analysisMode))
    const report = reports.find(item => item.subjectKey === subject.input.subjectKey)
    if (!report) fail('ANALYSIS_SUBJECT_MISSING')
    if ((report.analysisMode ?? 'full') !== analysisMode) fail('ANALYSIS_MODE_MISMATCH')
    if (!same(report.identity, subject.identity)) fail('ANALYSIS_IDENTITY_MISMATCH')
    const input = { ...subject.input, limitations: [...new Set([...bundle.source.limitations, ...subject.input.limitations])] }
    if (report.inputFingerprint !== fingerprint(input)) fail('ANALYSIS_INPUT_FINGERPRINT_MISMATCH')
    if (!report.ticketIndex || !report.evidenceIndex) fail('ANALYSIS_PRIVATE_INDEX_REQUIRED')
    if (report.ticketIndex && !same(report.ticketIndex, subject.ticketIndex) || report.evidenceIndex && !same(report.evidenceIndex, subject.evidenceIndex)) fail('ANALYSIS_PRIVATE_INDEX_MISMATCH')
    if (report.coverage.selectedTicketCount !== input.tickets.length || report.coverage.coveredTicketCount !== input.tickets.length || report.coverage.evidenceCount !== input.evidence.length) fail('ANALYSIS_COVERAGE_MISMATCH')
    if (Date.parse(report.generatedAt) > now.getTime()) fail('ANALYSIS_TIME_INVALID')
    const models = [...new Set([...(report.models ?? []), ...(report.stages ?? []).flatMap(stage => stage.model ? [stage.model] : [])])]
    if (!models.length) fail('ANALYSIS_ACTUAL_MODEL_REQUIRED')
    if (report.stages?.some(stage => stage.status !== undefined && stage.status !== 'ready')) fail('ANALYSIS_STAGE_NOT_READY')
    const indexes = new Map(subject.ticketIndex.map(item => [item.key, item]))
    unique(subject.ticketIndex.map(item => ticketKey(item.ref)), 'SOURCE_REF_DUPLICATE')
    const sources = subject.ticketIndex.map(item => {
      if (item.ref.baseId !== subject.identity.baseId || item.ref.tableId !== subject.identity.tableId) fail('SOURCE_SCOPE_MISMATCH')
      const ticket = ticketMap.get(ticketKey(item.ref))
      if (!ticket || !ticket.requesterPeople?.some(person => person.userId === subject.identity.userId)) fail('SOURCE_REQUESTER_MISMATCH')
      const currentFingerprint = requesterProfileTicketFingerprint(ticket)
      if (item.snapshotFingerprint !== currentFingerprint) fail('SOURCE_SNAPSHOT_FINGERPRINT_MISMATCH')
      if (targetMode === 'source') {
        if (!item.sourceFingerprint || sourceFingerprints.get(ticketKey(item.ref)) !== item.sourceFingerprint) fail('SOURCE_FINGERPRINT_MISMATCH')
        return { ref: item.ref, fingerprint: item.sourceFingerprint }
      }
      return { ref: item.ref, fingerprint: currentFingerprint }
    })
    const history = tickets.filter(ticket => ticket.baseId === subject.identity.baseId && ticket.tableId === subject.identity.tableId && ticket.requesterPeople?.some(person => person.userId === subject.identity.userId))
    if (analysisMode === 'full' && history.length !== sources.length) fail('SOURCE_HISTORY_INCOMPLETE')
    for (const item of subject.evidenceIndex) {
      const index = indexes.get(item.ticketKey)
      if (!index || ticketKey(index.ref) !== ticketKey(item.ref)) fail('EVIDENCE_REF_MISMATCH')
      if (item.createdAt && Date.parse(item.createdAt) > sourceTime) fail('EVIDENCE_TIME_INVALID')
    }
    const traits = traitsSchema.parse(validateProfile(report.traits, input, independentEvents(subject)))
    validateGeneratedProfileClaims(traits.claims, input)
    const referenced = new Set(traits.claims.flatMap(claim => [...claim.evidenceIds, ...claim.counterEvidenceIds]))
    const evidence = subject.evidenceIndex.filter(item => referenced.has(item.id)).map(item => {
      if (item.kind === 'message' && !item.messageId) fail('EVIDENCE_MESSAGE_ID_REQUIRED')
      return { id: item.id, ref: item.ref, kind: item.kind, role: item.role, excerpt: item.text, version: item.version, eventKey: item.eventKey, ...(item.messageId ? { messageId: item.messageId } : {}), ...(item.createdAt ? { createdAt: item.createdAt } : {}) }
    })
    return {
      subject: { ...subject.identity, name: subject.displayName }, generatedAt: report.generatedAt, model: models.join(', '), methodVersion: input.methodVersion,
      source: requesterProfileSourceSchema.parse(bundle.source), claims: traits.claims, evidence,
      limitations: [...new Set(input.limitations)], sources,
    }
  })
  return requesterProfileArtifactSchema.parse({ schemaVersion: 1, generatedAt: now.toISOString(), profiles })
}

async function readExisting(path: string): Promise<RequesterProfileArtifact | undefined> {
  try {
    const info = await lstat(path)
    if (!info.isFile() || info.isSymbolicLink()) fail('OUTPUT_NOT_REGULAR_FILE')
    return requesterProfileArtifactSchema.parse(JSON.parse(await readFile(path, 'utf8')))
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined
    throw error
  }
}

export async function publishRequesterProfileArtifact({ artifact, output, apply = false }: {
  artifact: RequesterProfileArtifact; output: string; apply?: boolean;
}): Promise<{ status: 'validated' | 'applied'; artifact: RequesterProfileArtifact }> {
  const validated = requesterProfileArtifactSchema.parse(artifact)
  const merge = (existing: RequesterProfileArtifact | undefined) => {
    const profiles = new Map(existing?.profiles.map(profile => [identityKey(profile.subject), profile]) ?? [])
    for (const profile of validated.profiles) profiles.set(identityKey(profile.subject), profile)
    const result = requesterProfileArtifactSchema.parse({ ...validated, profiles: [...profiles.values()] })
    if (Buffer.byteLength(JSON.stringify(result, null, 2) + '\n') > 16 * 1024 * 1024) fail('OUTPUT_TOO_LARGE')
    return result
  }
  if (!apply) return { status: 'validated', artifact: merge(await readExisting(output)) }
  await mkdir(dirname(output), { recursive: true, mode: 0o700 })
  const lockPath = output + '.lock'
  const lock = await open(lockPath, 'wx', 0o600)
  const temporary = output + '.' + randomUUID() + '.tmp'
  try {
    const merged = merge(await readExisting(output))
    await writeFile(temporary, JSON.stringify(merged, null, 2) + '\n', { mode: 0o600, flag: 'wx', flush: true })
    await rename(temporary, output)
    return { status: 'applied', artifact: merged }
  } finally {
    await rm(temporary, { force: true })
    await lock.close()
    await rm(lockPath, { force: true })
  }
}

export async function publishRequesterProfiles(args: { sourceBundle: string; snapshot: string; analysis: string; output: string; subjectKey?: string; target?: z.infer<typeof targetSchema>; mode?: RequesterProfileAnalysisMode; apply?: boolean }) {
  const output = resolve(args.output)
  if ([args.sourceBundle, args.snapshot, args.analysis].some(path => resolve(path) === output)) fail('OUTPUT_INPUT_PATH_CONFLICT')
  const [sourceRaw, snapshotRaw, analysisRaw] = await Promise.all([readFile(args.sourceBundle, 'utf8'), readFile(args.snapshot, 'utf8'), readFile(args.analysis, 'utf8')])
  const artifact = buildRequesterProfileArtifact({ sourceRaw, sourceBundle: JSON.parse(sourceRaw), snapshot: JSON.parse(snapshotRaw), analysis: JSON.parse(analysisRaw), target: args.target, mode: args.mode, ...(args.subjectKey ? { subjectKey: args.subjectKey } : {}) })
  const result = await publishRequesterProfileArtifact({ artifact, output, apply: args.apply })
  return { status: result.status, target: args.target ?? 'snapshot', selectedSubjects: artifact.profiles.length, savedSubjects: result.artifact.profiles.length, sourceTickets: artifact.profiles.reduce((sum, profile) => sum + profile.sources.length, 0), claims: artifact.profiles.reduce((sum, profile) => sum + profile.claims.length, 0), evidence: artifact.profiles.reduce((sum, profile) => sum + profile.evidence.length, 0) }
}

async function main(): Promise<void> {
  const { values } = parseArgs({ options: {
    'source-bundle': { type: 'string' }, snapshot: { type: 'string' }, analysis: { type: 'string' }, output: { type: 'string' },
    'subject-key': { type: 'string' }, mode: { type: 'string', default: REQUESTER_PROFILE_DEFAULT_MODE }, target: { type: 'string', default: 'snapshot' }, apply: { type: 'boolean', default: false }, help: { type: 'boolean', short: 'h' },
  }, strict: true })
  if (values.help) {
    process.stdout.write('node dist/scripts/publish-requester-profiles.js --source-bundle <json> --snapshot <json> --analysis <json> --output <json> [--subject-key <alias>] [--target snapshot|source] [--mode incremental|full] [--apply]\nDefault: validation only against the de-identified snapshot. --target source requires the original-source fingerprint manifest and matching analysis private indexes. --apply upserts selected identities atomically. No database or model access.\n')
    return
  }
  if (!values['source-bundle'] || !values.snapshot || !values.analysis || !values.output) fail('CLI_REQUIRED_ARGUMENT_MISSING')
  process.stdout.write(JSON.stringify(await publishRequesterProfiles({ sourceBundle: values['source-bundle'], snapshot: values.snapshot, analysis: values.analysis, output: values.output, subjectKey: values['subject-key'], target: targetSchema.parse(values.target), mode: requesterProfileAnalysisModeSchema.parse(values.mode), apply: values.apply })) + '\n')
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => { process.stderr.write(JSON.stringify({ status: 'failed', ...requesterProfileDiagnostic(error, 'publish') }) + '\n'); process.exitCode = 1 })
}
