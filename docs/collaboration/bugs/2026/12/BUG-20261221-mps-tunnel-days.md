<!-- collaboration-record
{"kind": "bug", "id": "BUG-20261221-mps-tunnel-days", "date": "2026-12-21", "title": "隧道系列均分导致小需求占用过多天数", "module": "MPS", "status": "已验证待发布", "category": "数据计算", "cause": "原始遗漏", "severity": "待评估"}
-->

# 隧道系列均分导致小需求占用过多天数

旧逻辑均分可用天数，逐行显示整数时合计又可能偏小。按需求分半天单位，产能不足时将不足半天的需求列入缺口。mps-capacity-v8 覆盖富余、缺口与尾数。
