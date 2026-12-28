---
title: "Meegle 工作项内嵌 DSH 免登"
module: "platform-auth"
status: in_progress
requirement_version: 8
created_on: 2026-12-23
updated_on: 2026-12-25
closed_on: null
owner: TBD
related:
  - "https://github.com/TenwaysCom/octo-dsh-plugins/issues/85"
---

# Meegle 工作项内嵌 DSH 免登

## 目标

现有 Meegle 企业插件在工作项内通过 JSSDK 打开 DSH，沿用当前 Octo 账号和来源权限。普通 Web 和 Lark H5 保持原策略。已核验且绑定仍有效的 Meegle 免登会话沿用当前角色的 Data 权限。

## 验收标准

- [x] 仅接受 DSH 服务凭据和一次性授权码。通过现有插件的 OpenAPI 取得租户和用户，拒绝前端指定身份、跨租户和冲突账号。
- [x] 本地覆盖确认绑定、拒绝重复确认和用户解绑后会话失效。
- [x] 对比有无 Data 权限、撤权和解绑后的档案，确保免登不能代替 Lark 登录确认绑定。
- [ ] 测试空间核对真实授权码、Lark 登录、通讯录匹配、绑定、撤权及原有插件功能。

## 背景与范围

关联 [octo-dsh-plugins #85](https://github.com/TenwaysCom/octo-dsh-plugins/issues/85)。本次仅开发和本地验证。未部署，未更改真实账号。

## 方案与决策

- 开关为服务进程中的 `OCTO_DSH_EMBED_SECRET`，另需 `OCTO_DSH_MEEGLE_TENANT`、`OCTO_DSH_LARK_TENANT` 和原企业插件、Lark 配置。未设置密钥时不注册新路由。
- `POST /internal/dsh/meegle/login` 只供 DSH 服务访问。部署时限制在回环或受保护的 HTTPS 内网。仅存短期会话摘要，最长 30 分钟。每次认证核对原绑定。浏览器使用 DSH 网关签发的独立分区 Cookie。
- 独立的 `/api/web/meegle-bind` 页面要求已通过 Lark 验证的普通 Web 登录。五分钟内仅可确认通讯录已匹配的待绑定身份，写入条件排除已有绑定。GET 不绑定，POST 核对来源。待绑定请求只保存在当前进程中。

- r7 的关联文档接口新增 `visible` 模式，仅核对 Web 身份、Meegle 模块和已同步的工作项，返回标识。DSH 同时核对团队来源和单据范围。有权查看单据的成员共用列表并可编辑标题。只有首次解析和手动刷新需要 `scan`，沿用发起人的 Meegle 读取授权。

## 进展记录

| 日期 | 需求版本 | 状态 | 结果与证据 | 未验证边界 |
| --- | --- | --- | --- | --- |
| 2026-12-23 | r5 | in_progress | Octo 服务构建和 36 项测试通过 | 真实租户、正式代理和 LPM 安装待联调 |
| 2026-12-24 | r7 | in_progress | 增加共享列表的单据可见性检查和回归断言 | 未运行本轮新增用例，未部署 |
| 2026-12-25 | r8 | in_progress | 本地构建与认证、平台数据等 120 项测试通过。Octo 免登及档案接口与 DSH 客户端在本地串联验证角色撤销、恢复和解绑 | 使用模拟平台身份，未部署或修改真实会话 |

## 验证

在 server 目录执行 `npm run build`，随后执行 Vitest 的 dsh-embed、lark-auth.service、api-auth 和 index 四个测试文件。使用模拟 Meegle 响应和本地测试数据库。确认页流程使用替身。另用 pg-mem 执行实际绑定语句，验证无映射时拒绝、匹配时写入、再次写入失败、解绑后会话失效。未对真实用户表执行绑定。

### 2026-12-25 · r7 集成候选

合入 Octo 主线 ddb7c708，保留工单图片链路。服务端构建通过，路由、Meegle 身份、Lark 授权和平台资料共 15 个文件 120 项用例通过。以上使用模拟平台及测试数据库，真实租户绑定与撤权仍需在独立测试环境验收。仅准备 test 联测，保留独立 PR。
