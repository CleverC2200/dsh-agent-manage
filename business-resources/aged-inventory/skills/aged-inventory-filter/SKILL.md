---
name: aged-inventory-filter
description: 大日期库存筛选。按指定库存快照查询达到货龄门槛且仍有现存量的库存，交付可对账的逐条明细和汇总，供后续责任分析使用。
---

# 大日期库存筛选

按用户指定日期查询 BKN 知识网络 aged_product_handsmade 的库存快照。默认货龄 ≥55 天、现存量 >0，质量状态不限。大日期分析仅统计西南、郑州、华南、华东、遂平五基地的 01 工厂成品仓和 02 工厂外租库。上海分仓归华东，郑州 DC 仓归郑州，重庆前置仓归西南。基地归属不改变仓库分类。排除编码以 19 开头的产品，仅保留 SAP 大类有值且不为「饺鲜说」的内销产品。汇总及各页明细使用相同条件，缺少必要字段时说明筛选未完成。保留来源库存 ID，一条库存记录一行。输出筛选结果后结束本节点。

## 通过 GEA OpenBKN 查询

当前 Agent 的工具目录提供 `query_object_instance` 时，按运行时工具定义执行。

1. 用 `bkn_start_interaction` 为本轮建立查询上下文。已有宿主会话映射时沿用映射。后续工具按各自定义传递该轮上下文，并在答复前调用 `bkn_finish_interaction`。
2. 用 `list_knowledge_networks` 核对目标网络。用 `search_schema` 查找库存记录对象，随后以 `get_object_types` 确认该对象的授权字段、类型和支持的过滤算子。只在目标网络内查询。
3. 用 `query_object_instance` 精确筛选快照日期、货龄、现存量和用户明确指定的范围。日期按该属性定义编码。按接口返回的游标取后续页，所有页使用相同的查询条件和返回字段。`search_instance` 可用于定位名称或候选实例，清单、计数和合计以精确查询结果为依据。
4. 对汇总请求，优先使用相同范围的已授权指标。仅在取得完整明细且所需字段可见时，使用可执行计算工具按来源库存 ID 核验明细、去重统计产品并汇总现存量。只返回部分数据时标明覆盖范围，缺少快照时说明缺失。若返回权限说明，保留其消息和实际返回的申请链接。

工具未授权、查询失败或字段不可见时，说明缺口并保留已验证结果。

## 原有 BKN 查询入口

工具目录仅提供原有 `bkn-aged-inventory` 只读查询时，沿用已注册的 `run_cypher`。库存对象为「库存记录」，日期字段 real_date 使用 YYYYMMDD，默认条件为 goods_age >= 55、live_qty > 0，并按上述范围筛选 base、warehouse_type、product_no、product_item 和 ck_nx。先用相同条件独立查询 count(*)、count(DISTINCT k.product_no)、sum(k.live_qty)。明细直接查询同一库存行的实际字段，按 k.id 排序，显式指定 LIMIT，需要时以最后一个 ID 续页。

明细查询使用 [本地校验程序](scripts/verify.py) 的列名，依次为 snapshot、source_id、material_code、material_name、base、warehouse_name、batch_no、production_date、inventory_age、live_qty、quality_status。总分析还需要来源已核实的 quality_batch 和 warehouse_no，用不同列保留原值。对工具返回的每个 TOON 结果文件执行一次合并校验即可：在 DSH 本地运行 `python verify.py YYYYMMDD 行数 产品数 数量合计 输出.json 结果文件 [其他结果文件 ...]`。小页内联时将原始表格原样保存后使用同一入口。

校验明细覆盖、来源 ID、筛选条件和汇总对账结果。交付明细路径、汇总、验收结果和实际耗时。

## 结果要求

明细至少保留快照日期、来源库存 ID、产品编码和名称、基地、仓库、批次、生产日期、货龄、现存量及可取得的质量状态。数量用十进制保留原始精度，来源未定义单位时标为未核实。

批次和产品编码保持原值。校验来源 ID 唯一及日期、货龄和现存量符合条件。无命中时区分已确认的空结果和无法核实的快照。所有数据查询使用 BKN 已授权的工具。
