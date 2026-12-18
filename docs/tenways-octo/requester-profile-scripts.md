# 当前提问人画像：数据、API 与手工运行

Octo Server 负责取数、提炼、校验和保存。DSH 读取当前画像，处理人可以把选中的特点带入工单会话草稿。每位提问人在一个来源范围内只有一份当前画像，保存在 `requester_profiles` 表。查看画像、查看依据或添加到草稿均不会触发重新生成。

本文前半部分描述本地候选版本。此前 PR #203 的发布记录见文末。取消自动失效和新版提炼规则尚未部署，不会自动替换已有画像。

## 如何生成新版画像

默认按人取最近最多 30 张工单。需要固定画像时，关闭月度任务，手动生成一次并保存。再次生成前继续使用已有结果。短标签和完整观察在同一次提炼中产生。

| 目标 | 操作 | 数据与写入边界 |
|---|---|---|
| 先看选人和范围 | `profile:refresh` 指定配置、目标库文件和提问人或 Top N | 从指定库读取，默认不调用模型、不写入 |
| 按配置直接生成 | 同一入口显式加 `--model --apply` | 将经过处理的文本发送给 Octo 配置的 Ticket Summary 模型服务，写回所选库。执行脚本的机器不决定来源环境 |
| 先在本地提炼、复核 | `profile:export` 只读导出，按下文的离线流程准备分析报告和预览 | 原始身份、来源引用和指纹只保留在受控私有文件。交给模型的内容限于脱敏材料。可在独立分析会话中生成，按同一套结构和证据规则校验 |
| 写入已核对的离线结果 | `profile:refresh` 指定同次来源包、快照、分析报告，先验证，再加 `--target source --apply` | 无需再次调用模型。对照目标库的实时来源、提问人和讨论进行写入前复验。来源变更时重新导出、分析和复核 |

正式数据只在明确把数据来源指向正式库时用于取数。此前导出的历史快照不能代表当前正式状态。离线结果需有匹配的输入指纹、覆盖、证据索引、实际模型和生成时间，仅一组短标签无法导入。脱敏快照的本机验证见下文 `--target snapshot`，不能将本地快照指纹替代为正式来源指纹。

## 当前记录

唯一键为 `(scope_key, requester_id)`。`scope_key` 是部署明确配置的 Lark 应用/租户及资料范围命名空间，本版对应一张已配置的 Base/Table；姓名不是身份键，提问人也不要求登录 Octo。

当前行保存 `result_json`、覆盖、来源指纹、输入指纹、真实生成时间、资料截止时间、实际模型、方法版本和最近更新状态。至少一条新特点有效时，将有效特点及隔离的失败特点原子保存；合法空输出（有效和失败特点均为零）仍可成功保存。画像按生成时的提问人保存。历史工单新增、修改、删除、改归属或讨论变化都不会撤下、转移或重写已保存的画像。刷新或导入失败时保留原结果。旧任务不得覆盖新结果。当前行还保存最近选中和已处理的定时月份，用于月度防重和重启恢复；这些值覆盖更新，不形成历史记录。

`result_json` 仅包含：

```text
schemaVersion: 1
claims[]: id, kind(communication/needs/behavior), summary?, statement, scope?,
          basis, status, evidenceIds, counterEvidenceIds
failedClaims[]: 默认[]；每项为 id、claim(该条原始JSON)、errors[]
                errors仅含安全stage/errorCode及可选issues，不含actionRunId
evidence[]: id, ref(Base/Table/Record), ticketTitle, ticketNumber?, kind,
            role, createdAt?, excerpt, messageId或fieldPath, version, eventKey
limitations[]: 默认[]，仅程序根据真实资料缺口生成
```

单条特点的字段、角色、引用或独立事件校验失败时，原始 JSON 和安全诊断写入 `failedClaims`，其余有效特点仍按原规则严格校验。失败特点不作为事实或依据，不进入 `claims` 或公开展示。显式 `full` 还保留分块阶段失败，使用 `chunk-1:C5` 等程序编号区分；分块加最终阶段可能保留超过20条失败特点，每次模型输出仍最多20条。

若本次没有有效特点且 `failedClaims` 非空，只用原子 JSONB 更新当前数据库行的 `failedClaims` 和最近失败状态（`PROFILE_CLAIM_VALIDATION_FAILED`），保留现有有效结论、依据、覆盖、来源、指纹及生成元数据。没有有效旧结果时只保存诊断行，生成元数据为空；该行不属于当前有效画像，列表和 GET 均不可见。

没有 improvements、历史列表、实时统计或完整聊天。依据自带显示和定位所需的信息，弹窗不依赖历史接口。limitations 仅保留图片/附件未读、讨论缺失或完整性未知、本人原文不足等真实限制；分块、缓存、模型运行过程不进入画像正文。

## 读取接口

```text
GET /api/web/requester-profiles/:requesterId
```

需要 Octo Web Session 和平台列表权限。来源由 Server 配置决定，不接收 record/base/table/scope 查询参数，不查询历史或统计，不触发 LLM。配置来源撤销或与记录不匹配时拒绝读取。没有已保存的成功结果时返回 `404 PROFILE_NOT_FOUND`。

成功响应为 `{ok:true,data}`；data 是当前结果加生成元数据：requesterId、sourceScope、generatedAt、sourceObservedAt、model、methodVersion、coverage、schemaVersion、claims、evidence、limitations、lastUpdate。内部完整来源指纹清单、`failedClaims` 和运行锁不通过接口返回。公开 GET 保持既有成功结果 JSON 形状，只返回有效 `claims`；只有诊断的记录仍返回 `404 PROFILE_NOT_FOUND`。本轮无需 DSH 接口或页面改动。

DSH 默认使用此接口；原历史与统计 UI 保留，继续使用工作台既有资料。只有显式本地预览可以设置 `requesterProfiles.previewFilePath` 读取私有脱敏 artifact。

## 来源与任务配置

在现有平台同步配置的 `larkBase` 中包含该来源，再添加可选任务配置：

```json
{
  "larkBase": [{"baseId":"<base-id>","tableId":"<table-id>"}],
  "scheduler": {
    "enabled": false,
    "tasks": {
      "requesterProfiles": {
        "enabled": false,
        "mode": "incremental",
        "scopeKey": "<lark-app-and-tenant/source-namespace>",
        "baseId": "<base-id>",
        "tableId": "<table-id>"
      }
    }
  }
}
```

这是片段，合并到已有配置，不覆盖其他任务。任务默认关闭；配置存在且来源获准时，手工生成和 API 读取仍可使用，不要求先开启调度。

## 分析模式

默认使用 `incremental`。每次根据提问人最近创建的最多 30 张工单重新生成当前画像，不把旧画像拼接成新证据。工单创建或提问时间倒序排列，并以来源复合键打破并列；时间缺失的记录稳定排在末尾，不以同步时间代替。

| 模式 | 输入范围 | 字符预算 | 模型调用 |
| --- | --- | --- | --- |
| `incremental`，默认 | 最近最多 30 张工单 | 实际主提示词和证据 JSON 合计最多 120000 字符 | 一次直接生成，无分块汇总 |
| `full`，显式选择 | 全部已收录历史 | 每块最多 30 张、60000 字符；最终汇总上下文最多 180000 字符 | 分块数加一次最终汇总 |

近期样本超出 120000 字符时，从较旧工单开始整张移除，保留的工单包含其全部已保存文字证据。实际覆盖数和样本范围由程序记录。最新一张工单单独仍超限时直接报错，不截断聊天，也不自动改为分块或全量模式。字符预算不是 token 数量。

手工刷新命令用 `--mode incremental` 或 `--mode full` 选择模式，显式参数优先；未指定时使用任务配置。Worker 同样使用 `scheduler.tasks.requesterProfiles.mode`，配置缺省为 `incremental`。离线 export、analyze、publish 不读取任务配置，未指定模式时使用 `incremental`。分析模式不改变调度开关。

显式全量示例：

```sh
node dist/scripts/refresh-requester-profiles.js \
  --config "$RP_CONFIG" --database-env-file "$RP_DATABASE_ENV" \
  --top 3 --mode full --model --apply
```

模式、窗口策略和提示词影响结果复用。切换模式后的手工刷新不能把旧模式结果当作输入无变化。保存仍只有一份当前画像；有有效特点的部分结果可替换当前结果，全部特点失败时仅更新隔离诊断并保留旧结果。新一轮只核验本次输入。工单移出窗口不影响已有画像。

## 手工运行一人

从 Octo 根目录执行 `pnpm --dir server build`。后续命令在 `server/` 目录执行，或使用 `pnpm --dir server profile:refresh`。

```sh
RP_CONFIG=/private/path/platform-sync.json
RP_DATABASE_ENV=/private/path/database.env
RP_REQUESTER_ID='<original-requester-id>'
```

数据库文件包含 `POSTGRES_URI` 或 `DATABASE_URL`。明确传入文件时，数据库及 SSH 连接只使用该文件配置；缺少 URI 直接失败，不回退进程默认库。模型仍沿用 Octo 的 Ticket Summary provider/model 配置，不能通过打印环境文件检查凭证。

默认只读取材料并给出计划，不调用模型、不保存结果或创建画像表：

```sh
node dist/scripts/refresh-requester-profiles.js \
  --config "$RP_CONFIG" --database-env-file "$RP_DATABASE_ENV" \
  --requester-id "$RP_REQUESTER_ID"
```

需要实际生成并写当前记录时，明确添加 `--model --apply`：

```sh
node dist/scripts/refresh-requester-profiles.js \
  --config "$RP_CONFIG" --database-env-file "$RP_DATABASE_ENV" \
  --requester-id "$RP_REQUESTER_ID" --model --apply
```

手工生成和应用离线结果会等待同一来源的画像锁，拿到锁后才开始处理；正在等待时，标准错误输出会提示 `status=waiting`、`stage=server.requester_profile.lock_wait`。只有实际处理完成才返回 `applied` 及计数。月度 Worker 不排队，锁被占用时跳过本次轮询。

`--top N` 自动向 stderr 显示每位提问人的开始和结束进度，不增加开关。在线处理显示原始人员字段里的姓名，缺失时回退 requester ID；结束包含成功、复用、部分成功、失败、跳过或计划结果及耗时。单人 `--requester-id` 的输出保持。等待来源锁时仍先显示原有 waiting 提示，拿锁后开始逐人进度。stdout 仍只有原有最终 JSON，因此重定向 stdout 不会混入这些提示。

提示示例（姓名及ID为占位值）：

```text
[1/20] 开始 张三 (ou_example)
[1/20] 结束 张三 (ou_example) · 复用已有画像 · 0.4秒
```

新增姓名映射只供本次命令进度使用，不参与模型输入、指纹、画像、脱敏导出或共享应用日志；终端控制字符会被处理。脱敏离线导入中缺少真实姓名时使用 requester ID。离线应用前仍先做整批文件预校验，预校验失败作为开始逐人处理前的批次错误；不为提示改变零写入门禁。进度回调出错不改变生成和保存结果，原有批次错误处理规则保持。

首次应用会确保画像表结构。模型在数据库事务外运行，完成后复验受控来源版本再保存；输入无变化且当前 `failedClaims` 为空时可复用原结果及生成时间。当前仍有隔离特点时，普通手工 `--model --apply` 再次执行会跳过结果复用和部分结果缓存，按原模式重新生成；默认 incremental 仍只有一次调用，不增加失败者选择参数或自动修复调用。本人角色和独立事件根据来源校验，不由模型填写。工作目录内的中间材料按本轮临时目录处理并清理，不保留业务 run 历史。

模型请求通过现有网络配置。若本机依赖已配置的代理，可在命令前设置 `NODE_USE_ENV_PROXY=1`；实际模型、缓存、结构校验与真实调用分别记录，不能将缓存回放算作新的生成。

## 导入已验证的离线结果

既有 `profile:export`、`profile:analyze`、`profile:publish` 仍用于离线材料准备与显式预览文件校验。各入口默认使用 `incremental`；合法的全量分析材料须显式使用 `--mode full`，不能作为近期样本结果导入；含旧 `personality` 的材料不再接受。新正式存储入口为 `profile:refresh`。导出须显式提供数据库文件、获准 scopes 及单人/TopN（1–49），使用固定只读事务；分析默认仅计划，`--model` 才发送资料。

导入到当前表时，提供同次导出的来源包、Ticket 快照和分析结果。先逐条复核结论与依据，再执行：

```sh
node dist/scripts/refresh-requester-profiles.js \
  --config "$RP_CONFIG" --database-env-file "$RP_DATABASE_ENV" \
  --requester-id "$RP_REQUESTER_ID" --mode full \
  --source-bundle /private/path/source-bundle.private.json \
  --snapshot /private/path/tickets.snapshot.private.json \
  --analysis /private/path/profile-reviewed.private.json
```

默认只校验文件，0 次模型调用、0 次写入；通过后再添加 `--apply`。默认 `--target source` 必须有原始来源指纹，并在目标数据库重新验证当前工单、讨论和人员归属；旧文件或来源已变化时不能直接覆盖当前结果。

`--target snapshot` 仅供脱敏本地验收，必须显式指定本机隔离库环境文件，不允许远端或 SSH 目标。脱敏快照指纹不能用于正式原始工单。本次旧单人材料没有原始来源指纹，验收只使用此本地模式。

## 模型输出与失败定位

本节描述v8当前规则，已随PR #202正式部署04f23a1。此前v6/v7记录为历史；本次发布不自动运行正式画像。

模型只负责生成claim业务内容。程序统一赋予C1、C2等ID；scope可省，limitations由程序根据实际输入和资料缺口生成。新提取、离线发布、当前结果与DSH预览均只接受behavior、communication、needs，旧personality不做别名转换。

模型请求、JSON解析、输出结构、claim依据、来源复查和保存等错误保留具体错误码。整次失败的最近错误仍写当前行last_error_code；单条错误写入failedClaims的errors，全部特点失败时最近码为PROFILE_CLAIM_VALIDATION_FAILED。例如JSON解析失败为 `PROFILE_JSON_INVALID`，字段结构错误为 `PROFILE_OUTPUT_SCHEMA_INVALID`，无效引用为 `PROFILE_REFERENCE_INVALID`。受控日志记录阶段、actionRunId和有上限的字段路径，不记录完整模型回答、工单原文或任意原始异常文本。日志独立于会清理的临时缓存，因此下次失败可以定位类别。

手工刷新返回 `selected`、`succeeded`、`partial`、`unchanged`、`failed`、`skipped`、`planned`。`partial` 单独统计已保存的部分结果，包含全部特点失败但隔离诊断已保存的尝试，不再计入 `failed`。`acceptedClaims`、`rejectedClaims` 只统计本轮实际获准写入的生成结果；复用、计划和被数据库判为旧写入的跳过不增加这两个计数。

`errors` 仅列整次失败，每项为 `requesterId`、`stage`、`errorCode`；`claimErrors` 列已保存的隔离特点诊断，每项为 `requesterId`、`claimId`、`stage`、`errorCode`。两者无对应错误时均为 `[]`。例如，全部新特点被隔离且旧有效画像保留时：

```json
{
  "status": "applied",
  "selected": 1,
  "succeeded": 0,
  "partial": 1,
  "unchanged": 0,
  "failed": 0,
  "skipped": 0,
  "planned": 0,
  "acceptedClaims": 0,
  "rejectedClaims": 1,
  "errors": [],
  "claimErrors": [
    {
      "requesterId": "ou_example",
      "claimId": "C1",
      "stage": "claim_validation",
      "errorCode": "PROFILE_ROLE_UNVERIFIED"
    }
  ]
}
```

只要 `failed=0`，已保存的部分结果返回 `applied`、退出码0。模型请求、JSON/顶层结构、来源或保存等整次错误仍计入 `failed`，返回 `incomplete`、退出码1；未获处理结果仍不能报告成功。返回内容不含原始异常、特点原文、模型回答或工单原文；Worker 汇总日志只记录安全计数，不输出 `errors`、`claimErrors` 或隔离原文。

单条不合规特点只进入 `failedClaims`，不会阻止其余有效特点保存；全部特点失败的原子保留规则见“当前记录”。这项 v8 需求取代此前“一条无效整人拒绝”的规则。整次输入/来源/保存门禁保留，不增加模型自动修复或自动重试。

手工仍使用原来的单人或TopN命令，不增加失败者模式或专用选择参数。提示词或字段协议更新会改变方法指纹，升级后的首次运行可能重新生成此前成功者；后续输入和方法不变且没有隔离特点时继续复用。错误分类本身不需要增加模型调用。

## 摘要、引用范围与最近失败材料

新生成的每条特点同时包含 `summary` 和 `statement`，共用原有的 `evidenceIds`、`counterEvidenceIds`。摘要约6–12字，忠于完整描述并保留必要场景和限定，不做泛化评价或机械截断；字数是生成指引，非空摘要不会仅因5字或13字被拒绝。新模型输出必须提供摘要；schemaVersion仍为1，已保存旧画像可以缺少该字段，原完整描述保留。摘要与完整描述在同一次模型调用生成。

提炼提示词 v5 仅保留会改变信息收集、排查、回复或验收动作的特点。沟通、行为、需求每类 0–3 条，可全部为空。普通观察和追问观察使用相同的三类短标签。程序按工单保留消息顺序，`allowedEvidenceIdsByKind` 只允许用提问人本人消息作为支持证据和反证。工单字段、他人发言、未知角色及 Shadow 信息仅用于理解上下文。新模型输出按条隔离失败特点，离线导入前也检查可采信的证据和每类上限。旧结果仍按原契约读取。

专项检查本人在同一事项得到实质解释、方案或结果后继续询问的条件、适用范围及补救操作。排除补资料、催进度、致谢、单纯复测和换话题。反复出现的特点至少需要两张不同工单、两个独立事件。没有足够对话时跳过追问判断。程序核验身份、编号、事件与数量，语义归纳仍需结合依据复核。

近期模式一次调用，120000 字符上限已包含提示和证据清单。全量模式先分块，再核对候选引用的本人原话，按剩余预算补入相关工单的完整对话。更新提示词会改变生成及缓存指纹，手动重新生成时按新规则执行。

每位提问人最近一次失败或部分失败材料保存在Server进程工作目录下：

`logs/requester-profile-failures/<hash>.private.json`

hash为 `SHA256(JSON.stringify([scopeKey, requesterId]))`。正式默认路径为 `/home/deploy/projects/octo/server/logs/requester-profile-failures/`，每个来源范围/人员一份，不保留历次run。文件包含尝试时间、安全错误码/阶段/字段位置，以及实际模型调用的输入提示词、返回原文和模型名；整次失败保留最后一次调用，部分保存则保留第一条隔离特点所属阶段的实际调用，显式 full 可定位到失败分块而不是后续成功汇总。请求未成功返回时没有response。包含业务材料的文件目录权限0700、文件0600，不进入普通应用日志、HTTP接口或仓库。

下次整次失败或部分保存原子覆盖；只在没有隔离特点且完整有效的结果成功保存，或确认该完整有效结果可复用后清理。部分保存包括全部特点失败时均保留私有原文；DB拒绝旧写入时不覆盖/清理较新材料。文件读写失败只记录安全警告，保留原业务错误与批次继续处理。临时分析缓存仍在结束时删除，计划模式不创建失败材料。此前已清理的失败原文无法恢复，新留存从下次手工执行起生效。

提示词、引用输入方式或生成配置变化会影响方法指纹，变化后手工TopN可能重新分析此前成功的人；材料及方法不变且没有隔离特点时继续复用。自动生成仍关闭，DSH已有优化由其独立任务处理，本轮不修改DSH。

## 手工 TopN 与月度 Top20

手工运行可将上述单人选择换成 `--top N`，N 为 1–49 的整数；例如 `--top 3 --model --apply` 刷新工单数量最多的三位提问人。`--requester-id` 与 `--top` 互斥，0、50、负数、小数及非数字会在取数前拒绝。默认仍只计划，添加 `--model --apply` 才生成并保存；同一来源和生成方法未变化且当前没有隔离特点时可复用当前结果。

选人排名统计配置来源内全部未删除历史，分析样本按所选模式单独确定。按原始人员 ID 去重；不受页面状态过滤影响，stale 不等同于删除或当前有效状态。多提问人工单分别计一次，数量相同按稳定身份排序。离线导出同样支持 1–49；导入已有多人的来源包时，`--top N` 按工单数量与稳定身份排序后仅处理前 N 人。兼容读取旧版结果的上限仍为 20 条。新生成按三类各最多 3 条验收。

月度任务在现有 Octo Worker 中运行，时间固定为每月 1 日 01:00、Asia/Shanghai，与宿主机时区无关。启用晚于当月时点或停机后可补跑；生成时默认对每人执行近期单次分析；显式配置 `mode: "full"` 才使用全量流程。首次选择的 Top20 写入当前行最近选中月份，后续本月只恢复这批人员，不因月中排名变化加入新人。最近完成月份防止重复生成，单人失败不阻断其他人；已保存的部分结果（包括全部特点失败）也标记当月完成，不因隔离特点或最近失败状态在本月反复生成。显式手工刷新仍可重试这些人员。

关闭调度或月度生成时，不启动画像 Worker。启用后只按月度任务规则执行，不轮询已有画像的来源。手工刷新、月度生成和离线导入在写入前仍要复查本次输入。若取数后来源变化，本次结果不能写入，原画像继续可读。此前已被清空的画像需重新生成或导入。修改 Worker 配置后需重启 Worker。API 逐次检查来源配置和读取权限。

## 本轮验证边界

v11 在本机验证了新版提炼、脱敏离线导入及数据库读回。正式来源还需要当前的原始指纹清单和写入前复验。本次未运行正式生成、未更新共享数据库。

v10 在本机隔离 PostgreSQL 和合成数据上验证保留画像及刷新行为。未部署，未恢复历史数据。

v8已于2026-12-03 20:11 Asia/Shanghai正式部署04f23a1。14文件197项相关单测及本机隔离原生PostgreSQL8项、类型/diff检查、独立review、最终合并SHA隔离构建通过；API/Worker在线、健康200/ok，部署模块合成冒烟通过。临时数据库已停止。正式数据库的全量运行及任务开启仍由操作者手工执行。本轮开发验证仅使用本机隔离 PostgreSQL 和合成夹具；历史单人脱敏材料证据属此前版本，不能代替v8真实业务验收。新链路验收不追加模型外发。真实数据、画像、截图和 per-run 报告放开发机忽略目录，不提交到仓库。

v5开发阶段按用户要求未运行验证，不能沿用此前全量版本的通过结果。提交部署阶段的构建、实际运行版本和开关状态单独记录在任务台账，不代表画像生成业务验收。

v8 仍保持 schemaVersion=1，但新写入的 `result_json` 会带 `failedClaims`，完整有效结果也会写入空数组。此前 a00acd2 的严格读取 schema 不接受该字段。因此产生任何 v8 手工写入后，回退旧代码前须提供兼容读取，或明确执行经过核对的数据转换；代码运行包回退不等于数据回退。本次发布检查没有触发真实画像写入或真实模型调用。

最新实施与验证边界见[任务台账](../tasks/ai-ticket/2026-12-02-requester-profile-script-validation.md)。
