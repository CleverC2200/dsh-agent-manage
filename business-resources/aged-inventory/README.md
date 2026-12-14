# 大日期库存 Agent

`profile.json` 登记已启用的八个 Skill，`prompt.md` 保存 Agent 的业务路由。通过 DSH 的 Agent 配置导入各 Skill 目录，按配置启用。生成报告时主 Agent 直接并行调用四个分支工具，无需注册子角色。

报告依赖宿主提供的 `gea_aged_prepare_report`、四个分支的 `gea_aged_*_evidence` 和 `gea_aged_finish_report`。宿主使用已注册的 `bkn-aged-inventory` MCP。运行环境须配置这些工具和授权。仓库资源随包分发，已有客户端配置需单独导入。

每次生成均按请求日期新建目录、重新取数，核对库存后按首个有效命中归责。HTML 前五行含 report-summary，可直接核对输入摘要、规则覆盖和待分配余量。建档和待办通过独立的 `aged-inventory-management` 执行。预警留待后续设计。

将宿主环境变量 `GEA_AGED_SKILLS_DIR` 指向本目录下的 skills 绝对路径。筛选、四分支、合并和 HTML 渲染均从该目录加载正式脚本。
