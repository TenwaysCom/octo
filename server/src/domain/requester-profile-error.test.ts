import { z } from "zod";
import { requesterProfileDiagnostic, requesterProfileDiagnosticSchema, requesterProfileLogModel, safeRequesterProfileCode } from "./requester-profile-error.js";

it("retains known provider codes and replaces arbitrary codes and error messages", () => {
  expect(safeRequesterProfileCode(Object.assign(new Error("private-message"), { code: "ZCODE_TIMEOUT" }))).toBe("ZCODE_TIMEOUT");
  const diagnostic = requesterProfileDiagnostic(Object.assign(new Error("private-message"), { code: "PRIVATE_CREDENTIAL" }), "model_request", "profile-safe-run");
  expect(diagnostic).toEqual({ stage: "model_request", errorCode: "PROFILE_MODEL_REQUEST_FAILED", actionRunId: "profile-safe-run" });
  expect(JSON.stringify(diagnostic)).not.toContain("private");
  expect(JSON.stringify(diagnostic)).not.toContain("PRIVATE_CREDENTIAL");
});
it("caps schema diagnostics at eight known paths without input values or arbitrary keys", () => {
  const schema = z.strictObject({ claims: z.array(z.strictObject({ kind: z.literal("behavior") })) });
  const parsed = schema.safeParse({ claims: Array.from({ length: 12 }, () => ({ kind: "private-invalid-kind", "private-key": "private-evidence" })) });
  if (parsed.success) throw new Error("Expected invalid fixture");
  const diagnostic = requesterProfileDiagnostic(parsed.error, "output_schema");
  expect(diagnostic.issues).toHaveLength(8);
  expect(diagnostic.issues?.[0]).toEqual({ path: "claims.0.kind", code: "invalid_value" });
  expect(requesterProfileDiagnosticSchema.safeParse(diagnostic).success).toBe(true);
  expect(JSON.stringify(diagnostic)).not.toContain("private");
});
it("restricts logged model names and action identifiers to safe metadata", () => {
  expect(requesterProfileLogModel("glm-5.3-flash")).toBe("glm-5.3-flash");
  expect(requesterProfileLogModel("private model response\nwith evidence")).toBeNull();
  expect(requesterProfileDiagnostic(new Error("private"), "source_read", "private token=secret")).not.toHaveProperty("actionRunId");
});

it("preserves controlled semantic codes emitted by canonical boundary refinements", () => {
  const parsed = z.string().superRefine((_value, context) => context.addIssue({ code: "custom", message: "PROFILE_REFERENCE_INVALID", path: ["claims", 1, "evidenceIds", 0] })).safeParse("synthetic");
  if (parsed.success) throw new Error("Expected invalid fixture");
  expect(requesterProfileDiagnostic(parsed.error, "publish")).toEqual({ stage: "publish", errorCode: "PROFILE_REFERENCE_INVALID", issues: [{ path: "claims.1.evidenceIds.0", code: "custom" }] });
});
