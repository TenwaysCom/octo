# 审批与单据关联只读 API v1

所有路径前缀为 `/api/web/platform-data`。调用方使用当前用户的 Octo Web session。服务端逐次校验有效用户、平台列表角色、租户与本地授权。不要使用 `master-user-id` 代替登录。工作台还需按团队、来源和路径过滤，再计算数量。关联不授予访问权。

## 对象和返回格式

所有标识均为字符串。缓存、去重和下游会话绑定使用完整 `ref`。显示编号只用于检索与展示。

| kind | 其余必填键 |
| --- | --- |
| `lark-approval` | `tenantKey, approvalCode, instanceCode` |
| `lark-ticket` | `baseId, tableId, recordId` |
| `meegle-workitem` | `projectKey, workItemTypeKey, workItemId` |

JSON 成功时返回 `{ok:true,data,actionRunId}`，失败时返回 `{ok:false,error:{code,message,errorCode,errorMessage,actionRunId,layer,module,stage}}`。两个错误字段对含义相同。GET 查询或 POST 请求体可附 `actionRunId`，使用 1–128 位字母数字或 `_.:-`。文件成功时是二进制，追踪编号在 `X-Action-Run-Id`。

- 400 参数错误。401 未登录。403 无入口、租户或筛选字段权限。404 单条不存在、不可见或文件归属不符。503 缺少可用来源快照，或当前文件不可用。错误响应不应当作空结果缓存。
- `sync` 包含 `state, lastSuccessAt, reason`。时间为带时区 ISO 8601，可能为 null。列表及关系查询报告审批上一次手工批量同步完整成功的时间，详情报告当前实例最近一次读取成功时间。事件只更新涉及的单据。若无审批来源权限则不返回其时间。仅新增留言或留言附件不会触发自动同步。展示留言时以详情读取时间说明时效，列表的 `ready` 不能保证已有最新留言。
- `ready` 表示可读范围没有已知缺口。`partial` 保留可见结果，`reason` 分为 `approval_incomplete`、`links_incomplete`、`scope_limited`。未完成首次导入、批量同步中断或有待处理事件时，审批覆盖不完整。缺少主来源快照时按 `unavailable` 处理 HTTP 503。处于降级状态时不得用空列表、零计数判断业务上没有关联。
- `stale / refresh_due` 表示来源快照过期或监听存在缺口。监听断开、心跳超过两分钟、最近一次连续连接起点晚于手工覆盖截止时间，均提示过期。手工模式下沿用两倍 `intervalMinutes` 判断过期，默认 20 分钟。此参数不触发同步。
- 同时遇到缺项与过期时优先报告缺项。台账明确指向授权项目和类型，但目标不在快照中时，受影响的 Ticket、审批以及包含该审批的筛选结果会收到 `partial / links_incomplete`。保留其他可见对象，不回传缺失目标的标识。列表的完整性覆盖全部匹配项。
- 通用摘要含 `ref, displayNo, title, status, sourceUrl, updatedAt`。各平台保留自身状态。跳转不可用时展示编号。缺失或未授权值用 null 或空集合表示。

## 列表与详情

三个 GET 均须传 `tenantKey, approvalCode`。路径参数和查询参数均应独立 URL 编码。

| 方法与路径 | 说明 |
| --- | --- |
| `GET /lark-approvals` | 可选 `q, requestType, system, applicantId, status, startedFrom, startedTo, linkState, limit, offset`。返回 `items, total, hasMore, sync`。默认 20 条，最大 100 条，offset 从 0 开始。发起时间降序，实例标识升序。时间范围左闭右开。 |
| `GET /lark-approvals/{instanceCode}` | 返回平铺的审批摘要，加 `form, tasks, timeline, comments, attachments, revision, aiAllowedFields, sync` 和可选的 `supportLink`。 |
| `GET /lark-approvals/{instanceCode}/attachments/{attachmentId}` | `disposition=attachment` 为默认值。请求 `inline` 时只内联文件头和类型相符的 JPEG、PNG。其他类型按下载处理。读取 `Content-Disposition` 的 UTF-8 文件名。单文件上限 50 MiB。 |
| `POST /related-objects/query` | 请求体为 `{ref}`。返回 `ref, confirmed, candidates, sync`。只读，无业务或会话写入。 |

`q` 按流水号、可见标题、系统及已授权表单内容进行字面包含搜索。组合筛选为 AND。系统多值按逗号分隔的单个值精确匹配。`applicantId` 使用 Lark open ID。`requestType` 取 `feature` 或 `configuration`，`status` 使用来源枚举。

审批摘要另含 `serialNumber, requestType, system, applicant, requester, department, currentNodes, startedAt, endedAt, linkState, ticketCount, workItemCount`。申请人、需求人及处理人为来源 open ID，多位需求人用逗号分隔。标题取获准的表单描述首行或编号。审批更新时间取可见来源数据中最近的事件时间。`linkState` 按可见 Ticket 判断，优先 `needs_review`，其次 `linked` 或 `unlinked`。无权读取 Ticket 或工单来源不可用时为 null。匹配结果仅针对可读快照，结合 `sync` 判断是否完整。

- `supportLink` 是详情顶层的支持群工单链接（Lark System Support Group Ticket Link (URL Only)）。有 `form` 读取权时返回审批快照中的填写值或 null（未填写）。无权时省略，旧版也可能省略，客户端不能据此推断未填写。内容可能是普通文本，打开前须校验目标。此字段参与可见详情的 `revision`，原文不进入列表、关联结果、关键词索引或 AI 白名单。Octo 用快照内的链接核对话题，查看或复制链接不产生写入。
- `form` 为已清洗的键值对象。新功能关注 `background, painPoints, goal, expectedBenefits, solution`。配置调整关注 `reason, adjustment`。共有可选字段包括 `impact, urgency, expectedDelivery, processChange, affectsOthers`。期望日期由表单提供，不表示研发排期。登录邮箱字段不开放。
- `tasks[]` 含 `taskId, node, handler, status, startedAt, endedAt`。`timeline[]` 含 `id, taskId, action, handler, time, opinion`。`comments[]` 含 `id, author, time, content`。多人处理保留多个节点，独立留言不并入审批意见。
- `attachments[]` 含 `attachmentId, name, mimeType, size, ownerType, ownerId`。归属 `form | timeline | comment` 对应表单控件 ID、动作 ID、留言 ID。来源缺少类型或字节数时为 null。只使用当前实例的附件接口。服务端重新读取归属与临时地址，签名失效后重新取源一次。
- `revision` 是获准详情的内容摘要，排除同步时间与签名。重新引用前核对权限与版本。`aiAllowedFields` 仅列明确获准的字段路径，如 `form.goal`。空数组表示没有允许引用的字段。不得将整份响应、附件、留言或其他单据自动发送给模型。

## 关联与验收样例

`confirmed[]` 每项含 `target` 摘要及 `paths[]`。直连路径的 `via` 为空数组，间接仅经一张已确认 Ticket。`evidence` 为依据数组，`historical` 表示路径依赖历史补查。新查询不返回 `approval_number`。`candidates[]` 额外含 `reason`，不参与路径展开、会话汇总或状态判断。

每次查询直接在获准的来源快照内匹配。列表、详情、三向查询和本地只读预览共用同一套规则。

- `support_topic` 对照审批的 `supportLink` 和 Ticket 的消息链接字段。按字符串核对 `chatid + threadid`，忽略参数顺序和 `thread_position`。Open ID 仅与同类完整标识匹配。拒绝只有群号、重复身份参数、跨群话题及非 Lark 或飞书来源。台账的审批号为空、变化或与链接不符都不影响结果。
- 多次申请可各自关联同一张 Ticket。一个话题命中多张 Ticket 时只返回 `ambiguous_topic` 候选，不自动选最新工单。先判歧再过滤隐藏工单，不因隐藏而将候选升级。候选不用于推导 Meegle 和 AI 会话。
- `ticket_meegle_link` 按工单的工作项链接核对项目、工作项类型和 ID。同一目标按完整身份去重，保留每条授权路径。审批和工作项仅经已确认的同一张可见 Ticket 互查。
- 审批发起时间严格早于 `historyBefore` 时，如果某张 Ticket 缺少可用的消息链接，可以检查该票早期描述中的话题（`ticket_description_topic`）。工单清洗列 `lark_message_link` 可能来自描述，查询区分原字段和描述。历史单还可核对工作项的记录或话题回链（`meegle_record_link`、`meegle_topic`）。记录链接优先。回链不会沿同一 Ticket 传递给新审批。

以下均为虚构数据。以请求体 `{"ref":{"kind":"lark-approval","tenantKey":"tenant","approvalCode":"definition","instanceCode":"1"}}` 为例，一条间接结果如下。

```json
{
  "target": {
    "ref": {"kind":"meegle-workitem","projectKey":"project","workItemTypeKey":"story","workItemId":"1"},
    "displayNo":"1","title":"Item","status":"Open","sourceUrl":null,"updatedAt":null
  },
  "paths": [{
    "via":[{"kind":"lark-ticket","baseId":"base","tableId":"table","recordId":"record"}],
    "evidence":["support_topic","ticket_meegle_link"],"historical":false
  }]
}
```

[可执行的 HTTP 场景](../../server/src/modules/platform-data/approval.controller.test.ts) 使用以下四组脱敏输入，工作台可据此联调。

| 场景 | 入口与前提 | 预期 |
| --- | --- | --- |
| 完整 | 实例 1、record、工作项 1 互查 | 各有两个确认目标，审批与工作项经 record 双向可达 |
| 独立 | 实例 2 的话题未命中 Ticket，即使台账填有其编号 | 两组数组为空，来源完整时 ready |
| 待核对 | 实例 2 的话题同时指向 b、c | 两个 ambiguous_topic 候选，没有确认目标 |
| 部分失败 | 从 record 查询，审批快照读取失败 | 保留工作项 1，partial 与 approval_incomplete |

## 本地接入与验证

沿用 `PLATFORM_SYNC_CONFIG_PATH` 或 `server/config/platform-sync.local.json`。在 `scheduler.tasks` 增加一个 `larkApprovals` 对象。该对象绑定当前应用对应的单一租户及定义。Ticket 来源和 Meegle 项目、类型必须在顶层 `larkBase`、`meegle` 中配置。实际值只保存在本地配置。示例日期仅用于演示。

```json
{
  "enabled": false,
  "tenantKey": "tenant",
  "approvalCode": "definition",
  "startAt": "2026-01-01T00:00:00Z",
  "historyBefore": "2026-02-01T00:00:00Z",
  "intervalMinutes": 10,
  "tickets": {"baseId": "base", "tableId": "table"},
  "meegle": [{"projectKey": "project", "workItemTypeKeys": ["story"]}],
  "readers": [{
    "masterUserId": "user",
    "sources": ["lark-approval", "lark-ticket", "meegle-workitem"],
    "fields": ["form", "people", "opinions", "comments"],
    "attachments": ["form", "timeline", "comment"],
    "aiAllowedFields": []
  }]
}
```

- 复用 `LARK_APP_ID` 与 `LARK_APP_SECRET`。审批读取无需个人平台令牌。部署前核实该应用、租户和审批定义的对应关系。每名读者一条授权，按所列来源种类覆盖已配置范围。默认无人可读。文件须同时获准对应表单、意见或留言。撤权应删除对应授权，关闭 Worker 只停止采集。发起时间早于 `startAt` 的存量审批、附件和关联路径也会隐藏。
- `scheduler.enabled` 和 `scheduler.tasks.larkApprovals.enabled` 均开启时，现有 `platform-sync-worker` 通过官方 SDK 主动建立 WebSocket 长连接。默认关闭。启动、重连和空闲期间均不自动批查审批。历史由发起时刻严格早于 `historyBefore` 判定，未配置时只匹配消息链接和正向工作项链接。
- 正式启用前，另行获准后核实应用的长连接接收方式、`approval_instance` 和 `approval_task` 事件订阅、[目标审批定义订阅](https://open.feishu.cn/document/server-docs/approval-v4/event/function-introduction)及读取权限。Octo 不调用订阅写接口，无需开放入站回调。配置的 `tenantKey` 必须匹配事件的 `tenant_key`。同一应用只运行一个接收端，避免跨环境分流事件或覆盖连接状态。连接健康无法证明订阅配置正确。
- 以下命令在仓库根目录运行。先指定隔离的 PostgreSQL、关闭 SSH 隧道并核对配置路径。迁移仅适用于已获准的本地库。命令不代替共享环境发布授权。

```bash
pnpm --dir server build
pnpm --dir server db:migrate
pnpm --dir server platform:approvals --mode full
pnpm --dir server platform:approvals --mode preview
```

默认模式为 `preview`，仅查询本地快照。首次建立基线或向前扩展起点时执行 `full`，从 `startAt` 按 30 天分窗分页重读详情和留言。中断后用 `sync` 续跑。两者均可指定带时区的排他截止时间 `--to`。正式使用事件模式时，先确认监听已连接，再手工建立基线或校准，避免导入与开始监听之间出现空档。

### 事件增量

1. 接收端校验应用、租户和审批定义。按租户、定义和事件外层 `uuid` 去重，向 `lark_approval_events` 写入最小事件元数据后才确认。入库失败返回失败，等待平台重投。已处理记录保留用于去重。
2. Worker 等待 300 毫秒合并通知，每批至多 100 条，按实例读取来源详情。仅完成本批取得的事件，读取期间新到的通知留待下一批。详情带回当时的意见、留言和附件元数据。独立留言不触发同步。
3. 失败实例在 5 秒后重试，以后间隔翻倍，最长 15 分钟。重启后接续未完成事件。每分钟维护一次本地连接心跳并检查本地待处理索引，不请求审批列表、待办或历史详情。
4. SDK 自动重连。重连、接收入库失败等情况可能留下未收到的事件。确认连接恢复后手工执行 `sync` 校准。事件、心跳和单张刷新均不推进手工覆盖截止时间。

### 手工校准与刷新

`sync` 在存在基线时分页核对实例状态、结束时间及在审实例的完整待办集合，另查上次覆盖截止前 5 分钟以来开始的任务，补查短暂节点。[任务查询](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/approval-v4/task/search)按任务开始时间筛选，单用它会漏掉较早开始、刚处理完的待办。

新实例、状态或节点变化才重读详情，按实例去重。详情随读带回当时的意见、留言及附件元数据。未变化的在审和已结束实例均跳过详情。已有快照的留言需要更新时，运维人员可指定实例单独重读。该操作校验当前来源并复用同一把同步锁，保持整批检查点不变。不会从工作台的查询接口触发手工刷新。

```bash
pnpm --dir server platform:approvals --mode sync
pnpm --dir server platform:approvals --mode refresh --instance-code "$INSTANCE_CODE"
```

批量命令失败时再次执行 `sync` 重试。分页缺失、来源失败、摘要与详情不一致时保留上次完整成功水位，查询提供缺口提示。中断的全量从原分窗和分页位置续跑，推进截止时间前补查中断期间已经读过的实例。校准只能恢复来源仍保留的变化。

### 批查最近三小时的变化

直接查询本地快照。需要修复覆盖缺口时，另行手工校准。

```bash
pnpm --dir server platform:approvals --mode changes --hours 3
pnpm --dir server platform:approvals --mode changes --hours 3 --to 2026-03-01T13:00:00+08:00
```

`changes` 为本地只读操作。`--hours` 默认 3，`--to` 在事件模式下默认为当前时间，手工模式下默认为上次成功覆盖的截止时刻。时间区间为 `[from, to)`。按实例发起和结束、节点开始和结束、通过、转交、退回、加签、撤销及删除等流程事件时间筛选，排除独立留言、抄送和本地写入时间。每张审批返回一行，按窗口内最后一次变化时间倒序。结果仅供获准操作此来源的人员使用。

- `items[]` 包含 `instanceCode, serialNumber, status, changedAt`。状态是当前快照状态。历史窗口只限定变化时间。
- `total, from, to, watermarkUpdatedAt, partial, stale` 说明数量和覆盖情况。无手工基线时，事件模式返回 `watermarkUpdatedAt=null, partial=true`，手工模式报 `APPROVAL_SYNC_REQUIRED`。超出已覆盖范围或存在事件积压时 `partial=true`。过期判断同上。此时不要据空结果断言没有变化。

### 动态关联与只读核对

- 已有三类来源快照时无需重采、回填或启动额外 Worker。新增、更正、移除链接后，来源快照更新，下一次查询即可看到变化。未发生来源同步时不会读到外部平台的新值。
- `pnpm --dir server platform:approvals --mode preview` 从已配置范围的全部可用审批计算 `linked`、`needsReview`、`byTopic`、`byDescription`、`withMeegle` 等统计。`unresolvedTickets` 计入已关联且有明确正向工作项链接、但缺少对应授权范围内工作项快照的 Ticket。来源缺项与过期要单独核实。
- 仅在有授权且需要诊断历史回链字段时为预览追加 `--read-meegle`，按现有映射读取已知工作项。诊断结果仅供本次预览，在线查询只读数据库。测试环境不启动审批 Worker，不订阅事件。
- 此版本不使用旧的 `lark_approval_history` 数据，保留已有表以便回退。旧写入命令 `--mode apply` 不再接受。没有新增表、迁移、关联检查点或定时任务，不修改 `fields_json`，不回写 Base。
