import { z } from "zod";

const knownErrorCodes = new Set([
  "ANALYSIS_ACTUAL_MODEL_REQUIRED", "ANALYSIS_COVERAGE_MISMATCH", "ANALYSIS_FAILED",
  "ANALYSIS_IDENTITY_MISMATCH", "ANALYSIS_INPUT_FINGERPRINT_MISMATCH", "ANALYSIS_MODE_MISMATCH",
  "ANALYSIS_PRIVATE_INDEX_MISMATCH", "ANALYSIS_PRIVATE_INDEX_REQUIRED", "ANALYSIS_RUNTIME_REQUIRED",
  "ANALYSIS_SOURCE_FINGERPRINT_MISMATCH", "ANALYSIS_SOURCE_MISMATCH", "ANALYSIS_STAGE_NOT_READY",
  "ANALYSIS_SUBJECT_DUPLICATE", "ANALYSIS_SUBJECT_MISSING", "ANALYSIS_TIME_INVALID",
  "CHUNK_COVERAGE_INVALID", "CHUNK_LIMIT_INVALID",
  "CLI_ARGUMENT_DUPLICATE", "CLI_ARGUMENT_INVALID", "CLI_REQUIRED_ARGUMENT_MISSING",
  "DEEPSEEK_API_KEY_MISSING", "DEEPSEEK_REQUEST_FAILED", "DEEPSEEK_RESPONSE_INVALID",
  "DEEPSEEK_TIMEOUT",
  "EVIDENCE_MESSAGE_ID_REQUIRED", "EVIDENCE_REF_MISMATCH", "EVIDENCE_TIME_INVALID",
  "EXPORT_ARGUMENT_INVALID", "EXPORT_DATABASE_CONFIG_MISSING", "EXPORT_DUPLICATE_MESSAGE",
  "EXPORT_DUPLICATE_REQUESTER", "EXPORT_DUPLICATE_SCOPE", "EXPORT_DUPLICATE_TICKET",
  "EXPORT_EVIDENCE_LIMIT_EXCEEDED", "EXPORT_PREPARED_COVERAGE_MISMATCH", "EXPORT_PREPARED_MESSAGE_MISMATCH",
  "EXPORT_READONLY_NOT_ENFORCED", "EXPORT_REQUESTER_NOT_FOUND", "EXPORT_SELECTION_REQUIRED",
  "EXPORT_SINGLE_REQUESTER_REQUIRES_ONE_SCOPE", "EXPORT_SOURCE_COUNT_MISMATCH", "EXPORT_SOURCE_DATE_INVALID",
  "EXPORT_SOURCE_FIELDS_MISSING", "EXPORT_SOURCE_FINGERPRINT_MISSING", "EXPORT_SOURCE_JSON_INVALID",
  "EXPORT_SOURCE_SCHEMA_MISMATCH", "EXPORT_SOURCE_TICKET_MISSING", "EXPORT_THREAD_VERSION_MISSING",
  "EXPORT_TOP_INVALID", "EXPORT_UNSELECTED_TICKET",
  "FINAL_CONTEXT_EXCEEDS_BUDGET",
  "FINGERPRINT_VALUE_INVALID",
  "IMPROVEMENTS_OUTPUT_INVALID",
  "IMPROVEMENT_EVIDENCE_DUPLICATE", "IMPROVEMENT_ID_DUPLICATE", "IMPROVEMENT_PRIMARY_EVIDENCE_REQUIRED",
  "IMPROVEMENT_REFERENCE_INVALID",
  "MODEL_PROMPT_EXCEEDS_BUDGET",
  "OCTO_ENV_UNAVAILABLE",
  "OUTPUT_INPUT_PATH_CONFLICT", "OUTPUT_NOT_REGULAR_FILE", "OUTPUT_TOO_LARGE",
  "PROFILE_ANALYSIS_FAILED", "PROFILE_CALENDAR_INVALID", "PROFILE_CLAIM_DUPLICATE",
  "PROFILE_CLAIM_VALIDATION_FAILED", "PROFILE_CONFLICT_INVALID", "PROFILE_DATABASE_CONFIG_MISSING",
  "PROFILE_DUPLICATE_CLAIM", "PROFILE_DUPLICATE_EVIDENCE", "PROFILE_EVENTS_NOT_INDEPENDENT",
  "PROFILE_EVENT_IDENTITY_REQUIRED", "PROFILE_EVIDENCE_DUPLICATE",
  "PROFILE_FAILURE_SAVE_FAILED", "PROFILE_FULL_SOURCE_REQUIRED", "PROFILE_GENERATION_TIME_MISSING",
  "PROFILE_IMPORT_ARGUMENTS_INVALID", "PROFILE_INPUT_INVALID", "PROFILE_JSON_INVALID",
  "PROFILE_MODEL_REQUEST_FAILED", "PROFILE_MODEL_REQUIRED", "PROFILE_NOT_CONFIGURED",
  "PROFILE_ORIGINAL_SOURCE_REQUIRED", "PROFILE_OUTPUT_SCHEMA_INVALID",
  "PROFILE_PRIMARY_EVIDENCE_REQUIRED", "PROFILE_PUBLICATION_INVALID", "PROFILE_REFERENCE_INVALID",
  "PROFILE_REPETITION_UNSUPPORTED", "PROFILE_RESULT_MISSING", "PROFILE_ROLE_UNVERIFIED",
  "PROFILE_SAVE_FAILED", "PROFILE_SCOPE_MISMATCH", "PROFILE_SELECTION_REQUIRED",
  "PROFILE_SNAPSHOT_LOCAL_ONLY", "PROFILE_SOURCE_CHANGED", "PROFILE_SOURCE_FINGERPRINT_REQUIRED",
  "PROFILE_SOURCE_READ_FAILED", "PROFILE_SOURCE_RECHECK_FAILED", "PROFILE_SOURCE_REVOKED",
  "PROFILE_SUBJECT_NOT_FOUND", "PROFILE_TOP_INVALID",
  "REDUCE_REFERENCE_INVALID",
  "SINGLE_TICKET_EXCEEDS_CHUNK_BUDGET", "SINGLE_TICKET_EXCEEDS_PROMPT_BUDGET",
  "SNAPSHOT_TICKET_DUPLICATE",
  "SOURCE_BUNDLE_CHANGED", "SOURCE_BUNDLE_INVALID", "SOURCE_EVENT_CONFLICT",
  "SOURCE_EVIDENCE_DUPLICATE", "SOURCE_EVIDENCE_INDEX_DUPLICATE", "SOURCE_EVIDENCE_INDEX_INVALID",
  "SOURCE_EVIDENCE_TICKET_INVALID", "SOURCE_FINGERPRINT_MANIFEST_DUPLICATE", "SOURCE_FINGERPRINT_MANIFEST_MISMATCH",
  "SOURCE_FINGERPRINT_MANIFEST_REQUIRED", "SOURCE_FINGERPRINT_MISMATCH", "SOURCE_HISTORY_INCOMPLETE",
  "SOURCE_IDENTITY_DUPLICATE", "SOURCE_RAW_MISMATCH", "SOURCE_REF_DUPLICATE",
  "SOURCE_REQUESTER_MISMATCH", "SOURCE_SCOPE_MISMATCH", "SOURCE_SNAPSHOT_FINGERPRINT_MISMATCH",
  "SOURCE_SUBJECT_DUPLICATE", "SOURCE_TICKET_DUPLICATE", "SOURCE_TICKET_INDEX_DUPLICATE",
  "SOURCE_TICKET_INDEX_INVALID", "SOURCE_TIME_INVALID",
  "SUBJECT_NOT_FOUND",
  "ZCODE_API_KEY_MISSING", "ZCODE_REQUEST_FAILED", "ZCODE_RESPONSE_INVALID",
  "ZCODE_TIMEOUT",
]);
const stageSchema = z.enum(["model_request", "json_parse", "output_schema", "claim_validation", "source_recheck", "source_read", "publish", "save", "save_failure", "analysis"]);
export type RequesterProfileStage = z.infer<typeof stageSchema>;
const fallbackCodes: Record<RequesterProfileStage, string> = {
  model_request: "PROFILE_MODEL_REQUEST_FAILED", json_parse: "PROFILE_JSON_INVALID",
  output_schema: "PROFILE_OUTPUT_SCHEMA_INVALID", claim_validation: "PROFILE_CLAIM_VALIDATION_FAILED",
  source_recheck: "PROFILE_SOURCE_RECHECK_FAILED", source_read: "PROFILE_SOURCE_READ_FAILED",
  publish: "PROFILE_PUBLICATION_INVALID", save: "PROFILE_SAVE_FAILED",
  save_failure: "PROFILE_FAILURE_SAVE_FAILED", analysis: "ANALYSIS_FAILED",
};
const pathFields = new Set(["claims", "id", "kind", "statement", "summary", "scope", "basis", "status", "evidenceIds", "counterEvidenceIds", "limitations", "evidence", "ticketKey", "tickets", "key", "ref", "baseId", "tableId", "recordId", "role", "messageId", "fieldPath", "eventKey", "version", "createdAt", "schemaVersion"]);
const issueCodes = z.enum(["invalid_type", "too_big", "too_small", "invalid_format", "not_multiple_of", "unrecognized_keys", "invalid_union", "invalid_key", "invalid_element", "invalid_value", "custom"]);
const safePath = z.string().refine(value => value === "$" || value.split(".").every(part => pathFields.has(part) || /^\d{1,6}$/.test(part)));
export const requesterProfileDiagnosticSchema = z.strictObject({
  stage: stageSchema, errorCode: z.string().refine(value => knownErrorCodes.has(value)),
  issues: z.array(z.strictObject({ path: safePath, code: issueCodes })).max(8).optional(),
  actionRunId: z.string().regex(/^[a-zA-Z0-9_-]{1,160}$/).optional(),
});
export type RequesterProfileDiagnostic = z.infer<typeof requesterProfileDiagnosticSchema>;
export class RequesterProfileError extends Error {
  readonly code: string;
  constructor(readonly diagnostic: RequesterProfileDiagnostic) {
    super(diagnostic.errorCode);
    this.name = "RequesterProfileError";
    this.code = diagnostic.errorCode;
  }
}
export function safeRequesterProfileCode(error: unknown, fallback = "ANALYSIS_FAILED"): string {
  const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
  return typeof code === "string" && knownErrorCodes.has(code) ? code : fallback;
}
export function requesterProfileLogModel(value: string | null | undefined): string | null {
  return typeof value === "string" && /^[A-Za-z0-9_.:/-]{1,128}$/.test(value) ? value : null;
}
export function requesterProfileDiagnostic(error: unknown, stage: RequesterProfileStage, actionRunId?: string): RequesterProfileDiagnostic {
  const safeActionRunId = actionRunId && /^[a-zA-Z0-9_-]{1,160}$/.test(actionRunId) ? actionRunId : undefined;
  if (error instanceof RequesterProfileError) return { ...error.diagnostic, ...(safeActionRunId ? { actionRunId: safeActionRunId } : {}) };
  const schemaCode = error instanceof z.ZodError
    ? error.issues.find(issue => issue.code === "custom" && knownErrorCodes.has(issue.message))?.message
    : undefined;
  const issues = error instanceof z.ZodError ? error.issues.slice(0, 8).map(issue => {
    const path: string[] = [];
    for (const part of issue.path) {
      if (typeof part === "number" && Number.isInteger(part) && part >= 0 && part <= 999999) path.push(String(part));
      else if (typeof part === "string" && pathFields.has(part)) path.push(part);
      else break;
    }
    return { path: path.join(".") || "$", code: issue.code };
  }) : undefined;
  return { stage, errorCode: schemaCode ?? safeRequesterProfileCode(error, fallbackCodes[stage]), ...(issues?.length ? { issues } : {}), ...(safeActionRunId ? { actionRunId: safeActionRunId } : {}) };
}
export function profileClaimError(errorCode: string, path: string): RequesterProfileError {
  return new RequesterProfileError({ stage: "claim_validation", errorCode, issues: [{ path, code: "custom" }] });
}
