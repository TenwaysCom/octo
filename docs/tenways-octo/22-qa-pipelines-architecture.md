# Octo Q&A 体系架构与流程（Shadow AI · Wiki RAG · Hermes ACP · WeKnora）

> 状态：Octo 侧源码梳理（2026-12-03 复核；初稿 2026-10-26）
> 范围：Octo 中五条问答 / 分析能力——Shadow AI、内部 Wiki RAG 问答、Hermes ACP 问答、WeKnora 快速问答与维基问答
> 用途：说明每条能力的职责、分层、数据流与关键文件；配套内联架构/流程图（本文件用 Mermaid 复现）

本文聚焦「问答/分析」相关的五条链路。各链路的权威规则仍以 `docs/ai-dev/lifecycle/current-system-technical-objects.md` 与 `docs/ai-dev/rules/*` 为准；本文件是面向理解的汇总视图，不引入新行为。

本轮仅静态核对本地 Octo 实现，没有读取生产模型配置或重验部署。第 4.5 节保留十月草稿中的 WeKnora 上游资料，其版本、参数和实例适用性本轮未复核。

---

## 0. 总览

| 能力 | 触发方式 | 执行位置 | 模型/服务 | 是否写回业务 | 关键文件 |
| --- | --- | --- | --- | --- | --- |
| Shadow AI | 后台 Worker 定时 | Server（后台） | 共享 JSON Completion（DeepSeek/ZCode，可配置） | 仅写 `shadow_ai`，不动正式字段 | `lark-ticket-shadow-summary.service.ts` |
| 内部 Wiki RAG 问答 | FE Quick Action（SSE） | Server | 提取/重排/答案（可配置模型） | 否（返回草稿，人工审核） | `wiki-qa.service.ts` |
| Hermes ACP 问答 | FE Quick Action / Answer 页签 | Server + 外部 Hermes 进程 | Hermes 原生模型循环，模型依运行配置 | Answer/Document 走草稿确认写回 | `hermes-acp-runtime.ts`、`acp-kimi-proxy.service.ts` |
| WeKnora 快速问答 | FE 浮窗（Widget） | 外部 WeKnora 服务 | WeKnora 快速作答 | 否 | `weknora.controller.ts`、`weknora-widget.js` |
| WeKnora 维基问答 | FE 浮窗（Widget） | 外部 WeKnora 服务 | WeKnora 知识库检索增强 | 否 | 同上 |

关键区别：

- **Shadow AI** 是「后台无人值守」的批量分析，产出只读的影分析结果。
- **内部 Wiki RAG 问答** 按问题提取、召回、重排、证据筛选和回答五阶段执行，知识源为已配置工作区的 Markdown（无向量库）。
- **Hermes ACP 问答** 是「带工具与审批的 Agent 会话」，按原生风险策略和 Octo 编辑策略执行命令或文件操作；需要人工确认的请求由 Octo 展示，业务写回另行确认。
- **WeKnora** 是「外部客服浮窗」，Octo 只负责兑换短时 token 与挂载；两种问答模式都在 WeKnora 内部实现，Octo 不感知其细节。

---

## 1. Shadow AI（后台影子分析）

### 1.1 职责

Lark Ticket 的「影子模式」AI 分析：在后台对工单线程做一次结构化分析，产出意图、处理结果、质量、总结、业务风险与回复建议，写入独立的 `shadow_ai`，不修改正式 Ticket 字段，供 FE 只读投影展示。

### 1.2 流程

```mermaid
flowchart TD
    A["Worker 定时轮询候选<br/>source_updated_at 静默期 / error 重试"] --> B["获取 thread 快照 + 组装上下文<br/>完整消息块 ≤60k，最新+初始优先，含 reply 链"]
    B --> C["Wiki + 历史 KCS 参考检索（失败降级）<br/>排除本票 KCS；召回默认20 → 重排 Top5 → 证据≤3"]
    C --> D["一次结构化模型分析<br/>intent/result/quality/summary + 风险/回复建议"]
    D --> E["校验 + 证据回映射<br/>Schema 校验，短引用回映射原消息 ID"]
    E --> F["写 shadow_ai + 水位统计<br/>ok/skipped/error + 耗时"]
    F --> A
```

### 1.3 要点

- **模型**：最终分析复用共享 JSON Completion；`LARK_TICKET_SUMMARY_PROVIDER` 支持 `deepseek` / `zcode`，未配置时默认 `deepseek`，模型可通过 `LARK_TICKET_SUMMARY_MODEL` 指定。`reasoning effort` 与 Wiki 答案共用；这些是源码配置规则，不代表生产实际选型。
- **Wiki 与历史 KCS 参考**：复用 `createWikiQaService().retrieve()` 的提取/召回/重排/证据筛选，传入 `includeKcs: true`，并以 `kcs/<baseId>/<tableId>/<recordId>.md` 排除本票。其他工单 KCS 仅作历史参考，不能充当本票处理或解决证据。检索失败时基于聊天继续并显式标记不可用（`unavailable`）；无命中为 `no_matches`。
- **上下文预算**：完整消息块 ≤60k 字符，最新与初始消息优先，超长块整体省略（非语义摘要），完整性/新鲜度由服务端生成。
- **写入隔离**：只写 `shadow_ai`，不覆盖正式 `ticket_ai`；旧结果不自动重算。
- **关键文件**：[Shadow 服务](../../server/src/application/services/lark-ticket-shadow-summary.service.ts)、[模型客户端](../../server/src/adapters/ai/ticket-summary-client.ts)、[Shadow Prompt](../../server/src/domain/shadow-summary-prompt.ts)、[参考资料边界](../../server/src/domain/shadow-wiki-context.ts)。

---

## 2. 内部 Wiki RAG 问答

### 2.1 职责

在 Ticket 页对当前工单做「知识型问答」：从 `SUPPORT_QA_EU_WORKSPACE_DIR` 指定工作区内的 `docs/llm-wiki/concepts` 与只读 `docs/ontology` 中检索相关资料，模型重排后选出最多 3 篇原始证据，生成带引用编号的答案。纯词法召回 + 模型重排，**无向量库**。Shadow 调用额外选入 `docs/llm-wiki/kcs`，并排除本票；普通问答不默认选入 KCS。

### 2.2 流程

```mermaid
flowchart TD
    FE1["FE 触发 Wiki 问答（Ticket 页）<br/>建立 SSE，订阅 wiki_qa.progress"] --> P1["① extract 提取问题关键词<br/>结构校验→去重→最多 20 项"]
    P1 --> P2["② retrieve 本地全文召回<br/>concepts + ontology，上限默认 20"]
    P2 --> P3["③ rerank 模型重排 Top5<br/>专用 min-score 0.7 / general 无数值阈值"]
    P3 --> P4["④ evidence 筛选原始证据<br/>按错误签名/主题取原文，最终 ≤3 篇"]
    P4 --> P5["⑤ answer 生成答案 + 引用校验<br/>[n] 编号；Ontology 降级为历史参考"]
    P5 --> FE2["FE 渲染答案 + 来源 + 审核提示<br/>每阶段 started/completed 独立状态"]
```

### 2.3 要点

- **知识源**：`docs/llm-wiki/concepts`（命中单位）+ `docs/ontology/{objects,processes,rules}`；顶层 `*-index.md` 仅导航；`reviews/templates/examples/.git` 不作候选。
- **召回/重排**：共用 `WIKI_QA_RECALL_LIMIT`（默认 20）；重排 Top5，专用模式 `WIKI_QA_RERANK_MIN_SCORE`（默认 0.7）；general 不用分数阈值。
- **证据**：从原始来源按相关链接、问题词、前提/结果/纠正规则重新摘取；不凑数，允许 0–3 篇；无相关时明确无依据。
- **进度**：五个阶段（extract/retrieve/rerank/evidence/answer）各发 `wiki_qa.progress`（started/completed/failed/cancelled），携带 `actionRunId`。
- **安全**：Ontology 始终降级为历史参考并附 draft/pending/环境/实现限制；历史案例不得冒充当前已解决事实。
- **关键文件**：`server/src/application/services/wiki-qa.service.ts`、`wiki-knowledge-reader`、`wiki-qa-rerank-client`、`fe/` Wiki 问答 UI。

---

## 3. Hermes ACP 问答

### 3.1 职责

带工具与审批的 Agent 会话：FE 的 Answer/Document Quick Action 与 Answer 页签通过 Server 启动官方 `python -m acp_adapter`（Hermes 原生 ACP），由 Hermes 执行模型循环、工具调用（terminal/read_file/write_file）与原生风险审批；Octo 保留薄 ACP client、审批服务与业务草稿写回。

### 3.2 架构

```mermaid
flowchart TD
    subgraph FE["FE 应用层（Lark Ticket / Sprint 页）"]
        F1["Hermes Answer 页签 / Quick Actions"]
        F2["ACP 审批 UI AcpPermissionPrompt"]
        F3["Transcript / Sources"]
    end
    subgraph SRV["Server 业务层"]
        S1["lark-ticket-ai / sprint-ai 模块 + 材料准备"]
        S2["acp-kimi-proxy（会话 / SSE）"]
        S3["acp-permission.service（审批/归属/终态）"]
        S4["effect draft → 确认 → readback"]
        S5["Postgres ownership（agent_provider/id）"]
    end
    subgraph ADP["ACP 适配器"]
        A1["acp-runtime（共用 TS 客户端）"]
        A2["managed-acp-runtime"]
        A3["hermes-acp-runtime → spawn"]
    end
    subgraph AGENT["Hermes Agent（外部进程 · 官方 acp_adapter）"]
        G1["模型循环（依 Hermes 运行配置）"]
        G2["工具 terminal/read/write"]
        G3["原生风险审批 manual/smart"]
        G4["state.db · request_permission 回传 Octo"]
    end
    FE -->|HTTPS + SSE · HttpOnly Web 会话| SRV
    SRV -->|stdio JSON-RPC（ACP）| ADP
    ADP -->|python -m acp_adapter| AGENT
    AGENT -->|HTTPS| MODEL["模型 provider"]
```

### 3.3 流程

```mermaid
flowchart TD
    A["FE 触发 Answer/Document Quick Action"] --> B["Server 校验材料 + 会话归属<br/>缺失或身份不符即失败"]
    B --> C["创建/恢复 runtime → spawn python -m acp_adapter"]
    C --> D["initialize → session/new → prompt"]
    D --> E["Hermes 模型循环：生成 + 工具调用"]
    E -->|工具风险 request_permission| P["FE ACP 审批 UI allow_once / deny"]
    P --> E
    E --> F["agent_message_chunk 流式 → SSE → FE"]
    F --> G["end_turn + 校验本轮非空产物"]
    G -->|非空 成功| H["Answer/Document 生成 effect draft → 人工确认 → readback"]
    G -->|空/失败| I["ACP_EMPTY_RESULT，保存 failed，关闭 runtime"]
```

### 3.4 要点

- **原生优先**：当前适配器直接运行 `python -m acp_adapter`，Python 路径可通过 `HERMES_ACP_PYTHON` 指定，不依赖旧自定义 launcher/patch。生产进程是否使用该版本需另外核对。
- **会话身份**：Octo `sessionId` 与原生 `agentSessionId` 分离，持久化于 ownership（`agent_provider`/`agent_session_id`）。
- **审批**：需要人工确认的请求等待用户选择，允许选项使用 `allow_once`，不写永久授权；受控编辑可能按 Octo 策略自动放行。过期/取消/断连清理；后台遇到需审批请求时拒绝并使本轮失败，后续 `done` 不得覆盖。
- **业务写回**：工具批准 ≠ 发布批准；Answer/Document 走 effect draft → 人工确认 → Server readback。
- **关键文件**：`server/src/adapters/acp/acp-runtime.ts`、`server/src/adapters/hermes-acp/hermes-acp-runtime.ts`、`server/src/application/services/acp-kimi-proxy.service.ts`、`acp-permission.service.ts`、`fe/src/components/ai-session/AcpPermissionPrompt.jsx`。

---

## 4. WeKnora（客服浮窗）：快速问答 / 维基问答

### 4.1 定位与边界

WeKnora 是**外部客服问答服务**（`weknora.odoo.tenways.it`）。Octo 在 FE 上挂载其 Widget，但问答本身由 WeKnora 直连解答，Octo **不代理、不转发 Ticket 内容**。Octo 唯一职责：为已登录用户兑换一个短时 `session_token`。

> 说明：「快速问答 / 维基问答」是 WeKnora 内部的两种回答模式。Octo 侧的集成路径对两者完全相同，差异只在 WeKnora 内部的回答策略（快速直接作答 vs 知识库检索增强）。因此本文件给出**一张集成架构图**覆盖两种模式，再分别给出两条流程图。

### 4.2 集成架构

```mermaid
flowchart TD
    subgraph FE["FE 应用层（Ticket 列表/详情/Lark App）"]
        W["WeKnoraWidget · mountWeKnoraWidget"]
        L["SDK 加载器 weknora-widget.js"]
        T["8s 超时/失败 → 不显示图标"]
    end
    subgraph SRV["Server（Octo）"]
        S1["解析 HttpOnly Web 会话 → 身份"]
        S2["校验 WEKNORA_PUBLISH_TOKEN / EMBED_ORIGIN"]
        S3["exchangeWeKnoraEmbedToken（服务端 publish token）"]
        S4["映射 {session_token,expires_in} → {token,expiresIn}"]
    end
    subgraph WK["WeKnora 服务（外部）"]
        K1["校验 channel + allowed_origins → 签发 session_token"]
        K2["模式A：快速问答"]
        K3["模式B：维基问答"]
    end
    FE -->|GET /api/weknora/embed-token credentialed| SRV
    SRV -->|POST /api/v1/embed/{channel}/exchange · Authorization: Embed| WK
    FE -.->|SDK init + 直接问答 · session_token 鉴权| WK
```

### 4.3 快速问答流程

```mermaid
flowchart TD
    A["打开 Ticket 页 → 挂载 WeKnoraWidget"] --> B["并行准备（≤8s）：加载 SDK + GET embed-token"]
    B --> C{"两者均成功？"}
    C -->|否| X["不显示图标，不阻塞页面"]
    C -->|是| D["SDK.init(channel, tokenEndpoint, baseUrl) → 显示右下角图标"]
    D --> E["用户提问 → SDK 携 session_token 调用 WeKnora"]
    E --> M["WeKnora 快速问答模式（外部）：直接快速作答"]
    M --> R["浮窗渲染回答"]
    R --> Z["离开页面 / 退出登录 → destroy()"]
```

### 4.4 维基问答流程

```mermaid
flowchart TD
    A["打开 Ticket 页 → 挂载 WeKnoraWidget"] --> B["并行准备（≤8s）：加载 SDK + GET embed-token"]
    B --> C{"两者均成功？"}
    C -->|否| X["不显示图标，不阻塞页面"]
    C -->|是| D["SDK.init → 显示右下角图标"]
    D --> E["用户提问 → SDK 携 session_token 调用 WeKnora"]
    E --> M["WeKnora 维基问答模式（外部）<br/>① 检索知识库命中条目 ② 生成带引用回答"]
    M --> R["浮窗渲染回答（含来源/引用）"]
    R --> Z["离开页面 / 退出登录 → destroy()"]
```

### 4.5 上游内部管线参考（十月草稿记录，标注版本 v0.8.3）

> 本节保留 2026-10 草稿据 WeKnora 官方文档（weknora.weixin.qq.com/docs：总体架构、检索问答流程、检索引擎页）整理的历史资料。以下组件、算法、权重和阈值本轮均未重新核实，不作为当前上游版本或 Tenways 实例配置的依据。原记录将问答核心描述为**事件驱动插件流水线**：每个阶段实现 `Plugin` 接口，注册到 `EventManager`，由 `KnowledgeQAByEvent` 按动态组装的事件序列触发，以责任链 `next()` 串联。

管线阶段序列（PipelineBuilder 动态组装）：

```
LOAD_HISTORY（有历史时）→ MEMORY_RECALL → QUERY_UNDERSTAND → CHUNK_SEARCH_PARALLEL
→ CHUNK_RERANK → WEB_FETCH（开启联网时）→ CHUNK_MERGE → FILTER_TOP_K
→ DATA_ANALYSIS（开启时）→ INTO_CHAT_MESSAGE → CHAT_COMPLETION_STREAM
```

三个用户关注点的内部机制：

1. **问题改写（QUERY_UNDERSTAND）**：用 LLM（可用 `QueryUnderstandModelID` 指定小模型，失败回退 ChatModelID）按 `config/prompt_templates/rewrite.yaml` 输出 JSON `{rewrite_query, intent, image_description}`；渲染占位符 `{conversation}/{query}/{language}`，**合并多轮对话历史**。意图枚举含 `kb_search/web_search/greeting/chitchat/follow_up/...`，非检索意图（问候/闲聊）直接跳过所有检索插件。改写解析强容错，完全失败则保留原始查询。另有**本地查询扩展**（非 LLM）：初次召回不足时用 jieba 生成查询变体，只走关键词侧，阈值放宽 ×0.8、TopK ×2。
2. **文档搜索（CHUNK_SEARCH_PARALLEL）**：向量检索（cosine，默认阈值过滤）+ BM25 关键词检索并行，加权 RRF 融合（缺省权重 vector 0.7 / keyword 0.3，`rrfK` 可配）；图谱启用时并行 ENTITY_SEARCH（Neo4j，≤200 种子实体/2000 行，Score=0）；FAQ 库走 FAQ 向量索引（支持迭代检索+负例过滤）；联网开启时追加 web_search。过召回池 `max(MatchCount×5, 50)`、上限 500，跨引擎分数归一化。
3. **结果优化（CHUNK_RERANK → CHUNK_MERGE → FILTER_TOP_K）**：重排复合打分 `0.6·模型分 + 0.3·检索基础分 + 0.1·来源权重`（web_search 来源权重 0.95）；wiki_page 类型 ×1.3 加权；MMR（λ=0.7，Jaccard 冗余惩罚）多样性选择；全低于 `RerankThreshold` 时阈值 ×0.7 降级重试（下限 0.3），top1 ≥ 0.15 可兜底保留；重排模型失败（60s 超时）回退原始检索结果。CHUNK_MERGE 做八步融合（去重、历史引用注入、父子块、邻居扩展 <350→850 字等），FILTER_TOP_K 确定性排序截断至 RerankTopK。

引用与流式：上下文按低熵别名 `cN`(知识)/`wN`(网页) 编号，模型用 `ref id="cN"` 内联引用，存储句柄编码为 `res://` 防篡改，未知名别 fail-closed 删除；`references` SSE 事件在回答流之前整体推送。流式经 StreamManager（Redis/内存 append-only）→ 100ms 轮询 SSE，支持断线续传。

快速问答 vs 维基问答：**共用同一管线与组件**（HybridSearch、SelectMMR、Prompt 模板、StreamManager）。差异：快速问答是标准 RAG 管线；维基问答（Wiki 知识库）在此基础上启用图谱实体抽取/检索（GraphRAG），且 wiki_page 类型的 chunk 在重排时获得 ×1.3 加权并重新排序。

```mermaid
flowchart TD
    subgraph WEK["WeKnora 内部（Go app · chat pipeline）"]
        Q["QUERY_UNDERSTAND<br/>LLM 改写 + 意图识别<br/>（合并多轮历史）"] --> S["CHUNK_SEARCH_PARALLEL<br/>向量+BM25 RRF 0.7/0.3<br/>∥ 图谱实体（可选）"]
        S --> R["CHUNK_RERANK<br/>0.6模型+0.3检索+0.1来源<br/>wiki_page ×1.3 · MMR λ=0.7"]
        R --> M["CHUNK_MERGE → FILTER_TOP_K<br/>去重·历史引用·邻居扩展·截断"]
        M --> G["INTO_CHAT_MESSAGE<br/>上下文编号 cN + 引用标注"]
        G --> C["CHAT_COMPLETION_STREAM<br/>ref 内联引用 → references 先行"]
    end
    Q -.->|kb_search 等| S
    Q -.->|greeting/chitchat| C
```

原草稿记录的参数：MatchCount 归一化 50；过召回池上限 500；WebFetchTopN 3；rerankFallbackMinScore 0.15；MMR λ=0.7；WikiBoostFactor 1.3；候选送打分上限 200；多库检索并发 ≤4 组/超时 30s。应用这些数值前，须核对目标版本与部署配置。

### 4.6 要点

- **安全边界**：`WEKNORA_PUBLISH_TOKEN` 只在服务端（禁止 `VITE_` 前缀）；浏览器仅拿到短时 `session_token`。
- **Origin 校验**：`WEKNORA_EMBED_ORIGIN`（缺省取 `LARK_OAUTH_CALLBACK_URL` 的 origin）必须被 WeKnora 频道 `allowed_origins` 允许，否则 `403 WEKNORA_ORIGIN_NOT_ALLOWED`。
- **降级**：SDK 加载或 token 校验任一失败/超时（8s）→ 不显示图标，不阻塞 Ticket 页面。
- **关键文件**：`server/src/modules/weknora/weknora.controller.ts`、`server/src/adapters/weknora/embed-token.ts`、`fe/src/lib/weknora-widget.js`、`fe/src/components/WeKnoraWidget.jsx`。

---

## 5. 横向对比

| 维度 | Shadow AI | Wiki RAG 问答 | Hermes ACP 问答 | WeKnora（快速/维基） |
| --- | --- | --- | --- | --- |
| 交互形态 | 后台批处理 | FE 单轮问答 | 多轮 Agent 会话 | 外部浮窗对话 |
| 是否用工具 | 否 | 否 | 是（terminal/fs） | 外部内部未知 |
| 人在环 | 否 | 审核草稿 | 工具审批 + 草稿确认 | 否 |
| 知识来源 | Ticket 线程 + Wiki / 其他工单 KCS 参考 | llm-wiki + ontology | Server 注入的工单材料 + Agent 受控工具 | WeKnora 知识库 |
| 模型归属 | 共享 JSON Completion | 可配置（提取/重排/答案） | Hermes 原生，依运行配置 | WeKnora 内部 |
| 写回 | 仅 shadow_ai | 否 | 草稿确认写回 | 否 |
| 会话状态 | 无（每条独立） | 进程内一次性 run | ownership + state.db | WeKnora 管理 |

---

## 6. 关联文档

- [本轮源码复核与验证边界](../tasks/engineering-ops/2026-12-03-qa-pipelines-documentation.md)
- 技术对象生命周期：`docs/ai-dev/lifecycle/current-system-technical-objects.md`
- 系统边界与规则：`docs/ai-dev/rules/system-boundaries-and-code-rules.md`
- Shadow Worker：`docs/tasks/ai-ticket/2026-09-03-shadow-summary-worker.md`
- Wiki 问答：`docs/tasks/ai-ticket/2026-09-11-wiki-qa-quick-action.md`
- Hermes ACP：`docs/tasks/acp/2026-09-05-hermes-acp-integration.md`
- WeKnora 接入：`docs/tasks/ai-ticket/2026-09-25-lark-app-weknora.md`、`docs/tasks/ai-ticket/2026-09-22-weknora-widget-position.md`
- WeKnora 内部管线：WeKnora 官方文档 `02-architecture/01-overview`、`02-architecture/04-rag-pipeline`、`03-features/05-retrieval-engines`（weknora.weixin.qq.com/docs）

---

## 附：假设与边界

- 「weknora 快速问答 / 维基问答」按原讨论理解为 **WeKnora 客服浮窗内部的两种回答模式**。4.5 节是十月草稿的上游资料，标注 v0.8.3，本轮未复核；`weknora.odoo.tenways.it` 实例的具体版本和配置（模型选型、是否启用图谱/联网、rerank 开关）需以目标部署另行核对。
- 本文件为理解性汇总，基于当前代码与任务记录整理；如与代码冲突，以代码与 `docs/ai-dev` 规则为准。
