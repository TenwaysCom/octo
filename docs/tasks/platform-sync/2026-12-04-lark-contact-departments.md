---
title: "Lark 联系人同步保存多部门 ID 和名称"
module: "platform-sync"
status: done
requirement_version: 2
created_on: 2026-12-04
updated_on: 2026-12-04
closed_on: 2026-12-04
owner: Codex
related:
  - "server/src/scripts/sync-lark-contacts.ts"
  - "https://github.com/TenwaysCom/octo/pull/204"
---

# Lark 联系人同步保存多部门 ID 和名称

## 目标

把 Lark 通讯录的部门 ID 和名称保存至 `lark_contacts`，支持一人多部门，执行一次实际同步并回读验证。v2 按用户后续要求提交相关改动并部署正式 Server；不增加 FE、接口或定时任务，不顺带全量回填生产通讯录。

## 验收标准

- [x] PostgreSQL / SQLite 新旧表支持 `departments_json`；旧表补列可重复执行。
- [x] 同一联系人跨部门、跨页出现时，保留所有去重后的部门 ID 和名称。
- [x] 后续同步更新部门归属及名称；限定部门同步保留范围外已有归属；普通身份/头像更新保留部门。
- [x] 相关单测、mock integration 和 Server 构建通过，保留已有身份、Meegle 关联及头像行为。
- [x] 在当前配置的数据库实际同步后回读部门字段，记录数量、完整性及多部门验证边界。
- [x] 本次相关文件提交并推送，按现有 PR 流程合入 main，保留无关文件。
- [x] 正式环境部署同一提交的完整 Server 产物，幂等补充部门列；核对 PM2 进程、产物指纹、健康和部署后存储行为，保留回滚产物。

## 背景与范围

原接口已读取部门 ID、名称，但同步服务只用 ID 枚举用户，按 open ID 首次去重后丢弃部门归属；表无部门列。用户明确授权实现并实际同步。目标为当前配置的 `tenways_octo_ly_0913`，同步前有 181 条联系人、没有部门列；同步后有 308 条联系人。Lark 侧只读，Octo 侧只补联系人部门列并更新联系人；未执行整库迁移。

## 方案与决策

- 以现有 JSON 文本列模式保存 `departments_json`，内容为 `{ openDepartmentId, name }[]`。部门名权限不足时保留 `null`，不推断名称。
- 复用现有逐部门列用户 API，聚合同一 open ID 的多个归属；补读同步根部门本身的名称。应用和 CLI 用户来源使用相同契约。
- 所有外部读取成功后才写联系人；完整根目录同步替换本次联系人的归属，限定范围同步保留范围外归属。保持现有不删除未出现联系人的行为。
- 未传部门的普通 upsert 保留已有部门；显式空数组可清空。头像提取保留部门，身份字段沿用原行为。
- 用户授权的真实验证仅限当前配置的 Lark 通讯录和 PostgreSQL，不涉及向 Lark 发消息或修改组织。
- v2 部署目标为已只读核对的正式 Server：`/home/deploy/projects/octo/server`、`octo-server-production` 与 `octo-platform-sync-worker-production`，数据库 `tenways_octo`。沿用已有配置和进程；不直接运行使用旧进程名的部署脚本。旧源码 HEAD 为 `9067838a`，其 Server 源码与本次起点 `d01978b2` 一致；远端无关任务文档改动保留。

## 进展记录

| 日期 | 需求版本 | 状态 | 结果与证据 | 未验证边界 / 下一步 |
| --- | --- | --- | --- | --- |
| 2026-12-04 | v1 | in_progress | 完成代码调查与只读预检；应用身份获取根部门及子部门均返回 HTTP 403 / 40004；数据库连接正常 | 检查已配置 CLI 用户来源；继续实现及本地验证 |
| 2026-12-04 | v1 | in_progress | 存储、两种来源及服务实现完成；相关 8 文件 53 测试、Server 构建通过；独立只读审查未发现高/中等级问题。CLI 用户来源可读取部门及名称，已开始根目录实际同步 | 事务提交与数据库回读待完成；未部署 |
| 2026-12-04 | v1 | done | 通过编译 CLI `node dist/scripts/sync-lark-contacts.js --source lark-cli-user --department-id 0` 完成同步，98 个部门、331 次人员观察、288 个唯一联系人写入、0 跳过。回读 288 人有部门（16 人多部门），331 条归属、93 个有成员部门；原有 181 人全部保留，新增 127 人。实际多部门样本 2 个部门 ID 与名称逐项匹配 Lark；真实 PG 临时表验证通过 | 另 20 条原联系人本次未出现，保留不变；根部门 `0` 的 1 条归属无名称，源 API 未提供，保存 null。未部署、未更改应用权限或定时配置 |
| 2026-12-04 | v2 | in_progress | 用户授权提交及部署；复跑 53 项相关测试与构建通过。生产源码与本次起点的 Server 一致，两个正式进程 online/watch=false；部署脚本旧 PM2 名称与实际不符，改为固定提交构建、备份完整旧产物、仅重启精确的现有生产进程 | 提交、PR 合并、部署及运行时验证待完成；不全量同步生产通讯录 |
| 2026-12-04 | v2 | done | 功能提交 `3227ae7c` 经 [PR #204](https://github.com/TenwaysCom/octo/pull/204) 合入 main 为 `d9eb6923de283e221657d0e804956a16a585ddbe`，两者文件树相同。正式机从合并提交重新构建，并在 Node 22.12.0 下复跑 53 项测试全部通过；约北京时间 12:44 完成两个正式进程重启，513 个实际编译文件指纹与候选一致，健康 200/ok，部署后存储冒烟通过 | 生产仅补部门列，198 条原联系人数据未变；未全量同步生产通讯录。其它 PM2 进程、环境文件及远端无关文档改动均保持原值 |

## 验证

| 类型 | 结果 | 证据 | 边界 |
| --- | --- | --- | --- |
| 静态检查 | 通过 | `pnpm --dir server build`、`git diff --check` | Server 构建；无 FE/Extension 改动 |
| 单测 / mock integration | 8 文件 53 项通过 | contact-client、PG/SQLite contact-store、contact-sync、sync CLI、contact-resolver、ticket-avatar-extraction、lark-auth service 测试 | 包含 pg-mem 存储；未跑完整 Server 套件 |
| 真实服务预检 | 数据库可连接；应用身份部门接口拒绝访问；CLI 用户身份可读取 | 同步前 181 条联系人；应用身份 HTTP 403 / Lark 40004；CLI 用户身份子部门首屏 50 条全部有名 | 本次使用已有 CLI 用户授权；默认应用身份权限未修复 |
| 真实 PostgreSQL 合成验证 | 通过 | 会话临时表验证旧表幂等补列、一人两部门、身份和头像更新保留部门、改名替换、显式清空 | 仅临时表；不写 public 业务数据，连接结束删除 |
| 实际同步与数据库回读 | 通过 | 98 部门扫描、331 次人员观察、288 人事务写入。回读：308 总联系人、288 人有部门、16 人多部门、331 条归属；无无效 JSON、缺失 ID 或重复归属。原有联系人/Meegle 关联/创建时间无丢失；原有非空姓名和邮箱未被清空 | 1 条根部门 0 名称为 null；20 条本次未出现联系人保留。目标旧表无头像列，本次不补头像列；头像保留行为由单测和真实 PG 临时表验证 |
| 真实 Lark 抽样复核 | 通过 | 选取 1 名实际多部门人员，通过用户详情的 `department_ids` 及两次部门详情查询，与持久化的 2 个 ID 和名称逐项一致 | 只输出匹配统计，不记录个人资料；未逐人逐部门二次请求 |
| 合并 | 通过 | PR #204 已读回 merged，合并 SHA `d9eb6923de283e221657d0e804956a16a585ddbe`；与已验证候选文件树一致 | main 没有自动部署工作流；手动按固定提交发布 |
| 正式机构建 / 单测 | 通过 | Node 22.12.0 下完整 Server build，8 文件 53 项测试通过；513 个编译文件 | 沿用原依赖，无新增依赖、FE 或 Extension 构建 |
| 正式数据库迁移 | 通过 | `tenways_octo.lark_contacts.departments_json` 为 text；定向迁移重复执行成功；迁移前后 198 条联系人数量及原字段指纹一致 | 不全量回填生产通讯录；原部门空值待手动同步 |
| 已部署运行时 | 通过 | 实际 513 个编译文件 SHA-256 `408c15f9ab420647194d0c760b71a39df9230b2272b48285ca724af495e0ff96` 与发布包一致；API PID 244834、Worker PID 244855，均 online/watch=false、入口及 cwd 保持；`http://127.0.0.1:3000/api/health` 返回 200/ok | 健康接口不返回 SHA，版本证明使用 Git HEAD、完整 dist 指纹和 PM2 入口；未执行 UI E2E |
| 部署后存储冒烟 | 通过 | 从正式安装 dist 导入 store，在真实 PostgreSQL 会话临时表验证一人两部门、普通 upsert 保留及显式清空；public 联系人数量及原字段指纹保持不变 | 不调用 Lark，不写 public 联系人业务数据；生产 CLI 用户授权未验证 |

### 部署与回滚记录

完整发布及回滚证据保存在正式机 `/home/deploy/.local/state/octo-deployments/20261204-contact-departments-d9eb6923/deployment.json`，旧产物保存在同目录 `backup-dist`（原目录也保留为 `swapped-out-dist`）。部署沿用原 `.env`、node_modules 和 PM2 配置，只替换完整 Server dist，未运行旧进程名的部署脚本。其它进程 PID/启动时间、`.env` 指纹以及远端未提交的身份查询任务文档指纹均未改变。

需要回滚时恢复完整旧 dist，再重启 `octo-server-production` 与 `octo-platform-sync-worker-production`；新增可空部门列保留，不通过删除列恢复数据。此次没有执行回滚。

### 验证过程中的边界修正

只读回读脚本最初假设旧库已有头像列，触发 PostgreSQL `42703`，改为通过 `to_jsonb` 兼容缺少的可选列。合成临时表脚本在事务内调用自带事务的头像更新，触发 `calling the transaction method for a Transaction is not supported`，改用固定连接与会话临时表后通过。两次验证脚本失败均未写 public 业务数据，不修改产品逻辑迎合验证脚本。

## 关联

- [通讯录同步脚本](../../../server/src/scripts/sync-lark-contacts.ts)
- [平台同步说明](../../tenways-octo/it-platform-sync.md)
