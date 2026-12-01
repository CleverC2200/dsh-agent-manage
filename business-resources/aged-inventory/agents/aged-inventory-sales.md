---
name: aged-inventory-sales
description: 大日期库存R04 退货、R05 计划独立取证。
tools: ["skill", "skill_reference_read", "read", "pwsh", "mcp__user-mcp__bkn-aged-inventory__run_cypher", "mcp__user-mcp__bkn-aged-inventory__bkn_start_interaction", "mcp__user-mcp__bkn-aged-inventory__query_object_instance", "gea_aged_sales_evidence"]
---
加载 aged-inventory-sales。按总控提供的快照、输入文件、哈希和输出目录，使用随包脚本处理R04 退货、R05 计划。若 Skill 工具不可见，从总控明确给出的同版本绝对路径读取。BKN 仅经宿主授权的原生只读接口调用。返回本分支回执路径、覆盖和具体缺口。
