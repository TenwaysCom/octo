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

审批摘要另含 `serialNumber, requestType, system, applicant, requester, department, currentNodes, startedAt, endedAt, linkState, ticketCount, workItemCount`。申请人、需求人及处理人为来源 open ID，多位需求人用逗号分隔。标题取获准的表单描述首行或编号。审批更新时间取可见来源数据中最近的事件时间。`linkState` 按可见 Ticket 判断，优先 `needs_review`，其次 `linked` 或 `unlinked`。无权读取 Ticket、无快照或尚缺历史核对而无法判定时为 null。

- `supportLink` 是详情顶层的支持群工单链接（Lark System Support Group Ticket Link (URL Only)）。有 `form` 读取权时返回审批快照中的填写值或 null（未填写）。无权时省略，旧版也可能省略，客户端不能据此推断未填写。内容可能是普通文本，打开前须校验目标。此字段参与可见详情的 `revision`，仅供人工核对，不进入列表、关系查询、关键词索引或 AI 白名单，不触发关联。
- `form` 为已清洗的键值对象。新功能关注 `background, painPoints, goal, expectedBenefits, solution`。配置调整关注 `reason, adjustment`。共有可选字段包括 `impact, urgency, expectedDelivery, processChange, affectsOthers`。期望日期由表单提供，不表示研发排期。登录邮箱字段不开放。
- `tasks[]` 含 `taskId, node, handler, status, startedAt, endedAt`。`timeline[]` 含 `id, taskId, action, handler, time, opinion`。`comments[]` 含 `id, author, time, content`。多人处理保留多个节点，独立留言不并入审批意见。
- `attachments[]` 含 `attachmentId, name, mimeType, size, ownerType, ownerId`。归属 `form | timeline | comment` 对应表单控件 ID、动作 ID、留言 ID。来源缺少类型或字节数时为 null。只使用当前实例的附件接口。服务端重新读取归属与临时地址，签名失效后重新取源一次。
- `revision` 是获准详情的内容摘要，排除同步时间与签名。重新引用前核对权限与版本。`aiAllowedFields` 仅列明确获准的字段路径，如 `form.goal`。空数组表示没有允许引用的字段。不得将整份响应、附件、留言或其他单据自动发送给模型。

## 关联与验收样例

`confirmed[]` 每项含 `target` 摘要及 `paths[]`。直连路径的 `via` 为空数组，间接仅经一张已确认 Ticket。`evidence` 为依据数组，`historical` 表示路径依赖历史补查。台账当前指定用 `approval_number` 判断。`candidates[]` 额外含 `reason`，不参与路径展开、会话汇总或状态判断。

日常证据为 `approval_number` 和 `ticket_meegle_link`。历史补充为 `support_topic, ticket_description_topic, meegle_record_link, meegle_topic`。同一目标按完整身份去重，保留每条路径。显式记录回链优先，话题必须同群且唯一。没有明确单号的新审批独立保留，即使借用旧话题也不补查。更正台账后按下次 Ticket 同步结果计算关系。

以下均为虚构数据。以请求体 `{"ref":{"kind":"lark-approval","tenantKey":"tenant","approvalCode":"definition","instanceCode":"1"}}` 为例，一条间接结果如下。

```json
{
  "target": {
    "ref": {"kind":"meegle-workitem","projectKey":"project","workItemTypeKey":"story","workItemId":"1"},
    "displayNo":"1","title":"Item","status":"Open","sourceUrl":null,"updatedAt":null
  },
  "paths": [{
    "via":[{"kind":"lark-ticket","baseId":"base","tableId":"table","recordId":"record"}],
    "evidence":["approval_number","ticket_meegle_link"],"historical":false
  }]
}
```

[可执行的 HTTP 场景](../../server/src/modules/platform-data/approval.controller.test.ts) 使用以下四组脱敏输入，工作台可据此联调。

| 场景 | 入口与前提 | 预期 |
| --- | --- | --- |
| 完整 | 实例 1、record、工作项 1 互查 | 各有两个确认目标，审批与工作项经 record 双向可达 |
| 独立 | 实例 2 无明确单号，未纳入历史 | 两组数组为空，来源完整时 ready |
| 待核对 | 将实例 2 纳入历史，话题同时指向 b、c | 两个 ambiguous_topic 候选，没有确认目标 |
| 部分失败 | 从 record 查询，审批快照读取失败 | 保留工作项 1，partial 与 approval_incomplete |

## 本地接入与补全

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
- `scheduler.enabled` 和 `scheduler.tasks.larkApprovals.enabled` 均开启时，现有 `platform-sync-worker` 通过官方 SDK 主动建立 WebSocket 长连接。默认关闭。启动、重连和空闲期间均不自动批查审批。历史由发起时刻严格早于 `historyBefore` 判定，未配置时仅日常精确关联。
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

### 历史补全

历史预览和写入独立于同步。

1. 先对照源平台核实 Ticket 覆盖，特别是已结束的单据。既有 Ticket 批量同步会跳过部分终态记录。先确保目标项目和类型的工作项已同步，避免把缺失的 Ticket 误判为话题唯一命中。
2. 若 Meegle 快照缺少反向字段，在 `preview` 和 `apply` 都追加 `--read-meegle`。命令只补读已知 ID 的映射字段，按类型串行、每批至多 50 条，成功响应中漏掉的 ID 单独重试一次。
3. 核对分界点、分类统计和候选数。`partial` 表示采集批次不完整，拒绝覆盖已有历史。`stale` 表示来源快照带过期标记。另看 `unresolvedTickets`，它单独统计历史已关联 Ticket 中有正向链接却缺少授权范围内工作项快照的数量。这些链接不生成确认关系，也不影响其他已核实的历史证据。
4. 在已获准的隔离库使用 `pnpm --dir server platform:approvals --mode apply`。成功时按来源替换历史证据，重复执行不会追加重复关系。之前命中过的反向字段若在本次读取中缺失，补全会停止并保留原有结果。明确返回空值时才允许清除该字段的旧证据。
5. 修订历史分界、回链来源或历史审批范围后重新预览和补全。审批集合变化或旧记录缺少集合摘要时，查询提示 `partial`，仍保留当前范围内可见的已知关系。日常新增的非历史审批不影响摘要。
