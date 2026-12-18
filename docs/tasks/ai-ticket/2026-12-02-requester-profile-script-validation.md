---
title: "TEN-183：当前提问人画像存储、API 与月度刷新"
module: ai-ticket
status: in_progress
requirement_version: 11
created_on: 2026-12-02
updated_on: 2026-12-18
closed_on: null
owner: TBD
related:
  - "https://linear.app/tenways/issue/TEN-183"
  - "https://github.com/TenwaysCom/octo/issues/196"
---

# TEN-183：当前提问人画像存储、API 与月度刷新

## 目标

v11 在 v10 保留画像的基础上，按工单处理价值提炼特点，专项识别实质答复后同一事项的追问。新结果保留三类短句、完整观察与本人证据。既有手动生成和离线导入均可用，不开启自动生成。DSH 会话草稿交互见 [octo-dsh-plugins #72](https://github.com/TenwaysCom/octo-dsh-plugins/issues/72)。

v10 保留最近成功的提问人画像。工单、消息或提问人变化不清空旧结果，生成或导入失败也不清空。关闭自动生成时不启动画像维护轮询。新结果仍按当前授权、身份、证据及来源一致性校验，保留访问控制与手工删除边界。本轮仅本地开发验证，未发布。

### 历史目标

按用户已确认的 v8 设计，在 Octo Server 同一张 requester_profiles 表中分开保存有效特点与失败特点：单条失败不阻止有效特点发布，全部特点失败时保留当前数据库中的有效旧结果。保持仅按 requesterId 读取的既有公开 GET 契约。数据设计v8及Top进度v9已通过PR #203正式部署9067838，真实画像验收仍待用户手工执行；不执行真实模型或正式画像写入，不启用自动任务，不增加失败者选择参数或自动修复/重试，DSH 不在本轮范围。

## 验收标准

- [x] AC1 v8候选复核：只有一张画像表，每(scope_key,requester_id)保留一份当前结果及最近隔离诊断；有效结果原子覆盖，整次失败保留有效旧结果，全失败特点按AC16处理；旧任务不得覆盖新结果，无历史run/batch表。
- [x] AC2 v8候选复核：GET /api/web/requester-profiles/:requesterId 仍只按原始ID读取，来源/会话/权限规则不变，不查历史、统计或LLM；仅返回有效claims及原有元数据，不返回failedClaims，诊断行返回404，不改DSH。
- [x] AC3 v8候选复核：result_json为schemaVersion、claims、failedClaims、evidence、limitations；failedClaims默认[]，每项为程序id、原始claim JSON及安全errors，不含actionRunId。有效claims仍严格检查communication/needs/behavior、角色、引用、独立事件和工单定位；隔离特点不进入有效依据，improvements排除。
- [x] AC4 limitations可选默认[]，程序根据真实资料缺口生成，去掉分块/缓存/运行过程与通用免责声明；有内容折叠，空时不显示。
- [x] AC5 手工 --top 接受1–49整数并实际限制选择人数，非法参数在取数前失败；单人/TopN与每月1日01:00 Asia/Shanghai固定Top20任务共用生成服务；默认最近30张工单单次分析，显式full保留全部已收录历史分块分析、原始身份精确匹配、稳定排名、失败隔离、重复运行及重启恢复有测试；配置默认关闭。
- [x] AC6 DSH生产从Octo API读取当前画像，保留原历史/统计UI；本地私有预览兼容，与新接口当前依据独立展示验证通过。
- [x] AC7 v3基线：定向测试、编译、本机隔离PostgreSQL和单人既有脱敏分析结果落库/API/DSH读回通过；正式库全量、外发模型、部署及启用分别记录。

- [x] AC8 incremental默认，按创建或提问时间稳定取最近最多30张；实际prompt最多120000字符，超限整票减样，最新单票仍超则0调用失败；一次直接生成，不做汇总；显式full保留旧流程；所有入口及Worker一致，样本范围入程序说明，近期结论不夸大长期行为。

- [x] AC9 v8候选复核：模型、JSON/顶层结构、来源和保存等整次错误保留原失败行为及安全具体错误码；单条结构/依据错误进入failedClaims。日志只含安全阶段、错误码和有限字段路径；不新增运行历史、DB列或公开HTTP字段。
- [x] AC10 v8候选复核：模型只提供业务claim，程序生成C1/C2，scope可选，limitations由程序生成；有效kind仅behavior/communication/needs，personality不做别名转换，单条新输出不合规时隔离该条。
- [x] AC11 v8替代v7整人失败规则：常规TopN选择和incremental/full模式保留，不新增失败者模式或专用CLI参数；单条无效特点隔离，其他有效特点可保存，不增加模型自动修复或重试。

- [x] AC12 新生成特点同时有summary和statement，共用依据；summary非空、目标6–12字且保留必要场景，无机械截断/泛化评价；旧schemaVersion1记录缺summary仍可读。
- [x] AC13 v8替代v7越权引用整人拒绝规则：程序按kind计算可引用编号，背景不带编号；越权引用隔离该条特点，其他有效特点仍按原规则严格校验，默认单次及预算保持。
- [x] AC14 v8候选复核：每scope/requester仅一份最近私有诊断文件；整次失败保留最后调用，部分保存保留第一条隔离特点所属实际阶段的prompt/response与安全错误，完整有效保存/复用才清理；旧写入拒绝不动较新材料，私有权限及I/O隔离不变，无run历史/新DB列。

v8受影响项已用最终候选的本地合成测试重新验证；真实模型和正式画像写入仍待用户手工验收，勾选不代表已部署或真实生成验收。

- [x] AC15 混合有效/无效特点及单字段畸形均可保存有效特点；failedClaims保留原始JSON及安全逐条错误，合法零有效/零失败输出仍成功。full保留分块失败并与最终失败区分，不增加模型调用。
- [x] AC16 全部特点失败时，原子更新数据库当前行的failedClaims及最近失败状态，保留有效结论、依据、覆盖、来源、指纹和生成元数据；无有效旧结果时仅诊断行且GET/list隐藏，来源已失效的旧结果不得恢复，较旧写入及私有材料更新受保护。
- [x] AC17 普通手工重跑部分结果绕过当前结果复用和部分缓存，incremental仍一次生成；完整有效结果继续复用。月度部分保存含全失败也记当月完成，不产生本月重复生成循环。
- [x] AC18 CLI区分partial与fatal failed，统计实际已保存的acceptedClaims/rejectedClaims；errors仅整次失败，claimErrors仅含requesterId/claimId/stage/errorCode，日志无原始特点。已保存partial返回applied/退出0，整次失败仍incomplete/退出1。

- [x] AC19 v9候选复核：既有Top模式逐人向stderr显示真实姓名及开始/结束，结束含成功/复用/部分成功/失败等状态及耗时；姓名缺失回退原始ID，控制字符不破坏终端行。新增姓名映射仅供本次CLI进度使用，不参与模型、指纹、画像、导出产物或共享日志。stdout最终JSON、选人、复用、数据库及模型行为保持。

- [x] AC20 v10 复核 AC1、AC2、AC5、AC9、AC16、AC17。移除周期失效和刷新、导入时清空旧结果的路径。保持当次来源变化拒写、失败保留、成功替换、诊断隔离、授权与身份检查，验证关闭和启用月度生成两条路径。

- [x] AC21 v11 在原有结构内按票保留消息顺序，按同一事项检查追问，只允许本人原话作为三类正反证，各类最多三条。保持旧结果读取、模型调用预算、结构校验和来源权限规则。直接生成和离线校验都执行新证据规则。

### v11 本地验证（2026-12-18）

Server 16 个文件、234 项测试通过，包含独立本机 PostgreSQL 验证。类型和差异检查通过。三份既有脱敏历史样本各取 30 张，独立离线提炼并用本地快照模式校验。临时库读回 3 份画像、23 条特点和 72 条本人证据，0 条拒绝。旧脱敏样本不含正式原始指纹清单，验证正式导入模式会拒绝。未部署、未连接共享数据库或调用正式模型服务。

### v10 本地验证（2026-12-18）

新增回归覆盖来源变化、刷新前后提问人缺失、月度名单中的人员不再有工单、模型失败和全部特点被拒。16 个测试文件共 230 项通过，包含临时本机 PostgreSQL 的写入与并发锁验证。Server 类型检查、差异检查通过。既有权限、有效空结果、月度选择与写入冲突规则保持不变。未修改表结构、共享数据库、部署或调度配置。此前已被清空的画像没有自动恢复。

## 背景与范围

2026-12-03 v8当前要求：用户明确要求把失败特点单独保存在画像中，其他有效特点照常保存。该要求取代v6/v7不做逐条隔离及整人拒绝的限制；其余来源、安全与当前记录约束保留。本轮仅Server实现及合成验证，不执行真实模型或正式画像写入；提交与发布以实际交付记录为准。

2026-12-03 v6补充（历史，逐条隔离限制已由v8替代；跳过验证仅指当轮）：用户确认先做错误分类和字段统一；随后明确不能增加失败者模式，旧personality不兼容直接舍弃。逐条过滤仍不实现。改提示词/字段协议会进入方法指纹，升级首次手工运行可能重新生成既有成功者；之后输入/方法不变仍复用。自动生成暂不启用。本轮沿用用户跳过验证要求，不运行测试/build/DB/模型，不自动提交部署。

2026-12-02 v5补充：默认使用incremental模式，只分析提问人最近30张工单，120000字符预算，一次模型调用直接生成，不做分块汇总。原全量分块流程保留为显式full模式。优化画像提示词，使近期观察有范围、有依据，不夸大为长期特征。月度Top20人数、单当前结果/API及调度默认关闭不变。用户明确不用验证，本轮不运行测试、build、数据库验收或真实模型。

2026-12-02 v4补充：用户要求手工--top支持任意小于50的正整数。CLI、运行服务、SQL LIMIT、导出分组校验和离线导入都应贯彻1–49；每人结论上限20及月度Top20不变。此前手工仅单人或Top20限制被替代，相关选择测试重新验证。

TEN-183 每月更新工单数量Top20提问人的AI画像。用户已验收单表仅当前结果及单GET接口，进一步确认不加入improvements、limitations保留但可选，随后明确授权实施。API不提供历史工单不表示删除DSH既有历史与统计UI；这些资料继续来自现有工作台数据。

## 方案与决策

v8为当前有效需求方案：一张requester_profiles，result_json分开保存有效claims与默认[]的failedClaims；失败项含程序id、原始claim JSON和安全errors。身份与模型/方法/覆盖/来源指纹/最近状态仍随当前行保存，scope与来源仍由Server配置，调用方只传requesterId。没有历次run、历史画像或批次账本，没有新DB列或公开HTTP字段。

至少一条新特点有效时原子保存有效结果及隔离特点；合法零有效/零失败输出也可成功。零有效且有失败项时，用JSONB原子更新数据库当前行的failedClaims及最近失败状态PROFILE_CLAIM_VALIDATION_FAILED，保留现有有效结果与生成/来源元数据；无有效结果则保存诊断行并从当前GET/list隐藏，不恢复已失效旧副本。整次模型、JSON/顶层结构、来源和数据库失败保留原处理，写前来源复查与旧尝试时间门禁保持。

公开GET和可移植预览artifact继续只含有效特点，failedClaims不进入DSH。部分结果的普通手工重跑绕过结果复用与部分缓存；完整有效结果仍复用。月度部分保存含全失败均记当月完成，不循环生成。Worker仍用现有数据库锁，不新增队列、失败者模式或自动修复调用。

生成和存储属于Octo Server。DSH仅读取与展示，生产不依赖开发机私有JSON；显式本地预览可兼容既有脱敏artifact。生成模型沿用既有配置；v8本地验证只使用合成响应，不调用真实模型或重放真实业务资料。默认限制说明从资料完整性生成，不保存模型随意生成的日期/分块诊断。

此前四表/多接口提议已被用户否决；v2脚本/artifact阶段验收仅证明先前链路，不能替代v3数据库/API/Worker验收。v1将生成脚本放在DSH的方案已被替代。旧分析中的改进建议只属评审产物，不进入当前结果。

## 进展记录

| 日期 | 需求版本 | 状态 | 结果与证据 | 未验证边界 / 下一步 |
| --- | --- | --- | --- | --- |
| 2026-12-02 | v1 | superseded | 初步整理离线脚本，用户纠正仓库归属 | 生成脚本迁移到 Octo Server |
| 2026-12-02 | v2 | done | Server 生成链路、64 项定向测试、构建、编译 CLI 合成库只读运行及实际单人读回通过；DSH 重复脚本已删除 | 仅阶段一完成；TEN-183 持久化与月度 Worker 仍待实施 |
| 2026-12-02 | v3 | done | 单表当前结果、只ID GET、生成与月度Worker、DSH接入完成；Server148+原生PG5及单人当前结果链路通过 | 本地实现验收；正式库全量由用户手工执行，生产未部署/启用 |
| 2026-12-03 | v8 | in_progress | 当前有效/失败特点分存策略已实现为本地候选，旧AC11/13规则superseded，受影响验收重新打开；专项77项、类型检查通过 | 尚未提交/发布；无真实模型或正式库操作，综合候选验证及真实生成另行记录 |

## v2 阶段证据（不代表 v3 已完成）

| 类型 | 结果 | 证据 | 边界 |
| --- | --- | --- | --- |
| 单测 / 类型检查 | Server 64 项通过，build 通过；DSH 21 项定向测试及 typecheck 通过 | 新契约、分析、导出、发布及既有 extractor 定向回归；Server 源码指纹 `1ba3665269c0780b6f0df0f063f01e192674422661d39c260ac96f47dddf34f2` | 工作区源码，未提交或部署本轮迁移 |
| SQL / 编译 CLI | 本机隔离 PostgreSQL 合成库通过：2 人、2 工单、7 依据；只读事务、排名、来源、删除、stale、消息角色检查通过 | 开发机忽略目录 `.local/dev-evidence/ten-183/local-sql-validation.private.json` 及 `server-sql-cli-reviewed/` | 非正式库；仅测试夹具 |
| 真实模型 | 单人 101 工单、1352 条输入依据、429 条本人消息；5 分块 + 汇总 + 改进共 7 次成功调用，返回模型 deepseek-flash | 开发机忽略目录 `.local/dev-evidence/ten-183/single-validation/model-run/` | 使用先前只读下载的脱敏快照，非本轮正式库重读；配置名和实际返回模型分开记录 |
| Server 迁移回放 | 7 阶段缓存命中，0 次新模型调用；默认仅计划也为 0 次 | `single-validation/server-migration-replay/`、`server-plan-only/` | 回放期间禁用全局模型 fetch；不能视为再次真实生成 |
| 语义复核 / 发布 | 原始 20 条复核为 19 条，引用 98 条依据；去掉无依据分句、自由日期及重复项；保持实际模型与生成时间 | `single-validation/profile-reviewed.private.json`、`semantic-review.private.json` | Codex 逐条证据复核；原始模型及缓存未覆盖。改进建议原样保留，未纳入此次语义验收或 DSH artifact |
| DSH 服务与页面 | ready、101 历史、101 来源指纹兼容；重同步、新票、来源变更/撤销、权限拒绝通过。页面 2570 显示 deepseek-flash、复核内容和依据弹窗 | `single-validation/server-dsh-readback.private.json`、`dsh-profile.png`、`dsh-evidence.png` | 本地脱敏预览更新一人，其余两人保持；聊天仍使用本地模拟 |
| 部署 / 正式库 / 月度任务 | 未执行 | TEN-183 保持 In Progress | 正式库全量由用户手工验证，数据库持久化和 Worker 后续实施 |

独立代码复核发现的三项问题均已修复并覆盖合成回归：原始来源指纹对齐现有 API 未返回 stale 的投影；结构化 at/mentions 的中英文姓名脱敏；发布同时绑定分析时的工单和消息私有索引，拒绝改动后的消息定位、日期和事件。自由文本身份仍需人工复核，不能宣称完全匿名。完整过程证据保存在开发机忽略目录，不提交原始业务资料、画像或过程截图。

## 关联

- [运行说明](../../tenways-octo/requester-profile-scripts.md)
- [原画像提炼设计](../../tenways-octo/user-profile-extractor-design.md)
- [TEN-183](https://linear.app/tenways/issue/TEN-183)

## v3 验证

以下为v3基线。v4仅扩大手工选人参数，新增回归和本机人数验证见末尾；不重跑正式库或模型。

| 类型 | 结果 | 证据 | 边界 |
| --- | --- | --- | --- |
| Server 定向回归 | 15文件148项通过，build及类型检查通过 | 当前domain/store/controller、analysis/refresh/worker、CLI、config、auth与index定向回归 | 合成夹具及pg-mem；不代表生产运行 |
| DSH 回归 | 51项画像/控制器/界面/Octo客户端定向通过，扩展native/init检查通过，typecheck/build通过 | 当前API路径、严格DTO、sourceScope权限、404、行为类别、最近更新失败、依据自足及预览兼容 | 本轮浏览器工具未能连接，不声称新的浏览器截图验收 |
| 原生 PostgreSQL | 5项通过：重复迁移、较早成功/失败/失效拒绝、当前结果覆盖、最近月份与冻结名单保留；真实并发锁拒绝和释放后接管通过 | 本机隔离 ten183_current 库；`current-result/lock-check.private.json` | 只用新建本机库；不访问正式数据库 |
| 单人当前结果 | 101工单、429本人消息，19结论/98依据从已复核结果转换并保存；行为类型、无improvements、2条程序生成资料限制 | `current-result/acceptance.private.json`、`current-result/current-result.private.json` | 复用此前实际模型的脱敏资料，0次新增模型调用；没有以导入冒充新的生成 |
| HTTP及DSH读回 | 只ID GET成功；未知404、无登录401、配置来源撤销403、record query400；不返回history/statistics；实际OctoClient和DSH服务读回通过 | `current-result/acceptance.private.json` | 本机HTTP，使用注入的会话身份夹具；非真实生产Lark登录 |
| 编译CLI | 默认导入只校验0写0模型；显式本地snapshot apply成功；正常plan不建表或改票；显式空dbfile不回退默认库；explicitfile不继承进程SSH | `current-result/cli-acceptance.private.json` | 模型fetch禁用；只本机两个已知隔离库 |
| Review | 无剩余确定阻塞项；修复排名别名、旧来源fresh复验、月度名单漂移/重复、DB/SSH回退、重复host绕过及临时目录保留 | 当前代码及新增回归 | 只读复核+纯函数复验，过程证据仅开发机本地 |
| 正式库/发布 | 未执行；源码尚未提交或部署，任务默认关闭 | TEN-183保持In Progress | 用户手工完成正式库全量，后续发布/启用另行验收 |

以上v3证据位于开发机忽略目录 `.local/dev-evidence/ten-183/current-result/`，不提交业务原文、真实画像、原始导出和运行报告。新月度流程的外部模型调用尚未在正式环境执行；现有模型客户端配置沿用，生成协议以合成响应回归验证。


## v4 验证

已完成手工 `--top` 1–49 的 CLI、runtime、snapshot reader、SQL LIMIT 与导出分组上限传递；离线导入按工单数和稳定身份排序后截取 N。月度任务仍显式固定 Top20，每人结论上限20不变。

Server 42项定向测试通过（refresh service 11、CLI 10、export 13、worker 4、domain 4），保留此前9项service回归；build通过，最后补充空requester-id互斥校验后未重新build。只读复核未发现剩余TopN实现问题。

用户随后明确“不用验证”，已停止后续验证；49位合成人员、1225张工单的本机夹具仅完成准备，未运行编译CLI/真实SQL人数验收，不作为通过证据。没有新增模型调用、正式库操作、提交、push或部署。

## v5 实施

本地实现完成，按用户要求未运行验证。采用共享纯投影方案，保留全量只读reader供排名和旧来源复核；在生成前统一选近期样本并裁减最旧整票。full保留原分块流程。两个架构候选均指出SQL窗口会增加共同提问人窗口混入与旧来源滑出误撤销问题，故不在SQL层改变取数契约。CLI、Worker、导出/分析/导入/发布共用投影和模式指纹。

吞吐检查点：
- 阻塞前置：确定近期工单排序、120K预算和模式指纹；无运行验证。
- 独立工作：两个只读架构候选独立输出，文档与实现文件分开。
- 共享状态：代码只有一个实现所有者；不改真实数据库或部署配置。
- 最小拆分：取数/生成/指纹/维护跨文件耦合，由单一实现者负责，避免半迁移。

按用户要求免除本轮运行验证；此前测试结果仅属于此前版本，不能作为v5通过证据。

### v5 完成记录

- 模式集中在RequesterProfileAnalysisMode和共享policy；CLI显式mode优先，未传时手工refresh/Worker采用任务mode，任务默认incremental。离线export/analyze/publish默认incremental。
- prepareRequesterProfileSubject按真实创建时间及稳定ref选择最近最多30张，保持证据ID和每人精确来源集合。完整应用prompt不超过120000字符，超限移除较旧整票；最新单票仍超则调用前失败。预算说明在UI使用资料容量与实际覆盖的业务表达。
- incremental只执行single-traits，无分块或最终归纳；full保留原分块和汇总。模式、窗口、策略和提示词进入指纹。旧full报告显式full兼容，裁减样本不能冒充full。
- 保留全量只读reader作排名、旧来源和原文校验；完整离线snapshot为校验容器，不全量送入incremental模型。窗口外新票/滑出窗口不当作来源撤销。
- 提示词改为本次样本内工作行为、沟通与需求观察，明确角色、直接依据、独立事件、反例和范围，不推断长期人格，不生成improvements。
- 单当前表、只ID API、Top1–49、月度Top20和调度默认关闭保留。没有新DB/API字段，实际local配置未改。

已更新直接相关测试源，但未执行测试、build、lint、类型检查、CLI、数据库、模型或浏览器验证。v3/v4通过结果不覆盖v5。源码未提交、push或部署；本轮完成仅指本地源码实现，不是运行验收。

## 发布检查点 · 2026-12-02

用户已授权提交部署。保留此前跳过业务验证的要求，仅执行部署所需构建和上线版本、进程、健康状态确认，不生成画像。

本地Server构建通过。首次构建发现publisher的analysisWindow使用unknown导致类型不兼容，已改为复用受控analysisWindowSchema，重新构建通过。未运行测试或真实模型。

正式源仓库为main、71174d6b7a185a1a9231eb84ea42dc9b742d615b，仅有无关任务文档修改，保留。正式PM2进程为octo-server-production和octo-platform-sync-worker-production。沿用既有统一运行包和回退机制，Guide固定5f82c9658aaacc8a615c3f5f56cb46b2263072a2；不使用会改.env的full部署脚本。线上默认配置尚无requesterProfiles，发布不修改配置或手工生成数据。

候选提交、PR、正式构建和激活结果待记录。此前未构建/未提交的说明是开发阶段历史状态，当前以本发布检查点为准。

### 正式发布结果

2026-12-02 18:47 Asia/Shanghai，[PR #197](https://github.com/TenwaysCom/octo/pull/197)已合并并部署。候选0be6ea62fb7f4dfd2898c0f20c6bf5b191ccb9d3，实际发布提交e8d75d9d49f4791ed3ea9784deae7c35277bf555。本机及正式隔离构建通过，正式产物从合并提交构建，507个dist文件，统一产物指纹1c81edf8f342d52ae2410a52d8fc8ee54dbdd0abac58b0fe4c0a0d679a106a37。Guide固定5f82c9658aaacc8a615c3f5f56cb46b2263072a2。

正式API及Worker均online，健康接口status=ok；源码SHA与运行包manifest的octo_sha一致。新运行包e8d75d9-5f82c96已激活，旧71174d6-5f82c96及旧dist保留。复用现有原子发布事务，保持每个运行包自己的source_pr身份；配置、环境文件及外置业务状态未改。正式源码上原有无关任务文档修改保留。

实际配置为requesterProfiles未配置，故没有启动画像生成或维护循环，也没有自动调用模型。DSH读取的来源配置和正式画像生成业务验收尚未完成。PR合并后读回Linear状态为Done，保留平台当前状态，业务验收边界在本记录单列。本轮未运行测试、正式库全量或真实模型；构建及进程健康不能替代业务验收。

发布证据仅存开发机忽略目录.local/dev-evidence/ten-183/release/，正式回退事务记录在/tmp/octo-ten183-release/。现有事务支持同提交--rollback恢复旧运行包和dist，不回退数据库。cursor-team-kit的deslop/control-cli在当前环境不可用，未声称执行。

## v6 实施

背景：用户手工Top2后执行Top20，2人复用、9人新生成成功、9人失败。18次新模型请求均HTTP200且非空、未标记截断；失败码全为PROFILE_EXTRACTION_FAILED。原catch吞掉具体异常，失败临时目录已清理，无法还原每条实际校验项。此事实不等于9条均为同一种输出问题。

数据形状：模型raw claims在边界解析为canonical ProfileOutput。failed status携带有stage、具体errorCode、有限安全issues路径的typed diagnostic；analysis和refresh保留该信息，数据库仍只用当前last_error_code，不新增历史或API诊断字段。

方案对比：直接全链改throw会改变extractProfile原有status及旧结果保留语义；采用扩展failed返回并在内部有类型传递，保留调用契约。输出解析与canonical校验分开，模型不负责ID和程序限制。

吞吐检查点：
- 阻塞前置：确认v6只错误分类/字段统一，排除失败者模式、旧personality兼容和逐条过滤。
- 独立工作：后端单一所有者修改耦合的输出/诊断链；DSH仅删除preview别名；根代理独立整理docs。
- 共享状态：源码路径互斥，不改正式库、模型任务或配置。
- 最小拆分：不新增DB/API字段、执行模式、自动重试或运行历史表。

本地源码实现完成。上述勾选表示已实现，不代表运行验收。测试源码已更新但本轮不执行；尚未提交、部署或重跑失败者。

### v6 源码完成记录

后端修改10个源文件含新增requester-profile-error.ts，并更新6份直接相关测试源码。DSH修改preview契约及对应测试源码，删除旧personality别名转换；预览和正式结构统一为behavior/communication/needs。

新增受控diagnostic含stage、具体errorCode、最多8条已知字段路径和安全actionRunId。示例为output_schema / PROFILE_OUTPUT_SCHEMA_INVALID / claims.0.kind，或claim_validation / PROFILE_REFERENCE_INVALID / claims.1.evidenceIds.0。已知provider timeout等代码保留，未知错误按所在阶段使用安全fallback；模型名与请求ID也经安全边界处理。logger独立记录具体失败，last_error_code继续存当前最近码，失败状态写入本身失败亦有安全日志。

模型raw只负责业务claim。id和limitations即使返回也忽略，程序赋C1/C2并生成受控限制；scope可省，反例列表缺省[]但conflicting仍需有效反例。canonical保存校验不重新编号。离线publish不再合入报告或模型自造的limitations。

保留整人原子校验、角色/引用/独立事件和来源身份检查。未增加failed-only、失败者模式、partial发布、自动修复/重试或新DB/API字段；旧personality直接拒绝。没有因本次修改删除或改写正式数据库记录。

本轮仅阅读改动并整理源码，没有运行测试、build、lint、typecheck、CLI、DB、模型或浏览器。没有commit、push、部署或重跑。当前正式环境仍为v5/e8d75d9；新诊断仅在未来部署本次源码后生效。本次无法补回历史9条失败的已丢失细节。

### v6 正式发布准备 · 2026-12-03

用户已要求线上更新。仅执行发布必需构建及正式版本/进程/健康读回，不运行业务测试或模型。初次构建发现旧validate-user-profile-extractor报告仍比较personality，已同步为behaviorTraits/behavior，未执行该验证脚本。

发布前正式版本仍e8d75d9，API/Worker在线，无活动手工画像进程；画像来源已由用户手工配置，mode=incremental，enabled=false。发布保留当前配置，不启用自动生成，不重跑失败者。Guide继续固定5f82c9658aaacc8a615c3f5f56cb46b2263072a2，沿用现有统一发布事务及回退，使用独立r6事务目录。

本轮源码会提交为新的补丁PR，不复用已合并PR197。发布SHA及激活结果待记录。

### v6 正式发布结果

2026-12-03 14:05 Asia/Shanghai，[PR #198](https://github.com/TenwaysCom/octo/pull/198)已合并并部署。候选5b768a47f27dd8d85f4937da6ef9daae3b9dbe31，实际功能提交ddc8d3eab9b357b20faa3a868a759a330c13636d。本机及正式隔离构建均通过，未运行测试或真实模型。

实际源码SHA及运行包manifest的octo_sha均为ddc8d3e，运行包ddc8d3e-5f82c96处于active。509个dist文件，代码指纹d1d6dea8b7a49e4d9bf2bb4f56f5f2b16bc8c0079720b0b9a6df62a6722cc952。API PID3241392、Worker PID3241386均online，健康接口status=ok，新diagnostic模块已安装。Guide仍固定5f82c9658aaacc8a615c3f5f56cb46b2263072a2。

画像来源配置已存在，mode=incremental、enabled=false；本次保留原配置和环境文件，没有开启自动生成或重跑历史9个失败者。旧e8d75d9运行包及旧dist保留，独立事务与回退记录为/tmp/octo-ten183-r6-release/。安全证据在开发机忽略目录.local/dev-evidence/ten-183/release-r6/。

本次发布范围为Octo Server。DSH本地预览删除旧别名的独立工作区改动没有随本次Server发布；生产当前结果字段原已为behavior。业务生成未验收，旧失败明细不能通过新版本倒推恢复，需要未来手工执行观察细分诊断。

## 2026-12-03 手工锁冲突修复

用户报告逐人重跑前六条快速返回 applied，授权修复。只读诊断确认这六人的最近尝试仍是上一轮且没有新结果；pg_try_advisory_lock 未获锁返回 undefined，被常规 CLI 当成成功。后两人实际成功，另一个人因 PROFILE_REPETITION_UNSUPPORTED 整人失败，属于独立的证据校验问题。

本次修复让手工生成及应用离线结果等待既有来源锁，Worker 和来源有效性维护保留非阻塞轮询。缺失处理结果不得报告 applied；只在拿锁后执行模型与写入。沿用同一张表和现有命令，不增加失败者模式、模型重试或逐条过滤。目标是发布锁修复并单次重跑明确的六位提问人，自动生成保持关闭。本机定向回归20项、临时隔离原生PostgreSQL争锁与异常释放2项、Server tsc --noEmit通过。修复前同组回归7项失败，修复后通过；原生测试集群已停止。过程日志仅存开发机忽略目录 .local/dev-evidence/ten-183/lock-wait-fix/。该候选阶段尚未调用模型；实际发布和六人读回见下节。

## 2026-12-03 锁修复正式发布及六人重跑

[PR #199](https://github.com/TenwaysCom/octo/pull/199)已合并，正式运行提交为6e17d830798334047010377e734a40a7afc01747。最终合并树与已复核候选完全一致；独立review PASS、定向20项和原生PG2项通过，正式隔离目录对该合并SHA编译通过。统一运行包6e17d83-5f82c96已激活，源码与manifest均读回相同SHA，API/Worker online、健康200/ok，真实Node仍为v26.8.1。Guide仍为5f82c9658aaacc8a615c3f5f56cb46b2263072a2，包版本0.12.2，旧ddc8d3e运行包及dist保留回退。测试环境未更新。

画像配置仍incremental、enabled=false。用户指定的六人于15:10–15:12 Asia/Shanghai各手工执行一次，均selected=1、skipped=0，当前记录的尝试时间全部更新；1人生成并保存成功，实际模型glm-5.3-flash；5人返回incomplete/退出码1，当前last_error_code均为PROFILE_ROLE_UNVERIFIED，未写入新画像。没有额外自动修复或模型重试。

安全日志确认五次都发生于claim_validation的evidenceIds：行为/沟通观察含不符合“本人原始消息”要求的引用。代码追踪未发现增量投影、ID映射或身份来源串位；现有日志不保存原文，不能确认每条具体属于工单字段、他人回复或未知身份材料。锁冲突误报已修复并完成实际执行读回；这五份画像的模型引用质量仍未解决，不能宣称六人全部生成成功。保留整人校验，不逐条过滤、不降级发布。

发布、回退、只读状态及受控诊断证据仅存开发机忽略目录 .local/dev-evidence/ten-183/lock-wait-fix/；正式事务目录为/tmp/octo-ten183-lock-wait-release/。没有发布业务原文或真实ID。本地main原有未发布文档提交和未跟踪配置未纳入PR199。

## 2026-12-03 手工返回逐人错误码

用户要求错误码也在命令返回结果显示。刷新结果增加 errors 数组，每项为 requesterId、stage、errorCode，无失败时为空；沿用已分类的安全诊断，不返回原文。CLI 原有计数、incomplete/退出1及手工锁等待保持。Worker 汇总仅输出计数，避免返回数组中的原始人员ID进入共享汇总日志。本次不改变模型协议、来源、整人校验、DB/API或选人方式，不为返回字段调整而再次调用真实模型。3个定向文件38项检查、Server tsc --noEmit及diff检查通过；实际发布与读回见下节。

## 2026-12-03 逐人错误码返回正式发布

[PR #200](https://github.com/TenwaysCom/octo/pull/200)已合并，正式源码与运行manifest均为74bc6f3484463de9f0f2acc054a91f84e3b2eb9d。独立复核PASS，38项定向测试、类型检查、最终合并树与候选一致及正式隔离构建通过。统一运行包74bc6f3-5f82c96激活，API/Worker在线、健康200/ok，新增errors返回逻辑和既有手工等待锁逻辑均已安装。Worker汇总仍仅输出六项计数。

Guide仍5f82c9658aaacc8a615c3f5f56cb46b2263072a2、包版本0.12.2、实际Nodev26.8.1，6e17d83旧运行包及dist保留回退。配置仍incremental/enabled=false；测试环境未更新。本次没有执行正式画像刷新或调用模型，前轮五份画像的引用校验失败仍待处理，不能用输出字段改动宣称这些画像已成功。当前画像继续保存在PostgreSQL requester_profiles.result_json，最近错误在last_error_code，未改DB/API。

证据仅开发机忽略目录 .local/dev-evidence/ten-183/cli-error-codes/；正式事务及回退目录 /tmp/octo-ten183-cli-errors-release/。

## 2026-12-03 v7 需求确认与Server候选

用户确认推荐的程序引用范围与最近失败材料留存，随后确认每条特点新增summary、完整statement保留及共享依据。新生成必须有非空摘要，字数6–12为表达目标；旧结果summary可省且schemaVersion1保持。用户进一步明确“DSH这边先不处理，另外已经有优化了”，本轮DSH新增source/test改动已按独立补丁全部撤回并核对预像，原有优化未变。v7交付仅Octo Server。

相比v6增加AC12–AC14；AC1–AC11原有当前表/API/默认增量/错误返回/锁等待/整人校验继续适用。程序引用清单和raw边界约束共用策略；其他角色及Shadow作为无编号背景；摘要同一次生成。失败仅最后实际调用的原文进入私有稳定文件，不进API/应用日志；正常保留替换清理与来源锁一致，旧写入拒绝时不动较新文件。全量预算已对齐实际发送文本。

9个定向文件125项通过，Server tsc --noEmit、diff检查及独立review PASS。检查使用合成模型响应，0次真实模型/正式库/自动调度操作；不能据此宣称此前六位的真实画像已成功。方法指纹改变，下次手工TopN可能重算既有成功者。该候选阶段未部署；正式发布与实际读回见下节。

## 2026-12-03 v7 正式发布与产物验收

[PR #201](https://github.com/TenwaysCom/octo/pull/201)已合并，正式运行提交a00acd2162ea811e2ce6bd97d65e720edb5ad4b1，候选c82e85b300ab9dcc81c33a2631864de2900653b5。最终合并树与已验证候选完全一致，125项定向检查、类型检查、独立review PASS和正式隔离精确SHA构建通过。

运行包a00acd2-5f82c96激活，源码与manifest一致；API/Worker在线、健康200/ok，实际Node仍v26.8.1，包0.12.2及Guide5f82c9658aaacc8a615c3f5f56cb46b2263072a2保持。513个dist文件，sha256 e46159db80e096214fbe687e55b895127550e3e831c37566fc1e371e0802c649；旧74bc6f3代码包保留回退，代码回退不撤销数据，手工生成带summary记录后需核对旧代码的数据兼容性。

独立读取实际安装逻辑，摘要、分类型引用、失败留存、已有错误返回/锁等待均存在。直接使用已部署模块和临时合成材料检查：summary保留、旧无summary读取、越权引用拒绝、私有文件0700/0600及稳定替换/清理均通过，临时目录已删除。0真实模型调用、0业务数据库访问；本轮没有手工画像生成。自动生成仍enabled=false、mode=incremental；测试环境未更新。

DSH按用户最新指示不在本轮范围，其本轮摘要source/test补丁已完整撤回，6项预像核对相同，原有优化保留，没有DSH提交、重启或部署。现有失败画像未重跑；v7真实模型质量、实际摘要及引用仍待用户手工验证。新方法指纹会使下一次TopN可能重算此前成功者；失败材料仅从新代码下次失败开始留存，历史原文不可恢复。

证据仅开发机忽略目录 .local/dev-evidence/ten-183/profile-v4/，正式事务/回退目录 /tmp/octo-ten183-profile-v4-release/。当前交付为Server代码及合成产物验证完成，真实生成验收仍待手工操作。


## 2026-12-03 v8 需求变更与本地候选

用户明确改为“失败特点单独保存，其余有效特点继续保存”。v7 AC11的“一条claim无效仍整人失败、不做partial发布”和AC13的“越权引用整人拒绝”已被本次需求替代（superseded），不再是当前验收规则；对应条目及存储/读取/诊断验收已重新打开，并新增AC15–AC18。既有每条有效特点的结构、引用、角色、独立事件与来源门禁不放宽。v1–v7发布、真实运行和失败证据保留为历史记录，不能按v8新策略改写其结果。

本地候选将有效claims与failedClaims分开，后者保存程序ID、该条原始JSON与安全errors，不含actionRunId。full的失败分块使用chunk-N:Cx区分；公开GET及旧预览artifact只保留有效特点形状，不改DSH。零有效且存在失败项时，JSONB原子更新数据库当前行的隔离诊断与最近失败状态，保留现有有效结果和生成/来源元数据；无有效旧结果时只存诊断行，GET/list不可见。已被来源失效的旧结果不从内存副本恢复，旧尝试不得覆盖新状态。

CLI新增partial、acceptedClaims、rejectedClaims及安全claimErrors；partial不计为fatal failed，只有实际获准保存才统计特点。已保存partial返回applied/退出0；模型请求、JSON/顶层结构、来源或数据库等整次错误仍返回incomplete/退出1及errors。没有新增失败者模式、选择参数、模型自动修复或自动重试。普通手工再次执行部分结果时跳过复用及部分缓存；完整有效结果仍可复用。月度部分保存包括全失败均标记当月完成，避免同月重复生成。

部分保存保留第一条隔离特点所属实际模型阶段的私有prompt/response和安全诊断；显式full保留对应失败分块调用，不被后续成功汇总的原文替代。整次失败仍保存最后调用。只在完整有效保存或复用后清理；DB拒绝旧写入时不替换或清理较新文件。普通日志、HTTP及CLI不输出原始特点或原文。

保存/刷新专项本地验证：6个文件77项通过，其中原生PostgreSQL8项、pg-mem存储6项、刷新31项、factory8项、controller7项、CLI17项；Server tsc --noEmit及git diff --check通过。覆盖混合特点、单字段畸形、全部失败保留/隐藏、来源失效不恢复、旧写入拒绝、手工重试、月度防重、公开接口兼容、私有调用留存及CLI状态。仅使用合成模型响应和本机隔离库，0真实模型/正式DB操作；临时PostgreSQL已停止。过程日志位于开发机 `/private/tmp/profile-partial-persistence-tests.log`、`profile-partial-persistence-typecheck.log` 及同前缀PostgreSQL日志，不纳入仓库。本记录仅报告该轮专项结果，最终候选综合验证由交付检查点另行补充。

v8尚未提交、push、部署或执行正式画像生成，自动生成配置未调整。发布与真实业务验收仍待后续授权和版本化证据，不能将本地检查当作生产生效。

回退边界：schemaVersion仍为1，但v8每次新结果写入均带failedClaims（即使为空）。此前a00acd2严格schema不接受该字段；产生v8真实数据后，旧代码回退需兼容读取或明确核对后的数据转换。运行包回退不会自动回退数据库。本次候选未作真实画像写入，亦未调用真实模型。


## v8 最终候选综合验证

14个相关单测文件197项通过，覆盖domain/extractor、分析/导出/发布/导入、刷新/worker、文件诊断、存储及HTTP兼容；另有本机隔离原生PostgreSQL8项通过并停止临时库。Server tsc --noEmit及git diff --check通过。独立review PASS+NOTES：全量部分重跑的汇总缓存时间、分块失败的验证状态、全失败导入的旧来源失效三个发现均已修复并复核；无本轮新增阻塞。历史完整缓存未入库的生成时间约束属于既有行为，非本轮新回归。

全部使用合成响应和隔离库，未触发真实模型或正式画像重跑；API/DSH正常结果形状保持成功特点。证据仅开发机忽略目录 `.local/dev-evidence/ten-183/partial-claims/`。本节为提交前候选证据，后续发布必须校对最终合并树及实际运行版本。


## 2026-12-03 v8 正式发布与运行读回

PR #202已合并，候选907d00c2df500f26c011d9af21edef7f44540b5f与最终04f23a146bbb3d8f86c6573b08b9b9625ff4a2e7完全同树。14个相关单测文件197项、本机隔离原生PostgreSQL8项、类型/diff检查及独立review通过；三项新发现均修复并复核，最终合并SHA在正式隔离目录构建通过。

2026-12-03 20:11:44 Asia/Shanghai激活，实际源码/runtime manifest均读回04f23a1，current为04f23a1-5f82c96；513个编译文件指纹23af3e93079faa4110422c4f53a9cfaa70ec5d75c8f5305f16a761bf7cde95d3。API PID721708、Worker PID721707均online，健康200/ok；已部署模块合成冒烟验证1条有效、2条隔离（repeated和schema错误）、旧默认读取、存储隔离结构通过，0真实模型调用/业务库访问。

第一次切换检查被服务器上的新生成数据库备份目录阻止，未停止进程、旧runtime仍健康。确认3份普通JSON/log/dump属于既有备份脚本产物、无符号链接；仅在服务器.git/info/exclude加入/server/backups/，备份及无关任务文档的字节hash前后不变。独立复核PASS，运行代码及发布检查器均未修改；重新执行原有全部HEAD/源码/文件指纹/切换/健康检查后成功。

旧a00acd2运行包和dist保留用于代码回退，Guide5f82c9658aaacc8a615c3f5f56cb46b2263072a2、包0.12.2、Node26.8.1保持；产生failedClaims新数据后回退需兼容读取或明确转换，代码回退不恢复数据。画像配置仍enabled=false、mode=incremental，测试环境未更新。DSH无改动，本次未触发任何真实画像重跑或模型调用；下次用户手工执行时按新隔离规则保存，模型语义与实际业务验收仍待手工确认，TEN-183/#196保持In Progress。

安全证据仅开发机忽略目录.local/dev-evidence/ten-183/partial-claims/，正式事务及回退/tmp/octo-ten183-partial-release/。此后提交仅补交付记录，不代表部署新的运行代码。


## 2026-12-04 v9 Top模式逐人进度提示

用户要求refresh-requester-profiles.js在Top模式显示每位提问人的名字、开始及结束。原来只有最终JSON和等待锁提示，新增stderr逐人进度；最终stdout JSON保持。实际姓名从现有原始人员数据按来源范围与ID精确关联，仅供本次CLI显示；脱敏输入与已存画像不改变，无新增查询或模型调用。覆盖计划、生成成功、复用、部分成功、失败及跳过的成对提示，结束附耗时。AC19重新验收中，本节为本地开发状态，尚未提交或发布。


v9候选综合验证：14个相关文件212项通过，含90项本轮涉及的定向测试；tsc --noEmit与git diff --check通过，独立review通过。新增姓名observer的默认产物逐字段一致；逐人复用/部分/失败/计划/跳过及原始fatal中止都覆盖，stdout与单人模式保持，stderr控制字符处理通过。无真实模型、业务库或画像重跑。本节为提交前候选结果，后续隔离构建及实际部署单独记录。


## 2026-12-04 v9 正式发布与读回

PR #203合并为9067838aa0ec75b5e66ffb2e9b7a784581b68406，候选42b0da6eb913a3719e945a9e12544b2bbbb9ce60与最终合并完全同树。14个相关文件212项测试（含90项定向）及类型/diff检查、独立review通过；本机隔离构建和编译产物合成smoke通过，最终合并SHA在正式隔离目录再次构建通过。

2026-12-04 10:48:24 Asia/Shanghai激活，实际源码及runtime manifest均读回9067838/current9067838-5f82c96；513个编译文件指纹ef2af8b3e9f2fc4ea5d490e360a9559d3a5934e6b7290b6b00da7f8ae4642924。API PID3950812、Worker PID3950811均online，健康200/ok，progressInstalled及既有partial/summary/citation/lockwait逻辑均已安装。已部署模块用2位合成提问人验证姓名映射、4条成对计划进度及导出仍脱敏，未使用业务数据库或模型。

用户继续用原--top命令即可，stderr出现姓名/ID、序号、开始、结束状态和耗时；stdout最终JSON及单人模式保持。只有CLI显式提供进度回调时收集私有姓名映射，不增加查询、生成、保存或指纹变化；月度Worker不启用回调。已进入逐人处理的所有分支成对收尾，仍保留原fatal中止；离线apply整体预校验保持开始处理前的批次门禁。

旧04f23a1运行包及dist保留可回退，包0.12.2、Guide5f82c965及Node路径保持；本轮无数据协议/迁移变更。画像自动生成仍enabled=false/mode=incremental，DSH与测试环境未改，没有手工重跑正式画像或调用真实模型。证据仅开发机忽略目录.local/dev-evidence/ten-183/cli-progress/，正式事务/回退/tmp/octo-ten183-progress-release/。本次CLI交付完成；整体任务真实画像语义验收仍待用户，TEN-183/#196保持打开。后续提交仅补交付文档，运行功能版本仍9067838。
