---
name: aged-inventory-warehouse
description: 大日期分析的仓库跨期取证分支，由总分析 Agent 按指定快照和库存输入调用。
---

# 仓库跨期取证（R07）

DSH 客户端默认调用一次 `gea_aged_warehouse_evidence`。传入 inventory（已对账库存绝对路径）、inputHash、receiptDirectory（计划指定的目录），有已核实参数时传 options 文件路径。工具在本机完成下述原生查询、计算和回执提交。成功后直接返回路径、耗时和缺口。工具执行异常时向总控报告失败并保留本轮回执供续跑。下文为业务口径及离线核对说明。


使用主任务指定的只读库存文件、规则版本、查询并发配额、证据目录和输出路径。使用 DSH 已授权的 BKN 原生查询和本地程序。读取同包 [固定查询](queries/detail.cypher)，通过 run_cypher 传对应参数，限制到输入的业务键。逐页保存原始响应，核对记录 ID 唯一、分页完整和同条件总数；超限时仅拆分未完成批。通过工具导出或文件引用交接结果。

先查本期和上个自然月同日或最近可比快照。两期均按基地和产品查全部仓、全部批次和货龄，按来源库存 ID 联结已核实的质检批次字段；查询中的 inventory_batch 仅是库存批次，质检批次不可得时保留缺口，按仓库编码归集。上期完整覆盖才能将缺行当作零。流水需核准已解释数量，缺失时省略对应字段。

在 DSH 通过本角色可见的 `bkn-aged-inventory` MCP 查询。角色如需独立上下文，直接调用 `bkn_start_interaction`。把同一批次的原生明细和独立计数保存为下文要求的本地分页及清单，交由固定回执脚本对账。

本地证据回执包含 snapshot、input_hash（库存文件原始字节 SHA256）、branch（warehouse）及 groups 数组。各组 key 是 [base,material_code,quality_batch] 的字符串数组，complete 表示已核实本组覆盖，locator 存放原始证据的可复核路径、记录 ID 与查询键。数据字段为 previous_snapshot、unit、previous/current（仓库编码至数量映射）、previous_earliest_date（上期同基地同品最早在库批次生产日期）；已核实的 explained_qty 和 explained_by_warehouse 分别为基地、仓库的已解释增量。。对不完整组保存缺口原因。基础库存字段统一使用字符串 source_id、material_code、base、quality_batch（质检批次）、warehouse_name、production_date（YYYY-MM-DD）以及 product_group_cl。

在 DSH 本地执行总分析 Skill 随附的 branch_run.py，以本包规则计算候选结果。把规则、库存、回执和输出均传绝对路径。

```text
python <总分析Skill>/scripts/branch_run.py <本Skill>/scripts/rule.py <库存.json> <分支证据.json> <分支结果.json>
```

向总控返回结果文件和缺口。总控按优先级归责，统一处理跨行数量。


原始分页 JSON 以 entries 保存查询别名行。本地运行 `python <总分析Skill>/scripts/branch_receipt.py <库存.json> <批次清单.json> <分支证据.json>` 后再运行 branch_run.py。批次清单包含 snapshot、input_hash、branch、batches。每批 pages 为相对清单的分页文件列表，total 为同条件独立计数。每批带 base、codes、keys（产品编码、质检批次数组对）、unit、previous_snapshot、current_snapshot 和 previous/current 两组 pages、total。页中缺少质检批次时提供 quality_by_id.previous/current，以本期或上期来源 ID 映射。可附 explained[产品][质检批次]，含 qty、by_warehouse、locator。


options.json 的 coverage_by_base[基地] 应来自可追溯的两期快照覆盖核验回执，previous/current 各含 snapshot（YYYY-MM-DD）、base、unit、total_rows（该日该基地全部库存对账条数，正整数）、complete、all_ages、all_warehouses（三项均须核实为 true）以及 locator（加载或对账凭证）。缺少任一期证明时，不展示上期为零或分配仓库数量。previous/current 和 explained_by_warehouse 均按仓库编码关联。
最终归入 R07 时，由对应仓库承担可对账且未解释的全部异常增量。按基地、产品、质检批次和仓库去重扣减，单行承担量不超过本行库存。
