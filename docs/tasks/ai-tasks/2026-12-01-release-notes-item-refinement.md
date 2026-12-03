---
title: "TEN-92 Release Notes 变更要点提炼需求细化"
module: ai-tasks
status: done
requirement_version: 1
created_on: 2026-12-01
updated_on: 2026-12-03
closed_on: 2026-12-01
owner: Codex
related:
  - "https://linear.app/tenways/issue/TEN-92"
  - "https://linear.app/tenways/issue/TEN-55"
  - "2026-08-28-sprint-release-notes-ai-sessions.md"
---

# TEN-92 Release Notes 变更要点提炼需求细化

## 目标

结合父需求 TEN-55，为 TEN-92 补齐目标、内容规则、样例和实施验收条件，并同步 Linear。本任务只交付需求细化；后续功能实施及上线验收另行跟踪。

## 验收标准

- [x] 已读取 TEN-92、父需求 TEN-55 及其评论，确认父子关系与当前范围。
- [x] 已静态核对现有输入提取、默认 Prompt、数据库 Prompt 加载和已有建单流程，区分内容缺失与提取漏失。
- [x] 用户明确选择“只优化 Release Notes 的提炼结果”；不按源工作项内容整改方向继续。
- [x] TEN-92 已更新为可评审需求并读回确认；保留原状态和父子关系。

## 背景与范围

TEN-92 原正文为空，标题指向 Meegle 工作项标题与描述；父 TEN-55 要求利用工作项资料生成 Release Notes，并讨论 A/B/C 三种整体说明。初始建议规范源内容，经用户明确选择，最终范围收窄为既有只读 Release Notes 的素材提取和业务表达。该范围澄清发生于首版需求形成前，当前有效版本为 v1。

## 方案与决策

- 当前有效方向：优化 Release Notes 内的变更要点标题与说明，Meegle 原标题、描述及源快照不被改写。
- 内容规范和功能验收条件以 TEN-92 最新正文为评审产物；本地台账记录本轮细化的决策和验证，不复制全文。
- 现有服务仅从顶层 `summary/description/detail/content` 字符串提取摘要，存在漏掉嵌套字段/富文本的风险；没有真实样本时，不把该风险写成已证实的线上故障。
- A/B/C 整体版式与发布级信息仍归父需求；本项复用既有会话、生成和复制流程，不引入工作项改写、额外发布入口或自动发布。
- 实施时须核对目标项目/三种类型的真实字段结构及实际生效的数据库 Prompt；仅更改默认模板不等于运行时已生效。
- 当前 Sprint UI 的输入框用于新建/继续 AI 对话，输出只读并支持复制，没有直接编辑生成 Markdown 的控件。需求仅复用现有会话和复制；独立编辑交互仍归父需求，不能当作现有能力。

## 进展记录

| 日期 | 需求版本 | 状态 | 结果与证据 | 未验证边界 / 下一步 |
| --- | --- | --- | --- | --- |
| 2026-12-01 | v1 | in_progress | 已读取父子 Issue 与评论、静态核对代码；用户明确仅优化 Release Notes 提炼结果 | 同步 TEN-92 并读回；不实施代码、不请求真实模型或更新 Meegle |
| 2026-12-01 | v1 | done | TEN-92 已更名为“优化 Release Notes 中变更要点的标题与说明”，补充素材提取、三类事项表达、缺口/冲突处理、四组合成样例、八项实施验收条件及验证边界；读回确认标题、正文、parent TEN-55 与 discover 状态 | 本轮只完成需求细化；功能实施、真实模型生成和部署验证均未执行 |
| 2026-12-03 | v1 | done | 提交前复核本地 Sprint AI 服务、Prompt 和 UI；将“既有编辑”更正为会话、生成和复制，避免与只读输出边界冲突。需求范围不变。 | 12-01 的平台读回是历史记录；本轮未重新调用模型、读取生产 Prompt 或验证部署。 |

## 验证

| 类型 | 结果 | 证据 | 边界 |
| --- | --- | --- | --- |
| 需求与静态核查 | 已完成 | 父子 Issue、当前建单服务、Sprint AI 服务与 Prompt | 未读取生产数据库 Prompt、真实 Meegle 记录或生成结果 |
| 文档与平台读回 | 已完成 | TEN-92 读回 updatedAt=2026-12-01T02:47:47.446Z，标题、范围、样例、验收、parent/status 一致 | 不作为功能实现或线上验证证据 |
| 应用测试 / 模型调用 / 部署 | 未执行 | 本轮仅细化需求 | 功能验收条件是后续实施目标，尚未完成 |

## 关联

- [Sprint AI 服务](../../../server/src/application/services/meegle-sprint-ai-session.service.ts)
- [默认 Workflow Prompts](../../../server/src/domain/workflow-prompts.ts)
- [既有 Sprint Release Notes 任务](2026-08-28-sprint-release-notes-ai-sessions.md)
