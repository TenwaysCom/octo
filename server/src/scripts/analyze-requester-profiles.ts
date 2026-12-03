import "dotenv/config";
import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { config as loadEnvironment } from "dotenv";
import { createTicketSummaryJsonCompletionClient, readTicketSummaryProvider } from "../adapters/ai/ticket-summary-client.js";
import { requesterProfileDiagnostic } from "../domain/requester-profile-error.js";
import { extractProfile, profileFingerprint } from "../domain/user-profile-extractor.js";
import { fingerprint, runRequesterProfileAnalysis, type AnalysisRuntime } from "../application/services/requester-profile-analysis.js";

async function configuredAnalysisRuntime(): Promise<AnalysisRuntime> {
  const server = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
  const loaded = loadEnvironment({ path: join(server, ".env"), quiet: true });
  if (loaded.error) throw Object.assign(new Error("OCTO_ENV_UNAVAILABLE"), { code: "OCTO_ENV_UNAVAILABLE" });
  const adapterPath = join(server, "dist/adapters/ai/ticket-summary-client.js");
  const extractorPath = join(server, "dist/domain/user-profile-extractor.js");
  const provider = readTicketSummaryProvider();
  const configuredModel = process.env.LARK_TICKET_SUMMARY_MODEL?.trim()
    || (provider === "deepseek" ? process.env.DEEPSEEK_LARK_TICKET_SUMMARY_MODEL?.trim() : "") || null;
  const environmentFingerprint = fingerprint(loaded.parsed ?? {});
  return {
    client: createTicketSummaryJsonCompletionClient(), extractor: { extractProfile, profileFingerprint },
    provider, configuredModel,
    runtimeFingerprint: fingerprint({
      adapter: await readFile(adapterPath, "utf8"), extractor: await readFile(extractorPath, "utf8"), environmentFingerprint,
    }),
  };
}

if (process.argv.includes("--help")) {
  process.stdout.write("Usage: node dist/scripts/analyze-requester-profiles.js --source-bundle <private.json> --output-dir <private-dir> [--mode incremental|full] [--model]\nWithout --model only validates inputs and writes the analysis plan.\n");
} else {
  runRequesterProfileAnalysis(process.argv.slice(2), configuredAnalysisRuntime).then(result => {
    process.stdout.write(JSON.stringify(result) + "\n");
    if (result.status === "incomplete") process.exitCode = 1;
  }).catch(error => {
    process.stderr.write(JSON.stringify({ status: "failed", ...requesterProfileDiagnostic(error, "analysis") }) + "\n");
    process.exitCode = 1;
  });
}
