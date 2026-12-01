"""Summarize stage wall time and cumulative native-query timings for a local run."""
import argparse
from collections import defaultdict
import json
from pathlib import Path


def summarize(run):
    execution = json.loads((run / "execution.json").read_bytes())
    events = defaultdict(list)
    for log in (run / "metrics").glob("queries-*.jsonl"):
        for line in log.read_text(encoding="utf8").splitlines():
            event = json.loads(line)
            events[event["stage"]].append(event)
    stage_times = execution["stages"]
    walls = {"inventory": stage_times["inventory_s"]}
    walls.update({name: branch["elapsed_s"] for name, branch in execution["branches"].items()})
    labels = {"inventory": "库存筛选", "product": "产品 R03", "sales": "销售 R04/R05",
              "base": "基地 R06", "warehouse": "仓库 R07"}
    lines = ["# 大日期分析报告耗时", "",
             f"授权后端到端用时 **{execution['elapsed_s']:.2f} 秒**。客户端授权与初始化等待 "
             f"**{stage_times['auth_s']:.2f} 秒**，BKN 会话与并发连接准备 **{stage_times['setup_s']:.2f} 秒**。",
             "", "| 阶段 | 实际历时（秒） | 原生查询次数 | 查询累计（秒） | 等待查询名额累计（秒） | 查询错误次数 |",
             "|---|---:|---:|---:|---:|---:|"]
    for stage, label in labels.items():
        rows = events[stage]
        lines.append(f"| {label} | {walls[stage]:.2f} | {len(rows)} | "
                     f"{sum(r['query_s'] for r in rows):.2f} | {sum(r['queue_s'] for r in rows):.2f} | "
                     f"{sum(r['state']=='error' for r in rows)} |")
    for key, label in (("evidence_s","四分支并行总历时"),("merge_s","合并与对账"),("render_s","HTML 渲染")):
        lines.append(f"| {label} | {stage_times[key]:.2f} | — | — | — | — |")
    lines.extend(["", "查询时长按客户端发起原生请求到收到响应记录。各分支并行，分支历时和查询累计均可能重叠。"])
    return "\n".join(lines) + "\n"


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("run", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    args.output.write_text(summarize(args.run), encoding="utf8")
