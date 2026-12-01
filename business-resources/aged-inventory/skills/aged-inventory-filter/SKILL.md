---
name: aged-inventory-filter
description: 大日期库存筛选。按指定库存快照查询达到货龄门槛且仍有现存量的库存，交付可对账的逐条明细和汇总，供后续责任分析使用。
---

在本地 GEA 中，普通生成请求由总分析 Skill 调用 gea_aged_prepare_report，四分支返回后调用 gea_aged_finish_report。直接交付本轮返回的 HTML。

# 大日期库存筛选

按用户指定日期查询 BKN 知识网络 aged_product_handsmade 的库存快照。默认货龄 ≥55 天、现存量 >0、全部仓库和质量状态。保留来源库存 ID，一条库存记录一行。输出筛选结果后结束本节点。

通过 DSH 调用 BKN 原生只读查询。用相同条件独立查询总行数、去重产品数、现存量合计，再提取明细。优先使用接口返回的分页游标；使用 Cypher 分页时按唯一来源 ID 稳定排序和续取。批次、产品编码保留原值。使用工具提供的结构化结果或明确返回的文件路径，在 DSH 本地保存和核验；不向 BKN 提交 Python、Shell 或填充字段。

使用当前 DSH Agent 已注册的 `bkn-aged-inventory` MCP 会话直接调用工具 `run_cypher`，禁止调用 `run_code` 或 `run_shell`，包括只在脚本中包装一次查询。库存对象为「库存记录」，日期字段 real_date 使用 YYYYMMDD，过滤 goods_age >= 55、live_qty > 0。汇总用 count(*)、count(DISTINCT k.product_no)、sum(k.live_qty)。明细直接查询同一库存行的实际字段，按 k.id 排序，显式指定 LIMIT，必要时以最后一个 ID 续页。日期、产品名称、生产日期均按来源行取值。

明细查询使用 [本地校验程序](scripts/verify.py) 的列名，依次为 snapshot、source_id、material_code、material_name、base、warehouse_name、batch_no、production_date、inventory_age、live_qty、quality_status。总分析还需要来源已核实的 quality_batch 和 warehouse_no，用不同列保留原值。对工具返回的每个 TOON 结果文件执行一次合并校验即可：在 DSH 本地运行 `python verify.py YYYYMMDD 行数 产品数 数量合计 输出.json 结果文件 [其他结果文件 ...]`。小页内联时将原始表格原样保存后使用同一入口。

明细至少保留快照日期、来源库存 ID、产品编码和名称、基地、仓库、批次、生产日期、货龄、现存量及可取得的质量状态。数量用十进制保留原始精度，来源未定义单位时标为未核实。

校验每条记录的日期、货龄和数量，来源 ID 唯一，行数、去重产品数和数量合计与独立汇总一致。缺页或校验失败时记录缺口，恢复对应页后再交付。无命中时区分快照存在且筛选为空、快照缺失两种情况。交付本地明细路径、汇总、验收结果和实际耗时。
