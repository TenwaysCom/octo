import { once } from "node:events";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import app from "./index.js";

function collectRoutes(): string[] {
  const appWithRoutes = app as typeof app & {
    router?: { stack?: Array<{ route?: { path: string; methods: Record<string, boolean> } }> };
    _router?: { stack?: Array<{ route?: { path: string; methods: Record<string, boolean> } }> };
  };
  const stack = appWithRoutes.router?.stack ?? appWithRoutes._router?.stack ?? [];

  return stack.flatMap((layer) => {
    const route = layer.route as
      | { path: string; methods: Record<string, boolean> }
      | undefined;

    if (!route) {
      return [];
    }

    return Object.keys(route.methods).map(
      (method) => `${method.toUpperCase()} ${route.path}`,
    );
  });
}

describe("index routes", () => {
  it("allows larger role updates through to authentication only for the role PUT and still caps the body", async () => {
    const server = app.listen(0, "127.0.0.1");
    try {
      await once(server, "listening");
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Missing test server");
      const send = (method: string, size: number) => fetch(`http://127.0.0.1:${address.port}/api/web/workspace-roles`, {
        method, headers: { "Content-Type": "application/json" }, body: JSON.stringify({ payload: "x".repeat(size) }),
      });
      expect((await send("PUT", 108167)).status).toBe(401);
      expect((await send("POST", 108167)).status).toBe(413);
      const oversized = await send("PUT", 1024 * 1024);
      expect(oversized.status).toBe(413);
      expect(await oversized.json()).toMatchObject({ ok: false, error: { errorCode: "ROLE_POLICY_TOO_LARGE" } });
    } finally {
      server.close();
    }
  });

  it("registers health under the API prefix only", () => {
    expect(collectRoutes()).toContain("GET /api/health");
    expect(collectRoutes()).not.toContain("GET /health");
  });

  it("registers lark-base and identity routes", () => {
    expect(collectRoutes()).toEqual(
      expect.arrayContaining([
        "POST /api/identity/resolve",
        "POST /api/debug/client-log",
        "GET /api/config/public",
        "POST /api/meegle/auth/exchange",
        "POST /api/meegle/auth/status",
        "POST /api/lark/auth/exchange",
        "POST /api/lark/auth/refresh",
        "POST /api/lark/auth/status",
        "POST /api/lark/auth/session",
        "GET /api/lark/auth/web/start",
        "POST /api/lark/auth/h5/start",
        "POST /api/lark/auth/h5/complete",
        "POST /api/lark/auth/h5/signature",
        "GET /api/lark/auth/web/ensure",
        "GET /api/web/profile",
        "GET /api/web/requester-profiles/:requesterId",
        "GET /weknora/embed-token",
        "GET /api/weknora/embed-token",
        "POST /api/web/acp/permissions/reply",
        "GET /api/web/platform-data/lark-tickets",
        "GET /api/web/platform-data/lark-approvals",
        "GET /api/web/platform-data/lark-approvals/:instanceCode",
        "GET /api/web/platform-data/lark-approvals/:instanceCode/attachments/:attachmentId",
        "POST /api/web/platform-data/related-objects/query",
        "POST /api/web/platform-sync/lark-thread-tickets",
        "GET /api/web/platform-data/search",
        "GET /api/web/platform-data/lark-ticket-filter-options",
        "GET /api/web/platform-data/meegle-workitems",
        "GET /api/web/platform-data/meegle-workitem-document-links",
        "GET /api/web/platform-data/meegle-workitem-preview",
        "GET /api/web/meegle-workitems/pull-request-candidates",
        "POST /api/web/meegle-workitems/link-pull-request",
        "GET /api/web/platform-data/github-pull-requests",
        "GET /api/web/platform-data/github-pull-request-preview",
        "GET /api/web/meegle-sprints",
        "GET /api/web/lark-tickets/:recordId/shared-url",
        "POST /api/web/lark-tickets/:recordId/mark-deleted",
        "POST /api/web/lark-tickets/:recordId/field-submissions",
        "GET /api/web/lark-tickets/:recordId/field-submissions/:submissionId",
        "POST /api/web/lark-tickets/:recordId/field-submissions/:submissionId/reconcile",
        "POST /api/web/lark-tickets/:recordId/field-submissions/:submissionId/sync",
        "GET /api/web/lark-tickets/:recordId/editable-fields",
        "PUT /api/web/lark-tickets/:recordId/support-analysis",
        "GET /api/web/lark-ticket-eval-samples",
        "POST /api/web/lark-tickets/:recordId/eval-sample",
        "GET /api/web/lark-tickets/:recordId/shadow-eval-sample",
        "POST /api/web/lark-tickets/:recordId/shadow-eval-sample",
        "PUT /api/web/lark-ticket-eval-samples/:sampleId",
        "GET /api/web/lark-tickets/:recordId/ai-sessions",
        "POST /api/web/lark-tickets/:recordId/ai-sessions",
        "POST /api/web/lark-tickets/:recordId/ai-sessions/:sessionId/load",
        "POST /api/web/lark-tickets/:recordId/ai-sessions/:sessionId/stop",
        "GET /api/web/meegle-sprints/:sprintId/ai-sessions",
        "POST /api/web/meegle-sprints/:sprintId/ai-sessions",
        "POST /api/web/meegle-sprints/:sprintId/ai-sessions/:sessionId/load",
        "POST /api/web/meegle-sprints/:sprintId/ai-sessions/:sessionId/stop",
        "GET /api/web/github-pr-odoo-devops-build",
        "POST /api/lark/auth/web/logout",
        "GET /api/lark/auth/callback",
        "POST /api/pm/analysis/run",
        "POST /api/lark-base/update-meegle-link",
        "POST /api/lark-base/create-meegle-workitem",
        "POST /api/lark-base/bulk-preview-meegle-workitems",
        "POST /api/lark-base/bulk-create-meegle-workitems",
        "POST /api/internal/lark-ticket-ai",
        "POST /api/internal/acp/ticket-context/messages",
        "POST /api/meegle/workitem/story-prd-to-simplified",
        "POST /api/lark-bug/analyze",
        "POST /api/github/pr/code-review-feedback",
        "GET /api/github/pr/code-review-feedback/:actionRunId",
      ]),
    );
  });

  it("does not register legacy A1/A2 routes", () => {
    const routes = collectRoutes();
    const legacyRoutes = [
      "/api/a1/analyze",
      "/api/a1/create-b2-draft",
      "/api/a1/apply-b2",
      "/api/a2/analyze",
      "/api/a2/create-b1-draft",
      "/api/a2/apply-b1",
      "/api/lark-bug/to-meegle-product-bug/draft",
      "/api/lark-bug/to-meegle-product-bug/apply",
      "/api/lark-user-story/analyze",
      "/api/lark-user-story/to-meegle-user-story/draft",
      "/api/lark-user-story/to-meegle-user-story/apply",
    ];
    for (const path of legacyRoutes) {
      expect(routes).not.toContain(`POST ${path}`);
    }
  });
});


it("loads .env before eagerly constructing loggers in the real entry point", () => {
  const dir = mkdtempSync(join(tmpdir(), "octo-entry-env-"));
  try {
    const envPath = join(dir, ".env");
    writeFileSync(envPath, `LOG_LEVEL=debug\nLOG_FILE=${join(dir, "app.log")}\nAPI_LOG_FILE=${join(dir, "api.log")}\n`);
    const child = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e",
      'import "./src/index.ts"; import { logger } from "./src/logger.ts"; process.stdout.write("ENTRY_LOG_LEVEL=" + logger.level);',
    ], {
      cwd: process.cwd(), encoding: "utf8", timeout: 10_000,
      env: { PATH: process.env.PATH, NODE_ENV: "test", VITEST: "true", DOTENV_CONFIG_PATH: envPath },
    });
    expect(child.status, child.stderr).toBe(0);
    expect(child.stdout).toContain("ENTRY_LOG_LEVEL=debug");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
