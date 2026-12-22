---
title: Octo 工作台角色授权
module: platform-auth
status: in_progress
requirement_version: 1
created_on: 2026-12-21
updated_on: 2026-12-22
closed_on: null
owner: TBD
related:
  - https://github.com/TenwaysCom/octo-dsh-plugins/issues/56
---

# Octo 工作台角色授权

## 目标

Octo 维护多角色模块矩阵，工作台按有效权限准入和授权，替换审批读者名单。

## 验收标准

- [ ] 多角色取并集，角色名称无授权含义，管理写入检查版本和最后一名管理员。
- [ ] 按模块与基础、额外操作限制业务接口和页面，审批敏感内容与 AI 引用分别控制。

## 背景与范围

配合 DSH #56，在隔离工作树实现。生产角色分配、数据迁移和发布均另行安排。

## 方案与决策

以用户稳定 ID 关联角色，在 Octo 服务端计算授权。首次开通需显式指定管理员。

## 进展记录

| 日期 | 需求版本 | 状态 | 结果与证据 | 未验证边界 / 下一步 |
| --- | --- | --- | --- | --- |
| 2026-12-21 | 1 | in_progress | 核对 #56 和审批接口 | 实现及本地验证 |
| 2026-12-21 | 1 | in_progress | 实现服务端按版本维护的角色矩阵、设置页、目录与各模块授权。服务端类型检查通过，Vitest 1905 通过、17 跳过。前端 319 通过，生产构建通过。插件仓库以模拟身份联调 Octo 真实页面和授权接口，验证改名、多角色、停用及撤权 | 未验证生产用户映射、真实登录、真实平台写入和生产数据库。待验收后发布 |
| 2026-12-22 | 1 | in_progress | 仅角色保存 PUT 接受最多 1 MiB 的完整策略。超限返回结构化 413，页面提示并保留草稿。已整合 #212 话题关联。服务端类型检查和前端构建通过，服务端 1,909 项通过、17 项跳过，前端 319 项通过。跨仓库测试用 600 名模拟用户授予三个角色、撤销其中一人的分配并逐次回读。验证无 Approval 时 Ticket 与 Meegle 双向可见，审批附件仍被拒绝。证据在双方工作树 `.local/dev-evidence/issue-56/review-fixes/` | 使用隔离数据库、模拟身份。尚未核对线上代理限制、真实租户角色或执行生产变更 |

本地证据在两仓库隔离工作树的 `.local/dev-evidence/issue-56/`。Octo 日志为 `types.log`、`server.log`、`fe.log`、`build.log`。DSH 跨仓库用例为 `tests/workspace-roles-octo.integration.mjs` 和 `tests/approval-octo.integration.mjs`。操作与回退规则见[身份设计](../../tenways-octo/18-user-identity-design.md#19-工作台角色与数据查询授权)。
