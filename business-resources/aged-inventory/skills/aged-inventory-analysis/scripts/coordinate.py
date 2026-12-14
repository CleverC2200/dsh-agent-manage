"""Prepare a hash-bound branch manifest and reconcile evidence in business order."""
import argparse
import hashlib
import json
import re
from collections import defaultdict
from datetime import date
from decimal import Decimal, getcontext
from pathlib import Path
from tempfile import NamedTemporaryFile

getcontext().prec = 100
BRANCHES = {"product": ["R03"], "sales": ["R04", "R05"], "base": ["R06"], "warehouse": ["R07"]}
DIRECTION = dict(zip(("R03", "R04", "R05", "R06", "R07"),
                     ("产品问题", "销售问题", "销售问题", "基地生产问题", "仓库问题")))
REASON = {"R03":"批次生产月份落入新品窗口", "R04":"同仓同品同质检批次匹配非质量退货",
          "R05":"匹配到省区正剩余计划", "R06":"生产达成率高于销售达成率超过 20 个百分点",
          "R07":"两期可比库存存在仓库异常线索"}


def number(value):
    if not isinstance(value, str) or not re.fullmatch(r"\d+(?:\.\d{1,20})?", value):
        raise ValueError(f"无效数量 {value!r}")
    return Decimal(value)


def save(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    def encode(value):
        if isinstance(value, Decimal) and value.is_finite():
            return format(value, "f")
        raise TypeError(f"值不能以 JSON 保存：{type(value).__name__}")
    with NamedTemporaryFile(dir=path.parent, delete=False, mode="w", encoding="utf8") as f:
        pending = Path(f.name)
        try:
            json.dump(data, f, ensure_ascii=False, allow_nan=False, default=encode)
        except Exception:
            f.close()
            pending.unlink(missing_ok=True)
            raise
    pending.replace(path)


def inventory(path):
    raw = path.read_bytes()
    data = json.loads(raw)
    day = date.fromisoformat(data["snapshot"])
    data["snapshot"] = day.isoformat()
    rows = data["rows"]
    ids = set()
    for row in rows:
        sid = row["source_id"]
        if not isinstance(sid, str) or not sid.strip() or sid in ids:
            raise ValueError(f"库存 ID 缺失或重复 {sid!r}")
        if row["inventory_age"] < data["min_age"] or number(row["live_qty"]) <= 0:
            raise ValueError(f"库存超出筛选范围 {sid}")
        ids.add(sid)
    if len(ids) != data["expected_rows"]:
        raise ValueError("库存汇总与明细不一致")
    return data, hashlib.sha256(raw).hexdigest(), ids


def load_branch(path, branch, snapshot, digest, ids):
    doc = json.loads(path.read_bytes())
    if (doc["branch"], date.fromisoformat(doc["snapshot"]).isoformat(), doc["input_hash"]) != (branch, snapshot, digest):
        raise ValueError(f"{branch} 回执与本轮不符")
    found = {}
    for item in doc["rows"]:
        key = item["source_id"], item["rule_id"]
        if key in found or key[0] not in ids or key[1] not in BRANCHES[branch]:
            raise ValueError(f"{branch} 错误或重复键 {key}")
        if item["status"] not in ("hit", "miss", "gap") or not isinstance(item["evidence"], str) or not item["evidence"].strip():
            raise ValueError(f"{key} 状态或证据缺失")
        units = item.get("responsibility_units", [])
        if not isinstance(units, list) or any(not isinstance(u,str) or not u.strip() for u in units):
            raise ValueError(f"{key} 责任方无效")
        found[key] = item
    if len(found) != len(ids) * len(BRANCHES[branch]):
        raise ValueError(f"{branch} 回执覆盖不全")
    return found


def allocate(data, pools):
    for (rule, _), members in pools.items():
        pool = members[0][1]
        sales = rule in ("R04","R05")
        quantity_key = "balances" if sales else "qty"
        if any(p[quantity_key] != pool[quantity_key] or p["unit"] != pool["unit"] for _, p, _ in members):
            raise ValueError("同一数量池的单位或余额不一致")
        order = [r.get("allocation_order") for r, _, _ in members]
        if rule != "unexplained" and (pool["unit"] in ("", "未核实", None) or pool["unit"] != data.get("unit")):
            continue
        if rule != "unexplained" and len(order) > 1 and (any(type(x) is not int for x in order) or len(set(order)) != len(order)):
            for r, _, _ in members:
                r["evidence"] += "；共享数量池分配顺序待核实"
            continue
        balances = {k: number(v) for k,v in pool["balances"].items()} if sales else {}
        remaining = sum(balances.values()) if sales else number(pool["qty"])
        warehouses = {}
        for _, p, _ in members:
            if not sales:
                key, qty = p["warehouse_key"], number(p["warehouse_qty"])
                if warehouses.setdefault(key, qty) != qty:
                    raise ValueError("同仓候选余额不一致")
        for row, p, item in sorted(members, key=lambda m: (-m[0]["inventory_age"],m[0]["source_id"]) if rule=="unexplained" else m[0].get("allocation_order", 0)):
            limit = min(number(row["live_qty"]), remaining)
            if sales:
                scale = data.get("allocation_scale")
                if type(scale) is not int or not 0 <= scale <= 20 or "attributable_qty" not in item:
                    continue
                if data.get("allocation_rounding") != "largest_remainder":
                    continue
                step = Decimal(1).scaleb(-scale)
                limit = min(limit, number(item["attributable_qty"]))
                if any(q % step for q in [limit, *balances.values()]) or not limit:
                    continue
                shares = {k: limit * v / remaining for k,v in balances.items()}
                parts = {k: (v // step) * step for k,v in shares.items()}
                for k in sorted(parts, key=lambda k: (parts[k]-shares[k], k))[:int((limit-sum(parts.values()))/step)]:
                    parts[k] += step
                for k,v in parts.items():
                    balances[k] -= v
                row["sales_allocations"] = [dict(province=k, qty=format(v,"f")) for k,v in parts.items() if v]
                row["responsibility_units"] = [a["province"] for a in row["sales_allocations"]]
                row["sales_responsibility_qty"] = format(limit,"f")
            else:
                key = p["warehouse_key"]
                limit = min(limit, warehouses[key])
                warehouses[key] -= limit
                row["warehouse_quantities"]["responsibility_qty"] = format(limit,"f")
            remaining -= limit


def merge(data, evidence):
    pools = defaultdict(list)
    data.pop("direction_basis", None)
    data["coverage_note"] = "本次按来源库存 ID 合并四个取证分支。各条缺证原因见明细。"
    for row in data["rows"]:
        sid = row["source_id"]
        # Inventory exports can carry fields from a previous analysis.
        for key in ("rule_id","direction","reason","evidence","issue_id","responsibility_units","sales_allocations",
                    "sales_responsibility_qty","sales_trial","warehouse_quantities","analysis_state"):
            row.pop(key, None)
        items = [evidence[sid,rule] for rule in DIRECTION]
        row["rule_evidence"] = {
            i["rule_id"]: {k:i[k] for k in ("status", "evidence", "facts", "warehouse_quantities") if k in i}
            for i in items
        }
        trial = items[2].get("sales_trial")
        if trial:
            row["rule_evidence"]["R05"].update(
                total=format(sum(number(p["balance"]) for p in trial["parts"]), "f"),
                balances={p["province"]:p["balance"] for p in trial["parts"]})
        for field in ("product_name", "product_category"):
            if items[0].get(field):
                row[field] = items[0][field]
        row.pop("product_visible_month_difference",None)
        if type(items[0].get("visible_month_difference")) is int:
            row["product_visible_month_difference"]=items[0]["visible_month_difference"]
        row["evidence"] = "；".join(f"{x['rule_id']} {x['evidence']}" for x in items)
        gap = False
        for item in items:
            rule = item["rule_id"]
            if item["status"] == "gap":
                gap = True
            if item["status"] != "hit":
                continue
            row.update(analysis_state="candidate", rule_id=rule, direction=DIRECTION[rule],
                       reason=item.get("reason") or REASON[rule],
                       responsibility_units=item.get("responsibility_units", []))
            if rule == "R07":
                row["warehouse_quantities"] = {k:v for k,v in item.get("warehouse_quantities", {}).items()
                                               if k in ("previous_qty","current_qty")}
            if rule == "R05" and item.get("sales_trial"):
                trial = item["sales_trial"]
                qty = number(row["live_qty"])
                parts = sorted(trial["parts"], key=lambda p:(-number(p["balance"]),p["province"]))
                total = sum(number(p["balance"]) for p in parts)
                if not total or len({p["province"] for p in parts}) != len(parts):
                    raise ValueError("省区正余额无效")
                whole = int(qty)
                if whole < len(parts):
                    counts = [int(i < whole) for i in range(len(parts))]
                else:
                    counts = [int(whole*number(p["balance"])//total) for p in parts]
                    ranks = sorted(range(len(parts)),key=lambda i:(
                        -(whole*number(parts[i]["balance"]) % total),i))
                    for i in ranks[:whole-sum(counts)]:
                        counts[i] += 1
                counts[0] += qty-whole
                row["sales_allocations"] = [dict(province=p["province"],qty=format(Decimal(n),"f"))
                                            for p,n in zip(parts,counts) if n]
                row["sales_responsibility_qty"] = format(qty,"f")
                row["responsibility_units"] = [a["province"] for a in row["sales_allocations"]]
            if rule=="R07" and item.get("unexplained_pool"):
                pool=item["unexplained_pool"]
                pools["unexplained",pool["key"]].append((row,pool,item))
            if gap:
                row["reason"] = "前序证据不足，暂定：" + row["reason"]
                break
            pool = item.get({"R04":"sales_pool","R05":"sales_pool","R07":"warehouse_pool"}.get(rule))
            if pool and "sales_responsibility_qty" not in row and not item.get("unexplained_pool"):
                pools["R05" if rule == "R04" else rule,pool["key"]].append((row,pool,item))
            break
        else:
            row["analysis_state"] = "insufficient" if gap else "unmatched"
    allocate(data, pools)
    return data


def main(argv=None):
    parser = argparse.ArgumentParser()
    parser.add_argument("action", choices=["plan","merge"])
    parser.add_argument("input", type=Path)
    parser.add_argument("run", type=Path)
    parser.add_argument("--receipts", type=Path,
                        help="合并已有的四份独立回执；逐份校验快照、输入摘要和规则覆盖")
    parser.add_argument("--refresh", nargs="+", choices=list(BRANCHES), default=[],
                        help="重新派发指定分支，其余有效回执可复用")
    args = parser.parse_args(argv)
    data, digest, ids = inventory(args.input)
    folder = args.run.resolve() / "four-agent-v1" / digest
    results, jobs = {}, []
    for branch in BRANCHES:
        path = (args.receipts or folder) / (branch + ".json")
        problem = None
        if path.exists() and branch not in args.refresh:
            try:
                results.update(load_branch(path,branch,data["snapshot"],digest,ids))
                continue
            except (KeyError, ValueError, TypeError) as exc:
                if args.action == "merge":
                    raise
                problem = str(exc)
        jobs.append(dict(branch=branch,skill=f"aged-inventory-{branch}",
                         snapshot=data["snapshot"],input=str(args.input.resolve()),
                         input_hash=digest,output=str(path),receipt_error=problem))
    if args.action == "merge":
        if jobs:
            raise ValueError(f"缺少分支回执: {[j['branch'] for j in jobs]}")
        target = folder / "analysis.json"
        data["analysis_version"] = "four-agent-v1"
        data["input_hash"] = digest
        data["branch_coverage"] = {
            rule: {status: sum(1 for sid in ids if results[sid,rule]["status"] == status)
                   for status in ("hit","miss","gap")}
            for rule in DIRECTION
        }
        save(target,merge(data,results))
        print(target)
    else:
        folder.mkdir(parents=True,exist_ok=True)
        print(json.dumps(dict(snapshot=data["snapshot"],input_hash=digest,jobs=jobs),ensure_ascii=False))


if __name__ == "__main__":
    main()
