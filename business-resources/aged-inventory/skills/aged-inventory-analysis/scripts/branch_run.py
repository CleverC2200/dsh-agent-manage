"""Join independently verified BKN evidence groups to one immutable inventory input."""
import argparse
import hashlib
import json
from pathlib import Path
from tempfile import NamedTemporaryFile
import importlib.util


def main(argv=None):
    parser = argparse.ArgumentParser()
    for name in ("rule", "inventory", "receipt", "output"):
        parser.add_argument(name, type=Path)
    args = parser.parse_args(argv)
    spec = importlib.util.spec_from_file_location("branch_rule", args.rule)
    rule = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(rule)
    raw = args.inventory.read_bytes()
    inventory = json.loads(raw)
    receipt = json.loads(args.receipt.read_bytes())
    signature = dict(snapshot=inventory["snapshot"], input_hash=hashlib.sha256(raw).hexdigest(), branch=rule.BRANCH)
    if any(receipt.get(k) != v for k, v in signature.items()):
        raise ValueError("证据回执与本次输入不一致")
    groups = {}
    for group in receipt["groups"]:
        key = tuple(group["key"])
        if key in groups:
            raise ValueError(f"重复证据组 {key}")
        groups[key] = group
    rows = []
    seen = set()
    for row in inventory["rows"]:
        sid = row["source_id"]
        if not isinstance(sid, str) or not sid or sid in seen:
            raise ValueError("来源库存 ID 缺失或重复")
        seen.add(sid)
        try:
            key = rule.key(row)
            group = groups.get(key)
            if not group or group.get("complete") is not True or not group.get("locator"):
                raise ValueError(f"证据或覆盖缺失 {key}")
            result = rule.evaluate(inventory, row, group)
            result["evidence"] = f'{group["locator"]}。{result["evidence"]}'
        except (ValueError, KeyError, ArithmeticError, TypeError) as exc:
            result = dict(status="gap", evidence=f"待核实：{exc}")
        rows.append({"source_id": sid, "rule_id": rule.RULE, "responsibility_units": [], **result})
    with NamedTemporaryFile("w", dir=args.output.parent, encoding="utf-8", delete=False) as f:
        json.dump(dict(**signature, rows=rows), f, ensure_ascii=False)
    Path(f.name).replace(args.output)


if __name__ == "__main__":
    main()
