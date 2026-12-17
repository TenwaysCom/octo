---
title: Meegle 单项引用资料
module: platform-data
status: done
requirement_version: 1
created_on: 2026-12-17
updated_on: 2026-12-17
closed_on: 2026-12-17
owner: Octo Server
---

# Meegle 单项引用资料

## 目标与范围

为 DSH 的 Meegle 单项引用提供只读详情。保留列表和 Sprint 既有契约，不取图片、附件、代码差异或构建。

## 验收标准

- [x] 验证会话和平台列表权限，按项目、类型、工作项 ID 精确查询，排除 Sprint。
- [x] 返回原始系统标签、全部可识别区域、描述、按类型提取的需求或缺陷信息及来源状态。
- [x] 仅在显式请求时读取评论、关联工单和需求文档，区分读取失败、截断、仅链接。

## 方案与决策

以 Octo 同步记录限定可读的工作项，使用当前账号的 Meegle 绑定补读详情。未绑定或超时时指明快照来源。若确认拒绝访问、记录不存在或返回标识不匹配，停止读取。关联记录从服务端原文链接解析，客户端不能传入目标链接。

各类工作项均读取描述和验收条件。Story 还读取 Story Summary 和技术摘要，技术任务补充技术摘要，缺陷补充复现步骤、预期结果和实际结果。每字段最多保留 12,000 个 UTF-16 代码单元。工作项同步只增加已知正文及来源字段，不回填已有记录，不改变列表路由的单值系统字段。未识别的自定义字段在缺口中标出。

评论从接口当前返回页选择最近 5 条，优先补充含确认、变更等关键词的原文，合计最多 10 条，每条最多 1,200 个 UTF-16 代码单元。上游明确存在更多评论时标注截断。只提取工单和文档的文字，最多 5 个工单、3 份 docx 或 Wiki 文档。

## 进展记录

| 日期 | 需求版本 | 状态 | 结果与证据 | 未验证边界 |
| --- | --- | --- | --- | --- |
| 2026-12-17 | v1 | done | [工作项与权限测试](../../../server/src/modules/platform-data/meegle-workitem-preview.test.ts)及[关联来源测试](../../../server/src/application/services/meegle-related.service.test.ts)通过 | 只在本地验证 |

## 验证

| 类型 | 结果 | 边界 |
| --- | --- | --- |
| Server 类型检查 | `tsc --noEmit` 通过 | 本地依赖 |
| 自动化测试 | Server 1,821 项通过，另用独立 PostgreSQL 和 Hermes 模拟模型补跑 17 项通过 | 首轮受沙箱端口和 macOS 临时目录影响，使用回环端口及 `TMPDIR=/private/tmp` 重跑 |
| 工作项读取 | 临时 PostgreSQL 插入两个同 ID 的不同项目，控制器只返回目标项目正文及 UK、EU 标签 | 合成数据，无实际平台请求 |
| 真实环境 | 未执行 | 未回填旧记录，未部署，真实字段映射覆盖率和账号授权待验证 |

## 关联

- [技术对象](../../ai-dev/lifecycle/current-system-technical-objects.md)
