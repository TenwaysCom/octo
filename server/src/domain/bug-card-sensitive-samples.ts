/**
 * Shared test samples for the Bug card credential check (Issue #43).
 * Copy of octo-dsh-plugins `packages/contracts/src/bug-card-sensitive.ts` (`bugCardSensitiveSamples`):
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
  ] as Array<[string, string]>,
  clean: ["查询 eu 库 sale_order id=2602，state=draft；password 字段未参与本次逻辑"],
};
