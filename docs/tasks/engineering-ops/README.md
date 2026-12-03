# Engineering Ops Tasks

- [Q&A 架构文档源码复核](2026-12-03-qa-pipelines-documentation.md) — done（文档交付）；更新 Shadow 模型与历史 KCS、Wiki 工作区和 Hermes 审批边界，上游 WeKnora 资料保留为未复核的历史参考。

- [Octo 业务 Wiki 首页草稿](2026-11-25-business-user-wiki.md) — done（初稿交付）；2026-12-03 修复来源链接并复核登记工单的历史生产证据，当前配置与正式发布未重验。

- [重建 Octo 领域知识](2026-11-23-rebuild-domain-knowledge.md)
- [统一 Octo 源码与部署运行产物](2026-11-23-unify-octo-source-and-runtime.md) — done；双方源码与原工作区改动已整合，PR #192 已合并，完整 server 和 KCS CLI 验证通过，正式服务与独立 CLI 已完成同源部署。
范围：测试与质量、CI/CD、构建发布、运行稳定性、技术债、文档规范与研发治理。具体业务逻辑修复仍归原模块；记录规则见 [Tasks 台账](../README.md)。

- [Server 版本更新至 0.12.1](2026-11-06-version-0-12-1.md)

- [GitHub push 使用 ben 密钥仍报 publickey 的排查](2026-11-04-github-ssh-ben-authentication.md) — 已确认 Git 使用 ben，但公钥阶段曾被间歇拒绝；原配置推送及远端提交回读成功，具体诱因未定，未修改 SSH 配置。

- [Server 版本更新至 0.11.7](2026-10-21-version-0-11-7.md)
- [插件与 Server 版本更新至 0.11.4](2026-09-24-version-0-11-4.md)
- [插件版本回到 0.9.1，Server 保持 0.11.6](2026-09-26-version-0-11-5.md)
- [FE 页面懒加载与资源加载失败恢复](2026-09-25-fe-page-lazy-loading.md)
