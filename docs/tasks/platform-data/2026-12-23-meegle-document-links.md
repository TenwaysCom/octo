---
title: Meegle 关联文档只读查询
module: platform-data
status: in_progress
requirement_version: 1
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

## 方案与决策

Octo 不存储新数据。DSH 保存每个用户的提取结果和个人标题，手动刷新后更新。

## 进展记录

2026-12-23 v1 开始独立工作树内开发。

## 验证

- Server 构建通过。TMPDIR=/private/tmp，npm test -- --maxWorkers=3，1,913 项通过、17 项跳过。覆盖未登录、角色缺失、完整工作项身份校验、非授权来源、富文本链接、分页及中断处理。
- DSH 使用临时 PostgreSQL 数据库，通过本地 HTTP 连接 Octo 控制器、真实服务和 Meegle 适配器。上游身份、同步行和 Meegle 数据为模拟。51 条评论分两页，末条包含链接。首次和主动刷新各读取一次详情、一次字段元数据、两页评论。保存个人标题和再次读取均未请求 Meegle。撤销模块权限后拒绝读取。
- 工作项存在性核对仅查询 ID。登录会话与 Meegle 本地绑定在每次请求检查。上游逐单读取能力仅在扫描时确认。最多 50 个不同地址，每次最多 20 页评论，超限或来源不完整时标记 partial。
- 本地联调证据在 DSH 工作树 .local/dev-evidence/issue-66/dsh-joint-final.log 和 octo-final-fixed.log。未在真实 Meegle 登录环境测试，未部署，未启动订阅或同步。
