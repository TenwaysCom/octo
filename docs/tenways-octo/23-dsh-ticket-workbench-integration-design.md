---
status: draft
owner: TBD
last_reviewed: 2026-12-03
scope: 2026-10-30 至 2026-11-04 的 Octo 工单工作台 DSH 接入历史设计基线
---

# Octo 工单工作台接入 DSH 设计（历史基线）

2026-10-30 的接入提案建议在 Octo 仓库增加独立的 DSH Web 前端装配工程，通过同源 iframe 放进现有工单页面，也支持从 Lark 网页应用直接打开。该前端复用 DSH 的原生聊天、输入框、工具展示和会话模型；Octo Server 继续负责用户身份、工单权限、业务关联和正式业务写入，DSH Host 负责 Agent 执行与会话日志。

本文保存 2026-10-30 至 2026-11-04 的接入提案；原设计任务未修改应用代码、数据库迁移、运行配置或部署。源码核对基于 Octo `feat/add-evals` / `70089d3`，以及 DSH `master` / `ce7073d51254c26cd63b22a60835b8f948deb447`、`0.2.2-alpha.2`；版本信息不代表生产部署版本。下文“当前”“现有”“尚未”等实现判断均指该历史基线，不作为 2026-12-03 的全量功能状态。

2026-11-03 已选择自建 Octo + DSH 工作台，业务增量以外部插件、专用 profile/bundle 和 Octo 服务实现，首版不修改上游 DSH 源码。Ticket 类型/状态双重分组、状态过滤、Odoo 排查 skill、WeKnora MCP 和工单总结的当时确认范围见 [方案与选型比较](./24-ticket-ai-workbench-options-and-comparison.md)。已确认状态过滤可配置且默认启用隐藏，状态名单通过配置设置；截至 2026-11-04，原任务只完成设计与接口核对。

## 历史基线与后续实现（2026-12-03 复核）

后续 DSH 客户端与插件实现位于外部 `TenwaysCom/octo-dsh-plugins` 仓库。本页保留当时的接口、工程位置和分阶段验收提议，包含拟新增的 `fe-dsh/`；它们不是当前部署目录或已注册接口清单。后续进展分别查阅：

- [DSH 数据查询 IT 授权任务](../tasks/platform-auth/2026-11-25-data-query-it-permission.md)：记录外部插件原生协议与权限的本地模拟联调，以及真实环境验收边界。
- [Ticket 六属性合并保存协议](lark-ticket-batched-save.md)：说明当前 Octo 业务接口与外部 DSH 客户端的边界。
- [TEN-183 当前提问人画像任务](../tasks/ai-ticket/2026-12-02-requester-profile-script-validation.md)：记录后续 Octo API 与 DSH 画像接入、验证和部署进展。

本次仅静态复核上述已跟踪文档并整理历史定位，没有重新检查外部仓库、原生 UI、Lark 评审文档或运行环境；专项记录中的证据不代表本提案所有阶段均已完成。

## 1. 现有前后端可以复用什么

| 当前能力 | 源码位置 | 接入判断 |
| --- | --- | --- |
| Octo FE 使用 React 19、Vite，业务页按 hash 路由加载 | [FE 清单](../../fe/package.json)、[App](../../fe/src/app/App.jsx)、[路由](../../fe/src/app/routes/workspace-routes.js) | 保留工单页面和登录流程，增加 DSH 入口与容器 |
| Lark App 通过 Base/Table/Record 三元组定位工单；H5 免登建立既有 Web Cookie | [工单 App](../../fe/src/pages/LarkTicketAppPage.jsx)、[入口解析](../../fe/src/lib/lark-ticket-app.js)、[免登](../../fe/src/services/auth/lark-h5-login.js)、[接入说明](../../fe/docs/lark-ticket-app.md) | 同一工单定位方式和用户体系可继续使用；新独立入口需接入这套登录检查 |
| Ticket AI 已有 list/chat/load/stop，返回 ACP/SSE 事件 | [Web Controller](../../server/src/modules/lark-ticket-ai/lark-ticket-ai.controller.ts)、[FE API](../../fe/src/services/lark-ticket-ai/lark-ticket-ai-api.js) | 保留现有会话；DSH 新会话走原生协议，不转成 ACP |
| Hermes 页签和主站详情已有自绘聊天、工具审批、历史恢复 | [Hermes Panel](../../fe/src/components/lark-ticket/LarkHermesPanel.jsx)、[会话投影](../../fe/src/lib/ai-session-transcript.js)、[运行控制](../../server/src/application/services/web-ai-session-runs.ts) | 可复用入口和业务体验，DSH 页面不再使用该套消息 renderer 或临时运行快照 |
| 会话归属是 operatorLarkId 与完整工单三元组；仅创建者可访问 | [Ownership Store](../../server/src/adapters/postgres/acp-kimi-session-ownership-store.ts)、[Session Service](../../server/src/application/services/lark-ticket-ai-session.service.ts) | 这是现有私人会话机制，不等同于团队共享 ACL |
| Ticket 字段、讨论同步、脱敏和带版本的材料快照 | [Thread Context](../../server/src/application/services/lark-ticket-thread-context.service.ts)、[Ticket Session](../../server/src/application/services/lark-ticket-ai-session.service.ts) | 从现有服务准备资料，不让前端抓 iframe 正文作为权威材料 |
| 平台列表与编辑权限分别为 platformLists / platformSync | [权限](../../server/src/modules/lark-auth/web-workspace-access.ts)、[列表 Controller](../../server/src/modules/platform-data/platform-data.controller.ts) | 当前是角色级能力，尚无完整逐工单成员 ACL；方案不得声称已具备记录级 Lark 权限同步 |
| 业务效果草稿已有校验、确认、快照冲突检查和写入读回 | [Effect Draft](../../server/src/application/services/support-ticket-effect-draft.service.ts) | 复用业务规则；目前绑定 ACP ownership，DSH 接入前需抽出可注入的会话授权查询，不能直接传 DSH ID 调旧接口 |

## 2. 为什么选择独立的原生 DSH 前端

DSH 的 Chat 入口导出 Cordis 插件，并没有可直接导入 Octo 的独立 `DshChat` React 组件。原生聊天依赖 SessionBinding、Conversation、Slots、locale、connection、remote 和其他客户端服务。DSH Web 壳使用 React 18，客户端插件必须共享同一 React/Cordis/Slots 实例；直接放进 Octo React 19 树会扩大接入与升级成本。[DSH Chat 入口][dsh-chat]、[Web 壳与依赖][dsh-web]、[Renderer 实例约束][dsh-renderer]

| 选项 | 聊天 UI 复用 | 会话复用 | 主要代价 | 决策 |
| --- | --- | --- | --- | --- |
| 原生 DSH 前端装配 + Octo 工单插件，同源 iframe 或独立打开 | 高 | 高 | 接入身份、权限、交互和工单关联 | 推荐 |
| 原样嵌入完整 DSH Web | 高 | 高 | 默认 owner 权限过大；暴露全局会话与管理入口 | 只适合隔离的内部验证 |
| 把 DSH 私有 React 组件复制进现有 FE | 部分 | 需重接 | 组件依赖、React 版本、运行模型与升级维护 | 不采用 |
| Octo 自绘聊天 + DSH TypeScript SDK | 低 | 可复用持久化 | 继续自维护聊天协议和 renderer；当前 SDK 无单会话 cancel 协议 | 不作为本需求主线 |

独立前端与 iframe 是互补关系：独立前端隔离构建和运行环境，iframe 是它在现有 Octo FE 中的呈现方式。前端保留 DSH 原生 Web 壳、模块装载和服务依赖，通过客户端插件组合工单界面，不复制整套聊天源码。

## 3. 推荐部署结构

```mermaid
flowchart TB
    Browser[浏览器或 Lark WebView] --> OctoFE[Octo FE 工单页面]
    OctoFE --> NativeFE[同源 ticket-ai 页面\n原生 DSH UI 与 Octo 工单插件]
    Browser --> NativeFE
    OctoFE --> OctoServer[Octo Server\n登录 权限 工单 快照 业务成果]
    NativeFE --> Ingress[经过 Octo 身份校验的 DSH 接入层]
    Ingress --> Host[DSH Host\n原生 Gateway Session Agent]
    Host --> Log[服务器 DSH 日志与附件存储]
    Host --> Tools[Octo 工单与知识工具插件]
    Tools --> OctoServer
    OctoServer --> PG[Octo PostgreSQL\n会话关联 ACL 审计 业务成果]
```

DSH 通过专用命名 profile 启动，例如 `dsh --profile octo-ticket`，由服务管理器维护长期进程和持久目录。Host 仅供受控接入层访问，浏览器不持有 DSH owner 启动 token；不为每次 HTTP 请求启动、退出一个 SDK 进程。[启动约束][dsh-architecture]、[SDK 生命周期与限制][dsh-sdk]

公开入口建议固定为 `/ticket-ai/`，用 query 或 hash 携带工单三元组、可选 conversationId 和显示模式。例如 `/ticket-ai/?baseId=...&tableId=...&recordId=...&conversationId=...`。这些是待新增的 Octo 入口，DSH 不会自行理解工单参数。

当前 DSH 原生静态页支持 `<base href="./">` 与去掉前缀的代理挂载。原生客户端的 `api/` 和插件资源 URL 相对当前应用目录解析，因此可以把 `/ticket-ai/` 放在 Octo 同源下。必须保留末尾 `/`；不使用 `/ticket-ai/tickets/123/` 这种会改变相对资源基址的深层路径。[静态页挂载][dsh-static]、[客户端传输][dsh-transport]

| 外部请求 | 处理方式 |
| --- | --- |
| 既有 Octo `/api/web/*` | 沿用 Octo 的 Cookie 鉴权与业务响应 |
| `/ticket-ai/` 与原生静态资源 | 通过已认证 Peer 生成原生入口和模块图，资源代理按目录去前缀 |
| `/ticket-ai/api/*` 与实时流 | 自定义接入层绑定 Octo 用户，保留 DSH 原生调用及流帧语义；不能直接代理到默认 owner 接口 |
| 原生 upload/export/download | 逐项适配资源授权；未接入前在服务端拒绝 |

原生传输和 Octo 业务 REST 分开处理：Octo 新业务接口继续 `{ ok, data, error }`；原生 Remote 的参数、结果和实时流保持原协议，不包裹成旧 ACP/SSE 数据。HTTP、逻辑流、WebSocket 重连与资源路径必须一起验证。

## 4. 页面与用户流程

```text
Octo 工单工作台
┌──────────────────────┬─────────────────────────────────┐
│ 工单信息、原始讨论    │ 工单 AI 会话列表                 │
│ Shadow、知识引用      │ 排查问题 / 回复草稿 / KCS 总结    │
│ Lark / Meegle 外链   │ 原生 DSH 消息、工具与输入框       │
└──────────────────────┴─────────────────────────────────┘
```

Octo 主站从工单详情打开该工单的 DSH 页面；Lark App 可以从既有分析入口进入相同页面，窄侧栏优先显示会话，工单资料折叠。独立打开时先完成 Octo Web Session / H5 免登，再启动原生 DSH 客户端。Lark WebView 的登录存储不假设与 Chrome 共用。

Octo Client 插件新增 Ticket 数据列表，默认按类型再按状态两级分组，并先执行状态过滤后计算分组计数；分页与授权范围由 Octo 数据服务保证。状态过滤可配置，默认启用隐藏；隐藏状态名单由配置提供，不写死在代码中。

Octo 工单客户端插件负责工单头部、会话选择、权限空态及安全的作者姓名展示。选择会话后，通过原生 sessions.retain 获取引用，用 SessionProvider 和 `conversation.content` 的 embedded 形式展示；切换工单释放观察引用，不把前端卸载当作取消服务端任务。现有 DSH 子代理侧聊已有同类装配方式，可作为模板，不直接导入其私有组件。[原生嵌入示例][dsh-embedded]

已有 Kimi/Hermes 历史仍在原入口查看。新会话明确标为 DSH，首版不将 ACP 日志伪装成 DSH 原生日志，不迁移旧会话，也不替换 Summary、Shadow 或 Wiki 单次分析链路。

原系统页面首版只提供外部跳转链接：打开 Lark 原始工单、Lark Base 列表，以及已关联的 Meegle 列表或详情。链接在新标签页打开，保留当前 AI 工作台；目标页面按自身登录态和权限处理访问，未配置或未关联的地址不生成假链接。工单与会话仍由 Octo 工单选择器或带参数的入口定位。

原始 Lark/Meegle 页面内嵌、同屏分屏、浏览器扩展侧栏、Desktop 网页面板与原网页点击自动切换会话均降为低优先级后续项，暂不继续设计，不作为首版交付或验收条件。此前本机 Chrome 对指定 Lark Base 和单条记录的嵌入测试仅保留为历史证据，不据此安排实现。这里延期的是第三方原始网页的嵌入，不改变同源 DSH 聊天前端在 Octo 中的装配方式。

## 5. 身份与权限接入

需要明确区分 Octo 用户、DSH owner 和 DSH 非 owner Peer。默认 DSH 浏览器登录与 `/connect` token 会得到 owner；owner 可绕过远程资源策略。仅在反向代理前检查 Octo 登录，再把所有人转为同一个 owner，并不能隔离团队会话。[默认 Peer][dsh-peer]、[资源策略][dsh-access]

建议新增 Octo 认证接入层：

1. 校验 Octo HttpOnly Web Session，以服务器解析的 masterUserId、租户和登录会话建立连接身份；前端不能提交用户 ID 选择身份。
2. Octo 签发短期、受众限定的连接凭据，或由私有服务间调用校验连接；凭据不进入工单 URL，不复制 Lark Cookie，也不使用 DSH owner token。
3. DSH Host 插件创建 `octo-user` principal 和非 owner Peer。使用公开 createPeer、shared Fetch handler、wireStream 和 readResource 接口服务原生客户端；客户端必要时通过 `__DSH_TRANSPORT__` 接入。已有 liveshare 代码提供机制示例，不把该实验产品当作 Octo 依赖。[Carrier 示例][dsh-carrier]、[原生传输][dsh-transport]
4. 所有原生 list/search/history/follow/prompt/cancel/queue/fork/附件/交互操作都执行对应资源授权；鉴权发生在冷会话恢复和订阅之前。只隐藏菜单不算权限控制。
5. 注销、会话撤销、ACL 变化使 Peer 的授权快照失效并关闭失权订阅；后续工具调用也重新校验。新增用户不得通过 native 页面创建未绑定工单的会话。

| 操作 | 创建者 | 同范围团队成员 | 管理员 |
| --- | --- | --- | --- |
| 列表、历史、资料与总结读取 | 允许 | 允许 | 允许 |
| prompt、queue、steer、环境与知识库选择 | 仅自己的活动会话 | 不允许继续他人会话；可新建自己的会话 | 同样仅继续自己创建的会话 |
| 停止 | 自己的运行 | 不允许停止他人运行 | 可紧急停止并审计 |
| 归档 | 自己的会话；运行中先停止 | 不允许归档他人会话 | 可归档；运行中先停止 |
| 彻底删除、转移创建者 | 首版不提供 | 首版不提供 | 首版不提供 |

首版按明确团队与部署配置的 Base/Table 范围授权，暂不逐记录同步 Lark 权限。所有入口均校验 TicketAccessPolicy，不能把任意 platformLists 用户当作目标团队成员。状态过滤不扩大访问权限。

所有会话对获授权团队可见，创建者固定。Host 在接纳执行前校验创建者和未归档状态，绑定 actionOwner、conversationId 与 requestId；queue/steer 继承同一操作者，不能由最后连接的用户决定。管理员紧急停止记录实际取消人，不改变后续继续权限。[Prompt 与身份][dsh-session-api]、[作者展示示例][dsh-author]

接手通过新建同一 Ticket 下属于自己的会话并引用旧结论实现，不转移原会话，不自动复制全部历史。归档仅改变 Octo 元数据，不删除原生日志；归档历史仍可读取和用于工单总结。

## 6. 原生审批、问答和附件需要实际适配

共享 Host 接入不只是配置权限。当前 DSH 转发的审批/问答 waterfall 只允许 owner 回答；给普通 Peer 增加角色不能让这条链路自动工作。如需交互，必须通过公开接口在外部插件中增加按 session、requestId、发起者和有效期授权的回复能力；公开接口不足时暂缓该能力。首版业务系统只读，普通澄清可使用聊天文本，不修改上游。不能为了让按钮可用而给用户 owner 权限。[Gateway 交互限制][dsh-gateway]

当前精确 Fetch 上传/导出路由拒绝非 owner；另一个 typed Remote `session/attachment` 虽检查 session 资源，却从 Host 共用图片存储取数据，不能据此认定图片属于指定工单。附件必须增加 conversation 与文件的归属、独立读取授权和按安全域隔离的存储适配。第一版文字会话可在服务端关闭未适配的上传、图片读取、导出能力，界面同步展示可用能力。[附件警告][dsh-access]、[原始路由限制][dsh-peer]

模型、账号、凭据、插件安装、全局设置、任意 Workspace、Shell、终端和文件系统接口默认不向工单用户授权。原生客户端的必需服务依赖仍按声明装配；用户可见入口与可执行权限分别控制。工单 preset 只挂载经 Octo 授权的只读工具，首版只保存 Octo 总结草稿，后续业务写入须另行确认，不沿用通用 coding preset 的生产环境执行权限。

原生 UI 的 configForms/设置模型需要读取偏好，现有 `settings.describe()` 会返回完整 namespace 清单，不能简单开放给所有用户。增加按 principal 限定的只读 UI 偏好投影，只提供聊天所需字段；设置写入保持拒绝或另做用户级适配。P0 必须验证缺省值和被拒绝能力的界面行为，不以共享整个 Host 设置来补依赖。[设置读取][dsh-settings]

## 7. 会话与业务数据归属

| 数据 | 权威保存位置 |
| --- | --- |
| 模型输入、回复、工具调用、队列、Session 标题与历史 | DSH 服务器原生日志 |
| 工单、用户、团队权限、材料快照 | Octo PostgreSQL 和现有同步服务 |
| Ticket 与 DSH 会话的关联、可见范围、操作审计 | Octo PostgreSQL |
| 正式回复草稿、KCS 草稿、知识更新提案与确认结果 | Octo 业务记录；保留来源会话与事件位置 |

建议新增 `ticket_ai_conversations`，每行包含 public conversationId、团队与创建者归属、baseId/tableId/recordId、runtimeInstanceId、dshSessionId、purpose、archivedAt、创建幂等键、provisioning 状态、上下文快照引用与时间。`(runtimeInstanceId, dshSessionId)` 唯一；一张工单允许多个会话，同一用户也可创建多个。创建者使用 Octo 稳定用户 ID，Lark ID 仅作已有接口适配。

新建先持久化 pending 关联，再由 Host 创建原生会话并写回实际返回的 ID，最后标记 ready；客户端重试使用创建幂等键。跨 PostgreSQL 与 DSH 日志不存在天然原子事务，需要恢复 pending 状态、回收未绑定空会话并避免重复首条消息。未经确认绑定的 session 不进入用户列表。

DSH 原生日志首版使用服务器持久目录的现有 JSONL provider，统一备份并固定插件/版本组合；Octo 不新增 SQLite 镜像，不另存一套 ACP 转换后的 transcript。DSH 的后台状态和结束原因作为执行依据，Octo 只作可重建摘要与业务审计。浏览器关闭不停止任务；显式停止走原生 cancel，队列是否保留由产品操作明确说明；服务器重启恢复历史和中断状态，不承诺自动重放外部写入或恢复原 Shell 进程。[Session API][dsh-session-api]、[持久化][dsh-persistence]

## 8. 工单上下文和工具复用

新建会话时，Octo Server 根据工单三元组取得已有字段与 Thread Context，保留来源、同步时间、snapshotVersion 和证据标识。材料以原生可记录输入或插件事件加入 DSH，不能只塞进未记录的 system prompt。继续会话默认沿用已载入材料，显示是否有新快照；用户明确加载更新后追加带版本的上下文，不改写旧输入。[DSH 日志要求][dsh-architecture]

当前首版能力明确为 Odoo operational debugging skill、WeKnora MCP 与工单总结。技能从实际服务器文件及依赖适配，不能继承 Hermes 运行时；MCP 需确认真实地址、认证和知识库范围；总结综合原始讨论与全部已结束会话（含归档），保存带来源的 Ticket 级版本草稿。三者通过外部插件和配置接入，详见最新范围文档。

初始只读工具建议为当前工单读取、讨论快照读取、知识检索和来源读取。工具每次由服务端校验当前会话关联和本轮操作者；跨工单引用须再次授权。既有 Wiki retrieval 可通过窄服务接口复用，DSH 不自行读 Octo 数据库凭据或生产工作目录。

首版工单总结需包含 conversationId、来源事件范围、工单与快照引用。DSH 返回内容保存为带作者和时间的草稿新版本，不覆盖旧版本。首版不自动写回 Lark/Meegle、不发送回复、不发布知识；后续业务写入需另行设计确认、冲突检测、幂等性和读回规则。当前 Effect Draft 服务直接依赖 ACP ownership，需先提取 provider-neutral 会话授权接口，不能宣称 DSH 无改动即可复用。[Effect Draft](../../server/src/application/services/support-ticket-effect-draft.service.ts)

## 9. 建议新增的业务 API 与工程位置

以下接口与文件均为历史提案，在原设计基线中未注册或实现；不能据此判断后续外部插件的实现状态。

| API | 职责 |
| --- | --- |
| GET/POST `/api/web/lark-tickets/:recordId/dsh-conversations` | 使用完整三元组列出或幂等创建当前用户有权访问的会话 |
| GET `/api/web/dsh-conversations/:conversationId` | 返回授权后的关联、上下文版本和可用能力，不返回 owner 凭据 |
| POST `/api/web/dsh/connection` | 在已验证 Web Session 下建立短期、限定范围的原生连接身份 |
| POST `/api/web/dsh-conversations/:conversationId/archive` | 校验创建者或管理员及运行状态；保存归档元数据，不删除历史 |
| GET/POST `/api/web/lark-tickets/:recordId/summary-versions` | 按工单权限读取或保存总结新版本，记录作者、时间、资料与会话来源；使用完整三元组定位 |

业务 API 接收 Zod DTO，保留 actionRunId 与 layer/module/stage/errorCode。原生消息发送、历史、运行状态、停止和重连走原生接入层，不为这些能力再建一套 SSE/run service。原生 create/fork/子会话若开放，必须由 Host 插件完成关联与权限继承；未实现前拒绝，不能出现未绑定的可访问子会话。

| 位置 | 计划改动 |
| --- | --- |
| `fe/src/pages/`、现有路由与 Lark App | 增加工单工作台入口和同源 Frame 容器；沿用 profile/H5 登录 |
| `fe-dsh/`，当时拟新增独立工程 | 锁定同版 DSH 原生 Web 壳；维护 Octo Host/Client 插件与 profile，保留独立 React 运行环境；后续客户端实现见外部插件专项记录 |
| `server/src/modules/dsh-ticket/` | 新业务 Controller、DTO、连接与授权入口 |
| `server/src/application/services/` | Conversation 编排、TicketAccessPolicy、材料准备与成果服务 |
| `server/src/adapters/dsh/` | 与 Host 的受控创建、连接生命周期和错误归一化 |
| `server/src/adapters/postgres/` | 关联、幂等创建状态、ACL 和审计；不保存第二份聊天历史 |
| 现有 Effect Draft 服务 | 在写入阶段提取会话授权依赖，接入 DSH 来源 |
| 部署配置 | 新 Host 服务、持久目录、同源挂载、流转发与备份；普通用户无法直达 owner 端口 |

## 10. DSH 路线的分阶段实施和验收

| 阶段 | 交付 | 必须通过的验证 |
| --- | --- | --- |
| P0 原生接入验证 | 外部插件与 profile、非 owner Peer、原生聊天和 Session 绑定 | 不改上游；双用户与双工单授权；创建者执行和停止；管理员紧急停止；未适配接口拒绝 |
| P1 团队工单工作台 | 类型/状态分组、默认隐藏与个人临时取消、团队可见多会话、外链、归档和接手 | 过滤后全量口径计数；非创建者不可继续；接手创建新会话；归档不删除；资料更新由创建者确认 |
| P2 三项 Agent 能力 | Odoo 只读 skill、WeKnora MCP、版本化工单总结 | 仅获授权环境/知识库；不自动跨环境；总结覆盖原始讨论与已结束/归档会话，保留来源与旧版本 |
| 后续范围 | 业务写入、回复发送、知识发布、媒体、个人长期记忆 | 不属于已确认首版，另行确定授权、交互与验收 |

自建 DSH 路线已确认，P0 是进入原生 UI 主线的技术验收关口，不等于已经实现团队产品。若审批/问答和附件的公开插件接口不足，记录缺口并暂缓对应功能；首版不修改上游源码。不通过授予 owner、复制私有 renderer 或降级为无审计的通用 HTTP 聊天绕过。

原设计任务完成的是源码核对和方案设计，未启动接入实现、运行模型、迁移数据库或部署；后续另有 UI 交互原型交付，见[设计任务记录](../tasks/ai-ticket/2026-10-30-dsh-ticket-workbench-design.md)。实现验证应分别记录单测、原生 UI 模拟集成、双用户权限集成、真实 Lark WebView 和实际持久化恢复，不以构建成功代替联调完成。

## 11. 源码依据

Octo 证据主要见第 1 节的源码链接；这些链接指向工作区文件，文件内容可能已随实现更新，原设计判断须结合上述历史提交读取。DSH 链接固定到原任务核对的提交；原生机制与当时待开发的 Octo 适配在正文中分开标注。

[dsh-architecture]: https://github.com/deepseek-ai/deepseek-harness/blob/ce7073d51254c26cd63b22a60835b8f948deb447/docs/architecture.md
[dsh-chat]: https://github.com/deepseek-ai/deepseek-harness/blob/ce7073d51254c26cd63b22a60835b8f948deb447/packages/client/ui-chat/src/client/index.ts
[dsh-web]: https://github.com/deepseek-ai/deepseek-harness/blob/ce7073d51254c26cd63b22a60835b8f948deb447/packages/client/web/package.json
[dsh-renderer]: https://github.com/deepseek-ai/deepseek-harness/blob/ce7073d51254c26cd63b22a60835b8f948deb447/packages/client/ui-renderer/README.md
[dsh-static]: https://github.com/deepseek-ai/deepseek-harness/blob/ce7073d51254c26cd63b22a60835b8f948deb447/packages/host/frontend-static/README.md
[dsh-transport]: https://github.com/deepseek-ai/deepseek-harness/blob/ce7073d51254c26cd63b22a60835b8f948deb447/packages/client/connection/src/client/index.ts
[dsh-embedded]: https://github.com/deepseek-ai/deepseek-harness/blob/ce7073d51254c26cd63b22a60835b8f948deb447/packages/client/ui-subagent/src/client/sidebar-chat/index.tsx
[dsh-peer]: https://github.com/deepseek-ai/deepseek-harness/blob/ce7073d51254c26cd63b22a60835b8f948deb447/packages/client/connection/src/rpc-host.ts
[dsh-access]: https://github.com/deepseek-ai/deepseek-harness/blob/ce7073d51254c26cd63b22a60835b8f948deb447/packages/api/remote-access/README.md
[dsh-carrier]: https://github.com/deepseek-ai/deepseek-harness/blob/ce7073d51254c26cd63b22a60835b8f948deb447/packages/experimental/liveshare/src/host/viewer-dispatch.ts
[dsh-gateway]: https://github.com/deepseek-ai/deepseek-harness/blob/ce7073d51254c26cd63b22a60835b8f948deb447/packages/api/gateway/src/index.ts
[dsh-session-api]: https://github.com/deepseek-ai/deepseek-harness/blob/ce7073d51254c26cd63b22a60835b8f948deb447/packages/api/session-controller/src/index.ts
[dsh-author]: https://github.com/deepseek-ai/deepseek-harness/blob/ce7073d51254c26cd63b22a60835b8f948deb447/packages/experimental/liveshare/src/client/README.md
[dsh-persistence]: https://github.com/deepseek-ai/deepseek-harness/blob/ce7073d51254c26cd63b22a60835b8f948deb447/docs/subsystems/persistence.md
[dsh-sdk]: https://github.com/deepseek-ai/deepseek-harness/blob/ce7073d51254c26cd63b22a60835b8f948deb447/packages/sdk/client/README.md
[dsh-settings]: https://github.com/deepseek-ai/deepseek-harness/blob/ce7073d51254c26cd63b22a60835b8f948deb447/packages/api/settings-controller/src/index.ts
