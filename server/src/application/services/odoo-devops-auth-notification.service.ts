import type { OdooDevopsEnvironment } from "../../adapters/odoo-devops/odoo-devops-branches-client.js";
import type { PostgresMessageOutboxStore } from "../../adapters/postgres/message-outbox-store.js";
import type { ResolvedUserStore } from "../../adapters/postgres/resolved-user-store.js";
import type { PostgresOdooShBuildStore } from "../../adapters/postgres/odoo-sh-build-store.js";
import type { RefreshOutcome } from "./odoo-sh-build-refresh-scheduler.js";
import { logger } from "../../logger.js";

const notificationLogger = logger.child({ module: "odoo-devops-auth-notification" });

type AlertRecipients = {
  users: Pick<ResolvedUserStore, "getByGithubId">;
  chatId: string;
  recipientGithubLogins: string[];
};

/** One durable alert per configured session and chat; delivery stays in the generic outbox. */
export class OdooDevopsAuthNotificationService {
  private queued = false;

  constructor(private readonly deps: AlertRecipients & {
    outbox: Pick<PostgresMessageOutboxStore, "enqueue">;
    sessionFingerprint: string;
  }) {}

  async notify(input: { actionRunId: string; environments: OdooDevopsEnvironment[] }): Promise<void> {
    if (this.queued || !input.environments.length) return;
    const context = {
      actionRunId: input.actionRunId, layer: "server", stage: "server.auth_notification.prepare",
      operation: "notifyAuthFailure", environments: input.environments,
    };
    const mentionText = await resolveMentions(this.deps, context);
    const text = [
      "【Octo / Odoo.sh 登录态失效】",
      ...(mentionText ? [mentionText] : []),
      `环境：${input.environments.map((environment) => environment.toUpperCase()).join(" / ")}`,
      "DevOps 拒绝了当前会话的访问，Octo PR 的 Odoo.sh 构建状态暂时无法更新。",
      "请恢复有效的 DevOps 会话，更新服务器的 ODOO_DEVOPS_SESSION，重启 Octo Server 后复验。",
    ].join("\n");
    await this.deps.outbox.enqueue({
      idempotencyKey: `odoo-devops-auth-required:${this.deps.sessionFingerprint}:${this.deps.chatId}`,
      chatId: this.deps.chatId,
      text,
    });
    this.queued = true;
    notificationLogger.info({ ...context, stage: "server.auth_notification.queued" }, "ODOO_DEVOPS_AUTH_NOTIFICATION_QUEUED");
  }
}

export class OdooShSyncNotificationService {
  constructor(private readonly deps: {
    recipients?: AlertRecipients;
    store: Pick<PostgresOdooShBuildStore, "recordRefreshCycle" | "queueRefreshAlert">;
    deployment?: string;
    threshold: number;
  }) {}

  async recordCycle(actionRunId: string, results: RefreshOutcome[]): Promise<void> {
    const { store, threshold, recipients } = this.deps;
    const deployment = this.deps.deployment?.trim().toLowerCase() || "development";
    const failed = results.filter((r) => r.status !== "success").map((r) => r.environment);
    const succeeded = results.filter((r) => r.status === "success").map((r) => r.environment);
    const incidents = await store.recordRefreshCycle({ deployment, failed: recipients ? failed : [], succeeded });
    if (!recipients) return;
    // Auth rejections count as unsuccessful syncs, but have their own immediate alert.
    const due = results.flatMap(({ environment, status }) => {
      const row = incidents.find((incident) => incident.environment === environment);
      return status === "failed" && row && !row.queued && row.failures >= threshold ? [row] : [];
    });
    if (!due.length) return;

    const mentions = await resolveMentions(recipients, {
      actionRunId, layer: "server", stage: "server.sync_notification.prepare", operation: "notifySyncFailure",
      environments: due.map((row) => row.environment),
    });
    const ids = due.map((row) => row.incident_id);
    await store.queueRefreshAlert(deployment, ids, {
      idempotencyKey: `odoo-sh-sync-failed:${deployment}:${ids.join(":")}`,
      chatId: recipients.chatId,
      text: [
        "【Octo / Odoo.sh 定时同步连续失败】",
        ...(mentions ? [mentions] : []),
        `部署环境：${escapeLarkText(deployment)}`,
        ...due.map((row) => `${row.environment.toUpperCase()} 连续 ${row.failures} 轮同步失败`),
        "关联 PR 的构建状态可能已过期。请检查 DevOps 分支、构建接口和 Octo 同步日志。",
        `本轮追踪 ID：${actionRunId}`,
      ].join("\n"),
    });
  }
}

async function resolveMentions(deps: AlertRecipients, context: {
  actionRunId: string; layer: string; stage: string; operation: string; environments: string[];
}) {
  const logins = [...new Set(deps.recipientGithubLogins.map((login) => login.trim().toLowerCase()))];
  const users = await Promise.all(logins.map((login) => deps.users.getByGithubId(login)));
  const mentions = new Map<string, string>();
  let unresolvedRecipientCount = 0;
  for (const user of users) {
    if (user?.status === "active" && user.larkId) {
      mentions.set(user.larkId, user.larkName || "通知接收人");
    } else {
      unresolvedRecipientCount += 1;
    }
  }
  if (unresolvedRecipientCount) {
    const errorCode = context.operation === "notifyAuthFailure"
      ? "ODOO_DEVOPS_AUTH_RECIPIENT_UNRESOLVED" : "ODOO_SH_SYNC_RECIPIENT_UNRESOLVED";
    notificationLogger.warn({ ...context, unresolvedRecipientCount, errorCode }, errorCode);
  }
  return [...mentions].map(([openId, name]) => `<at user_id="${escapeLarkText(openId)}">${escapeLarkText(name)}</at>`).join(" ");
}

function escapeLarkText(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}
