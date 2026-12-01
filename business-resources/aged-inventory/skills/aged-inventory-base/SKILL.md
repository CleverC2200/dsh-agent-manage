---
name: aged-inventory-base
description: 大日期分析的基地产销存取证分支，由总分析 Agent 按指定快照和库存输入调用。
---

# 基地产销存取证（R06）

DSH 客户端默认调用一次 `gea_aged_base_evidence`。传入 inventory（已对账库存绝对路径）、inputHash、receiptDirectory（计划指定的目录），有已核实参数时传 options 文件路径。工具在本机完成下述原生查询、计算和回执提交。成功后直接返回路径、耗时和缺口。工具执行异常时向总控报告失败并保留本轮回执供续跑。下文为业务口径及离线核对说明。


使用主任务指定的只读库存文件、规则版本、查询并发配额、证据目录和输出路径。使用 DSH 已授权的 BKN 原生查询和本地程序。读取同包 [固定查询](queries/detail.cypher)，通过 run_cypher 传对应参数，限制到输入的业务键。逐页保存原始响应，核对记录 ID 唯一、分页完整和同条件总数；超限时仅拆分未完成批。通过工具导出或文件引用交接结果。

同基地、产品、生产月获取原始累计版本。核对有效版本、截止日和所有匹配行；若对象日期只有月份且无法确认累计截止日，将 complete 置为 false。生产月统一 YYYYMM，累计日统一 YYYY-MM-DD。

在 DSH 通过本角色可见的 `bkn-aged-inventory` MCP 查询。角色如需独立上下文，直接调用 `bkn_start_interaction`。把同一批次的原生明细和独立计数保存为下文要求的本地分页及清单，交由固定回执脚本对账。

本地证据回执包含 snapshot、input_hash（库存文件原始字节 SHA256）、branch（base）及 groups 数组。各组 key 是 [base,material_code,生产月] 的字符串数组，complete 表示已核实本组覆盖，locator 存放原始证据的可复核路径、记录 ID 与查询键。数据字段为 records 数组，每行 id、as_of、production_plan、production_actual、sales_plan、sales_actual。对不完整组保存缺口原因。基础库存字段统一使用字符串 source_id、material_code、base、quality_batch（质检批次）、warehouse_name、production_date（YYYY-MM-DD）以及 product_group_cl。

在 DSH 本地执行总分析 Skill 随附的 branch_run.py，以本包规则计算候选结果。把规则、库存、回执和输出均传绝对路径。

```text
python <总分析Skill>/scripts/branch_run.py <本Skill>/scripts/rule.py <库存.json> <分支证据.json> <分支结果.json>
```

向总控返回结果文件和缺口。总控按优先级归责，统一处理跨行数量。


原始分页 JSON 以 entries 保存查询别名行。本地运行 `python <总分析Skill>/scripts/branch_receipt.py <库存.json> <批次清单.json> <分支证据.json>` 后再运行 branch_run.py。批次清单包含 snapshot、input_hash、branch、batches。每批 pages 为相对清单的分页文件列表，total 为同条件独立计数。每批带 base、month、codes。若对象缺少 as_of，提供按记录 ID 核实的 as_of_by_id 映射。
