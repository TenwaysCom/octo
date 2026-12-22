---
title: "审批同步与跨单据只读查询"
module: platform-data
status: in_progress
requirement_version: 6
created_on: 2026-12-17
updated_on: 2026-12-22
closed_on: null
owner: server
related:
  - "https://github.com/TenwaysCom/octo/issues/207"
---

# 审批同步与跨单据只读查询

## 当前交接

- r6 取代 r5 的独立关系表计划。配套 [DSH #66](https://github.com/TenwaysCom/octo-dsh-plugins/issues/66) r7，在查询时按审批与 Ticket 的同群同话题匹配，不使用台账审批号。允许多次审批指向同一票，多票候选隔离。只有历史单使用早期描述和 Meegle 回链补查。基于 `5fc73b4b`，不增加迁移或同步任务。

## r4 历史交接

- r4 基于 #210 合并版本 `76351751`，配合 [工作台 #66](https://github.com/TenwaysCom/octo-dsh-plugins/issues/66) 核对未显示关联的审批。只增加一个获准的详情字段，保留原有授权、同步和关联规则。两端本地隔离联调通过，准备只发布测试 Web。真实账号联验待完成。

## r3 历史交接

- [Octo #207](https://github.com/TenwaysCom/octo/issues/207) r3，平台 Worker 接收审批事件，AC1、AC6 本地回归通过。待真实事件验证和 AC7 联调。[接口 v1、配置和补全步骤](../../tenways-octo/lark-approval-api.md)。
- 分支 `feat/207-lark-approval-integration`。目标 `main` 基线为 `c2cc7a82ecda2dcd2de2f1a1c5081f8dff84650f`，已验证代码提交为 `17cf2741248d7af9ced74e2ed54edddb8d49a414`。后续验证记录仅更改本文。
- 本轮提交草稿 PR 供评审。构建、本地自动化测试、代码复查和隔离库验证通过。真实事件订阅、工作台联调、业务验收、人工 PR 审查、合并和部署未执行。正式接入需确认授权、历史分界及来源覆盖。

## 目标

从审批、Ticket 或工作项互查已授权的来源资料和路径。直接使用当前快照，来源变更后下一次读取重新匹配，保留原有权限、AI 和会话边界。

## 验收标准

- [x] AC1 保留手工分页、续传、单张刷新和最近三小时批查。Worker 通过 WebSocket 接收审批实例和任务变化，持久化、去重、合并同单事件，失败后重试，重启恢复。无定时审批轮询。单独新增留言仍手工刷新。
- [x] AC2 两种表单、多人节点、动作意见与留言可区分，每次审批独立。有表单权限的详情返回支持群链接，区分未填写和不可见。
- [x] AC3 三类附件按归属和授权下载，可重新取源。
- [x] AC4 三向查询保留完整身份、多条路径和证据，不串分支。
- [x] AC5 同群同话题匹配，忽略位置与审批号。查询与预览结果一致，多票只作候选。
- [x] AC6 支持群链接不进入摘要、关联查询或 AI 白名单。权限先于统计，事件限定应用、租户和审批定义，来源失败保留其余结果并提示。
- [ ] AC7 四种脱敏结果与工作台联合验证，查询无业务写回。

## 背景与范围

外部数据仅允许读取，正式接入时间、授权范围与时效由环境确定。本轮本地开发与隔离验证。沿用现有授权，不启动测试同步 Worker，不订阅事件，不做迁移、合并或部署。

## 方案与决策

r6 查询仅读三类现有快照。首次导入和增量同步仍由已有来源任务负责。旧关系快照保留供回退，新查询不读写，不更新 Base 或来源字段。详见[关联规则](../../tenways-octo/lark-approval-api.md#关联与验收样例)。

### 旧版设计

r4 取代 r3 对支持群链接一律隐藏的约定。复用已保存的 `supportLink`，按 `form` 授权在详情顶层返回。取值参与可见详情版本计算，仅供人工核对。无需迁移或重采。

复用 Worker、租约、检查点、Kysely 与 Web session。`lark_approval_events` 持久化事件和重试进度，监听心跳独立于手工批量水位。`lark_approval_syncs` 按租户、定义、实例保存快照，去除附件临时地址。`lark_approval_history` 按租户、定义、Base 和表保存分界与补充证据。查询时结合当前台账，先鉴权再构造可见路径与计数。默认关闭事件监听，默认无读取授权。敏感样本和内部统计不进入仓库。

## 进展记录

| 日期 | 需求版本 | 状态 | 结果与证据 | 边界 |
| --- | --- | --- | --- | --- |
| 2026-12-17 | r1 | in_progress | 核对接口 v1、规则、只读基线与范围 | 本地开发 |
| 2026-12-17 | r1 | in_progress | 实现采集、历史补全与查询。交叉审查后修复丢租约时写入、权限投影、歧义与数据缺口处理，并补回归 | 代码审查限本地 |
| 2026-12-17 | r1 | in_progress | 真实只读核对发现 [批查缺行](../../../.learnings/ERRORS.md#err-20261217-001-meegle-batch-get-missing-results)。改为分类型串行，按遗漏 ID 重试。失效正向链接单独提示 | 已知 ID 补查不替代全量来源同步 |
| 2026-12-17 | r1 | in_progress | 逐单复核、重复补全、接口回读通过，提供四种工作台脱敏样例 | 待 AC7 联调 |
| 2026-12-18 | r2 | in_progress | 按确认的范围取消周期性留言刷新。批查实例和待办摘要，对比本地快照，按业务事件时间筛选窗口，保留指定单据手工重读 | 仅源端只读和本地验证，不开通事件订阅 |
| 2026-12-18 | r2 | in_progress | 纠正[只看任务开始时间](../../../.learnings/ERRORS.md#err-20261218-001-approval-task-start-time-is-not-change-time)的漏项。复查后补全跨日断点、轮询间短时节点、摘要与详情不一致及缺页保留有效结果的测试 | 工作台联调仍待执行 |
| 2026-12-18 | r3 | in_progress | 复用平台 Worker、应用 SDK 和同步租约。新增事件表，只存最小元数据。定时扫描改为事件驱动，手工校准仍可用 | 只做本地开发和测试，不修改 Lark 配置、不连接真实事件源、不部署 |
| 2026-12-18 | r3 | in_progress | 覆盖事件早于详情可见、进程退出中断写入、断线后积压及总开关关闭场景。回环模拟 SDK、专项和全套回归通过 | 真实订阅和工作台联调待执行 |
| 2026-12-18 | r3 | in_progress | 提交前按接收端、历史补全和访问控制分别复审，修复后在新基线上复测 | 草稿 PR，未合并、未部署 |
| 2026-12-21 | r4 | in_progress | `npm --prefix server run build`、`git diff --check` 及审批 HTTP、关联、客户端专项 45 项通过。链接有值、空值、撤权、可见版本、列表与关联摘要隔离和 AI 排除见 [HTTP 测试](../../../server/src/modules/platform-data/approval.controller.test.ts)。 | 仅详情响应扩展，未运行真实同步、历史写入或部署 |
| 2026-12-21 | r4 | in_progress | DSH 的 `tests/approval-octo.integration.mjs` 通过本地 HTTP 路由验证完整、独立、候选及部分失败。Chrome 连接本地编译 Server 审批路由与工作台，已验证独立审批、已关联、空链接、普通文本与无表单权限。 | pg-mem、合成身份及单据。证据在 DSH 工作树 `.local/dev-evidence/issue-66/support-link/`。AC7 真实环境联验仍待执行。 |
| 2026-12-21 | r4 | in_progress | Server 构建及审批控制器、关联、客户端 45 项通过。工作台 v0.3.9 隔离契约联调通过。 | 只读接口增量，测试 Web 待部署，不触发同步或订阅。 |
| 2026-12-22 | r5 | in_progress | 试验独立关系表、历史补全与增量维护。 | 未发布，已由 r6 替代。 |
| 2026-12-22 | r6 | in_progress | [匹配验证](../../../server/src/application/services/approval-links.test.ts)、[HTTP 路由](../../../server/src/modules/platform-data/approval.controller.test.ts) 覆盖话题、同票重提、多票冲突、改链、清空、权限收窄、部分失败和历史边界。Server 构建通过，1,930 项通过，17 项跳过。DSH 四场景隔离联调通过。 | 匿名 PostgreSQL 样本与只读线上快照预览结果一致。快照有缺项和过期标记，待登录联验。证据仅在 DSH 原 #66 工作树 `.local/dev-evidence/issue-66/relations/plan-b/`。未部署。 |

## r3 提交前复审

| 检查 | 结论 |
| --- | --- |
| 接收与重试 | SDK 内置握手限时可能引发未捕获异常。改为在 HTTPS 请求层限时，关闭时清理重连计时。延迟事件遇到滞后详情会保留较新终态并重试。 |
| 历史关系 | 上游缺失既有反链字段时阻止覆盖，显式空值可清除。保存历史审批集合摘要并兼容旧格式，补录历史单据会提示重新补全。 |
| 查询权限 | 限定 `startAt` 对应的可见范围，覆盖详情、附件、关联和计数。隐藏留言的读者不会通过 `updatedAt` 或 `revision` 获知独立留言变化。 |
| 验证 | Codex 分项复核加主代理复查。变基仅处理任务索引冲突，保留双方记录。`pnpm --dir server build` 和 `git diff --check` 通过。`pnpm --dir server test --maxWorkers=3 --minWorkers=1` 通过 229 个文件、1,927 项，含审批和 Worker 专项 95 项。既有 Hermes、画像、评估样本条件测试跳过 17 项。 |
| 本机 WSS | 使用官方 SDK、模拟凭据、回环 TLS 服务和 pg-mem。主动挂起首次升级请求，15 秒超时后 Worker 继续收件。入库失败重投、断线重连、详情重试均成功。三次握手，两条有效事件合为一张快照。未访问外部业务服务，未修改 Lark 配置。 |

## 验证 r3 初版

原基线为 `d0346addb59c761619b7702a4f37b7881c02e057`，初版 Server 文件指纹为 `15865230b462a8ba9e38939e11e66cc8079489c65b954c1c74fd6c7ac244a12f`。

| 类型 | 结果与证据 | 边界 |
| --- | --- | --- |
| 静态 | `pnpm --dir server build`、`git diff --check`、新增文件空白和内部标识检查通过 | 原有本地配置未改，无新依赖 |
| 单元与模拟集成 | `pnpm --dir server test approval src/scripts/platform-sync-worker.test.ts` 10 个文件 87 项通过。独立临时目录、关闭 dotenv 和 SSH 隧道，`pnpm --dir server test --maxWorkers=3 --minWorkers=1` 227 个文件 1,887 项通过、17 项条件跳过 | 使用 pg-mem，原生 PostgreSQL 受本机共享内存段上限影响。跳过既有 Hermes、画像和评估样本条件用例 |
| AC1 | [接收端](../../../server/src/adapters/lark/approval-events.test.ts)、[生命周期](../../../server/src/application/services/approval-event-worker.test.ts)、[事件表](../../../server/src/adapters/postgres/lark-approval-event-store.test.ts)、[同步服务](../../../server/src/application/services/lark-approval-sync.integration.test.ts) 验证模拟空闲三小时零同步、入库后确认、重复与乱序、同单合并、处理中收到新事件、重启恢复、失败退避和手工校准 | 本地每分钟维护心跳并检查事件索引。未收到的事件需手工校准 |
| AC1、AC6 | 编译后 Worker 的审批模块通过官方 SDK 连接本机回环模拟服务。故障注入首次入库返回 500，重投、同单、跨来源及重复消息共五次返回 200。两次握手，两条有效事件合为一单，详情首次失败后重试成功，无额外请求 | 合成二进制帧及模拟鉴权、详情。未打开真实连接、配置订阅或验证真实投递 |
| AC6 | [查询状态](../../../server/src/modules/platform-data/approval.controller.test.ts)与[批查窗口](../../../server/src/application/services/approval-flow-changes.test.ts)覆盖积压、失联、重新校准和无权读取。手工批量截止时间与事件心跳隔离 | API v1 路径和结构不变。AC7 待两端联调 |
| 开发审查 | 独立复查后修复旧详情误确认、入库中断误报完整、关停时重连、开关不一致及[缓存定时器泄漏](../../../.learnings/ERRORS.md#err-20261218-002-lark-sdk-websocket-cache-timer) | 当前按每应用单接收端设计，SDK 升级时复核清理逻辑。未提交、发布或修改外部配置 |

## 验证 r2

| 类型 | 结果与证据 | 边界 |
| --- | --- | --- |
| 静态 | `pnpm --dir server build`、`git diff --check`、新增文件空白检查和内部标识复查通过 | 验证分支基于上列 HEAD。远端 main 已前进两个提交，重叠文件补丁检查通过，未合并 |
| 单测与集成 | `pnpm --dir server test approval` 6 个文件 57 项通过。使用独立 TMPDIR、禁用 dotenv 与 SSH 隧道，`pnpm --dir server test --maxWorkers=3 --minWorkers=1` 224 个文件、1,859 项通过，17 项条件跳过 | 本机回环端口初次受限，放行后通过。跳过 Hermes、画像与评估样本既有条件用例 |
| AC1、AC6 | [同步](../../../server/src/application/services/lark-approval-sync.integration.test.ts)、[时间窗口](../../../server/src/application/services/approval-flow-changes.test.ts)、[查询权限](../../../server/src/modules/platform-data/approval.controller.test.ts) 回归通过。真实只读来源配合隔离快照回放新增、节点和状态变化。无变化时零详情请求，单张刷新不推进整批水位，三个窗口与逐单检查一致 | 本轮原生 PostgreSQL 初始化遇到本机共享内存段数量上限，改用项目 pg-mem。编译后两条 CLI 另以合成数据及模拟连接验证，未修改已有数据库 |
| 开发审查 | 本地独立复查发现并修复全量中断后遗漏旧页、异步来源不一致、短时节点漏检及批查失败阻塞已知变化。排除仅留言事件，工作台四条接口保持 v1 | 轮询依赖来源可查记录，未验证未留痕的瞬时事件。未执行环境发布或外部审查 |

## 验证 r1

| 类型 | 结果与证据 | 边界 |
| --- | --- | --- |
| 静态 | `pnpm --dir server build`、`git diff --check` 退出 0 | 仅 Server 与相关文档 |
| 单测与模拟集成 | `TMPDIR=/private/tmp pnpm --dir server test --maxWorkers=3 --minWorkers=1` 同等设置下使用独立临时目录，退出 0，223 个文件、1,846 项通过，17 项条件跳过。审批相关五个新测试文件均通过 | 跳过既有 Hermes、画像及评估样本用例。首次受 macOS 临时路径别名影响。另一次并发运行时既有 Kimi 终端断言收到空输出，单跑 7 项及降并发全套通过，未修改既有断言 |
| AC1–2 | [Worker 与持久化](../../../server/src/application/services/lark-approval-sync.integration.test.ts) 覆盖边界、续传、重试、失租约、后续评论。隔离 PostgreSQL 运行建表、全量、重复和增量，同固定审批范围分页、分窗、独立查询及 HTTP 分页集合一致。两类表单、节点、动作和评论核对通过 | 状态切换和新增留言由模拟来源驱动 |
| AC3 | [附件测试](../../../server/src/adapters/lark/approval-client.test.ts) 覆盖签名过期、归属、限制与重试。真实全量下载首轮一处不可用，原因未确认，复测全部读取并按 SHA-256 核对。三类样本通过编译后的 HTTP 接口再验哈希 | 未强制使真实签名过期，未验证工作台内联预览 |
| AC4–5 | [关联测试](../../../server/src/application/services/approval-links.test.ts) 覆盖共用、拆分、跨来源、歧义、历史分界、日常补填与改号。只读事务预览，隔离库重复 apply 后与预览逐单一致。固定审批对应的 Ticket 与历史报告逐条一致。新增工作项按创建时间和双向证据复核，排除后与原口径相符 | 使用重新读取的来源，未复原当时整库 |
| AC6–7 | [HTTP 契约场景](../../../server/src/modules/platform-data/approval.controller.test.ts) 覆盖完整、独立、待核对及部分失败。真实中间件、合成 Web 会话和临时 PostgreSQL 验证双向查询、跨单拒绝、撤权及注销 | 工作台联合验收、真实用户登录和原单跳转未执行 |
| 代码复查 | Codex 子代理交叉检查同步、关联、权限和异常路径，主代理复查修复与最终差异。本地范围未发现剩余阻塞项 | 无外部 reviewer，无 PR 或发布结论 |
