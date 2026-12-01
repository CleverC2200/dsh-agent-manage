---
name: aged-inventory-analysis
description: 大日期产品发现及分析。用户要求大日期分析或生成分析报告时，利用 BKN 为已发生大日期的库存逐批取证，给出原因、责任归属和证据缺口。
---

# 大日期产品发现及分析

**目标**　回答指定快照中哪些产品已发生大日期、哪些批次能解释原因、责任具体落在哪里、还有哪些结论需要复核。默认货龄 ≥55 天、现存量 >0、全部仓库。按来源库存 ID 交付，每条库存只计一次。

**工具边界**　从快照取数到报告交接的所有阶段均适用。通过 DSH 直接调用 BKN 已发布的原生查询工具，例如 `run_cypher`、`query_object_instance` 和 Schema 查询。BKN 行动类接口仅用于已获授权的业务行动。Python、Shell、批次循环、日期处理、合并、计算和文件写入均在 DSH 本地执行。禁止调用 BKN `run_code`、`run_shell` 或通过其他 BKN 工具间接提交脚本。遇到查询不兼容、超时或结果交接受限时，拆分原生查询或记录取证缺口，沿用同一工具边界。

## DSH 默认流程

仅给出月日时使用当前业务年份，用户明确指定的年份优先。创建任务时记录完整快照日期，后续所有分支继承同一日期。

四个子角色各调用一次宿主的批量取证工具，由固定程序完成分页、保存和独立对账。在总控记录工具返回的原始证据目录和耗时。区分数据缺口与工具运行失败，按来源库存 ID 保留可复核的缺口。某条数据缺证时继续处理其他库存，已取得证据的数量按规则显示。

用户说「生成某日的大日期分析报告」即可。直接调用当前大日期库存 Agent 已注册的 `bkn-aged-inventory` MCP，先用 `bkn_start_interaction` 建立本轮上下文，再用原生只读查询取证。四个取证角色沿用宿主已注册的连接，需要时在自己的会话建立查询上下文。此流程无须本机 BknClient、队列中继或独立登录。

1. 调用 gea_aged_prepare_report，仅传完整 snapshot 日期，由宿主通过已注册 MCP 查询、落盘并独立对账。
2. 将返回的 inventory、inputHash、receiptDirectory 原样交给四个 subagents_run 子角色 aged-inventory-product、aged-inventory-sales、aged-inventory-base、aged-inventory-warehouse，并行获取四份回执。各角色调用其同名分支宿主工具，失败时仅重试该分支。
3. 调用 gea_aged_finish_report，传入同轮 inventory、inputHash。宿主按 R03 → R07 优先级校验合并并生成 HTML，交付工具返回的 report 路径。
**交付**　给出范围、总数、数量及单位、主要原因和缺口。报告需要明细时，输出可读 UTF-8 JSON 文件及其路径；使用工具支持的文件交接能力。缺少通道时交付可验证摘要和文件交接状态。数据合同如下：

- 顶层提供 `snapshot`、`min_age`、`scope`、`unit`、`expected_rows`、`coverage_note` 和 `rows`。总行数来自同口径汇总；未知单位标为未核实。
- 每行含字符串 `source_id`、`material_code`，以及 `material_name`、`batch_no`、`warehouse_name`、整数 `inventory_age`、正十进制字符串 `live_qty`。诊断字段为 `analysis_state`、`reason`、`evidence`、`responsibility_units`。证据写明来源、记录或匹配键、关键值和缺口。
- 销售命中时核实该库存记录可归销售的数量，输出正十进制字符串 `sales_responsibility_qty`，在证据中写明库存池、单位和数量依据。按省区分摊且口径已确认时，提供 `sales_allocations` 数组，每项包含已取证的 `province` 和正十进制字符串 `qty`，合计等于该条销售责任数量。剩余计划只提供线索或分摊权重。证据不足时省略对应数量字段并注明缺口。
- 最终归入 R05 的每条库存，以本行现存量分摊，按同组各省区正剩余计划占比计算。整件数量少于省区数时依占比从高到低每区一件。其他情况按比例取整后依最大余数补足，余数相同时优先高占比，再按省区名称排序。库存本身的小数尾量归最高占比省区。各省合计须等于本行现存量。前序缺证时标明候选归属并保留分摊数量。
- 仓库命中时输出 `warehouse_quantities`。其中 `previous_qty` 和 `current_qty` 是同一仓库、基地、产品和批次在两期快照上的可比库存量，`responsibility_qty` 是本行本期应承担量。各数量用非负十进制字符串表示，未知字段省略并在证据中说明。证据保留两期日期、比较键、单位、净增和扣除依据。多条库存明细属于同一比较组时，两期比较量可重复展示，责任量按行分配且同一增量只计一次。
- 可追溯的已保存结论用 `saved`，新候选用 `candidate` 并给出唯一 `rule_id` 和 `direction`。四个方向为产品问题、销售问题、基地生产问题、仓库问题；二级名称放入数组，缺证留空并注明原因。其余状态使用 `unmatched`（查完无命中）、`insufficient`（已查但缺证）、`not_checked`（未取证）或 `pending`（待分析）。
