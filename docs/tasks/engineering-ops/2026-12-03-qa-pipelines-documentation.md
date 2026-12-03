---
title: "复核 Q&A 架构文档的当前实现与历史资料"
module: engineering-ops
status: done
requirement_version: 1
created_on: 2026-12-03
updated_on: 2026-12-03
closed_on: 2026-12-03
owner: Codex
related:
  - "../../tenways-octo/22-qa-pipelines-architecture.md"
---

# 复核 Q&A 架构文档的当前实现与历史资料

## 目标

修正本地 Q&A 架构初稿的过时实现描述，保留其五条链路汇总价值，分清本地源码、上游历史资料与生产配置证据。

## 验收标准

- [x] Shadow 模型配置、历史 KCS 检索及排除本票规则与本地源码一致。
- [x] Wiki 五阶段、工作区路径和 Hermes 模型/启动方式不被写成固定生产配置。
- [x] WeKnora 十月上游资料明确标记未复核，不作为当前部署参数。
- [x] 关联入口、相对链接和文档差异检查通过。

## 背景与范围

文档初稿日期为 2026-10-26，尚未提交。本轮只核对本地实现并修正文档，不修改应用、外部平台或运行时配置。

## 方案与决策

以当前模型客户端、Shadow 服务、Wiki reader 和 Hermes adapter 为实现依据；保留上游历史资料的日期和未验证边界，不用旧环境选型代替架构约束。

## 进展记录

| 日期 | 需求版本 | 状态 | 结果与证据 | 未验证边界 / 下一步 |
| --- | --- | --- | --- | --- |
| 2026-12-03 | v1 | in_progress | 已修正模型 provider、KCS 排除本票、Wiki 工作区与五阶段、Hermes 源码启动方式；上游参数改为历史资料。 | 检查索引、链接和差异后提交。 |
| 2026-12-03 | v1 | done | 独立源码复核后收紧 Hermes 人工审批与自动编辑边界；补领域和 Engineering Ops 索引，四份相关文档 98 个本地链接、12 个锚点及标题/空白检查通过，`git diff --check` 通过。 | 无应用修改，未运行模型、浏览器交互或部署验证。 |

## 验证

| 类型 | 结果 | 证据 | 边界 |
| --- | --- | --- | --- |
| 源码静态核对 | 通过 | [模型客户端](../../../server/src/adapters/ai/ticket-summary-client.ts)、[Shadow 服务](../../../server/src/application/services/lark-ticket-shadow-summary.service.ts)、[Wiki reader](../../../server/src/adapters/filesystem/wiki-knowledge-reader.ts)、[Wiki 服务](../../../server/src/application/services/wiki-qa.service.ts)、[Hermes adapter](../../../server/src/adapters/hermes-acp/hermes-acp-runtime.ts)。 | 只反映 checkout 实现，未读取生产配置。 |
| 链接、索引、空白检查 | 通过 | 架构、任务和两个索引共四份文档，98 个本地链接、12 个锚点、标题结构、结尾换行及空白检查通过；`git diff --check` 通过。 | 仅本地文档；检查脚本临时保存在 `/tmp/octo-doc-review-20261203.py`，不是应用运行证据。 |
| 单测、构建、浏览器交互、模型调用、部署验证 | 未执行 | 仅文档修正，无应用变化。 | 不证明生产开放能力；上游 WeKnora 资料本轮未复核。 |

## 关联

- [Q&A 架构汇总](../../tenways-octo/22-qa-pipelines-architecture.md)
- [领域索引](../../tenways-octo/README.md)
