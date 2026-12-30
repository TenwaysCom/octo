---
status: draft
owner: TBD
last_reviewed: 2026-09-22
scope: 当前 Octo 技术对象在 extension、server、adapter 与平台间的生命周期图谱
update_required_when:
  - 页面或动作配置契约变更
  - extension 动作分发器变更
  - 身份或授权存储变更
  - Lark Base 到 Meegle 的工作流变更
  - Meegle 元数据解析器或字段映射策略变更
---

# 当前系统技术对象生命周期

本文档按技术对象整理当前 Octo 系统的生命周期。它用于回答三个问题：

1. 某个对象在哪一层创建，由谁消费？
2. 对象从页面到 server、adapter、平台的流转顺序是什么？
3. 出错时应该先定位 extension、server、adapter 还是 platform？

相关规则见 `../rules/system-boundaries-and-code-rules.md`，当前问题见 `../governance/current-issue-map-2026-06-09.md`。

## 1. 技术对象总览

| 技术对象 | 归属方 | 主要文件 | 当前状态 |
| --- | --- | --- | --- |
| `ExtensionPageConfig` | Server catalog | `server/src/modules/public-config/public-config.controller.ts`, `extension/src/types/automation-actions.ts` | 已存在，但 extension fallback 和本地 action 分支仍会造成漂移 |
| `AutomationActionConfig` / `AutomationActionListItem` | Server catalog, extension UI consumes | `server/src/modules/public-config/public-config.controller.ts`, `extension/src/popup-shared/popup-controller.ts` | server 返回 executor 和 `placements`；popup/sidebar/page DOM 应按 placement 渲染 |
| `PopupPageContext` | Extension | `extension/src/popup-shared/popup-controller.ts`, `extension/src/content-scripts/*`, `extension/src/platform-url.ts` | 页面上下文由 extension 采集，page/action 规则与 server 有重复 |
| `IdentityState` / `masterUserId` | Server identity store, extension cache | `extension/src/background/storage.ts`, `extension/src/popup/runtime.ts`, `server/src/adapters/postgres/resolved-user-store.ts` | 已支持 tab/global fallback，但 action trace 缺少统一身份阶段 |
| `MeegleAuthCredential` | Server auth store, extension auth bridge triggers | `extension/src/content-scripts/meegle.ts`, `extension/src/background/handlers/meegle-auth.ts`, `server/src/modules/meegle-auth/*` | 使用 auth-code bridge；不能把 cookie 发给 server |
| `LarkAuthCredential` | Server auth store, extension OAuth callback bridge | `extension/src/background/handlers/lark-auth.ts`, `extension/src/content-scripts/lark-auth-callback.ts`, `server/src/modules/lark-auth/*` | OAuth session/callback 已存在；以 `open_id` 作为唯一 Lark 外部用户标识；live E2E 保护线不足 |
| `ApprovalSnapshot` / `ApprovalRef` / `ApprovalEvent` | Server / Lark / PostgreSQL | [事件处理](../../../server/src/application/services/approval-event-worker.ts) · [同步服务](../../../server/src/application/services/lark-approval-sync.service.ts) · [关联查询](../../../server/src/application/services/approval-links.ts) | 平台 Worker 通过 WebSocket 接收实例和任务事件，入库去重后按单读取，失败重试。首次导入、缺口校准和独立留言刷新由手工命令触发。监听心跳与批量同步水位分开。查询在已授权快照内按同群同话题动态匹配工单，不使用台账审批号。仅历史审批可补查早期描述和工作项回链。多票只作候选。审批详情按表单权限返回 `supportLink`，原文不进入关联结果或 AI 白名单。附件逐次取源。[接口与生命周期](../../tenways-octo/lark-approval-api.md) |
| `LarkBitableRecord` | Lark adapter / server workflow | `server/src/modules/lark-base/lark-base-workflow.service.ts`, `server/src/adapters/lark/lark-client.ts` | server 读取记录并构建 Meegle draft |
| `TicketFieldSubmission` | Server workflow / PostgreSQL; FE owns drafts | `server/src/application/services/lark-ticket-field-submission.service.ts`, `server/src/adapters/postgres/lark-ticket-field-submission-store.ts`, `fe/src/services/lark-ticket/lark-ticket-batched-edits.js` | 六属性按 Ticket 合并，字段级冲突检查、持久提交身份与结果、未知结果写锁、只重试同步；浏览器草稿按账号恢复。详见[接入契约](../../tenways-octo/lark-ticket-batched-save.md)。 |
| `LarkContactAvatar` | Server extraction/people services / PostgreSQL contact store | `server/src/application/services/lark-ticket-avatar-extraction.service.ts`, `server/src/application/services/lark-ticket-people.service.ts`, `server/src/adapters/postgres/lark-contact-store.ts` | 离线按 Ticket 区间提取并按 open_id 增量更新 avatar_url/avatar_source_synced_at；仅较新观察可覆盖，保留其他联系人信息，默认预览，apply 只补列，无自动调度或图片下载。Web 列表及字段更新按源人员 ID 一次批量读取头像，透出最小 requesterPeople/responsiblePeople，保留旧姓名字段；field-options 人员选项复用同一批量查询并提供 avatarUrl。共享 FE 徽章及 16px 人员选择菜单显示头像，缺图回退首字，编辑时姓名/ID/头像一起确认及回滚。详见 [提取任务 v2](../../tasks/platform-sync/2026-11-06-lark-ticket-avatar-extraction.md) 与 [展示任务 v2](../../tasks/platform-data/2026-11-06-lark-ticket-contact-avatars.md)。 |
| `LarkContactDepartment` | Lark directory / Server sync / contact store | `server/src/application/services/lark-contact-sync.service.ts`, `server/src/adapters/lark/contact-store.ts`, `server/src/adapters/postgres/lark-contact-store.ts` | CLI 通讯录同步按 open ID 聚合多个部门，ID 与名称保存至 `lark_contacts.departments_json`；全根目录刷新本次出现人员，限定范围保留范围外归属，普通身份及头像更新不清空部门。执行范围及真实验证见[任务记录](../../tasks/platform-sync/2026-12-04-lark-contact-departments.md)。 |
| `WorkitemMapping` | Server workflow config | `server/src/modules/lark-base/lark-base-workflow.service.ts`, `server/src/modules/lark-base/lark-base-workflow-config.ts` | 支持 env/config 映射；仍有 hardcoded fallback |
| `ExecutionDraft` | Server workflow | `server/src/validators/agent-output/execution-draft.ts`, `server/src/modules/lark-base/lark-base-workflow.service.ts` | Lark record 到 Meegle create 的中间对象 |
| `MeegleWorkitem` | Meegle platform, adapter wraps | `server/src/adapters/meegle/meegle-client.ts`, `server/src/application/services/meegle-workitem.service.ts` | create/update 已封装；字段可写性主要靠失败后重试 |
| MeegleDocumentLinks | Server 只读 | [关联文档](../../tasks/platform-data/2026-12-23-meegle-document-links.md) | GET /api/web/platform-data/meegle-workitem-document-links，完整工作项身份，mode=access 只核对本地可见范围和账号绑定，mode=scan 从工作项详情提取描述和 Story PRD，再分页读取评论，无需项目字段目录权限。仅返回链接、标题、来源及完整性标记。 |
| `MeegleWorkitemPreview` | Server 只读 | [单项资料](../../tasks/platform-data/2026-12-17-meegle-workitem-preview.md) | `GET /api/web/platform-data/meegle-workitem-preview` 校验 Web 平台列表权限和项目、类型、ID，读取同步快照并按账号补读正文。仅在 `comments`、`tickets`、`documents` 分别为 `true` 时读取对应来源，返回资料来源、读取缺口、仅链接和截断标记。 |
| `MeegleWorkitemLifecycleSnapshot` | Server projection / PostgreSQL | `server/src/application/services/meegle-workitem-lifecycle.ts`, `server/src/adapters/postgres/platform-sync-store.ts` | 保存当前 Sprint、精确 current-node/add-to-cycle 时间及源端日粒度 start/finish 投影；来源清空覆盖旧值 |
| `MeegleWorkitemRoleMember` | Server projection / PostgreSQL | `server/src/domain/meegle-workitem-role-members.ts`, `server/src/adapters/postgres/platform-sync-store.ts` | 从精确的 `fields.work_item_attribute.role_members` 清洗当前角色成员关系；支持按工作项批量读取和按稳定 `memberKey` 反查，不保存 email 或角色历史 |
| `MeegleWorkitemSprintMembership` | Server domain / PostgreSQL | `server/src/domain/meegle-sprint-membership.ts`, `server/src/adapters/postgres/platform-sync-store.ts` | 每段连续 Sprint 归属一条记录；增量同步原子关闭旧区间、创建或更新当前区间，并保留推定/观察来源 |
| `MeegleFieldMetadata` | Should be server metadata resolver | `server/src/adapters/meegle/meegle-client.ts` | adapter 有 `getFields`/`getWorkitemMeta`，但 workflow 未集中使用 |
| `LarkWriteback` | Server workflow / Lark adapter | `server/src/modules/lark-base/lark-base.service.ts`, `server/src/modules/lark-base/lark-base-workflow.service.ts` | Meegle link 回写到 Lark Base |
| `MeegleLarkPushAction` | Server workflow | `server/src/application/services/meegle-lark-push.service.ts` | 从 Meegle 读 Lark 字段，更新 Lark Base、发消息、回写 Meegle 状态 |
| `MeegleStoryBackBriefAction` | Server workflow | `server/src/application/services/meegle-story-prd-to-simplified.service.ts`, `server/src/modules/meegle-workitem/meegle-story-prd-to-simplified.controller.ts` | 从 Meegle Story Summary 生成 Tech Summary；使用 ACP one-shot、限流、超时和结构化错误 |
| `LarkBugAnalyzeAction` | Server workflow | `server/src/application/services/lark-bug-analyze.service.ts`, `server/src/modules/lark-bug/lark-bug-analyze.controller.ts` | 从 Lark Bug 记录或 Meegle Production Bug 信息生成分析摘要；使用 ACP one-shot、限流、超时和结构化错误 |
| `WorkflowPrompt` | Server PostgreSQL store | `server/src/adapters/postgres/workflow-prompt-store.ts`, `server/src/domain/workflow-prompts.ts` | 按稳定 `key` 存储 workflow prompt 和 `note`；Story 研发Review 使用 `meegle.story.prd_to_simplified`，Sprint Release Notes 使用 `meegle.sprint.release_notes` |
| `SupportKnowledgeDocument` / `SupportKnowledgeChunk` | Server PostgreSQL store | `server/src/adapters/postgres/support-knowledge-store.ts`, `server/src/application/services/lark-ticket-ai-session.service.ts` | 仅保存脱敏内容；只有人工批准的受控文档和历史案例可被 Ticket Answer Quick Action 以 `source_ref` 引用检索 |
| `SupportTicketAnalysis` | Server application service / PostgreSQL projection | `server/src/application/services/support-ticket-analysis.service.ts`, `server/src/adapters/postgres/support-ticket-analysis-store.ts`, `server/src/modules/lark-ticket/lark-ticket.controller.ts` | intent、result、quality 绑定固定 Ticket snapshot；Web PUT 负责人工更新；Summary Quick Action 与 Shadow 共用完整消息选取/精简及 M 短引用；输入含省略范围和快照新鲜度，Server 校验实际呈现证据并回映射长 ID，再经 JSON schema、snapshot version 门禁更新规范化分析表及 FE `ticket_ai` 投影。失败时不得写入正式分析投影。 |
| `TicketSummaryProvider` | Server adapter factory | `server/src/adapters/ai/ticket-summary-client.ts`, `server/src/adapters/deepseek/deepseek-chat-client.ts`, `server/src/adapters/zcode/zcode-chat-client.ts` | Quick Action 与 Shadow Worker 统一按 `LARK_TICKET_SUMMARY_PROVIDER` 和 `LARK_TICKET_SUMMARY_MODEL` 创建一个无工具、结构化 JSON completion client；当前支持 `deepseek` 与智谱 API `zcode`。 |
| `RequesterProfile` | Server analysis / PostgreSQL current store / DSH read | `server/src/application/services/requester-profile-analysis.ts`, `server/src/application/services/requester-profile-refresh.ts`, `server/src/domain/requester-profile.ts` | 每个来源范围及提问人仅保存当前成功画像。默认incremental以最近最多30张工单和120000字符prompt单次生成；显式full使用全历史分块归纳。模式与窗口参与输入指纹。写入前复查本次输入，后续工单变化不撤下已有画像。API仅按requesterId读取，DSH显示当前结果。新提炼按工单保留发言顺序，核对答复后追问，三类正反证只取本人消息。月度Worker仍选历史工单数Top20，生成默认关闭，关闭时不启动画像轮询。2026-12-03后端已更新至ddc8d3e，新增细分错误及统一behavior字段；线上画像任务已配置但自动生成关闭，生成业务由操作者手工运行；运行说明及验证边界见[画像说明](../../tenways-octo/requester-profile-scripts.md)及[TEN-183](../../tasks/ai-ticket/2026-12-02-requester-profile-script-validation.md)。 |
| `TicketSummaryQuickAction` | Server workflow / Ticket Summary adapter | `server/src/application/services/lark-ticket-ai-session.service.ts`, `server/src/adapters/ai/ticket-summary-client.ts`, `server/src/domain/workflow-prompts.ts` | `lark-ticket-support-qa-summarize` 的一次性结构化分析；不启动 ACP、不创建可续聊 Session、不暴露 workspace 或工具权限。复用浏览器 SSE 外壳展示当前结果，长期结果由 `SupportTicketAnalysis` 投影承载。thread 输入与 Shadow 共用 60,000 字符完整块预算、短引用与堆栈精简；保留独立正式提示词和结果结构，运行时补充引用契约以兼容数据库自定义模板。 |
| `TicketWikiQaQuickAction` / `WikiKnowledgeEvidence` | Server workflow / filesystem reader / completion clients | `server/src/application/services/wiki-qa.service.ts`, `server/src/adapters/filesystem/wiki-knowledge-reader.ts`, `server/src/adapters/ai/wiki-qa-rerank-client.ts` | `lark-ticket-wiki-qa` 获取固定 Ticket 聊天快照，该流程的模型上下文使用与 Shadow 共用的 M1/M2 消息短标签并转换回复引用，移除重复 ID 列表；原快照保留长 ID，提取问题（关键词逐项校验后trim、忽略大小写去重，按原顺序保留前20项）、本地召回默认最多20篇 wiki 页面（`WIKI_QA_RECALL_LIMIT` 可配1–100，与 Shadow 共用），全部候选交给独立重排模型（general 保留证据核验输入；专用 rerank 仅发送标题、环境和相关 Wiki 内容，不带历史聊天），重排返回最多5篇 FAQ / QA Card，专用模式先按 `WIKI_QA_RERANK_MIN_SCORE`（默认0.7，含等号）过滤，再按核心错误签名或有效主题过滤，按排名取最多3篇供答案使用（第4/5名可补位），可保留0篇并重新连续编号；英文停用词/单词边界匹配，省略知识维护与结论模板。答案另用字段白名单及精简栈帧上下文，保留cause与消息回复关系；问题提取和答案共用 `WIKI_QA_ANSWER_REASONING_EFFORT` 请求low（可配置high/max/provider，仅ZCode的glm-5.3系列发送），日志增加字符数、可用token及响应头/总耗时；index/entities 仅导航，raw 仅提供脱敏原始证据，Shadow AI 不作为原始证据。Server 分配引用编号，保留草稿与适用性边界，提取和回答仍使用共享问题总结模型；重排使用 `WIKI_QA_RERANK_MODE=general|rerank`：默认general为智谱 `glm-5.3-flash` Chat Completions；rerank为显式URL/model的专用query/documents协议，校验索引/分数后映射证据，保守标为历史参考/前提未核验。Reader 在候选对象关联的 WeakMap 中保留原始来源，重排入选后优先沿相关知识来源链接，按问题词、相邻消息及前提/结果/纠正规则选取原文片段；保留来源路径及源内 M/P 序号，整组上下文超预算时省略并降级，不截掉后续否定，不生成冒充原文的摘要。URL必须完整。现有超时不收紧；仅general默认地址可复用 `ZCODE_API_KEY`。提取阶段可通过 `WIKI_QA_EXTRACT_LOG_ENABLED=true` 开启专用按日日志（默认关闭），保存脱敏 prompt/输出及校验状态，以 actionRunId 关联；重排通过独立 `WIKI_QA_RERANK_LOG_ENABLED=true` 记录两种模式的脱敏请求/响应，默认关闭；答案阶段使用独立 `WIKI_QA_ANSWER_LOG_ENABLED`/`WIKI_QA_ANSWER_LOG_FILE`（默认关闭，路径 `./logs/wiki-qa-answer.log`），按日记录脱敏的实际 prompt、模型文本、JSON校验状态及失败码，引用校验失败另记 failed；日志写入失败不影响问答。一次性 SSE/进程内运行记录；新增 `wiki_qa.progress` 事件，按 extract/retrieve/rerank/evidence/answer 发送 started/completed/failed/cancelled，带 actionRunId 与安全阶段文本；FE按阶段更新状态消息，重开还原进度，最终答案独立呈现。不创建 ACP 会话，不写 Ticket AI、Lark 或 wiki。 |
| `LarkTicketEvalSample` / `LarkTicketEvalReview` | Server workflow / PostgreSQL / FE projection | `server/src/application/services/lark-ticket-eval-dataset.service.ts`, `server/src/adapters/postgres/lark-ticket-eval-sample-store.ts` | legacy 保留原快照样本；shadow 按具体公开结果版本独立冻结，与 Lark/主站共享。首次 Shadow 保存锁定源并原子写样本/审核，Badcase 标签及原因必填；更新要求 expectedUpdatedAt，已提交 actionRunId 重试优先，冲突拒绝旧表单。身份来自 Web Session 且要求 platformLists。主站可选择历史版本，My evals 保留历史参与并在分页前去重。迁移/协议见 [Eval 契约](../2026-09-01-lark-ticket-ai-output-and-eval-dataset-prd.md#shadow-eval-版本与保存契约)，实施边界见 [TEN-144](../../tasks/ai-ticket/2026-10-21-lark-badcase-design.md)。 |
| `LarkTicketShadowSummary` | Server background workflow / Ticket Summary adapter | `server/src/application/services/lark-ticket-shadow-summary.service.ts`, `server/src/domain/shadow-ticket-context.ts`, `server/src/domain/shadow-summary-prompt.ts` | 后台候选取得固定脱敏快照后，读取独立 `lark_ticket.shadow.summarize` 数据库 Prompt（缺失时使用内置模板），与 Quick Action 共用 provider/model。最终分析前复用 Wiki retrieve 完成问题提取、默认最多20篇候选召回（可配置）、重排及最多3篇原始证据筛选；空结果继续，失败明确标记 unavailable 并基于聊天分析。Wiki 使用 W 引用、thread 使用 M 引用，历史参考不得当作当前事实；保存私有 wikiEvidence 并仅透出 wikiContext 来源元信息。模型输入复用 Wiki 短标签、reply 关系及堆栈精简，保留所有沟通信号；60,000 字符消息预算按完整块保留最新、初始与可容纳的回复链，超长块整体省略并记录范围，原 preparedMessages 长 ID 不变。Server 生成完整性/同步时间，校验 `shadow-analysis-result-v2`、意图父子类型及实际发送消息的证据引用，去重后回映射原 ID。只写 `shadow_ai`，新增精简 businessRisk/replyAdvice（结论、rationale、evidenceMessageIds）、contextInfo、ruleVersion；风险 1–9/null 与 confidence 独立，回复五种且仅代表分析时建议。Web 白名单透出，FE 展示风险/回复建议、依据及材料局限；历史结果未评估。保留 processingDurationMs，安全 schema 诊断不记录原文。无 ACP、正式分析/Eval 写回或自动回复；不修改调度、推理参数、不自动重算。参见 [任务 v14](../../tasks/ai-ticket/2026-09-03-shadow-summary-worker.md)。 |
| `AcpKimiOneShotRuntime` | Server ACP proxy / adapter | `server/src/application/services/acp-kimi-proxy.service.ts`, `server/src/adapters/kimi-acp/kimi-acp-runtime.ts` | 一次性 ACP runtime；不进入 reusable session registry，prompt 后关闭 |
| `ManagedAcpSessionRuntime` | Server ACP adapter | `server/src/adapters/acp/managed-acp-runtime.ts`, `server/src/adapters/hermes-acp/hermes-acp-runtime.ts` | 共用 TS ACP Client；Hermes 直接启动官方 `python -m acp_adapter`。公开 Session 与 native ID 分离，ownership 保存 provider/native ID，新建即保存并关联 Ticket/Sprint 后才 prompt。旧记录兼容补齐；Kimi 继续按保存归属恢复。文件隔离及真实业务验收见任务。 |
| `LarkHermesAnswerPanel` | FE / Ticket AI Server | `fe/src/components/lark-ticket/LarkHermesPanel.jsx`, `server/src/application/services/lark-ticket-ai-session.service.ts`, `server/src/modules/lark-ticket-ai/lark-ticket-ai.controller.ts` | Lark App 的第三个分析页签复用 Answer ACP。只展示当前用户 / Ticket 的 Hermes Answer，Server list/load 返回 `agentProvider`、可用的 `threadSnapshotVersion` / `threadContextSyncedAt`，不透出 native ID 或 workspace。临时 run 在原生 Session 创建前也携带 Server 决定的 provider；续聊保持 ownership provider，不按新 catalog 改旧 Kimi。Ticket AI API 要求 active Web Session、platformLists 和 Lark 身份，历史/续聊校验用户与 Ticket 三元组。运行快照 load 只读 ownership 元数据，不调用忙碌 runtime 的原生 load。FE 手动开始、追问、审批、停止及跨入口恢复，不增加业务写回按钮；材料更新用新对话。Answer 来源由 Server 归一化为 `answer.sources`，在完成前发出、运行快照保留、原生历史按用户轮次补齐；FE 只消费结构化来源，不从正文猜测。来源表示回答显式引用，不等于检索核验。详见[任务](../../tasks/ai-ticket/2026-10-21-lark-hermes-answer-tab.md)。 |
| `WebAiSessionRun` | Server application service / FE observes | `server/src/application/services/web-ai-session-runs.ts`, `fe/src/hooks/useAiSessionPanel.js` | Ticket/Sprint X 只收起显示；断连仅卸载观察者，后台任务继续。list/load 返回当前状态和事件快照，运行中不调用原生 load；显式 stop 校验身份、完整业务引用和精确 runId。Ticket 列表仅在页面可见且存在 running / waiting_permission / stopping 时每 10 秒刷新；首次进入、重新可见和会话操作主动刷新，空闲停止轮询。原生历史继续持久化，进程重启自动续跑不在本次范围。 |
| `LarkTicketAcpPermissionContext` | Server catalog / ACP proxy | `server/src/domain/acp-kimi-permission-profile.ts`, `server/src/application/services/acp-permission.service.ts` | Action/Profile 绑定会话及 effect draft。Kimi 回调继续校验 argv/path 并记录审计；Hermes 结构化 `patch`/`write_file` 只有在 diff、内容和既有 profile 路径策略全部通过时自动单次批准，其他原生风险请求按 options 等待当前 Web 用户回复并在 50 秒过期。FE Ticket/Sprint 共享审批卡片展示操作详情、diff 和倒计时，显式点击原生选项后继续或终止；待审批/失败不得被晚到完成事件标为验证成功。后台请求拒绝并取消，失败终态不能被 done 覆盖。能力声明不是 Hermes 原生 Terminal/`execute_code` 隔离保证。 |
| `SupportTicketEffectDraft` | Server workflow / PostgreSQL | `server/src/domain/support-ticket-effect-draft.ts`, `server/src/adapters/postgres/support-ticket-effect-draft-store.ts`, `server/src/application/services/support-ticket-effect-draft.service.ts` | ACP Agent 只在 action-run 临时目录生成固定 schema 草稿。Server 绑定 operator、Session、Action、Ticket、Profile、snapshot 和 payload hash 持久化；确认接口只接受草稿身份，正式写入后 readback，Document 在 Ticket AI 成功后才原子更新本地 knowledge index。 |
| `MeegleSprintAiSession` | Server workflow / PostgreSQL | `server/src/application/services/meegle-sprint-ai-session.service.ts`, `server/src/adapters/postgres/acp-kimi-sprint-session-store.ts` | 每个会话由用户、`projectKey + sprintId` 和创建时清洗后的完成项上下文绑定；只读 Sprint 快照与归属历史，不调用或写入 Meegle |
| `GitHubWorkitemAction` | Extension modal + server workflow | `server/src/modules/github-branch-create/*`, `server/src/controllers/github-reverse-lookup.ts`, `extension/src/popup-shared/*github*` | 依赖 Meegle workitem 字段和 GitHub adapter |
| `MeeglePullRequestLinkAction` | Octo FE + server workflow | `fe/src/pages/PlatformListPage.jsx`, `server/src/application/services/meegle-pull-request-link.service.ts` | 从本地 open/draft PR 快照选候选；Server 校验 System 仓库、更新 GitHub 标题并刷新本地快照 |
| `ActionRunTrace` | Should be cross-layer contract | docs issue/rules only | 规则已定义，代码尚未统一实现 |

### Wiki QA 双知识根补充（2026-09-27）

`TicketWikiQaQuickAction` 与 `LarkTicketShadowSummary` 共用的本地召回现在限制在 `SUPPORT_QA_EU_WORKSPACE_DIR` 下两个 canonical 根：`docs/llm-wiki/concepts/` 保持原 QA Card/FAQ 候选，`docs/ontology/{objects,processes,rules}/` 增加只读 Ontology 候选。Ontology 顶层 `index.md`/`*-index.md` 只导航，`reviews/`、`templates/`、`examples/`、隐藏目录和符号链接不进入候选。Ontology 没有 Ticket raw 原始证据，正文可以参与重排和答案，但结果始终为 `historical_reference`，保留 draft、`business_review`、环境、实现核对及“不能证明已部署/当前 Ticket 事实”限制。公开来源路径使用 `docs/llm-wiki/...` 或 `docs/ontology/...`；历史 `concepts/...` 路径仍兼容。

## 2. 分层对象矩阵

这里按 error envelope 的 `layer` 维度整理技术对象。这个矩阵用于排障和代码放置：先判断对象属于哪一层的权威状态，再决定应该改 extension、server、adapter 还是平台 metadata。

| 层级 | 技术对象 | 层级职责 | 不应负责 |
| --- | --- | --- | --- |
| `extension` | `PopupPageContext`, popup state, visible action button, auth trigger state, content-script identity probe, tab-scoped cached `masterUserId` | 采集页面上下文、渲染 UI、触发授权、派发 action、展示结果 | 业务 workflow、平台字段规则、跨平台 mapping、真实 token 持久化 |
| `server` | `ExtensionPageConfig`, `AutomationActionConfig`, `ResolvedUser`, `ExecutionDraft`, `WorkitemMapping`, `WorkflowPrompt`, `SupportTicketAnalysis`, `MeegleWorkitemRoleMember`, `MeegleWorkitemSprintMembership`, `MeegleSprintAiSession`, workflow request/result, `ActionRunTrace`, semantic field mapping, ACP one-shot limiter | action catalog、身份解析、授权检查、业务编排、Ticket 分析快照/证据校验、相关人清洗、Sprint 归属转换、workflow prompt、错误归一化、测试契约、可续聊 Sprint 会话控制 | 浏览器 DOM 细节、平台原始字段 shape、直接依赖 extension UI 状态 |
| `adapter` | `MeegleClient` request/response, `LarkClient` request/response, `GitHubClient` request/response, token refresh wrapper, normalized platform error | 第三方 API 封装、请求/响应归一化、平台错误转换、安全日志摘要 | PM 业务决策、popup 行为、跨平台 workflow 编排 |
| `platform` | Lark Base record, Lark message/thread/reaction, Meegle workitem, Meegle field metadata, Meegle auth code, GitHub PR/repo/branch | 外部真实状态、权限限制、字段限制、状态机限制、平台返回错误 | Octo 内部业务语义和错误契约 |

## 3. 跨层归属规则

技术对象不要只看“在哪个文件出现”，要看它的 canonical owner、projection 和允许流转。

| 技术对象 | 权威归属方 | 层内投影 | 允许的流转 | 禁止的使用方式 |
| --- | --- | --- | --- | --- |
| `ExtensionPageConfig` | `server` | `extension` stores and renders it | server catalog -> extension state -> sidebar/action UI | extension 自己维护完整 page/action 规则 |
| `AutomationActionConfig` | `server` | `extension` renders visible button and dispatches executor | server action config -> popup button -> frontend/backend executor | popup 为每个 backend action 硬编码 route 分支 |
| `PopupPageContext` | `extension` | `server` receives sanitized context in action request | tab URL/DOM context -> action request context | server 依赖 extension 内部 UI 状态 |
| `ResolvedUser` / `masterUserId` | `server` | `extension` caches selected identity | identity resolve -> cached masterUserId -> action header/body | extension 自行判断真实账号绑定关系 |
| `MeegleAuthCredential` | `server` | `extension` only triggers auth code acquisition | page auth_code -> server exchange -> token store -> workflow refresh | extension 把 raw cookie/token 发给 server 或持久化真实 token |
| `LarkAuthCredential` | `server` | `extension` tracks OAuth progress/result | OAuth session -> callback -> token store -> workflow refresh | extension 直接持有长期 Lark token 作为 workflow credential |
| `LarkBitableRecord` | `platform` | `adapter` normalizes, `server` interprets | Lark API -> adapter record -> workflow field extraction | extension 直接承担 Lark record 到 Meegle 的业务映射 |
| `WorkitemMapping` | `server` | config/env may provide mapping source | Lark issue type -> server mapping -> `ExecutionDraft` target | adapter 或 extension 决定 workitem type/template |
| `ExecutionDraft` | `server` | adapter consumes converted payload | Lark record -> draft -> Meegle apply -> workitem create | draft 长期承载平台动态 `field_*` 作为业务语义 |
| `MeegleWorkitem` | `platform` | `adapter` normalizes, `server` reads/writes by workflow | Meegle API -> adapter workitem -> workflow decision/update | extension 直接读写 Meegle workitem 业务字段 |
| `MeegleWorkitemPreview` | `server` | 项目、类型、工作项 ID 确定唯一对象 | 授权同步记录及当前账号可读资料 → 字段筛选 → 详情 API | 将缺失正文当作空内容，或未经选择读取外部讨论、工单和文档 |
| `MeegleWorkitemLifecycleSnapshot` | `server` | PostgreSQL stores stable Sprint relation and scalar lifecycle projection, FE aggregates by day | current workitem detail + persisted Sprint snapshot -> canonical projection -> API -> Sprint chart | 从状态/节点/`updatedAt` 推断 start/finish、保留已被源端清空的旧值，或按可变 Sprint 名称关联 |
| `MeegleWorkitemRoleMember` | `server` | PostgreSQL stores one current row per workitem/role/member; FE receives role-grouped DTO | persisted workitem payload -> exact-path cleaner -> transactional relation replacement -> batched API projection | FE/Store 解析原始 payload、按姓名查询、把相关人回退为负责人，或把当前关系误称为历史关系 |
| `MeegleWorkitemSprintMembership` | `server` | PostgreSQL stores one row per continuous Sprint membership | incremental workitem detail + current snapshot -> domain transition -> transactional close/update/create | 用新 Sprint 状态改写已关闭区间、把推定关系升级为观察关系，或以 Sprint 名称作为身份 |
| `MeegleFieldMetadata` | `platform` | `adapter` fetches, `server` resolver turns into semantic field map | platform metadata -> adapter raw response -> server resolver -> validated payload | workflow/popup 散落硬编码 `field_*` |
| `LarkWriteback` | `server` workflow | `adapter` sends Lark update request | workflow result -> Lark adapter update -> platform record state | Meegle adapter 或 extension 直接决定 Lark Base 回写规则 |
| `MeegleLarkPushAction` | `server` | `extension` triggers, adapters execute platform calls | Meegle page action -> server workflow -> Lark/Meegle adapters -> result flags | popup 自行编排 Lark update/message/reaction |
| `MeegleStoryBackBriefAction` | `server` | `extension` triggers, Meegle/Kimi adapters execute platform and ACP calls | Meegle Story page action -> server workflow -> Meegle read -> ACP one-shot -> Meegle Tech Summary update -> result | popup 自行读取 Meegle fields 或调用 ACP |
| `AcpKimiOneShotRuntime` | `server` | ACP adapter subprocess/runtime | workflow limiter -> ACP runtime initialize -> session/new -> prompt -> close runtime | 写入 reusable session registry 或 ownership store |
| `GitHubWorkitemAction` | `server` for workflow, `extension` for modal UX | platform data via Meegle/GitHub adapters | page context -> modal -> server preview/create/lookup -> result | extension 直接解析 Meegle fields 或决定 repo mapping |
| `MeeglePullRequestLinkAction` | `server` for repository mapping and write orchestration, FE for picker UX | PostgreSQL snapshots plus GitHub adapter | Meegle snapshot -> System repository -> local open/draft candidates -> remote latest PR -> title marker update -> local snapshot upsert | FE 决定仓库、直接写 GitHub，或把候选列表变成逐条远端请求 |
| `ActionRunTrace` | `server` contract, initiated by `extension` | all layers append logs with same id | action click -> actionRunId -> server/adapter/platform result -> popup display | 某层吞掉错误，只返回普通 message |

## 4. 文件拆分策略

当前先把所有对象放在同一份 lifecycle 文档中，避免过早拆散上下文。只有满足以下条件时，才把对象拆成独立 lifecycle 文件：

1. 生命周期跨三层以上。
2. 失败会影响真实平台数据或用户授权。
3. 后续会进入实际重构或迁移。
4. 需要单独测试矩阵、seed data、回滚策略或 owner review。

优先拆分候选：

| 候选文件 | 技术对象 | 适合拆分的时机 |
| --- | --- | --- |
| `action-run-trace.md` | `ActionRunTrace` | 开始实现 `actionRunId`、error envelope、跨层日志 |
| `identity-and-auth.md` | `IdentityState`, `MeegleAuthCredential`, `LarkAuthCredential` | 改授权状态、token store、identity fallback 或 live E2E |
| `meegle-field-metadata.md` | `MeegleFieldMetadata` | 开始实现 metadata resolver 或替换硬编码 `field_*` |
| `lark-base-to-meegle-workitem.md` | `LarkBitableRecord`, `WorkitemMapping`, `ExecutionDraft`, `MeegleWorkitem`, `LarkWriteback` | 改 Lark Base 创建 Meegle 或批量创建流程 |
| `meegle-to-lark-push.md` | `MeegleLarkPushAction` | 改 update-lark-and-push |

暂时不拆：

| 技术对象 | 原因 |
| --- | --- |
| `PopupPageContext` | 主要是 extension projection，单独拆会和 page/action 文档重复 |
| `AutomationActionConfig` | 先跟 `ActionRunTrace` 和 page config 放在一起看更清楚 |
| `LarkWriteback` | 当前更适合作为 Lark Base -> Meegle workflow 的一个状态 |
| `GitHubWorkitemAction` | 当前依赖 Meegle metadata 问题，等 metadata resolver 成形后再决定是否拆 |

## 5. 页面配置生命周期

### 技术对象

`ExtensionPageConfig`

```ts
{
  platform;
  pageType;
  matchedRuleId;
  sidebar;
  automationActions: Array<{ key; executor; placements; ... }>;
}
```

### 生命周期

```text
浏览器 tab URL
  -> extension popup/content script 采集当前 URL
  -> extension 调用 server /api/config/page?url=...
  -> server 解析 URL host/path/query
  -> server 返回 platform/pageType/matchedRuleId/sidebar/actions
  -> extension 将 pageConfig 存入 popup 状态
  -> popup/content 渲染 sidebar 与动作
```

### 状态

| 状态 | 含义 | 归属方 |
| --- | --- | --- |
| `unknown` | popup 已打开，但当前 tab/config 尚未解析 | extension |
| `resolved` | server 已返回 `ExtensionPageConfig` | server -> extension |
| `unsupported` | server 无法匹配受支持页面 | server |
| `fallback` | server 配置获取失败，extension 生成本地保守兜底 | extension |
| `stale` | URL 已变化，但 popup/content 仍保留旧配置 | extension |

### 当前风险

- Server has canonical page/action rules, but extension still has local platform detection and fallback.
- Server returns `matchedRuleId`, but downstream action execution does not consistently use it for diagnostics.
- Fallback currently risks enabling UI when server would have rejected the page.

### 代码规则

- New page/action rule starts in server catalog.
- Extension fallback must be conservative.
- Shared URL fixtures should prove server and extension agree on pageType and actions.

## 6. 自动化动作生命周期

### 技术对象

`AutomationActionConfig` on server becomes `AutomationActionListItem` in extension.

### 生命周期

```text
server 定义动作
  -> 纳入 pageConfig.automationActions
  -> extension 按 `placements` 为 popup/sidebar/page DOM 筛选动作
  -> popup 或 page DOM 渲染器将动作映射为可见按钮
  -> 用户点击动作
  -> extension 按 executor 分发
  -> frontend executor 打开本地 UI，或 backend_api executor 调用 server route
  -> server workflow 运行
  -> 结果返回 popup
```

### 状态

| 状态 | 含义 |
| --- | --- |
| `cataloged` | server 已定义动作 key/title/executor |
| `visible` | extension 在 server 允许的 placement 上渲染动作 |
| `blocked` | 缺少必要的授权或上下文 |
| `running` | 用户已点击，动作正在执行 |
| `succeeded` | 动作返回成功结果 |
| `failed` | 动作返回归一化错误 |

### 当前风险

- Popup currently preserves only display fields when producing `PopupFeatureAction`.
- `runFeatureAction(actionKey)` still keeps several frontend action branches while backend API actions are moving toward executor-driven dispatch.
- Server `executor.operation` is not yet the true execution contract.
- Page DOM injection must stay gated by action-level `placements`, not by local DOM guesses alone.

### 代码规则

- Popup should preserve executor and dispatch by executor, not by backend action key.
- Popup/sidebar/page DOM should render only actions whose `placements` include that surface.
- Backend action should not require adding a new popup branch.
- New or refactored cross-layer action runs should generate `actionRunId`.

## 7. 身份与授权生命周期

### 技术对象

- `masterUserId`
- `operatorLarkId`（`open_id`）
- `meegleUserKey`
- Lark user token
- Meegle user token
- tab-scoped resolved identity

### 生命周期

```text
popup 初始化
  -> 加载缓存设置与已解析身份
  -> 可用时向 content script 请求 Lark/Meegle 页面身份
  -> 调用 /api/identity/resolve
  -> 全局及按 tab 存储 masterUserId
  -> 检查 Lark 授权状态
  -> 检查 Meegle 授权状态
  -> 动作请求携带 masterUserId
```

### Meegle 授权生命周期

```text
用户位于 Meegle 页面
  -> extension content script 使用页面 session 调用 Meegle BFF auth_code API
  -> background 将 auth_code 发送至 server /api/meegle/auth/exchange
  -> server 用 auth_code 换取 token
  -> server 按 masterUserId + meegleUserKey + baseUrl 存储 token
  -> workflow 调用 Meegle API 前刷新凭据
```

### Lark 授权生命周期

```text
popup 发起 Lark OAuth
  -> extension 将所选 ENV_NAME/SERVER_URL 保存后，从该 Server 的 /api/config/public 刷新整套公开配置
  -> extension 只复用来源 Server origin 与当前 SERVER_URL 一致的缓存，并校验 callback 的精确 origin + 路径
  -> extension/background 保存待处理 OAuth 状态
  -> server 创建 OAuth session 并处理 callback
  -> server 从 OAuth user info 读取 `open_id`，并以 `(tenantKey, open_id)` 解析/保存身份和凭据
  -> callback 的精确 origin + 路径被识别为支持页面，但不提供自动化动作或侧边栏
  -> callback 页面将结果暴露给 content script
  -> extension 存储 masterUserId 并刷新授权状态
  -> server 为 workflow 调用存储或刷新 Lark token
```

### 独立 FE 插件登录生命周期

```text
FE 创建有效期五分钟的一次性 challenge，并接收 HttpOnly 浏览器 proof cookie
  -> 同源 Octo content script 仅通过 DOM event 接收 challengeId + nonce
  -> background 验证页面 origin 等于所选 SERVER_URL origin
  -> background 使用已存储的 masterUserId 将 challengeId 发送至 server 批准接口
  -> server 验证或刷新既有 Lark 授权，再绑定 challenge
  -> content script 仅向 FE 返回 nonce + approved/failed 状态
  -> FE 携带 HttpOnly 浏览器 proof 完成 challenge，并获得不透明的 Web session
```

### 时序图

```mermaid
sequenceDiagram
    actor User as 用户
    participant FE as FE 页面
    participant CS as 插件 Content Script
    participant BG as 插件 Background
    participant API as Octo Server
    participant DB as PostgreSQL

    User->>FE: 点击“使用 Octo 插件登录”
    FE->>API: POST /api/web/plugin-login/start
    API->>DB: 创建仅保存 hash 的一次性 challenge
    API-->>FE: challengeId 与 HttpOnly proof cookie

    FE->>CS: DOM CustomEvent（nonce、challengeId）
    CS->>BG: chrome.runtime.sendMessage (challengeId, pageOrigin)
    BG->>BG: 校验所选 server origin，读取已保存的 masterUserId
    BG->>API: POST /api/web/plugin-login/approve (challengeId, masterUserId)
    API->>DB: 验证 Lark 授权并绑定 challenge
    API-->>BG: approved
    BG-->>CS: approved 或带错误码的失败结果
    CS-->>FE: DOM CustomEvent（nonce、status）

    FE->>API: POST /api/web/plugin-login/complete（challengeId、proof cookie）
    API->>DB: 原子消费 challenge 并创建 Web session
    API-->>FE: Set-Cookie: octo_web_session
    FE->>API: GET /api/web/profile
    API-->>FE: 脱敏资料、Lark 与 Meegle 授权状态
```

桥接层绝不向页面 JavaScript 返回 `masterUserId`、Lark/Meegle token、Meegle user key 或 cookie；此登录路径也不检查 Meegle 授权。

### 失败点

| 失败现象 | 最可能的归属方 |
| --- | --- |
| 无法读取页面身份 | extension/content script |
| 无法解析 `masterUserId` | server identity |
| 缺少 Meegle 绑定 | server identity store |
| 无法获得 auth code | extension 的 Meegle 页面桥接或平台 |
| Lark callback 与所选环境不一致 | extension public-config 缓存来源或 server `LARK_OAUTH_CALLBACK_URL` 配置 |
| token 已过期或刷新失败 | server auth service 或平台 |
| 动作调用时缺少 `masterUserId` | extension dispatcher |

### 代码规则

- Extension may trigger auth, but token exchange and persistence stay on server.
- Never send raw browser cookies to server.
- Standalone FE plugin login must use one-time server challenges and an opaque HttpOnly web session; it may reuse existing server-side Lark authorization but must not read it in page JavaScript.
- Lark App H5 login uses `/api/lark/auth/h5/start` and `/complete`: the Server checks the configured Web origin, binds a three-minute challenge to an HttpOnly browser proof, atomically consumes the challenge, verifies the Lark code, maps `(tenantKey, openId)` to the Octo user and issues the existing Web Session. Login-only tokens do not replace stored API credentials. Profile returns `user.id`, `user.larkOpenId`, and `user.larkTenantKey`; clients cannot submit these identifiers to choose the acting identity. `/api/lark/auth/h5/signature` validates the Web Session and same-origin URL, signs with a server-only cached JSAPI ticket, and returns fresh public signature parameters. The signing endpoint remains available, but the Ticket AI FE no longer calls it or collects/reports input-menu `openChatId` (v13); users select Tickets by title/number or an existing Ticket deep link. H5 login remains independent of JSAPI signing. Implementation and verification: [Ticket AI app task](../../tasks/ai-ticket/2026-09-23-lark-ticket-analysis-app.md).
- Action errors must distinguish identity missing, auth missing, token expired, and platform rejected.

## 8. Lark Base 到 Meegle 工作项生命周期

### 技术对象

- `LarkBitableRecord`
- `WorkitemMapping`
- `ExecutionDraft`
- `MeegleApplyInput`
- `MeegleWorkitem`
- `LarkWriteback`

### 生命周期

```text
Lark Base 记录页或批量视图
  -> extension 触发创建或批量创建 workflow
  -> server 校验请求：baseId/tableId/recordId/masterUserId
  -> server 构建已授权的 Lark client
  -> server 读取 LarkBitableRecord
  -> server 提取 Issue 类型
  -> server 解析 WorkitemMapping
  -> server 构建 ExecutionDraft
  -> executeMeegleApply 解析用户与 Meegle token
  -> createWorkitemFromDraft 调用 Meegle 创建 API
  -> 已创建的 Meegle id 形成 Meegle URL
  -> server 将 Meegle 链接回写至 Lark Base
  -> server 返回主工作项与全部工作项
```

### 状态

| 状态 | 含义 |
| --- | --- |
| `record_loaded` | 已读取 Lark 记录 |
| `mapping_resolved` | Issue 类型已匹配一个或多个 Meegle 映射 |
| `draft_built` | 已创建 `ExecutionDraft` |
| `apply_ready` | 身份与 Meegle token 已就绪 |
| `workitem_created` | Meegle 已创建工作项 |
| `writeback_done` | 已将 Meegle 链接回写至 Lark 记录 |
| `failed` | 已返回带工作流错误码的失败结果 |

### 当前风险

- `WorkitemMapping` supports config, but defaults and some fields remain hardcoded.
- `ExecutionDraft.fieldValuePairs` can contain direct Meegle field keys.
- `createWorkitemFromDraft` handles create-time field restriction by retrying after platform error.
- Lark writeback failure happens after Meegle creation, so partial success needs explicit diagnostic handling.

### 代码规则

- New Lark field to Meegle field mapping should go through config or metadata resolver.
- `ExecutionDraft` should move toward semantic field keys before Meegle payload creation.
- When this workflow is refactored, workitem creation and Lark writeback should log the same `actionRunId` and idempotency key.
- Partial success must be visible: workitem created but Lark writeback failed is not the same as create failed.

## 9. Meegle 工作项生命周期

### 技术对象

- `MeegleWorkitem`
- `MeegleWorkitemRoleMember`

### 生命周期

```text
ExecutionDraft
  -> 将 fieldValuePairs 转为 Meegle field_value_pairs
  -> 调用 Meegle createWorkitem
  -> adapter 接收 id 或完整对象
  -> 若仅有 id，adapter 获取完整工作项详情
  -> workflow 接收 workitemId 与字段
  -> 后续 updateWorkitem/comment/detail 操作使用 projectKey + workitemTypeKey + workitemId
```

### 状态

| 状态 | 含义 |
| --- | --- |
| `drafted` | server 已具备目标 project/type/template 与字段 |
| `creating` | 已发送创建 API 请求 |
| `created_id_only` | 平台仅返回工作项 id |
| `created_loaded` | 已获取完整工作项详情 |
| `updating` | 已发送字段更新 API 请求 |
| `updated` | 平台已接受更新 |
| `rejected` | 平台拒绝字段、授权或状态变更 |

### 当前风险

- Meegle field writability is discovered at runtime.
- Same business field may map to different `field_key` across story/product bug/tech task.
- Some code paths read fields from flat object, others from nested `fields` / `field_value_pairs`.

### 代码规则

- Workflows should not hardcode `field_*`.
- Adapter should normalize field access shape.
- Meegle snapshot `assignee` is the display projection of the system `current_status_operator` (Current owner) field. Preserve all current owners in source order, and do not infer this value from workflow-node owners or type-specific roles.
- Current related people come only from `fields.work_item_attribute.role_members`. The cleaner requires stable role/member keys, trims display names, deduplicates only within the same role, and never persists member email. A missing path means “evidence unavailable” and preserves the existing relation projection; an observed empty array means “confirmed empty” and clears it; malformed observed data fails that workitem cleaning.
- Persist current related people in `meegle_workitem_role_members` under the full workitem composite key. Scalar cleaning and relation replacement share one transaction. API reads relations in batches and filters by stable `memberKey`; the Meegle `Subscribed` quick filter resolves the current user's key from the authenticated Server session and applies it as an independent AND group beside manual related-person and other list filters. FE must not receive that session identity key and displays related people separately from `assignee`. Sprint views must label this projection “当前相关人” because no role-member history is retained.
- Meegle source creation time is normalized by the adapter and persisted as the dedicated nullable `created_at` snapshot projection; list APIs must not reopen `payload_json` to display or sort it.
- Metadata resolver should validate create/update payload before platform request.
- Persist the Sprint relation as stable `sprint_id` plus display-only `sprint` name. Do not use the mutable name as the join identity.
- Canonical lifecycle cleaning only reads the current workitem detail already fetched. `item_start_time` and `item_finish_time` map directly from `start_time` and `finish_time` to `YYYY-MM-DD`; missing, cleared, or invalid source values become null, and invalid nonempty values emit a structured warning. Do not infer either field from status, workflow nodes, creation time, old snapshot values, or `updatedAt`.
- Story System resolves `field_0dba3a` before fallback `field_00f541`; Tech Task uses `field_6da66b`; Production Bug uses `field_4976fc`. Only Odoo/Portal EU/US/UK normalize to `eu`/`us`/`uk`; empty or unrecognized current source clears the projection, with a structured warning for nonempty unrecognized values.
- Meegle incremental MQL `updated_at` is the source-version authority and is stored at second precision as `YYYY-MM-DD HH:mm:ss` UTC. Stores and FE must compare/parse this alongside legacy ISO values. An invalid observation is written and cleaned before the scope fails, so checkpoint CAS does not advance.
- Keep the current Sprint relation and lifecycle facts (`sprint_id`, `sprint`, `add_to_cycle_time`, `current_node_start_time`, `item_start_time`, `item_finish_time`) as the compatibility snapshot. `current_node_start_time` is the source current node's `actual_begin_time`, not the work item lifecycle start. In addition, persist one `MeegleWorkitemSprintMembership` row per continuous Sprint interval, identified by stable `sprint_id`; close the old interval before opening a new one in the same PostgreSQL transaction. Historical inference stays `historical_inferred`, while genuinely new incremental intervals use `incremental_observed`.
- Sprint history API projections must expand workitems from `MeegleWorkitemSprintMembership`, not regroup the current snapshot by its latest `sprint_id`. A closed original interval remains visible after A → B. Server may derive an outgoing “carryover to B” label only when the interval is `incremental_observed`, both Sprint date ranges are known, and A was unfinished at its end-day cutoff; FE renders that result without re-deriving history.
- Incoming membership classification is derived per request by a Server domain function over the ordered membership intervals plus Sprint date snapshots: `carryover` (prior different-Sprint interval that is `incremental_observed` with both Sprint date ranges known and unfinished at its end-day cutoff; carries the source Sprint id), `planned` (`added_at <= Sprint start + 24h`), `after_cycle`, and `unknown` (insufficient dates). Inferred intervals never derive historical Carryover — they classify as `unknown` — while inferred `planned`/`after_cycle` results are flagged `estimated`. FE renders these labels and the estimated flag without recomputing.
- `item_cycle_tag` and Carryover remain derived classifications and are not stored.
- Backfill of persisted intervals for existing workitems uses the idempotent `platform:init-sprint-memberships` entry (dry-run by default, `--apply` to write). It creates at most one open `historical_inferred` interval per workitem that currently has a Sprint (`added_at` from the stored `add_to_cycle_time`, else `max(workitem created time, Sprint start)`; start/finish from the PG-only projection clamped to `added_at`), skips workitems that already have an open interval, never requests Meegle, and cannot recover Sprint relations already overwritten in the snapshot. Before inserting, lock the current workitem snapshot row using the same lock order as incremental upsert, revalidate its Sprint, then check for an existing open interval.

## 10. Meegle Story 研发Review 生命周期

### 技术对象

- `MeegleStoryBackBriefAction`
- `AcpKimiOneShotRuntime`
- Story semantic fields: `storySummary`, `techSummary`

### 生命周期

```text
Meegle Story 详情页
  -> server page config 返回 story-prd-to-simplified 动作
  -> extension 携带 actionRunId 与页面上下文分发 backend_api executor
  -> server 校验请求并解析 masterUserId
  -> server 刷新 Meegle 凭据
  -> server 获取 Story 工作项详情
  -> workflow 读取 storySummary 语义字段
  -> workflow 获取 Story ACP 并发槽位
  -> ACP proxy 创建一次性 Kimi runtime
  -> ACP runtime initialize -> session/new -> prompt
  -> workflow 收集 agent_message_chunk 文本
  -> ACP proxy 在 finally 中关闭 runtime
  -> workflow 将收集文本写入 techSummary 语义字段
  -> server 返回结果或结构化错误
```

### 状态

| 状态 | 含义 |
| --- | --- |
| `action_visible` | page config 已匹配 Meegle Story 详情页 |
| `request_validated` | DTO 已接受 URL 或 project/type/id 输入 |
| `identity_resolved` | 主用户同时具备 Meegle 与 Lark 身份 |
| `credential_ready` | Meegle 凭据刷新成功 |
| `story_loaded` | 已获取 Meegle Story 详情 |
| `summary_ready` | 已找到非空的 `storySummary` |
| `acp_slot_acquired` | Story ACP 并发限制器已接受本次运行 |
| `acp_running` | one-shot ACP runtime 已初始化并正在生成 |
| `acp_closed` | one-shot runtime 已在生成完成或失败后关闭 |
| `tech_summary_updated` | Meegle 已接受对 `techSummary` 的覆盖写入 |
| `failed` | 工作流已返回类型化错误，未继续执行不安全步骤 |

### 失败契约

| 错误码 | 阶段 | 禁止的操作 |
| --- | --- | --- |
| `ACP_CONCURRENCY_LIMITED` | `adapter.acp.queue` | 启动 ACP 或更新 Meegle |
| `ACP_ANALYSIS_TIMEOUT` | `adapter.acp.prompt` | 更新 Meegle |
| `ACP_INITIALIZE_TIMEOUT` | `adapter.acp.initialize` | 更新 Meegle |
| `ACP_PROCESS_EXITED` | `adapter.acp.process` | 更新 Meegle |
| `ACP_EMPTY_RESULT` | `server.workflow.completed` | 更新 Meegle |

### 代码规则

- Story back-brief uses ACP one-shot, not reusable chat sessions.
- One-shot sessions must not be written to `KimiSessionRegistry` or `AcpKimiSessionOwnershipStore`.
- `chatOneShot()` may emit `session.created` and `done` for diagnostics, but the emitted session id is not resumable.
- Concurrency is server-owned and configured by `STORY_PRD_TO_SIMPLIFIED_ACP_CONCURRENCY_LIMIT` with default `3`.
- Prompt timeout is server-owned and configured by `STORY_PRD_TO_SIMPLIFIED_ACP_TIMEOUT_MS` with default `110000`.
- Only successful, non-empty ACP output can be written to `techSummary`.

## 11. Lark Bug 分析生命周期

### 技术对象

- `LarkBugAnalyzeAction`
- `AcpKimiOneShotRuntime`
- Meegle Production Bug semantic field: `analysisSummary`

### 生命周期

```text
Meegle Production Bug 详情页或 Lark 创建 Meegle Item 的记录页
  -> server page config 返回 lark-bug-analyze 动作
  -> extension 携带 actionRunId 与页面上下文分发 backend_api executor
  -> server 校验请求并解析 masterUserId
  -> server 对 Meegle 输入刷新 Meegle 凭据，或对 Lark 记录输入刷新 Lark 凭据
  -> server 获取 Production Bug 工作项详情或 Lark Base 记录详情
  -> 可用时，Lark 记录输入从 Lark Message Link 的目标消息读取 bug_description
  -> workflow 使用 workflow_prompts 中的 lark.bug.analyze 渲染 prompt
  -> workflow 获取 Lark Bug ACP 并发槽位
  -> ACP proxy 创建一次性 Kimi runtime
  -> workflow 收集 agent_message_chunk 文本
  -> ACP proxy 在 finally 中关闭 runtime
  -> Meegle 输入将收集文本写入 analysisSummary 语义字段
  -> Lark 记录输入将收集文本追加至 Details Description
  -> server 返回结果或结构化错误
```

### 代码规则

- Lark Bug analysis uses ACP one-shot, not reusable chat sessions.
- One-shot sessions must not be written to reusable session ownership state.
- Concurrency is server-owned and configured by `LARK_BUG_ANALYZE_ACP_CONCURRENCY_LIMIT` with default `3`.
- Prompt timeout is server-owned and configured by `LARK_BUG_ANALYZE_ACP_TIMEOUT_MS` with default `110000`.
- The prompt template lives in PostgreSQL `workflow_prompts` under key `lark.bug.analyze`.
- For Meegle input, `analysisSummary` is resolved through production bug fallback config and currently writes to the field used by Lark push message content.
- For Lark record input, the action requires a real Lark Base `recordId`; `wikiRecordId` must not be used as a Bitable record id.
- For Lark record input, `bug_description` is sourced from the `Lark Message Link` target message when available, with record fields as fallback.
- For Lark record input, the action appends the analysis to `Details Description` rather than replacing existing details.

## 12. Meegle 字段元数据生命周期

### 技术对象

`MeegleFieldMetadata`

这是当前缺失、应成为一等生命周期对象的技术对象。

### 目标生命周期

```text
projectKey + workitemTypeKey
  -> resolver 加载 getFields(projectKey)
  -> resolver 加载 getWorkitemMeta(projectKey, workitemTypeKey)
  -> resolver 构建语义字段映射
  -> resolver 记录创建/更新可写性与选项值
  -> workflow 向 resolver 请求语义字段
  -> resolver 返回实际 field_key 或类型化错误
  -> adapter 发送已校验的 payload
```

### 目标状态

| 状态 | 含义 |
| --- | --- |
| `unknown` | 尚未加载元数据 |
| `loaded` | 已获得平台原始元数据 |
| `resolved` | 语义字段已映射为实际 `field_key` |
| `validated_for_create` | 字段允许写入创建 payload |
| `validated_for_update` | 字段允许写入更新 payload |
| `stale` | 平台元数据可能已变化 |
| `rejected` | 字段缺失、不可写、选项缺失或被平台规则拦截 |

### 当前状态

- Adapter already exposes metadata APIs.
- Workflow services do not centrally use metadata before create/update.
- Field IDs are still hardcoded in Lark push, Lark Base workflow, GitHub lookup/branch creation paths.

### 代码规则

- Add metadata fixtures for production bug and story before changing field-heavy flows.
- Introduce semantic names such as `larkRecordLink`, `larkMessageLink`, `larkUpdateMessage`, `larkUpdateStatus`, `system`, `plannedVersion`, `plannedSprint`.
- Treat fallback hardcoded `field_*` as migration config, not business logic.

## 13. Meegle 到 Lark 推送生命周期

Web Ticket 字段编辑将状态写为 `Finish` 时，同样在单次 Base 更新请求中写入 `关闭时间`（服务器当前毫秒时间戳，覆盖旧值）。写入成功后执行单 Ticket 同步和清洗，返回 ISO 格式 `closedAt` 供页面刷新；同步失败沿用 `larkBaseUpdated: true / syncFailed: true` 部分成功语义。其他状态或字段修改不写关闭时间。

Web Ticket 详情的“解决方案”通过编辑图标进入多行编辑，只有保存图标提交 `POST /api/web/lark-tickets/:recordId/fields` 的 `field: "solution"`；沿用 Web session 与 `platformSync` 权限。服务端将其映射到 Base“解决方案”，去除首尾空白、保留内部换行，允许空字符串清空，最多 20,000 字符；其他字段仍要求非空且最多 512 字符。保存后沿用单 Ticket 同步清洗，返回字符串 `solution`（清空为 `""`），FE 更新详情和导航缓存。失败或本地同步失败保留草稿并分别提示；编辑状态按 API origin 与完整 Base/Table/Record 身份隔离，切换丢弃草稿并忽略迟到响应。批量导入、清洗策略及 AI 流程不变。验证记录见 [解决方案编辑任务](../../tasks/platform-data/2026-09-15-ticket-solution-editor.md)。

### 技术对象

`MeegleLarkPushAction`

### 生命周期

```text
Meegle 工作项详情页
  -> server page config 返回更新/推送或 bug-ticket 动作
  -> extension 动作触发 server endpoint
  -> server 将 masterUserId 解析为 Meegle user key
  -> server 刷新 Meegle 凭据
  -> server 获取 Meegle 工作项详情
  -> server 提取 Lark 记录链接、消息链接、更新消息与更新状态
  -> 若已更新则停止
  -> 有记录链接时将 Lark Base 状态改为 Finish，并在同一请求中将关闭时间写为服务器当前毫秒时间戳
  -> 有消息链接时发送 Lark 消息与反应
  -> 将 Meegle 状态字段更新为已更新
  -> 返回动作结果
```

### 状态

| 状态 | 含义 |
| --- | --- |
| `action_visible` | page config 已匹配 Meegle 工作项页面 |
| `credential_ready` | Meegle token 已就绪 |
| `workitem_loaded` | 已获取 Meegle 详情 |
| `fields_extracted` | 已读取 Lark 链接、消息与状态字段 |
| `already_updated` | Meegle 状态表明无需操作 |
| `lark_updated` | Lark Base 状态已改变 |
| `message_sent` | Lark 消息已发送 |
| `reaction_added` | 已添加 Lark 反应 |
| `meegle_status_updated` | Meegle 状态字段已写入 |
| `failed` | 某一步失败，或缺少必要字段 |

### 当前风险

- Uses hardcoded Meegle field IDs for Lark links and update status.
- Missing fields return a plain workflow error string, not a typed platform/metadata error.
- Updating Lark and then failing Meegle status update creates partial success.

### 代码规则

- Field extraction must use metadata resolver or centralized semantic mapping.
- Return flags should stay explicit: `larkBaseUpdated`, `messageSent`, `reactionAdded`, `meegleStatusUpdated`.
- When this workflow is refactored, partial success should include stage and actionRunId.

## 14. GitHub 工作项动作生命周期

### 技术对象

- GitHub PR URL context
- Meegle workitem lookup result
- GitHub branch preview/create request
- Meegle workitem PR picker/link request
- GitHub PR Odoo.sh build badge
- GitHub PR 列表预览与关联 Meegle 快照投影

### 生命周期

```text
GitHub PR 页面或 Meegle 工作项页面
  -> server page config 返回 GitHub 动作或 Meegle 分支动作
  -> extension 打开本地 modal/controller
  -> 需要 Meegle 数据时，server 解析 masterUserId 与 Meegle 授权
  -> server 获取 Meegle 工作项详情或按 PR 反向查找
  -> server 解析 system/version/sprint 等 Meegle 字段
  -> server 将 system 映射为 GitHub repo
  -> server 预览或创建分支
  -> extension 展示结果
```

GitHub PR 的只读 Odoo.sh 状态采用独立路径：

```text
GitHub PR 页面
  -> content script 仅解析 owner/repo/pullNumber
  -> background 以浏览器自动附带的 opaque HttpOnly Octo Web session 请求 server
  -> server 用 GitHub adapter 获取当前 head ref
  -> server 以 repo 映射唯一的 eu/uk/us 环境，并读取 Odoo DevOps Redis snapshot
  -> extension 在状态标签旁和 Merge Button 上方渲染同一环境的只读 badge
```

此读取路径不读取、不持久化也不转发浏览器 cookie；服务端 CORS 只允许配置的 extension origin 使用凭据。

Meegle Web 页面不把 Odoo.sh 快照放在首屏读取路径：

```text
#meegle-workitems
  -> 当前筛选下的一页本地工作项（最大 1000 条）+ Sprint 筛选项 + 本地 PR 摘要
  -> 不读取 Sprint 归属历史，也不请求 Odoo DevOps

#meegle-sprints
  -> /api/web/meegle-sprints 读取本地 Sprint 快照和归属历史
  -> 不受工作项普通列表分页影响，也不请求 Odoo DevOps

Meegle 工作项 / Sprint 详情页面挂载后独立加载构建状态
  -> 页面只请求一次 GET /api/web/github-pr-odoo-devops-build?all=true&actionRunId=...
  -> server 并行读取 eu/uk/us，冷缓存在本次请求内等待环境级单飞刷新
  -> 返回三个环境的安全构建投影；页面以 repo 对应环境 + headRef 匹配所有 PR
  -> 分组展开、筛选、组件重挂载复用页面结果，不逐 PR 请求或轮询
  -> 刷新和 Redis/in-process TTL 缓存均以 eu/uk/us 为单位，绝不以 repo 或单条 PR 为单位
```

批量模式沿用 opaque HttpOnly Web session，Zod 校验 `all=true` 和 `actionRunId`；不与 owner/repo/pullNumber 单 PR 参数混用。返回 `{ ok: true, data: { actionRunId, environments } }`，每环境包含 `environment`、`state: ready|unavailable`、`stale`、`builds: [{ branch, status, result }]`；失败环境另含安全 `error`（layer/module/stage/errorCode）。不输出项目、数据库或连接地址等原始上游字段。已有旧快照即时返回并后台刷新；单环境失败不丢弃其他环境结果。FE 只显示不可用状态，不发单 PR 回退请求；无 headRef 或未映射仓库同样不触发 GitHub 查询，刷新页面可重新读取。

单 PR GET 的 owner/repo/pullNumber/headRef 模式保持兼容：冷缓存仍为 `202 refreshing`，缺少 headRef 时可通过 GitHub adapter 查询。

Meegle 工作项快速关联 PR 采用本地候选、远端写入的独立路径：

```text
#meegle-workitems 的空 PR 图标，或悬停/聚焦工作项后按 g
  -> FE 携带 projectKey + workItemTypeKey + workItemId 请求候选项
  -> server 从本地 Meegle 快照读取 System，并映射唯一 GitHub 仓库
  -> server 只返回该仓库本地 open/draft PR 快照的 ID、author、head/base branch 等摘要
  -> 用户选择后，FE 生成 actionRunId 并提交精确 PR 标识
  -> server 重验 System 仓库和本地候选状态，再通过 GitHub adapter 读取远端最新 PR
  -> 标题缺少精确 m-<workItemId> 标记时 PATCH 标题；已有标记时不重复写入
  -> server UPSERT GitHub 返回值，FE 立即把关联 PR 投影到当前工作项
```

候选读取不调用 GitHub，也不读取 Odoo.sh。远端标题写入成功但本地快照 UPSERT 失败属于显式 partial success；重试时会因标题已有标记而跳过重复 PATCH，只修复本地快照。

旧单 PR/单环境接口的冷缓存 202 响应可由调用方轮询；Meegle 页面批量模式不返回 202。已有但过期的环境快照立即标为旧数据，同时在后台刷新，用户下次打开可获取新状态。Redis 不可用时保留进程内 30 分钟 TTL 兜底；这不是跨重启持久化保证。

分支快照保留未构建分支。当构建状态和结果同时为空时，单个 PR 的构建接口返回 `ready` 和 `build: null`，批量构建结果及 PR 列表、预览跳过该构建。仍在测试且尚无结果的状态正常展示。

GitHub PR 列表及预览也通过 `getOrStartRefresh` 读取环境缓存，不等待 Odoo DevOps 上游刷新。返回 `odooShBuildState`（`ready/refreshing/unavailable/unmapped`）和 `odooShBuildStale`，空构建数组不能单独代表无构建；只有 ready 的空结果才表示已确认无构建。旧快照立即展示并标注旧数据，冷缓存 refreshing 的状态展示通过构建接口补查。环境刷新失败后，冷缓存与旧缓存页面读取均冷却 30 秒；同步 list 入口也遵守失败冷却，显式/定时 refresh 仍可强制刷新。

FE 构建状态组件在同一标签页按 API base、owner、repo、PR 编号和 headRef 共享请求、轮询与结果。202 使用 1/2/4/8/8 秒退避，最多共 6 次请求，单次请求超时 10 秒；503/其他失败立即停止，成功与失败结果保留 30 秒供重复挂载复用。最后一个组件卸载时取消后续轮询，在途响应不再通知已卸载组件。终态不自动周期刷新；冷却结束后新挂载可重新尝试。显式清除 DevOps 缓存同时失效 FE 构建共享缓存和 PR 预览缓存，并忽略重置前的迟到结果。实现及验证见 [构建请求优化任务](../../tasks/platform-data/2026-09-24-odoo-build-request-volume.md)。

Octo FE 的 GitHub PR 列表表头可使用受 opaque HttpOnly Octo Web session 保护的重置接口；请求携带 `actionRunId`，服务端一次删除 EU、UK、US 三个 Odoo DevOps 分支缓存 key，随后列表刷新构建状态。

GitHub PR 同步快照会从标题与描述中保留 `meegleIds`。Web 列表只投影这些关联 ID，并在 Author 后显示“关联 Meegle”列，不读取 Status、Sprint 或 Version。用户悬停或聚焦某条 PR 后按 Space，FE 调用 PR 专用预览接口；Server 读取该 PR 快照，再用其全部 `meegleIds` 一次批量查询本地 `meegle_workitem_syncs`，返回工作项标题、Status、Sprint 与 Version。未在本地找到的原始 ID 仍会显示；FE 在当前会话按 PR 缓存成功的预览结果。PR 描述来自 GitHub 同步快照，Odoo.sh 状态来自环境级 DevOps 缓存投影。

### 当前风险

- GitHub actions also hardcode Meegle field IDs for system/version/sprint.
- The action starts as `frontend` executor but depends on server-side Meegle/GitHub orchestration.
- Field metadata limitations are shared with Meegle workflows but not yet centralized.

### 代码规则

- Treat GitHub actions as frontend modal plus server workflow, not extension business logic.
- Meegle field resolution should share the same metadata resolver as Lark workflows.
- GitHub PR 列表只读取关联 ID；完整 Meegle 字段应在预览边界按单个 PR 的全部 ID 批量读取本地快照，并保留无法解析的原始 ID。不要逐 ID 查询或为列表预加载全部工作项详情。
- Meegle PR 候选仓库必须由 Server 从 System 映射；选择时重新读取远端 PR，并在成功写入后用平台返回值刷新本地同步快照。FE 只负责候选交互和即时投影。

### Workspace 搜索与 Ticket 筛选

Workspace 全局搜索和 Ticket 搜索只读取 Octo 已同步、已清洗的 PostgreSQL 快照。FE 在输入停止 300ms 后请求 Server；Server 校验 opaque Web session 与 `platformLists` 权限，再进行参数化查询。全局搜索仅投影标题、对象类型、状态、业务编号和详情定位信息，不调用外部搜索 API，也不返回源字段、AI 正文或凭据。FE 取消过期请求并忽略迟到响应。全局搜索面板采用顶部输入栏、类型切换与紧凑结果行；可选 `kind=lark-tickets|meegle-workitems|github-pull-requests` 在后端分页前筛选，省略时查询全部类型。切换类型重置 offset，加载更多携带相同 kind，旧类型的响应不能覆盖当前结果。

| 接口 | 契约 |
| --- | --- |
| `GET /api/web/platform-data/search` | `q`：1–200 字符；`limit`：默认 20、最大 50；`offset`：默认 0。标题与编号忽略英文大小写、按字面包含匹配（`%`、`_` 不作为通配符），编号可带 `#`。精确编号优先，再按标题和平台复合标识稳定排序；返回 `items/hasMore/nextOffset`。沿用 `actionRunId`，错误包含 `layer/module/stage/errorCode`。 |
| `GET /api/web/platform-data/lark-tickets` | 新增 `q` 和可重复的 `requester`；与现有 `responsible/issueType/status` 等条件组合，统一先筛选再计算 total 和分页。 |
| `GET /api/web/platform-data/lark-ticket-filter-options` | 从全量 Ticket 清洗字段返回去重的 `requester/responsible/issueType`，不受当前页面搜索或分页限制。 |

上述搜索与筛选选项接口在通用 `master-user-id` 中间件中按精确路径豁免，由各自控制器校验 Web session 和 workspace 权限。

业务编号映射为 Lark `ticketNumber`、GitHub `pullNumber`、Meegle `workItemKey`（缺失时 `workItemId`，同时支持按 ID 查找）。GitHub 使用仓库范围区分相同 PR 编号，并区分 open/draft/closed/merged。Meegle 搜索沿用工作项列表排除 Sprint 的边界。Ticket 进入现有 Octo 详情，Meegle/GitHub 打开既有平台详情入口。

Ticket 需求人、负责人按逗号分隔后的完整展示名匹配；同一字段多选为 OR、不同字段为 AND。搜索输入与选择在工作台内返回列表时保留；改变查询重置分页。搜索框在加载、空结果和失败状态仍可操作。实现与验证见 [搜索任务](../../tasks/platform-data/2026-09-15-workspace-search-ticket-filters.md)。

## 15. 动作运行追踪生命周期

### 技术对象

`ActionRunTrace`

该对象目前仍是规则层要求，尚未完整实现。

### 目标生命周期

```text
用户点击动作
  -> extension 创建 actionRunId
  -> popup 记录 extension.action.clicked
  -> background 记录 background.action.dispatch
  -> server 记录 server.action.received
  -> identity/auth/workflow/adapter 日志使用同一 actionRunId
  -> 平台错误被归一化
  -> server 响应返回 actionRunId 与 layer/module/stage/errorCode
  -> popup 展示或导出诊断结果
```

### 异步后端动作扩展

长时间 ACP workflow 可由 server action catalog 将 `execution.mode` 标为 `async`。extension 仅按 catalog 的提交、状态查询与通知文案执行：

```text
extension POST 动作
  -> server 按 actionRunId 持久化排队运行记录
  -> server 立即返回 queued
  -> server 后台 workflow 更新 running/succeeded/failed
  -> extension 轮询配置的状态路由并展示配置的完成通知
```

PR Quick scan / Deep review 的运行状态存于 PostgreSQL `github_pr_review_runs`；PR 评论只在任务成功时创建。

### 目标状态

| 状态 | 含义 |
| --- | --- |
| `started` | 已点击动作 |
| `context_attached` | 已附带页面与身份上下文 |
| `server_received` | backend 已接受请求 |
| `auth_checked` | 必要授权已通过或失败 |
| `workflow_running` | 业务工作流正在运行 |
| `adapter_request_sent` | 已发送平台请求 |
| `platform_response_received` | 已收到平台响应 |
| `completed` | 动作成功 |
| `failed` | 动作返回归一化错误 |

### 代码规则

- For new or refactored cross-layer actions, `actionRunId` should be generated once per user action.
- Every server workflow should accept/pass it, even if optional during migration.
- Error response should identify one responsibility layer, not only a generic message.

## 16. 建议的修复顺序

| 顺序 | 技术对象 | 原因 |
| --- | --- | --- |
| 1 | `ActionRunTrace` | 没有追踪时，后续失败难以定位 |
| 2 | `AutomationActionConfig` executor | 使 server catalog 成为真正的动作来源 |
| 3 | `ExtensionPageConfig` 兜底与 fixture | 降低 extension/server 页面映射漂移 |
| 4 | `MeegleFieldMetadata` 解析器 | 解决动态字段 ID 与可写规则 |
| 5 | `ExecutionDraft` 语义字段 | 将字段 ID 移出 workflow 层 |
| 6 | 真实 E2E 授权 smoke | 确认真实 Lark/Meegle 授权路径 |

## 17. 审查清单

修改任一技术对象时：

1. 编辑前识别归属层。
2. 确认该对象在本文档中有生命周期状态。
3. 在同一生命周期边界新增或更新测试。
4. 若新增或重构跨 extension/server/adapter/platform 的流程，携带 `actionRunId`。
5. 若写入 Meegle 字段，集中将语义字段解析为 `field_key`。
6. 若可能出现部分成功，返回类型化 stage 与结果标志。

### Odoo.sh build 失败通知

Odoo.sh 业务同步与通用消息发送是两个独立调度的 Server-owned Worker，共读 `platform-sync.local.json`（可由 `PLATFORM_SYNC_CONFIG_PATH` 指定）。`scheduler.enabled` 是总开关，`scheduler.tasks.odooSh` 控制构建刷新及目标群，`scheduler.tasks.messageDelivery` 控制通用发送的轮询、批量、超时和重试。两个任务都依赖 Server 存活；配置修改后重启 Server，现有 platform-sync-worker 不重复启动它们。

通知目标由 `scheduler.tasks.odooSh.chatId` 配置，默认值见 `server/src/config/platform-sync-config.ts`。更换群只影响配置生效后新入队的消息，已有 `message_outbox` 记录保留生成时的目标群；最近一次更换见[任务记录](../../tasks/engineering-ops/2026-09-16-odoo-notification-chat.md)。

DevOps 登录失效告警通过 `scheduler.tasks.odooSh.authFailureNotification` 单独配置 `enabled`、`chatId` 和 `recipientGithubLogins`，旧配置默认关闭，群缺省继承 Odoo.sh 群。接收人的 GitHub 登录名通过既有唯一 active 用户绑定解析成 Lark @；未绑定时仍生成群通知并记录未解析人数，不猜测用户身份。告警与构建失败的 `notificationEnvironments` 无关，覆盖共享会话访问的 EU/UK/US。

定时刷新收集 adapter 的类型化 `ODOO_DEVOPS_AUTH_REQUIRED`（现有 401/403/重定向鉴权映射），将同轮失败环境合并成一条完整消息交给通用 outbox。网络错误、5xx 和未配置不会触发登录失效告警。会话 SHA-256 摘要与群组成幂等键，原始会话不进入消息、队列或日志；同一会话同一群跨轮次及重启只入队一次，更换会话后再次失效可以通知。该策略不发送定期催办或恢复通知，也不会因接收人列表修改补发同一会话的既有通知。准备失败可在下一轮重试，投递失败沿用通用发送器策略。配置修改后重启 Server 生效；实现与验证边界见[任务记录](../../tasks/platform-auth/2026-11-02-odoo-devops-session-rejected.md)。

定时同步连续失败告警沿用上述开关、群和接收人。`scheduler.tasks.odooSh.syncFailureThreshold` 为正整数，默认 3。只统计启动首轮和定时轮次，按 `NODE_ENV` 和区域独立计数。部署名去除两端空白并转为小写，缺省或空白时使用 `development`。关闭告警时不累加失败，仍清理成功区域的旧故障。鉴权失败计入未成功的轮次，当轮仅走鉴权通知。若随后仍因 5xx、超时或数据校验等问题失败，达到阈值的区域合并入队。页面单独发起的刷新不计数。

Server 在 PostgreSQL 的 `odoo_sh_refresh_failures` 中为每个持续失败的区域保留一行，记录故障 ID、次数和入队标记。成功删除对应行。达到阈值后，锁定仍有效的故障行，在同一事务写入 `message_outbox` 并标记已入队。重启不重复提醒，准备失败在下次仍失败时重试。数据库不可用时可能漏记该轮，记录安全错误码 `ODOO_SH_SYNC_NOTIFICATION_FAILED`，不阻断后续调度。具体证据见[任务记录](../../tasks/platform-sync/2026-12-30-odoo-sync-alerts.md)。

PM2 ecosystem 仅在 `NODE_ENV=production` 时注册 API Server 与独立 platform-sync-worker；其他环境只注册 API Server。此进程配置不关闭上述 Server 内调度，既有非 production Worker 的移除步骤见 [平台同步运行说明](../../tenways-octo/it-platform-sync.md)。

业务同步启动后立即刷新 EU / UK / US，之后按配置间隔刷新（默认 30 分钟）。定时与页面读取共用每环境刷新 Promise。`odoo_sh_build_sync_state` 与首次快照原子保存，历史不通知，空项目也能初始化；后续为所有新增失败或失败转换写入 `odoo_sh_build_notifications` 业务事件。Odoo 生产端解析作者绑定、确定目标群并组装完整正文，在同一事务内写入 `message_outbox`、把事件标记为 `queued`；生成失败保留业务事件供后续刷新重试。build 恢复时生产端取消尚未领取的消息，已发送或发送中的消息不回滚。

`MessageDeliveryWorker` 只消费通用 `message_outbox` 的目标、正文与幂等键，不读取 build、不解析作者。发送状态、尝试次数、平台 message_id 以通用表为准；领取使用条件更新与 claim token，明确可重试的失败有限重试，发送结果不确定或确认落库失败保持待核实，过期 sending 不自动重发。关闭 Server 时等待刷新与在途发送结束（仍受整体退出超时限制）。旧 Odoo 表保留去重和审计：确定未发送的事件可转入通用队列并保留原尝试次数与退避时间；sent/failed/outcome_unknown 不重发，旧 sending 过期后转为 outcome_unknown。原 Odoo 专用消费者不再使用。

具体配置、兼容策略与验收见 [Worker 拆分任务](../../tasks/platform-sync/2026-09-13-odoo-build-sync-and-message-delivery-workers.md)。

Odoo 构建通知环境由 `scheduler.tasks.odooSh.notificationEnvironments` 控制，默认 `["eu"]`。EU / UK / US 数据仍全部同步；禁用环境不生成待发送消息，发送 Worker 启动前由 Odoo 生产端取消禁用环境已入队且尚未领取的消息。已发送、发送中、失败和结果未知的投递记录保留；重新启用环境不补发已取消或被抑制的历史事件。修改配置后需重启 Server。

### WeKnora 嵌入短时令牌

已登录 Ticket 页面加载 SDK → 携带 HttpOnly Octo Web session 请求
`GET /api/weknora/embed-token`（同时支持 `/weknora/embed-token`）→ Server 验证实际会话 →
Adapter 使用服务端 `WEKNORA_PUBLISH_TOKEN` 和固定频道兑换 → 浏览器仅收到 `{ token, expiresIn }`。
SDK 在到期前刷新；离开 Ticket/退出登录时销毁实例。接口所有响应 no-store，认证失败 401、
配置缺失 503、兑换失败 502。Origin 来自 `WEKNORA_EMBED_ORIGIN` 或 OAuth callback origin，
不信任客户端参数。实现与验证见[任务记录](../../tasks/ai-ticket/2026-09-20-weknora-widget.md)。

### Lark Ticket 字段编辑与确认

列表、详情和 `#lark-app-thread-analysis` 六属性共用 App 持有的队列。选择后立即回显，同 Ticket 停手 1 秒合并、最长等 3 秒；同字段只留最后选择，改回基线不发送。已发批次不可变，后续修改独立排队；响应只确认本批字段（Finish 可附关闭时间），不能覆盖后来选择或无关字段。列表和导航缓存受编辑版本门禁保护。

六属性使用 `POST /api/web/lark-tickets/:recordId/field-submissions`。Server 通过 Web session、platformSync 及 expectedUserId 校验账号；回读 Lark 当前记录，按字段 expected 值检查冲突，人员优先比较 open ID。仅写实际修改字段，一次更新、一次单 Ticket 同步清洗；状态 Finish 在同次更新写服务器关闭时间。元数据仍按用户/域名/Base/Table 缓存。源回读与更新之间没有 Lark 原子条件锁，不能保证与 Lark 网页编辑完全互斥。

`lark_ticket_field_submissions` 持久保存提交编号、用户、完整记录身份、差异、请求哈希和结果。状态为 preparing → writing → saved_pending_sync → saved；明确拒绝为 rejected、写前冲突为 conflict、无法确认写入为 unknown。唯一 active_ticket_key 阻止未确认 Ticket 被新提交越过，相同编号重放只返回已有状态，不重写。重新核对通过该编号读取结果并回读对应字段；写入中/未知且未匹配时继续暂停，不能因读回旧值断言未写入。确认 Lark 已成功时只重试同步，不重复写 Lark。跨进程 preparing 可通过 CAS 安全取消为 not_applied；已进入 writing 的操作不能以超时自动释放写锁。

FE 将六属性差异、基线和提交身份保存在按 API 地址与账号隔离的 sessionStorage，逐次更新并在 pagehide/beforeunload 补存。同一标签刷新先验证登录用户，再查询已发批次或回读未发草稿，核对后恢复提交；未解决冲突保留草稿并展示双方值。明确拒绝保留草稿，可重新核对或放弃未保存修改；未知结果仍允许整理后续草稿。换账号清除上一账号暂存，显式退出清除当前草稿；服务端账号守卫同时防止 cookie 已切换时派发旧账号编辑。存储不可用时提示刷新恢复限制；关闭标签不承诺恢复。

原单字段 `/fields` 保留兼容，解决方案继续手动保存，不纳入六属性自动合并或刷新暂存。当前工作台禁止解决方案保存与属性批次同时派发；Meegle 创建及本地删除等待未保存内容处理。旧单字段客户端不获得新批量协议的提交恢复保证。接口、状态与验证见[批量自动保存任务](../../tasks/platform-data/2026-11-06-lark-ticket-batched-autosave.md)和[接入契约](../../tenways-octo/lark-ticket-batched-save.md)。

### Lark App 创建 Meegle 工作项

`#lark-app-thread-analysis` 的未关联 Ticket 可由有 platformSync 权限的用户调用既有 `POST /api/web/lark-tickets/:recordId/create-meegle-workitem`。FE 只携带源记录标识及 actionRunId；Server 的类型映射、创建、链接回写与单条同步契约保持现状。属性尚未保存时不开始创建，创建期间阻止同 Ticket 属性写入；App 会话状态按 Base/Table/Record 复用在途创建请求并保存结果，搜索切换不会串记录。成功结果投影到 Ticket 和导航缓存，多项链接分别展示；本地同步失败仍保留成功结果并提示，不自动重试。已有链接或平台返回已关联时阻止重复创建，无写权限只展示已有安全链接。此 FE 入口不增强跨进程幂等保证；实现与验证见[创建功能任务](../../tasks/platform-data/2026-10-21-lark-app-create-meegle.md)。

### Lark 话题登记 Ticket

独立 platform worker 的 `larkThreadTickets` 任务（默认关闭）按配置群发现用户根话题；Base message-link 实际 URL 中的 threadid 是已有工单去重依据。每轮按需分页读取链接列并共享索引，不能用链接展示名称替代 URL。`lark_thread_ticket_scans` 独立维护首次起始边界与后续水位，成功发现入队后才推进，重叠扫描由登记表去重。首次默认不补历史。

登记运行时以既有应用凭据构建 Application Bot 客户端，由 SDK 获取缓存 tenant token；注入单条同步和 shadow 的 thread context，保证读取、创建/标题写回、回复及表情统一为应用身份，不依赖个人用户授权。共享接口中的 masterUserId 在该流程为内部 `lark-app:<appId>` 标识，不用于查找用户令牌；缺少应用凭据或平台权限时不回退用户身份。其他同步流程不受此切换影响。

客户端数字 threadid 与 API omt ID 不同。AppLink 入口验证数字话题回复 → root message → 配置群及 canonical ID，把原链接保存在 intake 的 message_link 并以 canonical ID 持久去重；生成链接使用 openthreadid/openchatid，保留原链接数字参数，解析优先 Open ID。自动入口先按 Base/Table 复用现有 `lark_ticket_thread_syncs.thread_id` 与 `messages_json.messages[].threadId` 的唯一对应映射，先完成本地比较；仍无匹配时才对缺失映射的数字链接查询一条回复并验证来源群，在进程内缓存新映射。该查询不修改既有话题快照或新建表，未有完整缓存的缺失项重启后可能再次查询；歧义、空结果或其他无法证明身份的情况不视作没有工单。单条 CLI 只初始化两张 intake 状态表，不触发全应用迁移；没有回复也没有已知根消息 ID 时不能以 threadid 冒充 message_id。

`lark_thread_ticket_intakes` 的正常生命周期为 `pending → creating → created → analyzed → titled → replying → replied → done`；`existing` 表示 Base 已有记录，`outcome_unknown` 表示创建或回帖结果需要人工核实。adapter 确认未执行的拒绝允许 `creating → pending` / `replying → titled`，阶段 CAS 同时保存错误和累计失败次数；派发不重置计数，单阶段五次失败后停止自动重试，显式单条调用仍可人工重试。超时、5xx 或其他未能确认的写入不得自动重试，旧 outcome_unknown 也不自动恢复。已知创建成功后只续跑后续步骤，已确认后只补表情，不重发确认。

稳定的工单 actionRunId 贯穿单条 Base 写入/同步、shadow、标题及确认；每次扫描单独生成 actionRunId，并通过 coordinator context 传至消息读取。HTTP 入口在缺省时生成 ID，错误响应保留相同值；自动扫描失败日志同时携带 ID 和 sourceKey。工单完成/失败日志记录 parentActionRunId，关联本次扫描与持久化执行，复用原幂等标识而不因重试生成新工单。

新建描述仅保存源消息正文，话题链接单独写入 `Lark Message Link`，不在描述末尾重复追加。新建只调用单条同步与 shadow，不等待周期候选的 settle；标题由现有 Summary provider 生成，写回 Base 并读回本地快照后才确认实际编号/标题，再给根消息添加 JIAYI。新话题无回复时，通过源链接中的 messageid 获取根消息，验证 thread 归属后保存完整上下文。正式 ticket_ai 保持独立。

`POST /api/web/platform-sync/lark-thread-tickets` 使用 Web session 与 platformSync 权限，严格 Zod 校验 chatId/startTime/endTime/apply/maxTickets/actionRunId。时间为带时区 ISO、秒精度的半开区间；默认预览，apply=true 才处理本区间内至多 maxTickets 条。区间入口与指定单条 CLI 均不改变自动游标、不消费其他待办，超额候选不进入自动队列。配置、请求示例与部分成功语义见[同步运行说明](../../tenways-octo/it-platform-sync.md#群话题自动登记工单)，验证边界见[任务](../../tasks/platform-sync/2026-11-03-lark-thread-ticket-intake.md)。

数据同步页通过既有 `GET /api/web/platform-sync-sources` 的 `backgroundTasks` 展示话题登记任务及 Done 表情任务的启用配置和专属 scope 运行记录。有效租约是“执行中”的判断依据，遗留 running 审计不能证明进程仍存活；状态查询不读取 Lark、不写扫描水位或触发任务。Done 卡片展示实际扫描间隔、重叠窗口、目标状态与目标表数量。配置读取与降级边界见[状态展示任务](../../tasks/platform-sync/2026-11-04-ticket-worker-status.md)。

### 工单重复快照与完成表情

Lark 快照 UPSERT 对相同源版本和源字段执行条件更新；完全相同的数据不刷新同步/观察时间，也不覆盖本地 AI。清洗只写与既有派生字段不同的投影，保留先前清洗失败后的修复机会。远端增量重叠读取与水位契约不变，见[无变化同步任务](../../tasks/platform-sync/2026-11-04-lark-unchanged-sync.md)。

Done 任务默认关闭，每 10 分钟按目标 Base/Table 的源最后修改时间扫描，上次成功扫描截止时间回退 5 分钟且不越过首次启用边界，状态默认 Finish 且可配置。`lark_ticket_done_scans` 独立维护水位；全部分页入队后才推进。`lark_ticket_done_reactions` 为应用/记录/源版本/链接保存稳定待办及 actionRunId，正常阶段为 pending → adding → done；状态/链接变化为 cancelled，明确权限/输入问题为 blocked，无法确认写入为 outcome_unknown。

远端日期条件只保留 `TODATE(start)` 下界及目标状态，完整分页后按系统 `record.updated_time` 的毫秒值精确执行 `[start,end)`。不使用日精度的 `TODATE(end)` 截断同日窗口；范围外的宽筛候选不入队。已因旧筛选漏选且被水位越过的指定记录通过既有单条入口恢复，不回退自动水位或批量补历史。

应用客户端读取并验证关联话题根消息，添加前检查当前 Bot 自己的 DONE，写后读回确认 reaction ID。目标表 scope 与应用/根消息 scope 两层租约避免并发派发；同一根消息的结果未知记录也会阻止其他版本待办重新发送。失败按单条退避并最多五次自动尝试，未知写入只读对账。手动区间预览不建待办或改游标；显式单条 --apply 与 Worker 复用处理逻辑，不撤回重新打开工单的表情。配置、命令和验证边界见[Done 任务](../../tasks/platform-sync/2026-11-04-lark-finished-ticket-reaction.md)及[运行说明](../../tenways-octo/it-platform-sync.md#自动添加-done-表情)。

### 工单 KCS 原图证据

`ticket-kcs snapshots` 和 `snapshot` 从已有工单线程保留独立图片消息及富文本图片的引用。图片序号对应同一快照的预处理消息和消息内图片顺序。`image_manifest_version: 1` 标识支持原图引用的快照。有图片时附带原图引用和各消息的图片数。缺失原图键保留为空值。原图需要单独读取。

`ticket-kcs image <base> <table> <record> <messageId> <imageKey>` 核对该资源当前属于对应的已同步 Finish 工单，再通过飞书 SDK 使用平台同步用户令牌下载。输出包含 PNG 或 JPEG 原始字节的 Base64、MIME 类型和 SHA-256，原图大小上限为 5 MiB。将输出交给 KCS 生成器，避免把原图和图片键写入日志。

`ticket-kcs inspect-image` 从标准输入接收 MIME 类型和 Base64，向 GLM 发送真实图像并返回可见内容、可辨文字、识读范围和模型。部署侧通过 `KCS_VISION_MODEL` 选择图片模型，默认 `glm-4.6v`，沿用 `ZCODE_API_KEY`。正文继续用既有 Ticket Summary provider。Guide 的日常生成与历史补录共用图片缓存和本地草稿路径，发布由既有逐票流程和例外审核状态管理。

`inspect-image` 要求有效的 JSON、最长 1200 字符的非空观察和匹配的模型身份。输出始终含 `observation`、`visible_text`、`limitations` 和 `model`。可辨文字经脱敏、去重后最多保留 6 条，每条最多 200 字符。没有有效可辨文字时返回空列表。范围说明最长 400 字符，缺失或无效时使用默认的可见范围说明。模型响应中的其他字段会被忽略。

Guide 为每张需要处理的图生成 `actionRunId`，并随日志上下文传给 `image` 和 `inspect-image`。下载仍以 CLI 参数和当前工单归属为准。Octo 在 `KCS_IMAGE_LOG_DIR`（默认 `./logs`）写入按日轮转的 `kcs-images.YYYY-MM-DD.N.log`，记录校验、下载和识读阶段、安全错误码与图片元数据。Adapter 日志沿用同一个 `actionRunId`。标准输出继续承载原有 JSON。详见[任务日志验收](../../tasks/ai-ticket/2026-09-03-shadow-summary-worker.md#2026-11-21-v19-kcs-图片接口日志)。
