---
title: Meegle 关联文档只读查询
module: platform-data
status: in_progress
requirement_version: 2
created_on: 2026-12-23
updated_on: 2026-12-23
closed_on: null
owner: Octo Server
related:
  - https://github.com/TenwaysCom/octo-dsh-plugins/issues/66
---

# Meegle 关联文档只读查询

## 目标与范围

DSH 首次进入关联文档和主动刷新时读取单张已同步工作项。使用当前用户授权，提取描述、PRD 和评论内的链接及可用标题。避免预览摘要导致漏链。禁止写回、订阅、拉取文档正文和模型调用。

## 验收标准

- [x] 校验会话、模块、精确工作项和用户绑定，检查已有结果时不访问远端 Meegle。
- [x] 保留链接文字与来源，支持分页、去重、空标题、部分读取提示，隐藏凭据和正文。
- [x] 原预览接口回归及 DSH 本地联合验证。
- [x] 没有项目字段目录权限时仍可扫描，工作项和评论的拒绝访问仍然生效。

## 方案与决策

Octo 不存储新数据。DSH 保存每个用户的提取结果和个人标题，手动刷新后更新。

v2 直接按工作项详情中的键和别名识别描述，Story PRD 采用独立的 prd 映射。扫描不调用 /field/all，不查询项目字段目录。非 Story 只解析描述和评论。

## 进展记录

2026-12-23 v2 测试站工作项可读，项目字段目录返回 401 / 10301，导致扫描提前停止。移除目录查询，保留工作项与评论的授权校验。原工作项预览接口独立运行。

在两张真实 Story 页面核对 PRD 的字段标识，确认它与旧流程读取的需求概述不同。修正关联文档的字段映射，避免把需求概述中的链接标为 PRD。原预览、同步字段范围和研发 Review 保持不变。

2026-12-23 v1 在独立工作树内完成接口及模拟联调。PR #214 审查后补上 Story 需求概述中的 PRD、嵌套标题和 Markdown 自动链接。区分访问拒绝、授权失效、来源故障和数量上限。详见下方验证，真实 Meegle 验收待做。

扫描结果中，达到上限且没有其他读取故障时同时返回 `partial: true` 和 `truncated: true`，DSH 可以更新截断后的列表。来源异常导致的部分结果只返回 `partial: true`，保护已保存的完整列表。确认无权限或工作项不可用时，DSH 使当前用户的旧快照失效。

## 验证

- v2 构建通过，Server 1,917 项通过、17 项跳过。DSH 联合验证 5 项通过，模拟身份与上游。首次扫描和手动刷新各读取一次详情、两页评论，均取得第 51 条评论中的链接。再次打开和编辑个人标题不扫描。修正 PRD 键后再次通过，证据在 DSH 工作树 .local/dev-evidence/issue-66/meegle-fields-free/story-prd/ 下的 server-full.log 和 joint.log。测试站实际读取结果随 PR #214 更新。

### v1 历史验证

- 审查修复后 Server 构建通过，1,916 项通过、17 项跳过。DSH 隔离联调、迁移和链接回归共 8 项通过。测试使用模拟身份和外部来源。

- Server 构建通过。TMPDIR=/private/tmp，npm test -- --maxWorkers=3，1,913 项通过、17 项跳过。覆盖未登录、角色缺失、完整工作项身份校验、非授权来源、富文本链接、分页及中断处理。
- DSH 使用临时 PostgreSQL 数据库，通过本地 HTTP 连接 Octo 控制器、真实服务和 Meegle 适配器。上游身份、同步行和 Meegle 数据为模拟。51 条评论分两页，末条包含链接。首次和主动刷新各读取一次详情、一次字段元数据、两页评论。保存个人标题和再次读取均未请求 Meegle。撤销模块权限后拒绝读取。
- 工作项存在性核对仅查询 ID。登录会话与 Meegle 本地绑定在每次请求检查。上游逐单读取能力仅在扫描时确认。最多 50 个不同地址，每次最多 20 页评论，超限或来源不完整时标记 partial。
- 本地联调证据在 DSH 工作树 .local/dev-evidence/issue-66/dsh-joint-final.log 和 octo-final-fixed.log。未在真实 Meegle 登录环境测试，未部署，未启动订阅或同步。
