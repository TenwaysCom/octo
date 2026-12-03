---
title: "Octo 工单工作台接入 DSH 方案"
module: "ai-ticket"
status: done
requirement_version: 7
created_on: 2026-10-30
updated_on: 2026-12-03
closed_on: 2026-11-04
owner: TBD
related:
  - "../../tenways-octo/23-dsh-ticket-workbench-integration-design.md"
  - "../../tenways-octo/24-ticket-ai-workbench-options-and-comparison.md"
---

# Octo 工单工作台接入 DSH 方案

## 目标

检查 Octo 现有工单前后端和 DSH 原生聊天、Session、远程访问机制，设计以工单为中心、尽量复用原生 UI 和服务器持久会话的接入方案。补充现有 Web、DSH、本地 Codex/WorkBuddy 的路线比较与 Lark/Meegle 接入、展示和更新取舍。本任务只交付设计与选型文档；不实现、安装依赖、迁移数据、调用模型或部署。

## 验收标准

- [x] 根据当前源码整理 Octo 登录、工单定位、会话、SSE、材料与业务写入的复用点。
- [x] 核对 DSH 聊天 UI 的公开装配方式与 Session 生命周期，区分 UI 复用和 SDK 能力。
- [x] 给出推荐架构、接口与数据职责、权限和共享机制、工程改动位置。
- [x] 明确原生机制的限制、阶段验收和尚未联调的内容。
- [x] 保存设计文件并检查引用、差异和既有用户改动保留情况。
- [x] v2：原系统页面仅保留 Lark 工单/Base 与 Meegle 外部跳转链接；原网页内嵌、浏览器侧栏、Desktop 网页面板和点击联动移出首版范围，降为低优先级后续项。
- [x] v3：保存方案与选型比较，覆盖现有 Web、DSH、本地直连及本地接 Octo MCP，区分已有能力、设计目标、用户确认与实施建议；核对引用和差异。
- [x] v4：以用户身份创建 Lark 评审文档，附可下载的独立 HTML 原型；回读正文和附件，并核对附件下载哈希。
- [x] v5：记录用户已选择自建路线、Ticket 类型/状态双重分组与过滤、Odoo skill/WeKnora MCP/工单总结，以及外部插件归属和接口验证边界；状态默认隐藏项待确认。
- [x] v6：状态过滤按配置名单默认隐藏 Ticket，不在代码中写死状态；本地与在线文档同步。

- [x] v7：按已确认 Q1–Q13 更新方案和原型，验证团队查看、创建者执行、接手、停止、归档、过滤、资料版本、环境/知识库与总结版本，并同步 Lark 正文及新版附件。

## 背景与范围

用户希望在 Octo 项目增加 DSH Web 前端，围绕工单处理、回复、KCS、知识整理与 Lark 原始页面工作；一张工单可以关联多个服务器会话，后续支持团队共享与继续处理。

原设计任务的源码基线为 Octo `feat/add-evals` / `70089d3`，DSH `master` / `ce7073d51254c26cd63b22a60835b8f948deb447`、`0.2.2-alpha.2`。当时工作区已有 Shadow 说明、QA 架构和任务索引改动，均予以保留。原记录所述的两个索引入口在 2026-12-03 复核时未保留，本次随文档收录补齐；不将原设计基线作为当前部署状态。

## 方案与决策

详细方案见 [Octo 工单工作台接入 DSH 设计](../../tenways-octo/23-dsh-ticket-workbench-integration-design.md)。用户已选择 DSH 自建路线，使用独立原生前端装配与同源 iframe / Lark 直接入口；Octo 管身份、ACL、会话关联和业务成果，DSH 管原生日志、Agent 和原生消息流。

按已选择的 DSH 自建路线，先验证非 owner 原生接入、审批/问答适配和所有未授权路径拒绝，再交付个人多会话、团队共享和成果流程。保留既有 Kimi/Hermes、Summary、Shadow、Wiki 单次分析，不把 ACP 事件转换当作原生 DSH 会话复用。

v2 范围调整：原系统页面只保留新标签页跳转链接，保留当前 AI 会话。原始 Lark/Meegle 页面内嵌等方案不再作为当前设计任务；原方案中的“可选原始 Lark iframe”已被此决定替代。同源 DSH 前端装配方案保持有效。

v3 的本地 AI 优先建议已被 v5 决定替代：2026-11-03 用户选择自建 DSH 工作台。最新范围见 [工单 AI 工作台方案与选型比较](../../tenways-octo/24-ticket-ai-workbench-options-and-comparison.md)，重点为 Ticket 类型/状态双重分组和过滤，以及 Odoo 排查 skill、WeKnora MCP、工单总结。目标保持上游源码不变，通过外部插件、配置与 Octo 服务实现；原生非 owner 交互等限制仍需验证，v7 已确认首版不修改上游源码，接口不足时暂缓对应功能。

在线交付：[Octo 工单 AI 工作台计划、选型比较与 UI 原型](https://nsghpcq7ar4z.sg.larksuite.com/docx/Aj4CdBcRroUetFxjWUdlQ3JEguh)。新版原型按 Q1–Q13 更新，原 2026-11-02 HTML 附件保留为历史版本；新版附件 `Octo-AI-Workbench-UI-2026-11-04.html`，156332 bytes，SHA-256 `d5e75416d102a7d1af0e5237bc3c2eb6d01adf72fbcd742ecedde6891001602e`；在线正文 revision 44，已保留用户标题和旧附件。

v7 设计规则：团队可查看全部会话，只有创建者继续；管理员可紧急停止。接手新建关联会话。管理员配置默认隐藏状态，成员可临时取消。总结为含来源的 Ticket 级版本草稿；管理员配置授权环境/知识库；首版仅归档，不删除/转移创建者，不建设个人长期记忆或自动知识发布。

原型中的状态名单、环境、知识库和工具结果均为示例；实际 Odoo skill、MCP 与权限后端须在运行环境另行验证，原型交互不代表业务接通。

2026-12-03 文档收录复核：保留 v7 的历史设计与 Q1–Q13 决定，不调整需求范围。后续 DSH 客户端与插件实现位于外部 `TenwaysCom/octo-dsh-plugins` 仓库，进展分别见[数据查询 IT 授权](../platform-auth/2026-11-25-data-query-it-permission.md)、[六属性保存协议](../../tenways-octo/lark-ticket-batched-save.md)与[TEN-183 画像接入](2026-12-02-requester-profile-script-validation.md)。本任务 `done` 仅表示设计交付完成；历史“尚未实施”结论不用于判定这些后续专项的当前状态。

## 进展记录

| 日期 | 需求版本 | 状态 | 结果与证据 | 未验证边界 / 下一步 |
| --- | --- | --- | --- | --- |
| 2026-10-30 | v1 | done | 完成当前 Octo 源码与 DSH UI/Remote/Session 的独立研究复核，交付详细接入提案及阶段验收 | 未实施；后续首先执行方案 P0 原生接入与双用户权限验证 |
| 2026-11-02 | v2 | done | 按用户最新范围修订页面流程和 P1 交付，只保留原系统外部跳转链接；第三方页面内嵌及联动降为低优先级后续项 | 本次仅修改设计与任务记录；外链功能尚未实现，未做浏览器或部署验证 |
| 2026-11-02 | v3 | done | 汇总当前方案、设置权限、四条使用路线和 Lark/Meegle 专项比较，新增选型文档并更新原提案与索引；核对本地链接、固定源码路径与文档差异 | 未选择或实施新路线；未运行应用测试、模型或部署 |
| 2026-11-02 | v4 | done | 创建 Lark 文档（revision 5）；原型作为 HTML 文件附在正文末尾；全文回读与附件下载哈希一致，独立原型三个界面和身份切换通过浏览器检查 | 未修改文档分享权限、未发送消息；原型未连接真实模型或业务服务，不代表应用部署 |
| 2026-11-03 | v5 | done | 核对 DSH 插件、skills、MCP、原生 UI 与 Remote 访问接口；按自建决定修订本地和在线计划（Lark revision 22，保留用户标题与附件），记录分组过滤、三项 Agent 能力与外部插件目标 | 未修改 DSH 源码或业务实现；默认隐藏状态待确认；Odoo skill 与真实 WeKnora MCP 未接通 |
| 2026-11-03 | v6 | done | 用户补充确认状态过滤可配置且默认启用隐藏；已同步本地与在线方案 | 状态名单作为部署配置，功能尚未实现；不推断具体状态名称 |
| 2026-11-04 | v7 | done | 用户确认 Q1–Q13 并授权更新；同步方案、交互原型及现有 Lark 文档 revision 44，新附件保留旧版本 | 仅设计交付与原型验证；不代表真实模型、MCP、Odoo 或权限后端接通 |
| 2026-12-03 | v7 | done | 收录并标明 2026-10-30 至 11-04 历史设计基线；保留原决策、原型与在线交付记录，增加后续外部插件专项入口并复核本地引用 | 仅文档静态复核；未重读 Lark 正文或附件，未检查外部仓库、模型、原生 UI 或部署；不新增功能验收结论 |

## 验证

| 类型 | 结果 | 证据 | 边界 |
| --- | --- | --- | --- |
| 源码核对 | 完成 | 设计各节链接到现有 Octo 源码和固定提交的 DSH 源码 | 本地源码，不代表已部署行为 |
| 文档检查 | 完成 | v3 本地引用、DSH 固定提交路径、Markdown 换行与本次差异检查通过；HEAD 与原基线一致 | 官方资料来自此前讨论的查阅；本次无新增模型调用或平台写入 |
| Lark 文档与附件 | 完成 | v4 草稿检查 passed；在线正文和附件回读；194008-byte HTML 下载哈希与上传文件一致 | 只证明文档和文件交付成功，交互为模拟 |
| v7 原型交互与布局 | 完成 | 27 项关键交互检查通过；320px 三个界面与七类设置无横向溢出，Tab 目标有效；明暗主题截图检查 | 仅本地交互模拟，无真实模型、工具或业务数据 |
| v7 在线交付 | 完成 | Lark 正文逐次回读；新版 HTML 附件下载哈希与导出一致，旧附件保留 | 不代表服务器功能已部署 |
| 2026-12-03 文档收录检查 | 完成 | 三份文档本地链接、标题与空白检查；核对后续数据查询、保存协议及画像任务的实现归属和证据边界 | 原浏览器与在线交付结果只保留为历史证据，本次未重跑；外部链接未重新访问 |
| 应用单测 / 构建 / 集成 / 部署 | 未执行 | 本任务仅设计，应用代码未修改 | 不声称原生 UI、权限、Lark WebView 和恢复流程已接通 |

## 关联

- [现有 Lark Ticket App 接入](../../../fe/docs/lark-ticket-app.md)
- [Hermes Agent AI 页签](2026-10-21-lark-hermes-answer-tab.md)
- [会话生命周期](../acp/2026-09-06-fe-ai-session-lifecycle-discussion.md)
- [Ticket KCS 更新与使用设计](../../tenways-octo/ticket-kcs-update-and-use-design.md)
- [DSH 数据查询 IT 授权后续任务](../platform-auth/2026-11-25-data-query-it-permission.md)
- [Ticket 六属性合并保存协议](../../tenways-octo/lark-ticket-batched-save.md)
- [TEN-183 当前提问人画像接入任务](2026-12-02-requester-profile-script-validation.md)
