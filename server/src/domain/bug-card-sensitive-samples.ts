/**
 * Shared test samples for the Bug card credential check (Issue #43).
 * Copy of octo-dsh-plugins `packages/contracts/src/bug-card.ts` (`bugCardSensitiveSamples`):
 * the plugin checks AI drafts with the same rules, so change both files together.
 */
export const bugCardSensitiveSamples = {
  flagged: [
    ["connection_string", "连 postgres://odoo:s3cret@db.eu:5432/prod 查询"],
    ["password_assignment", "password=hunter2"],
    ["secret_assignment", "api_key: abcdEFGH12345678"],
    ["bearer_token", "Authorization: Bearer abcdefghijklmnopqrstuvwxyz"],
    ["jwt", "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.c2lnbmF0dXJlLXZhbHVl"],
    ["aws_access_key", "AKIAABCDEFGHIJKLMNOP"],
    ["github_token", "ghp_abcdefghijklmnopqrstuvwxyz0123"],
    ["private_key_block", "-----BEGIN RSA PRIVATE KEY-----"],
    ["password_assignment", "密码：x"],
    ["password_assignment", "用户密码: Abc@123"],
    ["password_assignment", "数据库口令=hunter2"],
    ["password_assignment", "密码：\nhunter2"],
    ["password_assignment", "{\"password\": \"x\"}"],
    ["password_assignment", "{\\\"password\\\":\\\"x\\\"}"],
    ["password_assignment", "\"密码\"：\"x\""],
    ["password_assignment", "**密码**：x"],
    ["password_assignment", "DB_PASSWORD=hunter2"],
    ["secret_assignment", "{\"client_secret\": \"abcdEFGH12345678\"}"],
    ["secret_assignment", "access_token=abcdEFGH12345678"],
    ["secret_assignment", "密钥：abcdEFGH12345678"],
    ["connection_string", "redis://:s3cret@cache.eu:6379/0"],
  ] as Array<[string, string]>,
  clean: [
    "查询 eu 库 sale_order id=2602，state=draft；password 字段未参与本次逻辑",
    "用户忘记密码：无法登录",
    "密码：重置后仍无法登录",
    "修改密码：\n1. 打开设置\n2. 点“保存”",
    "{\"password\": \"\", \"login\": \"demo\"}",
    "password: null，reset_password=True",
    "令牌：已过期，需要重新登录",
  ],
};
