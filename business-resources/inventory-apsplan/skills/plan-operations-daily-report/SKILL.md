---
name: plan-operations-daily-report
description: 在产销协同 Agent 生成计划管理或计划运营一页纸日报。四项订单指标月初累计至截止日，两项库存取截止日快照，展示六项洞察、销售组和物料组 Top 5、行动建议、PNG 和 HTML。
---

# 计划运营日报

只使用 plan_daily_report。禁止手工查 Cube、打开全量数据、执行临时脚本、心算、重抄明细或用历史报告补数。不调用周报，不创建推送，不外发。工具未挂载时说明需要更新 GEA 日报工具并停止。

1. 调用 action=prepare。默认上海时间昨日，指定已结束的日期时另传 reportDate。程序自动查询、聚合、去重、校验并返回 runId 和 summary。若 canRetry 为真，用原 runId 调用一次 action=retry，再按最新结果继续。不重复 prepare。
2. 只看 summary。优先未达、恶化、局部集中或样本受限的指标。分组榜仅供核查，不套全国目标。不得猜测根因或把待确认算作逾期。
3. 调用 action=render，传同一 runId 和 adviceJson 字符串。对象含 focus（首要风险的指标 id）、insights（按指标 id 排列的六项数组）、actions（履约、库存、销售三个键）。每项洞察填 use（从该指标 evidence 选一至两个键）和 interpretation（可选短评）。每项行动填 id（本领域指标）、check（该指标 checks 的下标，从 0 起）及可选 suggestion。短评和建议仅写不超过 22 个汉字的核查方向，不含数字、对象名称、因果推断或额外事实。程序填入所有数值、名称和编码，不合规的短评会被舍弃。
4. 返回 files 中的 PNG、HTML，说明 quality 与 gaps。若提示仅 PNG 失败，用原 runId 重试一次 render。不得把有缺口的报告称为完整。仅在当前会话交付。
