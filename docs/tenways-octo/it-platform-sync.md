---
status: draft
owner: TBD
last_reviewed: 2026-09-01
scope: Octo 平台快照同步、Lark 话题登记与增量调度
update_required_when:
  - 同步范围、触发方式或外部平台适配变更
  - 快照表、字段归属、清洗规则或增量游标变更
  - 同步 API、CLI、认证边界或可观测性变更
---

# IT Platform Sync

## 1. 目的与边界

审批复用平台 Worker 接收 WebSocket 实例和任务事件。审批不加入定时调度，首次导入和断线校准由手工命令触发。应用身份、失败重试、按需附件、话题动态匹配与只读接口见[审批同步与关联](lark-approval-api.md)。

Octo 从 Lark Base、Meegle 与 GitHub 读取指定范围的对象，持久化为 PostgreSQL 快照，供平台数据页、跨平台关联和分析使用。

本设计的边界：

- 同步默认只读外部平台、只写 Octo PostgreSQL；它不是 Lark、Meegle 或 GitHub 的回写通道。
- 外部平台仍是标题、状态、负责人、PR 内容等业务事实的权威来源。
- 创建 Meegle 工作项、更新 Lark Base、创建 GitHub 分支等业务动作属于独立 workflow，不是本同步任务的副作用。
- 不建立通用双向同步或自动状态推进；若未来需要写回，必须另立双向同步设计与冲突策略。

## 2. 当前实现（截至 2026-09-01）

### 2.1 对象、主键与写入方式

| 平台 | 对象 | 快照表 | 外部主键 | 当前写入 |
| --- | --- | --- | --- | --- |
| Lark | Base record / ticket | `lark_base_ticket_syncs` | `base_id + table_id + record_id` | UPSERT |
| Meegle | work item | `meegle_workitem_syncs` | `project_key + work_item_type_key + work_item_id` | UPSERT |
| Meegle | current role member relation | `meegle_workitem_role_members` | work item 复合键 + `role_key + member_key` | 清洗时原子替换 |
| GitHub | pull request | `github_pr_syncs` | `owner + repo + pull_number` | UPSERT |

每行保存用于展示的字段、原始 JSON 快照、`source_updated_at`、`synced_at`、`last_seen_at` 与 `stale`。Meegle 的 `source_updated_at` 新写入值保留平台秒级格式 `YYYY-MM-DD HH:mm:ss`，历史 ISO 值继续兼容查询和 checkpoint 比较。重复同步会更新本轮实际拉到的对象并清除其 `stale` 标记；它不会清空表、物理删除本轮未出现的记录，也不会保护写入同一快照列的本地人工修改。

### 2.2 当前触发入口

| 入口 | 用途 | 外部平台写入 | Octo 数据库写入 |
| --- | --- | --- | --- |
| `POST /api/sync/*` | 单条或批量同步 | 否 | 是 |
| `pnpm --dir server platform:sync` | 按本地配置批量同步 | 否 | 是 |
| `pnpm --dir server platform:sync:worker` | 独立 Worker 按持久化 schedule 增量同步 | 否 | 是 |
| `pnpm --dir server platform:clean-meegle --apply` | 清洗历史 Meegle 快照 | 否 | 是 |

HTTP 路由如下。所有请求都可携带 `actionRunId`；Base ticket 可指定 `titleFieldName` 与 `statusFieldName`，未指定时才使用候选字段回退。

| 路由 | 作用 |
| --- | --- |
| `POST /api/sync/meegle/workitem` | 同步一条 Meegle work item |
| `POST /api/sync/meegle/workitems` | 批量同步指定 project/type 的 Meegle work item |
| `POST /api/sync/meegle/workitems/selected` | 同步多选 Meegle work item |
| `POST /api/sync/github/pull-request` | 同步一条 GitHub PR |
| `POST /api/sync/github/pull-requests` | 批量同步指定仓库的 GitHub PR |
| `POST /api/sync/github/pull-requests/selected` | 同步多选 GitHub PR |
| `POST /api/sync/lark-base/ticket` | 同步一条 Lark Base record |
| `POST /api/sync/lark-base/tickets` | 批量同步指定 Lark Base table |
| `POST /api/sync/lark-base/tickets/selected` | 同步多选 Lark Base record |

Web Integrations 还提供受 Web 会话保护的同步状态页：展示 Lark Ticket、Meegle User Story、Meegle Tech Task、Meegle Production Bug，以及 GitHub Odoo EU、GitHub Odoo UK、GitHub Odoo US。每个 GitHub 卡片对应一个明确仓库，最近同步时间只从该仓库快照计算，单项同步也只读取该仓库。Web 的单项同步固定为“同步后清洗”：只清洗本次成功写入的快照。服务端从 `platform-sync.local.json` 解析实际 target，并从 HttpOnly Web session 获取 `masterUserId`；浏览器不会接收或传递用户 ID、平台 token、Base/Table ID 或仓库标识；未配置来源在页面明确显示为“未配置”。Web 的 Lark Ticket、Meegle 工作项和 GitHub PR 列表每页最多读取 1000 条快照。

同步来源接口同时投影持久化 schedule、有效 scope lease 与 run audit。页面首次加载、点击“刷新状态”及单项同步完成后读取状态；若后台任务持有有效 lease，卡片显示“同步中”并禁用“立即同步”。两次读取间即使发起重复请求，服务端仍以相同 scope lease 拒绝并返回 `409 SYNC_ALREADY_RUNNING`。查询状态时有效 lease 对应的运行优先于更晚的 skipped 审计。

`GET /api/web/platform-sync-sources` 还返回只读 `backgroundTasks`，页面展示“自动创建 Ticket”和“自动添加 Done 表情”。自动创建读取 `scheduler.tasks.larkThreadTickets` 的配置，启用状态同时受 scheduler 总开关约束；卡片显示扫描间隔、每个来源的处理上限、来源群数量和最近运行结果/时间/安全错误码。运行审计使用独立 `thread-tickets:<chat>/<base>/<table>` scope，不复用 Base 快照同步状态；只有有效租约对应的运行才标为执行中，遗留 running 审计但没有有效租约时显示状态未知。配置启用与进程健康分开解释，未提供进程心跳保证。状态查询失败时仅该卡片降级，既有数据源仍可查看。Web 配置路径支持与 Worker 一致的 `PLATFORM_SYNC_CONFIG_PATH`，未指定时使用默认文件。

Done 表情任务现已实现，接口返回 `implemented=true`，卡片从实际配置展示启用状态、扫描间隔、重叠窗口、目标状态、目标表数量及 `done-reactions:<base>/<table>` 的运行记录。两项任务独立降级，均不提供写入触发按钮；页面刷新不会创建工单、添加表情或修改扫描水位。实现与验证见[状态展示任务](../tasks/platform-sync/2026-11-04-ticket-worker-status.md)和[Done 任务](../tasks/platform-sync/2026-11-04-lark-finished-ticket-reaction.md)。

### 工单无变化时跳过实际写入

Base 到 Octo 仍读取增量重叠窗口，但共用 UPSERT 在 PostgreSQL 冲突更新中原子比较源更新时间、字段 JSON、标题、状态、创建时间及 stale 标记。完全相同的快照不执行 UPDATE，也不刷新 `synced_at` / `last_seen_at`；JSON 键顺序不同不构成变化。共享链接只有变化时才更新，保留 Octo 的 Ticket AI / Shadow AI。清洗前仅筛选派生字段与预期不同的记录，既跳过一致数据的清洗写入，也允许修复此前源已写入但清洗失败的记录。

同步响应中的 `synced` 仍表示本轮消费的源记录数量，不等于数据库实际 UPDATE 行数；水位仍按已读取的源更新时间计算。本优化不消除远端重叠读取或数据库冲突检查。验证见[无变化同步任务](../tasks/platform-sync/2026-11-04-lark-unchanged-sync.md)。

### 自动添加 Done 表情

独立 platform worker 使用 `scheduler.tasks.larkTicketDoneReaction`，默认关闭，且受 `scheduler.enabled` 总开关约束：

```json
{
  "enabled": false,
  "intervalMinutes": 10,
  "overlapMinutes": 5,
  "targetStatus": "Finish"
}
```

任务处理 `larkBase` 中配置的全部 Base/Table，按其 `statusFieldName`（未指定时解析候选字段）及 `sourceUpdatedAtFieldName` 查询；不按群过滤，也不依赖自动登记是否创建过该工单。应用凭据仅取服务端的 `LARK_APP_ID` / `LARK_APP_SECRET`，读取及表情写入使用同一 Application Bot，不回退个人授权。配置在 Worker 启动时加载，修改后需重启 Worker。

首次执行仅保存启用时间；后续区间为 `[max(enabledAt, 上次成功扫描截止时间 - overlapMinutes), 本轮开始时间)`。按 Base 最后修改时间发现当前状态匹配 `targetStatus` 的记录，全部分页入队成功后才推进水位。正常每 10 分钟执行时覆盖约 15 分钟；停机后沿用旧水位。旧工单在启用后刚完成可进入候选，历史已完成但之后编辑其他字段也可进入候选；不保证捕获两轮之间短暂经过的状态。

远端使用状态条件及 `TODATE(start)` 下界宽筛，不添加 `TODATE(end)` 上界：真实 API 的日期精度会使同日上下界返回空。分页读完候选后，以系统 `record.updated_time` 的毫秒时间在服务端精确执行 `[start,end)`，排除窗口前及截止时刻以后的记录。修复漏选不回退自动水位；已越过水位的指定工单使用单条入口恢复。

添加前重读记录，确认状态和消息链接仍匹配，再解析根 `om_` 消息。新链接优先 `messageid`；兼容 Open ID 及旧数字话题链接，但必须验证实际根消息和话题归属。缺少链接、根消息无法证明、消息撤回或 Bot 无权访问时保留单条错误，不阻断其他工单。

`lark_ticket_done_scans` 保存启用边界与水位，`lark_ticket_done_reactions` 按应用/记录/源版本/链接持久化不可变待办及稳定 actionRunId。添加前分页检查当前应用自己的 `DONE`，不把其他用户的同款表情算成 Bot 已完成。目标表租约防止扫描重叠；应用/根消息租约串行化表情操作，跨记录、跨版本仍受未确认写入约束。

派发前写入 `adding`，成功读回 Bot 表情后写入 `done`。超时、崩溃或读回失败进入结果未知，只读核实，不自动重发；新版本待办也不能绕过同一根消息上已有的结果未知操作。明确拒绝可退避重试，单条最多五次自动失败尝试；权限或链接错误保留 blocked 状态。重新打开工单不会自动撤回表情，既有 `JIAYI` 保留。

提供同一服务的手动验证入口：时间区间只读预览，不入队、不推进水位；指定单条 record 加 `--apply` 才写表情，单条执行也不改变自动水位。范围预览不接受 `--apply`。以下为命令示例，实际验证证据见 [Done 任务](../tasks/platform-sync/2026-11-04-lark-finished-ticket-reaction.md)：

```bash
pnpm --dir server platform:lark-ticket-done --base-id BASE --table-id TABLE --start-time 2026-11-04T19:00:00+08:00 --end-time 2026-11-04T19:10:00+08:00
pnpm --dir server platform:lark-ticket-done --base-id BASE --table-id TABLE --record-id RECORD
pnpm --dir server platform:lark-ticket-done --base-id BASE --table-id TABLE --record-id RECORD --apply
```

部署时需通过现有 schema 初始化流程创建两张表与索引（先 build，再按实际环境执行既有迁移），随后按需配置并重启 Worker。本次未迁移真实数据库、未启用自动任务、未重启服务、未执行真实平台 E2E；首次真实单条由用户提供工单后验证，真实批量测试由用户执行。

Web Lark Ticket 列表默认按状态分组并按状态升序排列，提供“进行中”“未分类”“未同步”快速过滤；“进行中”包含状态不是 `Finish`、`Cancelled`、`Rejected` 的 Ticket。列表也支持切换为按 Issue 类型、需求人、负责人、紧急度分组或不分组，并可配置排序字段、排序方向和显示字段。

Lark Ticket 列表默认显示 Business line、创建时间，关闭时间和解决方案可从显示字段配置开启。Business line 在列表和详情均使用标签 widget；详情 Properties 显示时间，正文单独展示解决方案。Server 从已有同步快照生成 `businessLine`、`createdAt`、`closedAt`、`solution` 只读投影；源端日期的毫秒时间戳归一为 UTC ISO，创建时间缺失时回退已有 `created_time`，关闭时间不从状态推断。FE 不接收原始源字段；空字段显示未设置或暂无内容。

Web Meegle 工作项列表默认按状态分组，也支持切换为按类型、Sprint、Version、System、负责人分组或不分组，并可配置排序字段、排序方向和显示字段；紧凑工作项行在已有值时始终保留 System，不因窄屏隐藏。普通列表和 Sprint 详情都默认显示“当前工作时长”：从 `current_node_start_time` 计算到当前时间，每分钟刷新；只有旧快照仍提供精确 datetime 完成时间时才可截止到 `item_finish_time`，新规则下日粒度完成时间不展示伪精确时长。不回退到表示进入 Cycle/Sprint 时间的 `add_to_cycle_time`，已移出 Sprint 的历史成员不使用当前工作项快照计算该值。Sprint 详情的工作项表同样默认显示 System，并支持按 System 筛选、排序、主分组和次分组。Meegle“负责人”严格取系统字段 `current_status_operator`（Current owner）；多人按源端顺序去重并以逗号展示，空值不回退到当前节点 owner、Task Owner、Product Owner 或其他角色。普通列表及 Sprint 详情的过滤和视图配置只保存在当前 Web 会话的 `App` 页面状态中；Sprint 详情按 route 中的 Sprint ref 隔离，离开后返回会恢复，刷新浏览器后重置，不修改同步快照或外部平台数据。

本地 CLI 配置文件为 `server/config/platform-sync.local.json`，只提交 `.example`，不得保存 token。Lark 通过服务端保存的用户凭据读取；本地 Meegle 同步使用本机 `meegle` CLI profile；本地 GitHub 同步使用 `gh` CLI。HTTP GitHub 同步使用服务端 `GITHUB_TOKEN`。

Lark Ticket 详情 Properties 的状态、紧急度、需求人、负责人、类型和 Business Line 支持点击编辑；仅 `platformSync` 权限用户显示编辑入口。字段写入复用独立的 Web Ticket action workflow：写回 Lark Base 后单条同步并清洗，再更新详情与前后导航快照；同步失败显示部分成功。创建/关闭时间及 Shadow AI 仍只读。

#### 联系人及多部门同步

联系人通讯录另由 `pnpm --dir server lark:contacts:sync` 手动同步，支持应用身份及 `--source lark-cli-user`。`lark_contacts.departments_json` 保存 `{ openDepartmentId, name }[]`，按 open ID 聚合一人多个部门，按部门 ID 去重排序。完整根目录同步刷新本次出现联系人的归属；限定部门同步保留范围外已有归属；本次未出现的联系人不删除或推断离职。普通身份更新及头像提取保留部门。脚本只补联系人部门列，读取完成后在事务内写入；不接入平台同步 Worker 或 Web 页面。命令、空值和权限边界见 [Server 使用说明](../../server/README.md#同步联系人及多个部门)，实际验证见[部门同步任务](../tasks/platform-sync/2026-12-04-lark-contact-departments.md)。

#### 从 Ticket 快照增量提取联系人头像

离线脚本从指定 Base/Table、半开时间区间内的 `lark_base_ticket_syncs.fields_json` 提取人员头像 URL，按 `ou_` open ID 去重并写入已有 `lark_contacts.avatar_url`。默认按 Ticket 创建时间筛选，也可选源更新时间或同步时间。来源 Ticket 的 `synced_at` 记入 `avatar_source_synced_at`；只接受较新的观察，已有同时间或更新头像保持原值。新联系人建立 open ID 与头像，已有联系人邮箱、姓名、Meegle 关联保留，普通通讯录同步不清空头像。默认只读预览，`--apply` 仅幂等补充两列并事务写入；不修改 Ticket、认证资料或外部平台，不下载图片、不新增调度。命令和字段语义见 [Server 使用说明](../../server/README.md#从-ticket-区间提取联系人头像)，执行证据见 [任务记录](../tasks/platform-sync/2026-11-06-lark-ticket-avatar-extraction.md)。

Ticket 列表与字段更新响应新增 `requesterPeople`、`responsiblePeople` 数组，每项只含 `name`、可选 `userId`（Lark open ID）及 `avatarUrl`；原姓名字符串与筛选契约保留。Server 从源快照识别当前人员，每批请求只查一次 `lark_contacts`，不按姓名关联，不返回源字段、邮箱或联系人其他资料。头像查询失败/缓存缺失时仍返回人员身份，由 FE 展示首字；图片错误也降级首字。列表、详情和 Lark App 当前人员徽章共用展示，编辑队列同时维护姓名、ID 与头像，防止旧响应或失败串人。既有 `field-options` 接口的人员选项同样一次批量查询缓存并提供可选 `avatarUrl`；列表和属性编辑的人员选择菜单复用图片/首字降级，保留 16px、搜索、当前状态与选择行为。筛选圆点、看板聚合头像及登录用户头像维持既有行为。实现及验证见 [展示任务](../tasks/platform-data/2026-11-06-lark-ticket-contact-avatars.md)。

### 2.3 Lark Ticket AI Sessions

Lark Ticket 详情页可基于当前同步快照的标题、描述与资源创建 Kimi ACP AI Session。会话归属保存在 `acp_kimi_session_owners`：每条 Ticket Session 同时绑定 Lark `base_id + table_id + record_id` 与服务端解析出的 Lark 用户身份。它不向 Lark 回写消息或评论。

#### Thread 消息按需同步

Lark Ticket full/incremental 同步只维护 Ticket 字段和 `lark_message_link`，不会逐条请求 IM thread。AI 新建 Session 或受控内部调用真正需要上下文时，Server 才执行 `ensure`，并把结果保存到独立的 `lark_ticket_thread_syncs`；FE 不默认读取、轮询或展示 thread 消息。

该表按 `base_id + table_id + record_id` 保存一个 `schemaVersion=1` 的消息 JSON 文档，并单独记录 `thread_id`、`snapshot_version`、创建时间 watermark、完整性、最近检查/成功/完整对账时间、dirty 与冻结状态。增量读取使用创建时间 watermark 减 60 秒重叠窗口，按创建时间升序遍历全部分页，再按 `message_id` 合并并覆盖完整 JSON；旧消息编辑或撤回由默认 24 小时一次的完整对账修正。线程 JSON 只保留图片资源键，原图由下述可选后台任务另存。已有完整快照在 Lark 临时失败时可作为 stale cache 使用，首次读取失败则明确终止分析，不能用空上下文冒充成功。

同表的 `prepared_messages_json` 是供 FE 与 AI 使用的派生数据。Server 按消息类型将正文打平成单个字符串，保留段落、mention 名称、链接与附件占位，替代节点 JSON；发送者显示线程内“用户 N”，真实 senderId 仍保留在原始消息中。清洗版本与源 snapshotVersion 分开：旧清洗版本读取时由原文重建，不自动写库，离线回填只更新 prepared 列。未知内容显式占位；本文不承诺全文姓名匿名化。需求与验证见 [富文本清洗任务](../tasks/ai-ticket/2026-09-14-prepared-message-rich-text-cleaning.md)。

`ensure` 的默认决策如下：

| 条件 | 数据来源 |
| --- | --- |
| 没有 thread link | 不请求 Lark，返回空上下文 |
| 活跃 Ticket 无完整成功快照、thread 已变化 | Lark 全量分页 |
| 活跃 Ticket 快照在 10 分钟 TTL 内且非 dirty | PostgreSQL 快照 |
| 活跃 Ticket 超过 TTL 或 dirty | Lark 增量分页 |
| 距上次完整对账超过 24 小时 | Lark 全量分页 |
| `Finish` / `Cancelled` / `Rejected` 已有完整成功快照 | PostgreSQL 快照并冻结，不再请求 Lark |
| 上述终态还没有完整成功快照 | Lark 全量一次，成功后冻结 |
| 已冻结 Ticket 重新进入活跃状态 | 恢复增量/完整对账策略 |

同一 Server 进程内，对同一用户和 Ticket 的并发 ensure 会合并为一个 Lark 请求。ACP 新 Session 的首轮 prompt 包含本次快照，并把 `thread_id`、`thread_snapshot_version` 和同步时间写入 `acp_kimi_session_owners`；同一 Session 的后续 turn 依赖会话内已注入上下文，不再次 ensure，保证一次分析使用固定上下文。

`POST /api/internal/acp/ticket-context/messages` 为 ACP Agent / 受控 Skill 提供同一 ensure 能力。请求使用 `ticket-thread-context-v1` DTO，不能提交 `masterUserId`；Server 通过独立 `octo-acp-ticket-context` SSHSIG namespace、`x-octo-acp-context-*` headers、直接 TCP 来源 CIDR 和 `user_ssh_public_keys` 解析用户。允许网段由 `OCTO_ACP_TICKET_CONTEXT_ALLOWED_CIDRS` 配置，未设置时沿用 `OCTO_TICKET_AI_ALLOWED_CIDRS`。响应包含 decision/source、快照版本、完整性、冻结状态和规范化消息，不返回 Lark token 或图片二进制。

#### 工单图片缓存

[任务 TEN-211](../tasks/ai-ticket/2026-12-24-ticket-images.md) 的验证进度见任务记录。未设置 `OCTO_TICKET_IMAGE_DIR` 时沿用原有图片占位行为。启用时，Web、平台同步 Worker、Guide 调用的 Octo CLI 使用同一私有目录的绝对路径和同一运行账号。已有 Guide 缓存位于 `$KCS_STATE_DIR/generation/images`。每个环境使用独立的识图目录、数据库和凭证。各进程使用同一份 `PLATFORM_SYNC_CONFIG_PATH` 和 `KCS_VISION_MODEL`。

跨环境只共享 Ticket 原图。原图按工单、消息和资源键定位，授权与消息快照始终在访问方环境复核。各环境分别配置自己的 `OCTO_TICKET_IMAGE_DIR`，仅在本地保存 `observations/` 和 `locks/`。独立会话附件和 Wiki 归档继续按原权限保存。

| 设置 | 用途 |
| --- | --- |
| `OCTO_TICKET_ORIGINALS_DIR` | Web、Worker、Guide CLI 指向同一原图存储，只含 `refs/`、`blobs/` 及可选旧版 `sources/`。两个根目录需已存在，均为绝对路径且互不包含。 |
| `OCTO_TICKET_ORIGINALS_MODE=read-only` | 测试使用只读挂载或只读文件权限。只校验并读取共享原图，缺失或摘要不符时不回退到私有原图、不调用 Lark、不建原图锁。队列记录 `TICKET_IMAGE_PENDING`，每两分钟复查，不增加下载失败次数。Web 返回 `pending: true`，用户可重试或取消选图。 |
| `OCTO_TICKET_ORIGINALS_MODE=writer` | 仅在一个授权环境启用。保留下载、原图校验与内容去重，可从写入端原有私有缓存按需导入。 |

仅指定共享目录时默认只读。两个新变量均未配置时保持原单环境行为。首次拆分前停止本环境的图片访问和队列，移入已有原图及映射，核对内容摘要并保留迁移记录。不要把含识图结果的整个目录提供给其他环境。测试先看到新图时需要等待写入端同步同一来源，未接入写入端时只读环境只能使用已备好的原图。

独立测试站可执行 `node dist/scripts/platform-sync-worker.js --images-only`，只处理图片队列，不启动消息写回、Shadow、审批或其他同步任务。已有完整 Worker 的环境不需要重复启动。

在调度器与 Lark 任务开启时，Worker 按已配置的来源读取版本有变化的线程及未建立图片索引的旧快照。每轮每个来源最多整理 12 条线程，优先近期首帖，分两路下载。轮间等待由 `OCTO_TICKET_IMAGE_BATCH_INTERVAL_MS` 设置，允许 1000 到 300000 毫秒，默认 1000。无任务时至少等待 10 秒。单图最多 5 MiB，仅接受 PNG、JPEG，下载超时 30 秒。失败后分别等待 15、120、900 秒再试。认领 3 分钟后失效，可在进程重启后接续。可以按 `lark_ticket_images.state` 和 `error_code` 统计积压与失败。

`refs` 按来源标识查找内容，`blobs` 按 SHA-256 保存二进制。首次读取旧 `sources` 时验证格式和摘要，仅写入端按需写入新结构并保留旧文件。识图缓存 `observations` 的键包含规则版本、模型和内容摘要。缓存与 DSH 会话附件独立。删除引用后旧原图可保留供已授权来源复用，缓存目录不对外提供静态文件访问。

`prepared-messages` 提供消息序号、图序和图片状态。`POST /api/web/lark-tickets/:recordId/image` 根据用户、团队、来源和快照校验请求，支持读取原图、只读识图结果及用户确认后识图。来源失效、工单已删除、帖子链接不符、快照待更新或同步失败时不提供图片。已同步且有效的图片可在后台任务完成前按需获取。停用时移除上述共享目录设置并重启相关进程，保留已有缓存、表和原生会话记录。

#### 群话题自动登记工单

独立 `platform-sync-worker` 新增 `scheduler.tasks.larkThreadTickets`，默认关闭。源群显式绑定 `larkBase` 中已有的 Base/Table；当前需求群为 `oc_01f7302959b7723a026f21daae6c622b`，其中每个用户新话题都登记为 Ticket，话题回复、已撤回消息及机器人/系统根消息不另行建单。

当前入口为独立 Worker（构建后 `pnpm --dir server platform:sync:worker`）及下述区间 HTTP API；后台「数据同步」页面尚未提供该话题登记任务的开关或时间区间测试按钮。

```json
{
  "scheduler": {
    "enabled": true,
    "tasks": {
      "larkThreadTickets": {
        "enabled": false,
        "intervalMinutes": 1,
        "batchLimit": 5,
        "sources": [{
          "chatId": "oc_01f7302959b7723a026f21daae6c622b",
          "clientChatId": "7538726794547986470",
          "baseId": "与 larkBase 中一致的 Base ID",
          "tableId": "与 larkBase 中一致的 Table ID"
        }]
      }
    }
  }
}
```

该片段合并到现有配置，不能覆盖已有 target。启用自动任务需同时打开 scheduler 总开关与该任务开关，配置变更后重启 Worker。手动区间与单条入口只要求 source 配置，不要求打开自动任务。该登记流程统一使用 `LARK_APP_ID` / `LARK_APP_SECRET` 对应 Application Bot 的 tenant token，SDK 缓存及刷新应用凭据；话题读取、Base 创建/更新、单条同步、shadow 上下文、线程回复及表情均为应用身份，不读取 `PLATFORM_SYNC_MASTER_USER_ID` 的用户令牌。应用需要相应 API scope、目标 Base 编辑权限，以及群内读取/回复/表情权限；缺失时明确失败，不回退用户身份。其他已有同步任务仍沿用各自授权。AI 沿用现有 Ticket Summary provider/model 配置。

首次自动扫描默认从启用时点开始；可选 source `startAt` 是带时区的 ISO 时间，仅在首次初始化生效。独立表 `lark_thread_ticket_scans` 保存起始边界和水位，后续带 60 秒重叠分页；成功登记发现的候选后才推进水位，后台按 batchLimit 顺序处理。任务不是历史补录默认入口。

每轮需要新建时，分页只读取 Base 的 `Lark Message Link`（兼容现有同义字段）列，建立本轮共享索引，不依赖超链接展示名称或远端文本筛选。URL 中客户端数字 `threadid` 与 Open API `omt_…` 是不同标识；读取优先 `openthreadid`/`open_thread_id`，兼容旧 `threadid`。单条 AppLink 先通过该话题的回复取得根消息，核对真实群与 canonical thread ID，再以原数字 ID 与 Open ID 双重去重。自动入口优先复用同一 Base/Table 的已有 `lark_ticket_thread_syncs`：`thread_id` 是源链接标识，`messages_json.messages[].threadId` 保存消息返回的 canonical ID；只有唯一对应关系才作为有效映射，同轮共享读取结果。先完成所有已有映射的本地比较，命中即可标记 `existing`；仍无匹配时，只对缺失映射的数字链接读取一条回复，验证来源群及 canonical ID 后在进程内缓存。缓存读取不修改原始话题快照；新补映射仅进程内复用，未有完整话题缓存的链接在重启后可能再次查询。无法确认身份时停止新建，返回 `LARK_THREAD_TICKET_DEDUP_UNRESOLVED`，不能把未解析当作没有工单。已有记录不重复创建或确认。索引或缓存读取失败时不创建。目标表需有独立文本标题字段（优先 target.titleFieldName）、描述字段（`Details Description` 或不与标题重叠的 `Issue Description`）及文本/超链接 message-link 字段；不自动改表结构。

新建链接使用 `https://applink.larksuite.com/client/thread/open?threadid=<数字ID>&chatid=<clientChatId>&thread_position=0`。`clientChatId` 是来源群固定的客户端数字 ID，与 Open API `chatId=oc_…` 分开配置；自动创建缺少该配置时明确失败。adapter 通过本项目缓存样本发现的 XOR 关系生成数字话题 ID 候选，再以该候选单条读取话题，要求 canonical `thread_id`、群和根消息三者一致才返回；这不是官方转换契约，空结果、失配或 API 失败时不能建单。已验证的数字 ID 写入 `lark_thread_ticket_intakes.client_thread_id`，后续重试或进程重启复用，原 `thread_id` 仍保存 canonical `omt_…`。手动数字 AppLink 已经同样核对来源，直接保留其数字 ID；不再按 API 域名生成飞书客户端链接。

新单顺序为：创建 Base record（描述仅保存源消息正文，上述数字链接单独写入 `Lark Message Link`，不在描述末尾重复追加）→ 单条同步/清洗到 Octo → 立即 shadow AI → 通过同一 provider 生成不超过 120 字符的标题 → 回写 Base 并单条读回 → 在线程确认实际标题、Base 自动生成编号 → 在源根消息添加 `JIAYI`（+1）。缺失编号、分析失败或标题未确认时不回帖。数字话题容器返回根消息本身时，上下文直接识别该根消息，无需回复或在链接中额外附带 messageid；旧链接的显式根 messageid 继续兼容。新单分析跳过三小时候选等待，但仍只写 `shadow_ai`，不改正式分析。schema 初始化只新增可空 client_thread_id；更新部署需重载 Worker，已有工单链接不会自动回填。

`lark_thread_ticket_intakes` 按 source + thread 保存稳定 actionRunId、创建/分析/标题/确认/表情进度，复用既有 coordinator 的 scope lease。已创建记录续跑不会另建；确认已成功而表情失败只补表情。adapter 识别已知明确未执行的拒绝（例如权限拒绝、限流），创建/回帖分别恢复到 `pending`/`titled`，原子保存错误与失败次数，并沿用原创建 client_token / 回帖 uuid；进入派发阶段不清零失败次数。同一阶段连续失败五次后停止自动重试，修复权限或输入后可通过指定单条入口人工重试。超时、5xx、未知平台错误或崩溃导致结果未知时，保留 `creating`/`replying`，下次转为 `outcome_unknown`，不自动重发；人工核实平台结果后修复该登记记录，不删除记录来盲目重试。已有 `outcome_unknown` 不会因代码更新自动重新派发。

每次手动请求和自动扫描都有扫描 actionRunId，贯穿 coordinator、源消息读取及失败日志（含 sourceKey）。HTTP 省略该字段时在入口生成，错误响应也保留相同 ID。每条工单继续使用其持久化 actionRunId 关联写入、同步及 AI，完成/失败日志用 parentActionRunId 指向本次扫描，保证重试幂等性和批次追踪同时可用。

单条测试入口不扫描群历史、不推进自动游标，预览仅校验参数与配置。支持根消息 ID 或一个 AppLink，两者互斥：

```bash
pnpm --dir server platform:create-lark-thread-ticket --chat-id oc_01f7302959b7723a026f21daae6c622b --message-id om_ROOT_MESSAGE_ID
# 或传完整链接；数字 chatid 不直接视为 Open API 群 ID，以实际根消息核对群归属
pnpm --dir server platform:create-lark-thread-ticket --chat-id oc_01f7302959b7723a026f21daae6c622b --thread-link 'https://applink.larksuite.com/client/thread/open?threadid=CLIENT_THREAD_ID&chatid=CLIENT_CHAT_ID&thread_position=1'
# 上述单条输入追加 --apply：创建、分析、回帖及 +1
```

单条 CLI 仅初始化本任务的两张状态表（包括可选源链接列），不运行整个应用 schema 初始化。只有数字 threadid 且无任何回复的 AppLink 无法从该入口确认根消息时，返回 `LARK_THREAD_TICKET_ROOT_REQUIRED`，应提供根消息 ID；不能把数字 threadid 直接用于 get-message。

区间入口为 `POST /api/web/platform-sync/lark-thread-tickets`，要求 opaque Web session 及 `platformSync` 权限，身份由服务端配置决定，客户端不能提交 masterUserId。时间使用带时区的 ISO 格式、秒精度，区间为 `[startTime, endTime)`，按根消息创建时间筛选。示例请求体：

```json
{
  "chatId": "oc_01f7302959b7723a026f21daae6c622b",
  "startTime": "2026-11-03T09:00:00+08:00",
  "endTime": "2026-11-03T10:00:00+08:00",
  "apply": false,
  "maxTickets": 5,
  "actionRunId": "thread-intake-interval-test"
}
```

`apply` 默认 false，只返回匹配数和最多 maxTickets 个候选的 messageId/threadId/createdAt，不创建或排队。`apply=true` 才实际处理，maxTickets 默认 5、范围 1–50；超额候选不排入自动队列。区间入口不修改自动扫描水位、不消费区间外待办。响应 `data` 包含 `matched/candidates/results/remaining/alreadyRecorded/needsReview`；逐条结果包含 recordId、actionRunId、stage、errorCode、confirmationSent、reactionAdded。HTTP 200 表示区间执行已返回，不能替代逐条结果判断；remaining 大于零可再次提交相同区间。预览候选不等于 Base 尚未登记，实际处理时才核查 Base 去重。

单条真实验证及指定时间区间预览已通过，具体编号、候选、读回与重复执行证据只维护在[任务记录](../tasks/platform-sync/2026-11-03-lark-thread-ticket-intake.md)。使用隔离配置，自动任务仍未部署或启用，真实区间创建由用户执行。Lark SDK 显式注入不输出原始参数的 logger，避免 Axios 错误把授权头写到 stdout；adapter 保留结构化安全摘要。表情标识依据 [Lark 官方 CLI reaction 文档](https://github.com/larksuite/cli/blob/main/skills/lark-im/references/lark-im-reactions.md)，创建幂等参数依据 [Base 创建记录 API](https://open.feishu.cn/document/server-docs/docs/bitable-v1/app-table-record/create)。

#### 会话存储边界

`acp_kimi_session_owners` 不是消息表。它保存 `session_id`、`agent_provider`、`agent_session_id`、Ticket 与用户归属、标题/时间、首轮 thread 快照引用，以及创建节点的 `runtime_host_name`、`kimi_work_dir`。thread 引用仅包含 `thread_id`、`thread_snapshot_version`、`thread_context_synced_at`，消息正文仍在 `lark_ticket_thread_syncs`。后两个运行节点值仅由 Server 取得（分别为 `os.hostname()` 与传给 ACP Agent 的工作目录），用于定位实际承载会话的运行节点；已有记录的这些字段可为空。由快捷动作创建的新 Session 还保存 `automation_action_key`、`action_run_id`、`permission_profile_id`、`permission_profile_version`、`skill_profile`、`skill_id` 和 Ticket number，作为权限策略快照。旧 `execution_policy` / `policy_version` 列只用于读取历史记录；Kimi 缺少版本化 Profile 的旧 Session 可继续只读追问，但 Write 或 Terminal 返回 `ACP_SESSION_PERMISSION_UPGRADE_REQUIRED`。

#### Support-QA 快捷动作与 ACP 权限

Ticket Answer / Document 与三个 Sprint Quick Actions 的新会话由 Server catalog 选择 `hermes_acp`，共享 TS ACP Client 直接启动官方 `python -m acp_adapter`，不依赖项目补丁。Hermes 执行原生工具及风险审批；普通新对话默认 Kimi。保存的 provider/native ID 优先于当前 catalog，模型与认证复用 Hermes 配置，见 [Server 运行说明](../../server/README.md#hermes-acp)。文件隔离与真实业务验收尚未完成，不代表已经部署。

`server/src/modules/public-config/automation-actions.config.ts` 是 automation 的唯一逻辑定义：Lark Ticket Answer/Document 快捷动作分别绑定稳定 `promptKey`、`skillProfile`、`skillId` 和版本化 `permissionProfileId`。具体路径、命令规则和超时不写入 action，也不返回浏览器；它们由 Server 策略实现持有。实际 Support-QA 环境目录统一由普通 Server 环境变量 `SUPPORT_QA_EU_WORKSPACE_DIR` 提供。

##### llm-wiki 更新与生产接入

平台同步、Shadow 分析与 wiki 摄入是三个独立环节：同步更新 Octo 数据快照；Shadow 可读取 wiki 并写 `shadow_ai`；wiki 内容由手动「生成文档」或具备取证权限的 workspace 执行 `write-support-qa` 更新。`wiki 问答` 只生成回复草稿，不写知识页。

Ticket 摄入使用 DB-first：逐票取证并追加不可变 raw → 回读证据、查重和分流 → 按问题簇提炼 concepts → 核对证据、范围、状态与链接 → 更新 index/log/`_meta/state.jsonl`。原始快照或源字段变化时追加版本；账本登记不等于人工签核。当前 Schema/Skill 采用 concepts 优先、entities 按需维护，普通摄入不以实体 plan/check 为完成门槛；具体契约以 workspace 的 `docs/llm-wiki/SCHEMA.md` 与 `.agents/skills/write-support-qa/SKILL.md` 为准。

**周期摄入尚未接入。** 2026-10-12 核查的 main 生产配置是平台数据每 10 分钟调度、Shadow 每 20 分钟轮询（静默期 20 分钟、每批最多 20 张）；它们都不会把新 Ticket 自动蒸馏成 wiki。核查的本机 Worker、PM2、deploy cron 与 systemd timer 未发现 wiki 摄入任务。

同次核查确认生产 Server/Worker 在线、健康接口 200，部署产物已有 Wiki QA 与 Document 入口；production/staging 均指向 `/home/deploy/projects/odoo-eu-guide`，共用本地 wiki。同日按用户要求将取证脚本调整为优先读取生产 `octo/server/.env`（对应 `tenways_octo`），该文件不存在时再沿用测试及旧路径回退。以脚本实际选择的文件为准，取证前仍需核对环境；不支持仅凭外部环境变量覆盖数据源。进程、日志、账本快照及未执行的业务验收见[核查记录](../tasks/ai-ticket/2026-10-12-wiki-update-production-audit.md)，这些检查不证明真实问答或写入流程已验收。

以下回调权限适用于 Kimi，不限制 Hermes 的原生工具或 Terminal 间接写入：

| `permissionProfileId` | Write | Terminal |
| --- | --- | --- |
| `acp.chat-readonly.v1` | 禁止 | 禁止 |
| `support-qa.answer.v1` | action 临时目录，加 `docs/llm-wiki/queries/*.md`、`docs/llm-wiki/log.md` 查询沉淀 | 当前 Ticket fetch、`git status`、受限 diff |
| `support-qa.document.v1` | Answer 范围，加 wiki 的 `raw/transcripts/ticket-*.md`、`concepts/**/*.md`、`entities/**/*.md`、`index.md`、`_meta/state.jsonl` | Answer 命令，加现有受控 Eval/dry-run 命令，以及固定 `python3 -B docs/llm-wiki/scripts/entity-maintenance.py plan\|check [--entity entities/...md ...] --json` |

Octo 发起 ACP Session 时的 `mcpServers` 固定为空；这不保证禁用 Hermes 自身配置的 MCP。Kimi Write 回调只接受 UTF-8 文本且单文件最多 256 KiB；每次回调都阻止目录穿越、symlink 逃逸、`.git`、`.env*`、证书、SSH 和凭据文件。临时目录创建为 `0700`，文件写为 `0600`；草稿入库后删除，异常目录超过 24 小时才清理。Document 不能直接写 `knowledge-index.jsonl`。

Kimi ACP Agent 可提交直接命令 argv，也可提交 `/bin/bash -lc "<command>"`。Server 必须先解析出完整 argv，拒绝管道、重定向、变量展开、控制符和模型提供的 env，再按 Action、Profile、cwd、脚本真实路径、当前 Ticket、参数和 action run 匹配命令规则；实际执行固定使用 `spawn(executable, args, { shell: false })`，不开放 stdin。每个 Session 最多一个子进程，默认 60 秒、输出上限 256 KiB，断连或关闭 Session 时终止。权限弹窗的工具名、截断摘要和 tool-call 文本都不构成授权或成功证据。

Kimi Terminal 的启动和退出继续写入 `AcpKimiOperationAuditStore`，用于诊断。Answer/Document 的门槛改为 application service 准备材料：数据库源字段、完整非空聊天快照，以及 Answer 的已批准知识检索。缺少必需材料返回 `SUPPORT_QA_MATERIALS_UNAVAILABLE`，不调用 Agent；不再要求第一条 Terminal fetch。现有 fetch 的 record history 不能证明评论已取得，提示词明确保留评论来源缺口。

Hermes 原生风险请求通过 `acp.permission.requested` 交给 Ticket/Sprint 共用组件，当前 Web 用户选择原生 optionId，默认单次允许。`POST /api/web/acp/permissions/reply` 校验用户、会话、action run、请求有效期与 options。拒绝或 50 秒过期会取消本轮并发送 `acp.permission.resolved`；后台模式立即拒绝、取消并记录 `ACP_PERMISSION_CONFIGURATION_REQUIRED`，后续 end_turn 不覆盖失败。断连和取消清理所有待审批请求。

外部写入不由 Terminal 执行。ACP Agent 只能在 action 临时目录写固定 schema 的 `effect-draft.json`；Server 将其绑定 operator、Session、Action、Ticket、Profile、snapshot version 和 payload hash 入库。确认接口只接受 `draftId`、Ticket 标识、`actionRunId` 和 `confirmed: true`，不接受替换 payload。Answer feedback 由 Server 创建并 readback；Document 先写并 readback `ticket_ai`，成功后再原子更新 `knowledge-index.jsonl`。未知外部结果记录为 `outcome_unknown`，禁止自动重试。

Kimi 会话的对话正文、思考过程和工具调用仍由 Kimi CLI 在运行 Server 的机器上持久化，默认目录结构如下：

```text
~/.kimi-code/
├── session_index.jsonl
├── workspaces.json
└── sessions/wd_<workspace-hash>/session_<session-id>/
    ├── agents/main/wire.jsonl   # 对话与 ACP 事件
    ├── state.json               # 会话状态
    └── logs/kimi-code.log       # 可选诊断日志
```

Hermes 保留原生 ID 工厂，转录保存于 `$HERMES_HOME/state.db`。Octo 的 `hermes_<uuid>` 公开身份映射至完整 `agent_session_id`，`agent_provider` 保存恢复入口。旧 v2/v3 原生 ID 本来带前缀，兼容读取保留全文。两个可空字段由 schema 迁移增加，缺失值在 ownership 读取后补齐；迁移执行只记录在任务文档。原生 RPC 用 native ID，registry/SSE/业务引用用 Octo ID。只有 Kimi 使用 `kimi export` 兜底；Hermes 使用原生 session load/replay。Octo 不向 Lark 回写会话消息或评论。

单实例部署必须持久化 Kimi 会话目录及 Hermes 的状态数据库。多实例部署中，`runtime_host_name` 和 `kimi_work_dir` 只是诊断元数据，不能自动把请求路由回原节点；仍须持久化对应 Agent 状态、实现按节点路由，或将转录另行写入 Octo 的持久化存储。

| 路由 | 作用 |
| --- | --- |
| `GET /api/web/lark-tickets/:recordId/ai-sessions` | 列出当前 Web 用户在指定 Ticket 下的 AI Sessions |
| `POST /api/web/lark-tickets/:recordId/ai-sessions` | 运行配置的 Ticket Summary one-shot，或新建/继续 ACP 流式对话 |
| `POST /api/web/lark-tickets/:recordId/ai-sessions/:sessionId/load` | 加载一个已归属该 Ticket 的会话历史 |
| `POST /api/internal/acp/ticket-context/messages` | 通过 SSH 签名身份按需 ensure 并返回 Ticket thread 快照 |

三个路由都要求有效的 HttpOnly `octo_web_session`；浏览器只提交当前已加载 Ticket 的引用和用户输入，服务端解析用户身份、读取同步快照、校验会话归属，并按 action 调用共享 Ticket Summary provider 或 Hermes ACP。浏览器不会接收 `masterUserId`、provider key 或 ACP 凭据。详情页按 ACP turn 合并流式 text chunk，并把同一回复的思考过程与工具调用收进可展开区块；无 `messageId` 的事件以用户消息作为新 turn 边界，避免跨轮回复拼接。

### 2.4 当前批量范围与限制

| 平台 | 当前批量读取 | 当前过滤/限制 | 需要注意 |
| --- | --- | --- | --- |
| Lark | full/incremental 直接消费 List records；单条/多选按 ID 使用 `batch_get(automatic_fields=true)` | 全量初始化跳过终态；增量包含终态 | List 与 Batch Get 均通过统一 mapper；增量依赖配置的 Bitable 最后修改时间字段 |
| Meegle | 全量初始化按 project/type 枚举；增量以 MQL 时间过滤后分页，再 `+batch-get` 详情 | 全量初始化跳过终态；增量包含终态 | 每个 type 必须配置 MQL 时间字段；增量 MQL `updated_at` 是 checkpoint 与快照版本权威值，batch detail 提供当前业务字段 |
| GitHub HTTP | 读取 open PR | 跳过终态 | 只能覆盖开放 PR |
| GitHub CLI | `all` 依次读取 `closed` 与 `merged`，每类最多 100 | `closed` 结果会排除已合并 PR | 当前 `all` 不包含 open；命名与范围需在新版设计中统一 |

当前已有独立 scheduler Worker，但没有 webhook 消费器。Worker、Web 手动同步和 CLI 均基于相同 scope checkpoint，并通过 PostgreSQL scope lease 防止同一来源并发执行。GitHub、Lark 和 Meegle 均支持按 checkpoint 的源端增量拉取；Meegle 依赖每个 work item type 的 MQL 时间字段配置。

### 2.5 Meegle System 与时间清洗

当前 canonical cleaner 覆盖已配置的 Story、Tech Task 和 Production Bug。上线只继续运行既有增量 scheduler，不主动执行 full、clean 或历史回填；因此历史快照在后续被 checkpoint 捕获到更新时才应用下列规则：

- Story System 优先读取 `field_0dba3a`，无法识别区域时 fallback 到 `field_00f541`；Tech Task 读取 `field_6da66b`；Production Bug 读取 `field_4976fc`。仅把 Odoo/Portal 的 EU、US、UK 归一化为 `eu`、`us`、`uk`。
- System 来源为空会清空旧投影；非空但无法识别同样清空，并记录工作项类型、ID、字段与原值的结构化告警。
- `item_start_time` 和 `item_finish_time` 只取当前 detail 的 `start_time`、`finish_time`，输出 `YYYY-MM-DD`；不从状态、workflow node、创建时间、旧值或 `updated_at` 推断。来源清空或非法时同步清空，非法值另记结构化告警。
- `current_node_start_time` 仍是当前节点 `actual_begin_time` 的精确时间，`add_to_cycle_time` 仍服务于 Cycle/Sprint 关系，两者不作为起止日期 fallback。
- 增量 `updated_at` 保留 MQL 返回的 UTC 秒级值。非法或缺失值先写入该工作项快照并执行本批其他清洗，再令 scope 失败，使 coordinator 不推进 checkpoint，下一轮可幂等重试。

标准 Bugs（type key `issue`）尚未加入同步 target 或 cleaner；后续范围与字段决策记录在 `docs/tasks/archived/platform-sync/2026-09-01-meegle-standard-bugs-cleaning-todo.md`（已归档）。

## 3. 代码与运行入口

| 层级 | 文件 | 职责 |
| --- | --- | --- |
| HTTP | `server/src/index.ts`、`server/src/modules/platform-sync/*` | 路由、DTO 校验、结构化响应 |
| Service | `server/src/application/services/platform-sync.service.ts` | Lark/Meegle/GitHub 单条、多选、批量编排；终态过滤与三平台清洗 |
| Store | `server/src/adapters/postgres/platform-sync-store.ts` | 三类快照 UPSERT、失联标记、清洗输入读取与清洗投影更新；Meegle 相关人按工作项事务替换、按列表批量读取，Lark 快照和清洗按批写入 |
| Run audit | `server/src/adapters/postgres/platform-sync-run-store.ts` | scope 级运行开始、成功/失败、计数与安全错误摘要 |
| Scheduler | `server/src/application/services/platform-sync-worker.ts`、`server/src/scripts/platform-sync-worker.ts` | 到期 schedule 领取、受限并发、重试/阻塞与独立进程生命周期 |
| Coordination | `server/src/application/services/platform-sync-coordinator.ts` | lease、checkpoint CAS、run audit 与统一增量执行边界 |
| Schema | `server/src/adapters/postgres/database.ts`、`schema.ts` | 表和索引 |
| CLI | `server/src/scripts/platform-sync.ts` | 本地配置、平台顺序、`gh` 调用与运行结果 |
| Meegle 历史清洗 | `server/src/scripts/clean-meegle-sync-snapshots.ts` | 项目 `4c3fv6` 的既有快照批量清洗；更新 `meegle_workitem_syncs` 标量投影和 `meegle_workitem_role_members` 当前关系投影 |

常用命令：

```bash
# 首次创建本地 scope 配置；此文件被 Git 忽略
cp server/config/platform-sync.local.json.example server/config/platform-sync.local.json

# 按本地配置依次运行三个平台
pnpm --dir server platform:sync

# 仅运行一个平台
pnpm --dir server platform:sync --only lark --user-id USER_ID
pnpm --dir server platform:sync --only meegle --user-id USER_ID
pnpm --dir server platform:sync --only github

# Meegle 历史快照：先预览，再明确写入标量和相关人清洗投影
pnpm --dir server platform:clean-meegle
pnpm --dir server platform:clean-meegle --apply

# GitHub PR 与 Lark Ticket 历史快照：先预览，再写入对应同步表清洗字段
pnpm --dir server platform:clean-history
pnpm --dir server platform:clean-history --apply

# 修复历史 Lark ticket title：仅从已有 fields_json 读取 Issue Description，不访问源端
pnpm --dir server platform:backfill-lark-ticket-titles
pnpm --dir server platform:backfill-lark-ticket-titles --apply

# 回填历史 Ticket AI：仅从已有 Lark 同步快照读取 AI 字段，写入 Octo 本地表，不访问源端
pnpm --dir server platform:backfill-lark-ticket-ai
pnpm --dir server platform:backfill-lark-ticket-ai --apply

# 从已有 GitHub/Meegle 快照回填缺失的增量 checkpoint：先预览，再写入
pnpm --dir server platform:init-checkpoints
pnpm --dir server platform:init-checkpoints --apply

# GitHub 真增量：scope 必须已存在 checkpoint；同步后默认清洗本轮 PR
pnpm --dir server platform:sync --only github --mode incremental --scope TWS-lance/odoo_tenways

# 生产 Worker 使用已构建的 dist；scheduler.enabled=false 时保持空闲
pnpm --dir server build
pnpm --dir server platform:sync:worker

# PM2 仅在 production 维护 API Server 与 Worker；其他环境只维护 API Server
# 进程名以后缀区分 server/.env 的 NODE_ENV
# ecosystem 只解析 NODE_ENV，应用运行时环境仍由 Server 自行从 server/.env 加载
pnpm --dir server exec pm2 startOrReload ../ecosystem.config.cjs --update-env
pnpm --dir server exec pm2 save
```

`ecosystem.config.cjs` 仅在 `NODE_ENV=production` 时注册 Worker，staging、development、test 及自定义环境均只注册 API Server。首次切换时，若 PM2 中已有非 production Worker，需按实际进程名删除并 `pm2 save`（例如 `pm2 delete octo-platform-sync-worker-staging`），因为移除配置不会删除既有进程。此限制仅作用于 ecosystem，不拦截手工直接启动 Worker，也不关闭 Server 内的 Odoo.sh 与消息发送调度。运维记录见 [仅 production 启用 Worker](../../tasks/engineering-ops/2026-09-16-disable-staging-platform-worker.md)。

本地配置只包含同步目标，例如：

```json
{
  "meegle": [{ "projectKey": "PROJECT_KEY", "workItemTypeKeys": ["TYPE_KEY"] }],
  "github": [{ "owner": "OWNER", "repo": "REPO" }],
  "larkBase": [{
    "baseId": "BASE_ID",
    "tableId": "TABLE_ID",
    "titleFieldName": "Issue Description",
    "sourceUpdatedAtFieldName": "最后更新时间"
  }]
}
```

定时同步在同一文件增加非敏感调度配置；Lark/Meegle 的凭据归属由 Server 环境变量 `PLATFORM_SYNC_MASTER_USER_ID` 显式提供，不写入配置文件：

```json
{
  "scheduler": {
    "enabled": true,
    "pollIntervalSeconds": 30,
    "concurrency": 2,
    "leaseSeconds": 1200,
    "intervalsMinutes": { "lark": 10, "meegle": 15, "github": 10 },
    "tasks": {
      "lark": { "enabled": true, "intervalMinutes": 10 },
      "meegle": { "enabled": true, "intervalMinutes": 15 },
      "github": { "enabled": false },
      "shadow": {
        "enabled": true,
        "intervalMinutes": 60,
        "settleMinutes": 180,
        "batchLimit": 5,
        "summaryTimeoutSeconds": 300
      }
    }
  }
}
```

`scheduler.enabled` 是 Worker 定时任务总开关（`false` 时整个 Worker 空转）。`tasks.lark/meegle/github` 是各数据源同步的独立开关（缺省全开），`intervalMinutes` 可覆盖 `intervalsMinutes` 的平台默认值；`tasks.shadow` 是 Lark Ticket 影子 AI 分析任务（缺省关闭），`intervalMinutes` 是轮询间隔，`settleMinutes` 是工单静默多久才分析，`batchLimit` 是每轮条数，`summaryTimeoutSeconds` 是单次 Ticket Summary provider 请求超时。只跑 shadow 不跑同步时，把三个数据源任务置 `false`、`tasks.shadow.enabled` 置 `true` 即可。Quick Action 与 shadow 统一读取 `LARK_TICKET_SUMMARY_PROVIDER`、`LARK_TICKET_SUMMARY_MODEL` 和 `LARK_TICKET_SUMMARY_TIMEOUT_MS`：默认 `deepseek`，设为 `zcode` 时使用 `ZCODE_API_KEY` 和智谱标准 OpenAI Chat Completions 接口。任务级 `summaryTimeoutSeconds` 只覆盖 shadow 的通用超时；已有 `deepSeekTimeoutSeconds` 和 `acpTimeoutSeconds` 仅作为兼容别名读取。

Shadow 独立使用 `lark_ticket.shadow.summarize` 提示词，正式问题总结保留原 key。新增业务风险与分析时回复建议，历史结果显示未评估；聊天模型输入使用短引用，preparedMessages 保留完整 ID。候选仍按原 Ticket 更新时间/错误状态筛选，不因提示词升级或仅聊天变化自动重算。实现与验证边界见 [Shadow 任务](../tasks/ai-ticket/2026-09-03-shadow-summary-worker.md)。

Shadow 最终分析与 Wiki 提取/回答共用 `WIKI_QA_ANSWER_REASONING_EFFORT`：默认 `low`，支持 `low/high/max/provider`，`provider` 不发送该参数。仅 ZCode 的 `glm-5.3` / `glm-5.3-flash` 模型发送 reasoning_effort；其他模型/provider 忽略。环境变量修改后重启对应 Server/Worker。

ZCode 模型客户端为每次原生 fetch 请求创建专用 Undici Client，关闭该连接独立的 headers/body 超时，由现有 AbortController 统一限制从请求到响应体读取的总时间，结束后销毁 Client；不修改全局 dispatcher。这样配置超过300秒时不会先触发默认响应头超时。网络连接等其他错误仍可能提前失败；Wiki 专用重排超时及 Shadow 的下一轮重试策略不变。这是单次模型请求时限，不是整条 Shadow 分析总时限。

Worker 启动时把当前配置 scope 收敛到 `platform_sync_schedules`；删除或任务级禁用的配置 scope 会被禁用。错过的多个周期合并成一次，同 scope 已由手动或 CLI 运行占用时也直接合并到下一周期。临时网络、429 与 5xx 按 1/5/15 分钟退避，超过三次或遇到 checkpoint、授权、权限、配置错误时禁用该 schedule 并保存安全的 `blocked_reason`；修复配置或授权后重启 Worker 会按配置重新启用。

Meegle 的本进程读取限流由 `MEEGLE_MIN_REQUEST_INTERVAL_MS` 控制，HTTP 429 的重试次数由 `MEEGLE_RATE_LIMIT_RETRY_COUNT` 控制。`Commercial Usage Exceeded` 是调用额度耗尽，不应按短时频率限制自动重试。

## 4. 数据归属与写入规则（目标设计）

### 4.1 平台快照表：只保存源端事实

`github_pr_syncs`、`meegle_workitem_syncs`、`lark_base_ticket_syncs` 是平台同步的原始记录和源端变更记录。它们保存外部对象的最新快照、源端更新时间和原始 payload。

`meegle_workitem_role_members` 是 `meegle_workitem_syncs` 的规范化当前关系投影：内容仍来自源端 payload，只为稳定按工作项/人员查询而拆行，不是 Octo 人工或 AI 业务数据。它通过复合外键随父快照维护，主键为工作项复合键加 `role_key + member_key`；反向索引以 `member_key` 开头。

`lark_ticket_thread_syncs` 是独立的源端派生缓存：它不属于 Ticket 批量 checkpoint，也不保存 Octo 人工/AI 业务结果。它只在 thread 上下文被实际使用时更新自己的消息快照和 watermark，避免把高成本的一对多 IM 请求放大到每次 Ticket 批量同步。

Octo 不得把自身业务数据、人工备注、AI 结果或本地状态写入这三张表，更不会通过同步把它们写回外部平台。同步程序对平台表唯一允许的本地写入是：

1. 将外部平台读取结果 UPSERT 为最新源端快照；
2. 保存同步元数据，例如 `synced_at`、`source_updated_at`、`source_hash`、`last_seen_at`；
3. 读取平台表作为清洗输入。

这里的“源端修改记录”指源端对象的最新修改状态；当前实现不是完整的版本历史。若要保存每次源端变更的审计历史，应另加 append-only history 表，不能复用快照表。

### 4.2 Octo 自有表：独立维护、与源端一对一关联

Octo 需要维护的人工、AI 和本地业务数据一律放入对应的 `_octo` 表。每张表以同一组外部主键关联其平台快照，只保存 Octo 自有的关联结果、AI 结果、人工备注和本地业务状态；不得保存从 `*_syncs` 复制出的平台字段或清洗结果。规范化源端一对多投影（当前只有 Meegle 相关人）不属于 `_octo` 数据，必须保持可从 payload 幂等重建。

| 平台快照表 | Octo 自有表 | 关联键 |
| --- | --- | --- |
| `github_pr_syncs` | `github_pr_octo` | `owner + repo + pull_number` |
| `meegle_workitem_syncs` | `meegle_workitem_octo` | `project_key + work_item_type_key + work_item_id` |
| `lark_base_ticket_syncs` | `lark_base_ticket_octo` | `base_id + table_id + record_id` |

`*_octo` 以复合主键与来源对象一对一关联，但只在 Octo 首次拥有本地数据时创建；本地字段与审计字段不能回写快照表。`lark_base_ticket_octo.shared_url` 是本地缓存：Server 显式取得或从旧快照迁移的 Ticket 详情共享链接会保存在这里，增量同步缺少该字段时不得将其清空。Ticket 详情页发现链接缺失时，会以当前 Web 会话的 Lark 用户授权调用 `batch_get(with_shared_url)` 按需补全，并只写入该本地字段。

`lark_base_ticket_octo.ticket_ai` 是唯一的 Ticket AI 写入入口，保存允许同步的 AI 字段和 Octo 写入时间。历史回填只从 `lark_base_ticket_syncs.fields_json` 提取这些字段，绝不修改 Lark。Support-QA Agent 产生新结果时只写入 `ticket_ai`；Web 和 CLI Lark Ticket 同步始终只读 Lark，不会反写任何 AI 字段。

Support-QA Agent 通过 `POST /api/internal/lark-ticket-ai` 更新该字段，不允许直连 Octo 数据库。接口复用 `server/src/http/internal-signed-request-auth.ts`：调用方只需声明 SSH namespace、预期 HTTP 方法/路径、请求头前缀、CIDR 和按 SSH 公钥指纹查找绑定用户公钥的函数。Ticket AI 实例只接受来自 `OCTO_TICKET_AI_ALLOWED_CIDRS` 的直接 TCP 来源（不信任 `X-Forwarded-For`），并要求请求体 SHA-256、时间戳和唯一 request id 由数据库 `user_ssh_public_keys` 中的 SSH 公钥签名。调用方**不传内部 id 或用户 ID**：服务端从 SSHSIG 内嵌的公钥计算 OpenSSH `SHA256:` 指纹，以该指纹找到用户绑定的活跃公钥，并用该公钥验证签名。`id` 仅是服务端生成的内部主键；`public_key_fingerprint` 是唯一认证索引，且 `master_user_id` 绑定 `users.id`。只有密钥和用户状态都为 `active` 时才会校验；五分钟内拒绝同一指纹/request id 重放。CIDR 或用户密钥绑定缺失时接口 fail closed。它只更新 allow-list 内的 AI 字段，绝不调用 Lark Base API。

`Integrations > SSH Key` 通过有效的 HttpOnly Web session 提供当前用户的公钥列表和新增操作；浏览器只提交单行公钥、可选 `label` 与 `actionRunId`，不能传入 `master_user_id`、内部 `id` 或任何私钥。`label` 仅用于用户识别密钥来源（如办公电脑、CI），不参与认证。服务端从 session 取得用户归属，计算公钥 `SHA256:` 指纹，并以数据库唯一索引做全局查重；重复绑定返回 `409 SSH_PUBLIC_KEY_ALREADY_REGISTERED`，不会泄露现有绑定人。该接口不允许匿名或替其他用户录入。`id` 为服务器生成的内部主键，数据库仍是授权来源。

录入前可用 `ssh-keygen -lf /secure/path/user-key.pub -E sha256` 核对输出中的 `SHA256:...` 指纹。建议每个用户使用独立 key；轮换时先从页面新增新 key，再由受控运维流程将旧 key 的 `status` 改为 `revoked`。下面 SQL 仅用于历史迁移、故障修复或撤销，不用于常规用户新增：

```sql
INSERT INTO user_ssh_public_keys (
  id, master_user_id, public_key, public_key_fingerprint, status, created_at, updated_at
) VALUES (
  'support-qa', 'usr_xxx', 'ssh-ed25519 AAAA... user@host', 'SHA256:...', 'active', now()::text, now()::text
);
```

展示或分析时：平台表提供源端事实，`*_octo` 表提供 Octo 自有数据；二者按外部主键关联。平台同步不会覆盖 `_octo` 表。

## 5. 目标增量数据处理

### 5.1 统一处理模式

三个平台都必须支持同一组处理模式：

| 模式 | 输入 | 处理范围 |
| --- | --- | --- |
| 单个更新 | 一个外部对象键 | 拉取一个对象，写入一个平台快照，按开关清洗该对象 |
| 多选更新 | 一组外部对象键 | 拉取选中的对象；Lark 按 100 条批量读取并批量 UPSERT，按开关清洗成功对象 |
| full 批量 | 配置中的一个或多个 scope | 历史初始化；列举范围内对象、UPSERT，并清洗成功对象 |
| 增量批量 | 一个 scope | 从 checkpoint 起拉取变更对象，批量 UPSERT，并清洗变更对象 |
| 独立清洗 | 配置中的一个或多个 scope | 不访问源端，只从 `*_syncs` 快照重算清洗投影 |

HTTP 单个/多选接口保留可选的 `cleanAfterSync`。Web「立即同步」和 CLI incremental 固定为“同步后清洗”；Web 不会因为没有 checkpoint 而静默降级为全量。`--clean-after-sync` 只为兼容旧命令而保留。

```text
CLI full / incremental  同步成功后，对本次成功写入的对象执行对应平台清洗
CLI clean               不同步，只清洗配置 scope 内已有快照
```

清洗失败不得回滚已经成功的源端快照。Meegle/GitHub 清洗按对象隔离并在 scope 末尾汇总失败；Lark 清洗按最多 500 条组成一个数据库批次，任一批次失败会使当前 scope 失败。两种情况下 checkpoint 都不推进，以便下次从旧水位幂等重试。

### 5.2 增量同步算法

1. 读取 scope 的 checkpoint。
2. 使用 `watermark_updated_at - overlap` 拉取；默认重叠窗口建议 5 分钟。
3. 按 `source_updated_at + 外部 ID` 稳定排序和分页；当前没有 `source_hash`，无可靠源端时间时必须拒绝推进 checkpoint。
4. 将增量候选对象 UPSERT 到平台快照表，并更新其 `last_seen_at`、清除 `stale`。Lark 使用批量 UPSERT；基于 hash 的未变化跳写仍待实现。
5. CLI 同步默认将本次同步成功对象传给对应平台的清洗函数，更新清洗投影；Meegle 同时维护 `meegle_workitem_syncs` 标量列和 `meegle_workitem_role_members` 当前关系。`--mode clean` 只清洗已有快照，不读取源端。
6. 所有枚举、快照写入和清洗成功后推进**该 scope** 的 checkpoint；任一对象清洗失败会使该 scope 不推进。一个 scope 失败不会中断同一命令后续 scope；命令会输出每个 scope 的结果并以非零状态退出。当前没有跨整轮的数据库事务。
7. 仅当 full scope 的完整枚举和清洗都成功后，才把本次运行开始前仍未被重新看见的快照标为 `stale`；不直接物理删除。增量同步与单条/多选同步不做删除识别，因为它们不能证明源端集合完整。GitHub 仅在 `--github-pr-state all` 的 closed 与 merged 两段均成功后才标记失联记录。
8. 读取范围必须包含终态变更。仅同步活跃对象会遗漏“活跃 -> 已关闭/已完成”的状态转换。

首次同步是 scope 内全量初始化；其后使用增量读取并保留周期性全量校验，以处理 webhook 漏失、权限变化和删除。

### 5.3 运行元数据

同步控制数据不是业务数据，可独立存放：

```text
platform_sync_checkpoints
- platform, scope_key                              # 唯一键
- watermark_updated_at, watermark_tiebreaker
- last_success_at, last_error, version, updated_at

platform_sync_runs
- run_id, platform, scope_key, mode, clean_after_sync
- status, trigger, action_run_id, schedule_id, attempt, heartbeat_at
- started_at, completed_at, listed, skipped_inactive, synced, cleaned, stale
- failed, error_code, error_message

platform_sync_schedules
- schedule_id, platform, scope_key, interval_seconds, enabled, next_run_at
- target_json, master_user_id, retry_count, blocked_reason, last_enqueued_at

platform_sync_leases
- platform, scope_key                              # 唯一键
- run_id, lease_token, lease_expires_at, heartbeat_at
```

当前已实现 `platform_sync_checkpoints`、`platform_sync_runs`、`platform_sync_schedules`、`platform_sync_leases`、`last_seen_at` 与 `stale`。Web 与 Worker 的 incremental 每个 scope 都会落一条运行审计；checkpoint 使用 version CAS，lease 使用不可复用的 token，旧运行不能覆盖新水位或释放新租约。CLI 的 full、incremental、clean 保留现有运行审计；full 完整成功时才执行失联标记。`source_hash` 仍未实现。

### 5.3.1 Web「立即同步」

Web 页面上的「立即同步」就是增量同步，不执行 full 初始化：读取相同 scope 的 checkpoint，源端过滤、UPSERT、清洗成功后才推进水位；失败会保留旧水位并写入 `last_error`。没有安全 watermark 时接口返回 `409 SYNC_CHECKPOINT_REQUIRED`，页面应提示先完成历史初始化，不能改为扫描全量。

| Web 卡片 | checkpoint scope | 实际增量范围 |
| --- | --- | --- |
| Lark Ticket | `baseId/tableId` | 该 Base 表中 `最后修改时间` 在水位后的记录 |
| Meegle 任一类型卡片 | `projectKey` | 该项目配置的**全部** work item types；这是为了避免单卡片推进项目共享水位后遗漏其他类型 |
| GitHub repository | `owner/repo` | 该仓库 `updated_at` 在水位后的全部 PR（含 open、closed、merged） |

Web Meegle 使用服务器上的 `meegle workitem query --mql` 与 `+batch-get`，而不是 HTTP `filterWorkitems`：后者不支持 `source_updated_at` 过滤。Web GitHub 使用 REST Search `updated:>=` 后再逐条读取 PR 详情。三种 Web 增量均默认清洗本轮成功快照。

### 5.4 Lark 历史时间回填（不用于增量）

历史 Lark 快照早期没有保存 API 的 `updated_time`。对于**已经存在且 `source_updated_at` 为空**的记录，使用原始 `fields_json` 中的精确字段 `状态记录时间`（毫秒时间戳）一次性回填；不改变原始 payload、`synced_at` 或任何 `*_octo` 表。先预览，再显式执行：

```bash
pnpm --dir server platform:backfill-lark-source-time
pnpm --dir server platform:backfill-lark-source-time --apply
```

该历史命令不再初始化 Lark checkpoint。`状态记录时间` 与“最后修改时间”语义不同，不能用作增量水位。

**新同步记录不使用这个历史回退。** Lark adapter 将 Bitable record 的 `last_modified_time`（兼容旧响应中的 `updated_time`）规范化为 ISO UTC 后写入 `source_updated_at`；API 未返回该值时保持为空并报告为无法建立安全增量水位，不能改用本地 `synced_at` 或 `状态记录时间`。

历史快照不参与 Lark 增量时，先显式切换 checkpoint 到当前时刻前 5 分钟，再开始增量同步：

```bash
pnpm --dir server platform:reset-lark-incremental --scope BASE_ID/TABLE_ID
pnpm --dir server platform:reset-lark-incremental --scope BASE_ID/TABLE_ID --apply
pnpm --dir server platform:sync --only lark --mode incremental
```

`--apply` 会覆盖该 Lark scope 的旧 checkpoint，但不改动任何历史快照；5 分钟重叠用于覆盖切换期间发生的源端修改。首次增量仍会拒绝缺少 `last_modified_time` 的源端记录。

### 5.5 GitHub 增量同步 CLI

GitHub 使用源端 `updated_at` 筛选。GitHub 增量不依赖 `platform-sync.local.json`，而是直接由 `--scope` 指定一个已建立 checkpoint 的仓库。所有同步模式默认清洗成功写入的快照。

```bash
pnpm --dir server platform:sync \
  --only github \
  --mode incremental \
  --scope OWNER/REPO
```

例如同步并清洗 US Odoo 仓库：

```bash
pnpm --dir server platform:sync \
  --only github \
  --mode incremental \
  --scope TWS-lance/odoo_tenways
```

| 参数 | 必填 | 说明 |
| --- | --- | --- |
| `--only github` | 是 | 本节 GitHub 增量必须指定；Lark、Meegle 增量见 5.6。 |
| `--mode incremental` | 是 | 明确使用 checkpoint，而非旧的配置式批量枚举。 |
| `--scope OWNER/REPO` | 是 | 与 `platform_sync_checkpoints.scope_key` 完全一致；格式必须是 `owner/repo`。 |
| `--clean-after-sync` | 否 | 兼容参数；同步默认已清洗本轮成功写入的快照。 |
| `--github-pr-limit N` | 否 | 本轮最大候选数，默认 `100`，上限 `1000`。达到该数时命令失败且不推进 checkpoint；调大后重跑。 |

前置条件：该仓库必须已经有 `platform='github'` 的 checkpoint，且 `watermark_updated_at` 与 `watermark_tiebreaker` 均非空。对历史快照执行过 `platform:init-checkpoints --only github --apply` 后通常即可满足；若历史数据缺少源端更新时间，必须先做一次完整的 GitHub 同步，不能以本地 `synced_at` 作为增量起点。

执行顺序：

1. 读取 `OWNER/REPO` 的 checkpoint，并将 `watermark_updated_at` 回退 5 分钟作为 GitHub 查询起点。
2. 查询 open、closed、merged PR，逐条读取 PR 详情；因此终态变更也会被纳入。
3. 对本轮变更 PR UPSERT 到 `github_pr_syncs`，随后仅清洗这些成功写入的 PR。
4. 所有详情读取、快照写入和可选清洗均成功后，按最大的 `updated_at + zero-padded pull_number` 推进 checkpoint，并清除 `last_error`。

失败时不会推进 `watermark_updated_at`：找不到 checkpoint、checkpoint 没有安全水位、GitHub 请求失败、PR 详情没有有效 `updated_at`，以及查询结果达到 `--github-pr-limit` 都会写入 `last_error` 后退出。已成功写入的快照不会回滚；下次会以旧水位加 5 分钟重试，因此 UPSERT 与清洗必须保持幂等。

### 5.6 Lark 与 Meegle 增量同步

现有 bulk sync 仅用于历史初始化，并保留其活跃状态筛选。增量命令不复用该筛选：终态记录同样会 UPSERT；每个 scope 扫描与清洗全部成功才推进自己的 checkpoint。多个 Lark Base 或 Meegle project scope 时，前一个 scope 失败会写入其 `last_error`，但不会阻断后续 scope；命令结束后整体以非零状态退出。

```bash
pnpm --dir server platform:sync --only lark --mode incremental
pnpm --dir server platform:sync --only meegle --mode incremental

# 只同步一个已配置的 Meegle work item type（例如 Tech Task）
pnpm --dir server platform:sync --only meegle --mode incremental \
  --meegle-work-item-type 66700acbf297a8f821b4b860
```

Lark 增量先将 checkpoint 回退 5 分钟，再使用配置中 `sourceUpdatedAtFieldName` 生成 Bitable `filter`，**由源端筛选后分页读取完整 records**。默认字段名是 `最后更新时间`；它必须是覆盖所有已同步业务字段的 Bitable「最后修改时间」字段。List 请求传 `automatic_fields=true`，返回 record 的 `last_modified_time`（兼容旧响应 `updated_time`）用于本地复核和推进水位；records 随后直接批量 UPSERT，不再按 ID 重复读取。字段名配置错误、源端拒绝筛选公式，或任何 List record 缺少最后修改时间时，命令失败且不推进 checkpoint。Full 同步同样直接消费分页 List records，并在写入前过滤终态。单条和多选同步因输入是明确 record ID，仍按每批最多 100 条调用 `batch_get(automatic_fields=true)`；forbidden、absent 或漏返回记录会使当前操作失败。

```json
{
  "larkBase": [{
    "baseId": "BASE_ID",
    "tableId": "TABLE_ID",
    "sourceUpdatedAtFieldName": "最后更新时间"
  }]
}
```

Meegle 增量同样回退 checkpoint 5 分钟，但执行分为两层：先用 `meegle workitem query --mql` 对每个 work item type 的配置字段执行 `WHERE / ORDER BY / LIMIT`；再只对候选 ID 分批（50 条）执行 `meegle workitem +batch-get`。MQL 同时选择系统字段 `priority`，adapter 读取其 `key_label_value.label`；batch detail 缺少 Priority 时保留同一候选的 MQL 值。batch-get 还按类型显式请求 Tech Team：Tech Task 使用 `field_7c2f56`，Production Bug 使用 `field_26ef68`，Story 不请求 Team；该字段当前只保存在 payload，不投影到独立数据库列或 Web API。普通类型以 MQL 返回的 `updated_at` 作为源端时间：该字段在真实 `+batch-get` 详情中会缺失。Production Bug 则以详情 `work_item_attribute.update_time` 为唯一权威时间。

`sourceUpdatedAtMqlFieldNames` 必须为配置中的每个 type 指定可在 MQL 中查询的时间字段 key（从该 type 的元数据 `field_key` 取得，不是页面显示名）；缺少映射、MQL 返回时间为空、或 `+batch-get` 详情缺少规范源端时间，命令失败且不推进 checkpoint。例如：

```json
{
  "meegle": [{
    "projectKey": "PROJECT_KEY",
    "workItemTypeKeys": ["story", "PRODUCTION_BUG_TYPE_KEY"],
    "sourceUpdatedAtMqlFieldNames": {
      "story": "updated_at",
      "PRODUCTION_BUG_TYPE_KEY": "updated_at"
    }
  }]
}
```

即使两个类型在页面上都显示为“更新时间”，也必须分别配置各自的 MQL 字段 key；Production Bug 的最终水位仍来自其专用 `update_time`。

Octo FE 的 Meegle Sprint 历史使用同一 `meegle_workitem_syncs` 快照链路。需要在 Meegle target 中加入 Sprint type key（Tenways Software R&D 当前为 `642ebe04168eea39eeb0d34a`）及其 `updated_at` 水位字段。数据同步页将该 type 的 scope 投影为独立的 `Meegle Sprint` 数据源卡片，并通过通用 Web 同步动作只执行这个 Sprint scope 的增量同步。Sprint 快照会额外读取语义字段 `description` 与 schedule；Server 将 Sprint 对象从普通工作项列表排除，仅通过 `sprintDetails` 投影描述、状态、起止时间。终态 Sprint 仍保留用于历史页，不能按普通终态工作项清除。

### 5.7 Sprint 归属历史与派生分类

Meegle Sprint 页的历史、图表和分类基于一个两层数据结构，数据来源仅限本地 PostgreSQL 快照，不请求 Meegle：

- **持久化事实层**：`meegle_workitem_sprint_memberships` 表按"每段连续归属一行"保存工作项的 Sprint 区间（`added_at/started_at/finished_at/removed_at` 与来源 `historical_inferred` / `incremental_observed`）。增量同步在每次工作项 UPSERT 的同一事务内关闭旧区间并创建/更新当前区间；数据库用 partial unique index 保证同一工作项最多一条开放归属。历史初始化与后续清洗不得为补齐证据额外请求 Meegle，无法证明的旧 Sprint 归属保持未知。
- **派生分类层（不落库）**：Carryover / Planned / After cycle / Unknown 及 estimated 标记在 API 投影时由 Server 纯函数现算，输入为归属区间与 Sprint 起止日期快照；`item_cycle_tag`、carryover 布尔值等分类结果一律不持久化，规则演进无需刷历史数据。

判定规则：存在更早的、不同的 Sprint 归属且该归属在其 Sprint 结束时未完成（`finished_at` 缺失或晚于结束日，仅 `incremental_observed` 且双方 Sprint 日期完整时判定）→ `carryover`（附带结转来源 Sprint）；推定归属不推导历史 Carryover，一律 `unknown`；非结转时 `added_at <= Sprint 开始 + 24h` 为 `planned`，否则 `after_cycle`，基于推定 `added_at` 计算的结果带 `estimated` 标记；日期证据不足为 `unknown`。FE 只消费投影结果，不从当前 `sprint_id` 猜历史。

存量工作项的归属回填使用幂等命令（默认 dry-run，`--apply` 写入；只补缺失的开放归属，已有归属不改动）：`pnpm --dir server platform:init-sprint-memberships --apply`。API 读取侧同时保留读时惰性推定：当前有 Sprint 但尚无持久化区间的工作项会以 `historical_inferred` 临时投影，因此初始化只影响存储完整性，不影响页面可见性。

### 5.8 独立清洗 CLI

`--mode clean` 不读取任何外部平台，只针对本地 `*_syncs` 表中配置的 scope 重算清洗投影。可用于补跑历史数据或修复清洗规则后回填：

```bash
pnpm --dir server platform:sync --mode clean
pnpm --dir server platform:sync --mode clean --only github
pnpm --dir server platform:sync --mode clean --only meegle
pnpm --dir server platform:sync --mode clean --only lark
```

## 6. 三平台适配要求

### 6.1 Lark Base

- scope 为 `baseId + tableId`，可选 view 作为额外范围。
- 增量使用配置的 Bitable「最后修改时间」字段生成 `filter`，再以 record 的 `last_modified_time`（兼容旧响应 `updated_time`）作为候选源版本和 checkpoint 水位；两者都必须反映全部已同步业务字段的修改。
- 过滤公式由 adapter 作为 URL 查询参数编码；5 分钟重叠与本地时间复核防止分页边界、时钟精度和相同时间戳导致遗漏。hash 跳过未变化写入仍待实现。
- 标题、状态字段由配置指定；未配置时只使用明确的候选字段回退，不猜测业务字段。
- 权限丢失、记录删除、view 过滤变化只能标记失效，不能立即删除历史快照。

### 6.2 Meegle Work Item

- checkpoint scope 为 `projectKey/workItemTypeKey`；User Story、Tech Task 与 Production Bug 分别维护和使用自己的水位。新增类型只需初始化该类型的 checkpoint，不得复用旧项目级 checkpoint。
- 先读取类型/状态元数据，再读取 work item；动态 `field_*` 只可位于 metadata resolver 或明确的兼容映射层。
- 增量先按 `sourceUpdatedAtMqlFieldNames[workItemTypeKey]` 的 MQL 字段 key 筛选、排序、分页，同时选择 `priority`，再分批读取 `+batch-get` 详情。Priority 取 MQL 枚举 label；详情缺少该值时保留 MQL 投影，普通 upsert 在可选清洗之前写入，清洗不重算或清空它。普通 Meegle work item 使用 MQL `updated_at`（详情未返回该字段）；Production Bug（由 `MEEGLE_WORKITEM_TYPE_KEY_PROD_BUG` 配置）使用 `fields.work_item_attribute.update_time`。adapter 将秒/毫秒时间戳规范化为 ISO UTC 后写入 `source_updated_at`；缺失时保持为空，不能用 `synced_at` 或其他业务字段补齐。
- 对历史空值可先预览、再回填并初始化空 checkpoint：`pnpm --dir server platform:backfill-meegle-source-time`，确认后追加 `--apply`。
- 已有历史快照升级到类型级 checkpoint 后，执行 `pnpm --dir server platform:init-checkpoints --only meegle --apply` 创建缺失的 `projectKey/workItemTypeKey` 记录；旧项目级 checkpoint 保留但不再读取。
- 若历史快照未返回 `updated_at`，该 project 的 checkpoint 仍不可作为安全增量水位；必须通过源端详情补拉取得 `updated_at` 后才可初始化。
- 详情补拉应只针对增量候选对象，并保留限流、429 重试和商业额度错误的区分。
- Sprint、Version、System、Bug 等展示关联字段属于清洗/投影层，不能覆盖原始源端 payload；现有 `field_*` 兼容映射集中在 `server/src/application/services/meegle-cleaning.config.ts`。
- 当前相关人只从详情 payload 的精确路径 `fields.work_item_attribute.role_members` 清洗到 `meegle_workitem_role_members`。稳定身份使用 role/member key，display name 做 trim，email 不持久化。同一成员跨角色分别保留；同一角色内重复成员只保留第一次出现的位置。
- 增量详情缺少 `role_members` 路径时保留已有关系；明确返回空数组时清空；观察到非法结构时该工作项清洗失败，当前 scope checkpoint 不推进。标量清洗和关系替换在一个 PostgreSQL 事务内完成。
- Platform Data API 按当前页完整工作项复合键批量读取相关人，返回按角色分组的 `relatedPeople` 和 `{ memberKey, name, roleNames }` 筛选选项。`relatedPerson` 多选按任一稳定 member key 匹配；`subscribed=true` 只在 Server 内从 Web 会话解析当前用户的 `meegleUserKey`，不把该 key 返回 FE。两个人员条件使用独立半连接，因此手选相关人组内 OR、与 Subscribed 按 AND 组合；查询使用 member-leading 索引，不解析 `payload_json`。
- FE 把“负责人”与“相关人”分列展示；普通列表/看板显示当前角色成员，Sprint 工作项列明确命名为“当前相关人”。Meegle 列表的 `Subscribed` 快速过滤与右侧状态/日期自定义过滤以及 Sprint、项目、优先级、相关人标签过滤在同一服务端请求中组合。空关系显示 `-`，不回退到负责人，也不提供相关人排序或分组。

### 6.3 GitHub Pull Request

- scope 为 `owner + repo`。
- 范围必须明确包含 `open`、`closed`、`merged`；新版设计不得以含义不完整的 `all` 命名掩盖范围。
- 使用 PR `updated_at` 作为主增量版本，并在相同时间戳下使用 PR number 作为并列游标。
- 每个候选 PR 拉取详情后保存 `merged_at`、分支、描述和 Meegle ID 关联；`merged_at` 非空时展示状态规范化为 `merged`。
- 处理分页上限、归档 PR 的回补以及状态转换，不得只依赖当前 open 列表。

## 7. 清洗设计

清洗逻辑统一收敛到 `server/src/application/services/platform-sync.service.ts`。CLI 同步完成后必定调用每个平台独立的函数；`--mode clean` 复用同一组函数，不再读取外部平台。

```text
syncMeegle...  -> cleanMeegleWorkitems(...)
syncGitHub...  -> cleanGitHubPullRequests(...)
syncLark...    -> cleanLarkBaseTickets(...)
```

清洗函数规则：

- 只读取对应的 `*_syncs` 平台快照表。
- 只写入专用清洗投影；Meegle 可写 `meegle_workitem_syncs` 的标量清洗列和其规范化子表 `meegle_workitem_role_members`，不得改写原始 `payload_json` 或覆盖未经清洗的源端字段。
- 接受单个对象键或对象键列表，因此与单个更新、多选更新、增量批量共用。
- 比较目标清洗列与本轮计算结果，未变化时跳过更新，支持幂等重跑。
- Lark 清洗输入按复合键批量读取，投影按最多 500 条执行一次 `UPDATE ... FROM VALUES`，不逐条 SELECT/UPDATE。
- Meegle 标量清洗和同一工作项的相关人删除/插入共用事务；未观察到 `role_members` 时不触碰旧关系，明确空关系时原子清空。
- 清洗错误会使当前 platform/scope 命令失败，增量模式不会推进 checkpoint；Meegle/GitHub 会继续尝试后续对象，Lark 的当前数据库批次则整体失败。

`clean-meegle-sync-snapshots.ts` 仅保留为项目 `4c3fv6` 的旧历史清洗入口；日常使用 `pnpm --dir server platform:sync --mode clean --only meegle`。两者都保留原始 payload，并从本地快照重算 Meegle 标量字段和当前相关人关系，不访问 Meegle。

三平台清洗的初始职责：

| 平台 | 清洗输入 | 写入的清洗内容 |
| --- | --- | --- |
| Lark | 标题、状态、共享链接、创建/更新时间与原始字段 JSON | 基础展示投影，以及 Ticket 编号、Issue 类型、需求人、负责人、紧急度、创建时间、详情描述、Meegle 链接、Lark 消息链接；需求人读取 Lark 字段 `需求人`，紧急度只读取 Lark 字段 `紧急度` |
| Meegle | 标题、类型/状态、Priority、子阶段、Sprint、Version、System、Bug、Current owner、`role_members` | 基础展示投影；Priority 读取 MQL 系统字段 label，负责人只读取 `current_status_operator`；相关人规范化到独立当前关系表，不从相关人推断负责人 |
| GitHub | PR 标题、状态、分支、Meegle ID、作者、合并人、requested reviewers、labels、创建时间 | 基础展示投影；合并人只读取 GitHub `merged_by.login`，`reviewers` 表示当前请求评审人，不推断已完成评审人 |

## 8. 认证、安全与可观测性

- 浏览器永不向 server 发送原始 cookie；授权码只能一次性使用。
- token 只保存在 server 受保护的存储中；本地 JSON 配置不得包含 token、cookie、密码或私钥。
- 当前 CLI/Worker 输出或记录 `listed`、`skipped_inactive`、`synced`、`cleaned` 与安全失败摘要，不记录原始敏感 payload。Worker 每次领取 schedule 时记录 `PLATFORM_SYNC_SCHEDULE_STARTED`，并在所有结果分支记录 `PLATFORM_SYNC_SCHEDULE_FINISHED`；结束日志包含 `status`、`durationMs` 和可选 `errorCode`，两条日志共享同一 `actionRunId`。
- `run_id`、运行状态、触发来源、心跳和 `stale` 已持久化；`changed`/`unchanged`、精确耗时和统一平台错误码仍待完善。
- 失败重试、速率限制、认证过期与权限拒绝必须使用可区分的错误码。

## 9. API、CLI 与调度

- HTTP 接口使用 DTO 校验和 `{ ok, data, error }` 结构，提供单个、多选、批量同步和可选 `cleanAfterSync`；Web 平台同步卡片已接入基于 checkpoint 的增量模式、scope lease 与 `platform_sync_runs` 审计。
- CLI 保留 `--only`、`--user-id`、`--config`，并提供 `--mode full|incremental|clean`：full/incremental 默认同步加清洗；clean 只清洗本地快照。GitHub incremental 额外要求 `--scope owner/repo`；Meegle incremental 可选 `--meegle-work-item-type TYPE_KEY` 只运行该类型的独立 scope；clean mode 不接受 `--scope`。
- 定时 Worker、Web 与 CLI 调用相同的 coordinator/service，不复制平台请求逻辑；Server HTTP 进程不运行业务 `setInterval`。
- full 与 CLI incremental 模式均隔离各配置 target；某一 target/scope 失败后仍会继续其它 target。Web Lark 多 scope 同步会并行执行，每个 scope 独立记录 checkpoint 失败；失败 scope 不得推进自身 checkpoint。

## 10. 迁移、测试与验收

实施顺序：

1. 已完成：建立三个 `_octo` 表及一对一复合键；清洗结果只保存在同步表。
2. 已完成：将 `cleanMeegleWorkitems`、`cleanGitHubPullRequests`、`cleanLarkBaseTickets` 收敛到 `PlatformSyncService`，并由 `cleanAfterSync` 触发。
3. 已完成 HTTP：三个平台均有单个、多选、批量 DTO/API；Web 立即同步已使用 checkpoint 增量读取并默认清洗，运行审计和 scope lease 已接入。
4. 已完成：建立 checkpoint schema，并接入三平台的 CLI 增量代码路径；GitHub/Meegle 可从历史快照初始化 checkpoint，Lark 必须使用显式 reset 命令建立新的增量起点。Meegle 按 `projectKey/workItemTypeKey` 初始化三类独立 checkpoint；旧项目级 checkpoint 不再使用。GitHub 已完成本地测试，Lark 依赖源端返回 `last_modified_time`，Meegle 仍待真实授权环境验证。
5. 已完成：CLI full/incremental 默认清洗，`--mode clean` 支持在不访问源端的情况下重算已配置 scope 的本地清洗投影。
6. 已完成：独立 scheduler Worker、配置 schedule、scope lease、Web/CLI/Worker run audit、临时失败退避和 PM2 独立进程部署。
7. 已完成：Meegle 当前相关人规范化关系表、事务化增量清洗、memberKey 筛选、Platform Data API 与 FE 普通列表/看板/Sprint 当前关系展示；历史数据可由 PostgreSQL-only clean 入口重建。
8. 待完成：source hash、webhook、blocked schedule 管理 UI 与安全的周期性 full/reconcile。当前 full 范围仍不完整，不进入定时调度。

验收至少覆盖：

- 重复运行不改写未变化快照。
- 源端变更、终态变更、删除/权限丢失均可最终反映。
- `_octo` 表只包含 Octo 本地数据，平台清洗字段只存在于 `*_syncs` 表。
- 单个、多选与增量批量三种模式的同步/清洗结果可独立追踪。
- 中断、分页失败和重试不会漏数据或错误推进 checkpoint。
- 三个平台均有真实授权环境的端到端读取验证；mock 测试不作为外部平台连通性证明。

## 11. 待决策项

- Lark Base 与 Meegle 的更新时间筛选、排序和 webhook 能力。
- GitHub 使用 REST、GraphQL、CLI 还是 webhook 作为主要增量通道。
- 每个 scope 的频率、重叠窗口、全量校验周期与保留时长。
- 三张 `_octo` 表的首批字段、清洗版本策略与本地数据权限。
- `stale`、删除和权限丢失的展示与人工确认规则。


### Odoo.sh 业务同步与通用消息发送

两个独立任务统一在 `server/config/platform-sync.local.json` 的 `scheduler.tasks` 配置：`odooSh` 刷新构建并生成完整消息，`messageDelivery` 从 PostgreSQL 通用队列发送消息。两者受 `scheduler.enabled` 总开关控制，目前由 Server 托管，与已有 platform-sync-worker 中的 Lark/Meegle/GitHub 调度共享配置但不重复执行。修改后重启 Server 生效。

Odoo 业务事件保留在 `odoo_sh_build_notifications`，完成正文生成后标记 `queued`；实际发送状态进入 `message_outbox`，发送 Worker 不依赖 Odoo 字段。其他业务可写入相同的 Lark 文本消息契约，本次未迁移其他发送链路。首次构建基线静默、业务事件转消息的事务边界、旧通知与不确定结果处理见 [生命周期](../ai-dev/lifecycle/current-system-technical-objects.md) 和 [任务台账](../tasks/platform-sync/2026-09-13-odoo-build-sync-and-message-delivery-workers.md)。

Odoo 构建通知环境由 `scheduler.tasks.odooSh.notificationEnvironments` 控制，默认 `["eu"]`。EU / UK / US 数据仍全部同步；禁用环境不生成待发送消息，发送 Worker 启动前由 Odoo 生产端取消禁用环境已入队且尚未领取的消息。已发送、发送中、失败和结果未知的投递记录保留；重新启用环境不补发已取消或被抑制的历史事件。修改配置后需重启 Server。

DevOps 登录失效和 Odoo.sh 定时同步连续失败共用 `scheduler.tasks.odooSh.authFailureNotification` 的开关、群和接收人。以下配置启用两类告警。

```json
{
  "enabled": true,
  "chatId": "oc_a50cf5c83845e52e007b0394ad3e4470",
  "recipientGithubLogins": ["uynil"]
}
```

`chatId` 可指定其他群，省略时继承 Odoo.sh 群。`recipientGithubLogins` 是已有 Octo 用户绑定的 GitHub 登录名数组，例如 `uynil` 对应 Ben Lin，可配置多人，空数组只通知群。接收人缺少有效绑定时仍发送群通知并记录安全诊断。未配置时两类告警默认关闭。启用需要 `scheduler.enabled`、`odooSh.enabled` 和该项 `enabled` 同时开启，实际投递还需要现有 `messageDelivery` 启用及 Lark 应用凭据。

在 `scheduler.tasks.odooSh` 下设置 `syncFailureThreshold` 可调整连续失败轮数，默认 3，必须是正整数。按默认 30 分钟间隔，从首次失败到第三次失败约 60 分钟。EU、UK、US 独立计数，同轮达到条件的区域合并通知。部署环境和区域写入正文，按本轮追踪 ID 检索 Server 日志。持续失败跨重启仅入队一次，定时刷新成功后再次连续失败可重新告警。单次页面请求不参与计数。鉴权被拒绝时保留即时登录告警，该区域当轮不重复发同步告警。

Server 启动及每次 Odoo 定时刷新检测鉴权拒绝，将同轮 EU/UK/US 失败合并成一条告警；网络错误和上游 5xx 不触发登录失效通知。每个会话、每个群只入队一次，重启不重复；更换会话后再次失效会生成新告警，不定期催办，也不因接收人列表修改补发。配置按启动时读取，修改后需重启部署了新版代码的 Server。当前实现及本地/部署验证边界见[任务记录](../tasks/platform-auth/2026-11-02-odoo-devops-session-rejected.md)。


Shadow 最终分析前会复用 Wiki 问答的召回与重排，关联最多3篇 Wiki 及相关原始证据；检索失败仍基于聊天分析，并展示“Wiki 不可用”。Wiki 问答与 Shadow 的候选召回上限由 `WIKI_QA_RECALL_LIMIT` 共用，默认20，允许整数1–100；重排Top5、最终最多3篇不变。服务端/Worker 配置相同值后重启对应进程。Wiki 根目录和重排模型沿用现有 Wiki 配置，正式“问题总结”本轮不增加 Wiki 检索。一次成功 Shadow 分析通常包含问题提取、重排、最终分析三次模型调用，处理耗时包括这些阶段。
