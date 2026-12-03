import { sql, type Kysely } from "kysely";
import { z } from "zod";
import { getSharedDatabase } from "./database.js";
import type { DatabaseSchema } from "./schema.js";
import { requesterProfileCoverageSchema, requesterProfileCurrentSchema, requesterProfileFailedClaimSchema, requesterProfileLastUpdateSchema, requesterProfileResultSchema, requesterProfileSourceManifestSchema } from "../../domain/requester-profile.js";

const text = z.string().trim().min(1);
const timestamp = z.iso.datetime({ offset: true }).transform(value => new Date(value).toISOString());
const sourceScopeSchema = z.strictObject({ baseId: text, tableId: text });
const scheduledPeriodSchema = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/);
const failureSchema = z.strictObject({ scopeKey: text, requesterId: text, sourceScope: sourceScopeSchema, attemptedAt: timestamp, errorCode: z.string().regex(/^[A-Z][A-Z0-9_]*$/) });
const selectionSchema = z.strictObject({
  scopeKey: text, sourceScope: sourceScopeSchema, requesterIds: z.array(text).max(20),
  period: scheduledPeriodSchema, attemptedAt: timestamp,
}).refine(value => new Set(value.requesterIds).size === value.requesterIds.length, "Duplicate selected identity");

export const saveRequesterProfileSchema = z.strictObject({
  scopeKey: text, requesterId: text, sourceScope: sourceScopeSchema,
  result: requesterProfileResultSchema, coverage: requesterProfileCoverageSchema,
  sourceManifest: requesterProfileSourceManifestSchema, inputFingerprint: text,
  generatedAt: timestamp, sourceObservedAt: timestamp, model: text, methodVersion: text, attemptedAt: timestamp,
  scheduledPeriod: scheduledPeriodSchema.optional(),
}).superRefine((value, context) => {
  const key = (ref: { baseId: string; tableId: string; recordId: string }) => JSON.stringify([ref.baseId, ref.tableId, ref.recordId]);
  const sources = new Set(value.sourceManifest.map(item => key(item.ref)));
  if (sources.size !== value.sourceManifest.length || value.coverage.ticketCount !== sources.size) context.addIssue({ code: "custom", message: "Source coverage mismatch" });
  if (value.sourceManifest.some(item => item.ref.baseId !== value.sourceScope.baseId || item.ref.tableId !== value.sourceScope.tableId) || value.result.evidence.some(item => !sources.has(key(item.ref)))) context.addIssue({ code: "custom", message: "Source outside profile scope" });
  if (value.coverage.evidenceCount < value.result.evidence.length || value.coverage.requesterMessageCount > value.coverage.evidenceCount) context.addIssue({ code: "custom", message: "Evidence coverage mismatch" });
  if (Date.parse(value.generatedAt) < Date.parse(value.sourceObservedAt)) context.addIssue({ code: "custom", message: "Result predates source" });
});
export type SaveRequesterProfile = z.infer<typeof saveRequesterProfileSchema>;
const rejectedClaimsSchema = z.strictObject({
  scopeKey: text, requesterId: text, sourceScope: sourceScopeSchema, attemptedAt: timestamp,
  failedClaims: z.array(requesterProfileFailedClaimSchema).min(1).max(100_000), scheduledPeriod: scheduledPeriodSchema.optional(),
}).refine(value => new Set(value.failedClaims.map(claim => claim.id)).size === value.failedClaims.length, "Duplicate rejected claim");
export type SaveRejectedRequesterProfile = z.infer<typeof rejectedClaimsSchema>;
const json = (value: unknown) => typeof value === "string" ? JSON.parse(value) : value;

/** One row per configured source identity. No run or historical-result storage. */
export class PostgresRequesterProfileStore {
  constructor(private readonly db: Kysely<DatabaseSchema> = getSharedDatabase()) {}

  async getCurrent(scopeKey: string, requesterId: string) {
    const row = await this.db.selectFrom("requester_profiles").selectAll().where("scope_key", "=", scopeKey).where("requester_id", "=", requesterId).executeTakeFirst();
    if (!row || row.result_json === null || row.generated_at === null) return undefined;
    const { failedClaims, ...result } = requesterProfileResultSchema.parse(json(row.result_json));
    const current = requesterProfileCurrentSchema.parse({
      ...result, requesterId: row.requester_id, sourceScope: { baseId: row.base_id, tableId: row.table_id },
      generatedAt: row.generated_at, sourceObservedAt: row.source_observed_at, model: row.model, methodVersion: row.method_version,
      coverage: json(row.coverage_json), lastUpdate: { status: row.last_update_status, attemptedAt: row.last_attempted_at, errorCode: row.last_error_code },
    });
    return { ...current, failedClaims };
  }

  async getLatestUpdate(scopeKey: string, requesterId: string) {
    const row = await this.db.selectFrom("requester_profiles").select(["last_update_status", "last_attempted_at", "last_error_code"]).where("scope_key", "=", scopeKey).where("requester_id", "=", requesterId).executeTakeFirst();
    return row && row.last_update_status !== "pending" ? requesterProfileLastUpdateSchema.parse({ status: row.last_update_status, attemptedAt: row.last_attempted_at, errorCode: row.last_error_code }) : undefined;
  }

  async getSelectedRequesterIds(scopeKey: string, period: string): Promise<string[]> {
    const selectedPeriod = scheduledPeriodSchema.parse(period);
    const rows = await this.db.selectFrom("requester_profiles").select("requester_id").where("scope_key", "=", scopeKey).where("last_selected_period", "=", selectedPeriod).orderBy("requester_id").execute();
    return rows.map(row => row.requester_id);
  }

  async markSelectedPeriod(input: z.infer<typeof selectionSchema>): Promise<void> {
    const value = selectionSchema.parse(input);
    await this.db.transaction().execute(async transaction => {
      for (const requesterId of value.requesterIds) {
        await transaction.insertInto("requester_profiles").values({
          scope_key: value.scopeKey, requester_id: requesterId, base_id: value.sourceScope.baseId, table_id: value.sourceScope.tableId,
          result_json: null, coverage_json: null, source_manifest_json: null, input_fingerprint: null,
          generated_at: null, source_observed_at: null, model: null, method_version: null,
          last_update_status: "pending", last_attempted_at: value.attemptedAt, last_error_code: "PROFILE_PENDING", updated_at: value.attemptedAt,
          last_scheduled_period: null, last_selected_period: value.period,
        }).onConflict(conflict => conflict.columns(["scope_key", "requester_id"]).doUpdateSet({ last_selected_period: value.period })
          .where(expression => expression.or([expression("requester_profiles.last_selected_period", "is", null), expression("requester_profiles.last_selected_period", "<=", value.period)])))
          .execute();
      }
    });
  }

  async getLastScheduledPeriod(scopeKey: string, requesterId: string): Promise<string | undefined> {
    const row = await this.db.selectFrom("requester_profiles").select("last_scheduled_period").where("scope_key", "=", scopeKey).where("requester_id", "=", requesterId).executeTakeFirst();
    return row?.last_scheduled_period == null ? undefined : scheduledPeriodSchema.parse(row.last_scheduled_period);
  }

  async getInputFingerprint(scopeKey: string, requesterId: string) {
    const row = await this.db.selectFrom("requester_profiles").select("input_fingerprint").where("scope_key", "=", scopeKey).where("requester_id", "=", requesterId).executeTakeFirst();
    return row?.input_fingerprint ?? undefined;
  }

  async listCurrentRequesterIds(scopeKey: string): Promise<string[]> {
    const rows = await this.db.selectFrom("requester_profiles").select("requester_id").where("scope_key", "=", scopeKey).where("result_json", "is not", null).where("generated_at", "is not", null).orderBy("requester_id").execute();
    return rows.map(row => row.requester_id);
  }

  async getSourceManifest(scopeKey: string, requesterId: string) {
    const row = await this.db.selectFrom("requester_profiles").select("source_manifest_json").where("scope_key", "=", scopeKey).where("requester_id", "=", requesterId).executeTakeFirst();
    return row?.source_manifest_json == null ? undefined : requesterProfileSourceManifestSchema.parse(json(row.source_manifest_json));
  }

  async invalidate(input: z.infer<typeof failureSchema>): Promise<boolean> {
    const value = failureSchema.parse(input);
    const row = await this.db.updateTable("requester_profiles").set({
      result_json: null, coverage_json: null, source_manifest_json: null, input_fingerprint: null,
      generated_at: null, source_observed_at: null, model: null, method_version: null,
      last_update_status: "failed", last_attempted_at: value.attemptedAt, last_error_code: value.errorCode, updated_at: value.attemptedAt,
    }).where("scope_key", "=", value.scopeKey).where("requester_id", "=", value.requesterId)
      .where("last_attempted_at", "<=", value.attemptedAt).returning("requester_id").executeTakeFirst();
    return row !== undefined;
  }

  async saveSuccess(input: SaveRequesterProfile): Promise<boolean> {
    const value = saveRequesterProfileSchema.parse(input);
    const fields = {
      base_id: value.sourceScope.baseId, table_id: value.sourceScope.tableId,
      result_json: JSON.stringify(value.result), coverage_json: JSON.stringify(value.coverage), source_manifest_json: JSON.stringify(value.sourceManifest),
      input_fingerprint: value.inputFingerprint, generated_at: value.generatedAt, source_observed_at: value.sourceObservedAt,
      model: value.model, method_version: value.methodVersion, last_update_status: "succeeded",
      last_attempted_at: value.attemptedAt, last_error_code: null, updated_at: value.attemptedAt,
      ...(value.scheduledPeriod ? { last_scheduled_period: value.scheduledPeriod } : {}),
    };
    const row = await this.db.insertInto("requester_profiles").values({ scope_key: value.scopeKey, requester_id: value.requesterId, last_scheduled_period: value.scheduledPeriod ?? null, last_selected_period: null, ...fields })
      .onConflict(conflict => conflict.columns(["scope_key", "requester_id"]).doUpdateSet(fields).where("requester_profiles.last_attempted_at", "<=", value.attemptedAt))
      .returning("requester_id").executeTakeFirst();
    return row !== undefined;
  }

  /** Quarantine the current attempt without restoring or replacing any accepted source data. */
  async saveRejectedClaims(input: SaveRejectedRequesterProfile): Promise<boolean> {
    const value = rejectedClaimsSchema.parse(input);
    const empty = { schemaVersion: 1, claims: [], evidence: [], limitations: [], failedClaims: value.failedClaims };
    const lastUpdate = {
      last_update_status: "failed", last_attempted_at: value.attemptedAt,
      last_error_code: "PROFILE_CLAIM_VALIDATION_FAILED", updated_at: value.attemptedAt,
      ...(value.scheduledPeriod ? { last_scheduled_period: value.scheduledPeriod } : {}),
    };
    const row = await this.db.insertInto("requester_profiles").values({
      scope_key: value.scopeKey, requester_id: value.requesterId, base_id: value.sourceScope.baseId, table_id: value.sourceScope.tableId,
      result_json: JSON.stringify(empty), coverage_json: null, source_manifest_json: null, input_fingerprint: null,
      generated_at: null, source_observed_at: null, model: null, method_version: null,
      last_scheduled_period: value.scheduledPeriod ?? null, last_selected_period: null, ...lastUpdate,
    }).onConflict(conflict => conflict.columns(["scope_key", "requester_id"]).doUpdateSet({
      ...lastUpdate,
      result_json: sql`jsonb_set(coalesce(requester_profiles.result_json, ${JSON.stringify(empty)}::jsonb), '{failedClaims}', ${JSON.stringify(value.failedClaims)}::jsonb, true)`,
    }).where("requester_profiles.last_attempted_at", "<=", value.attemptedAt))
      .returning("requester_id").executeTakeFirst();
    return row !== undefined;
  }

  async saveFailure(input: z.infer<typeof failureSchema>): Promise<boolean> {
    const value = failureSchema.parse(input);
    const lastUpdate = { last_update_status: "failed", last_attempted_at: value.attemptedAt, last_error_code: value.errorCode, updated_at: value.attemptedAt };
    const row = await this.db.insertInto("requester_profiles").values({
      scope_key: value.scopeKey, requester_id: value.requesterId, base_id: value.sourceScope.baseId, table_id: value.sourceScope.tableId,
      result_json: null, coverage_json: null, source_manifest_json: null, input_fingerprint: null,
      generated_at: null, source_observed_at: null, model: null, method_version: null, last_scheduled_period: null, last_selected_period: null, ...lastUpdate,
    }).onConflict(conflict => conflict.columns(["scope_key", "requester_id"]).doUpdateSet(lastUpdate).where("requester_profiles.last_attempted_at", "<=", value.attemptedAt))
      .returning("requester_id").executeTakeFirst();
    return row !== undefined;
  }
}
