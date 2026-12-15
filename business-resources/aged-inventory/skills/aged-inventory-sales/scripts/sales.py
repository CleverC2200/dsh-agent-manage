"""Prepare sales queries and turn reconciled evidence into branch candidates."""
import argparse
import hashlib
import json
import tempfile
from collections import defaultdict
from datetime import date
from decimal import Decimal
from fractions import Fraction
from math import ceil
from pathlib import Path


def read(path):
    return json.loads(Path(path).read_text(encoding="utf-8-sig"))


def save(path, data):
    dest = Path(path)
    with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=dest.parent,
                                     delete=False) as output:
        pending = Path(output.name)
        try:
            json.dump(data, output, ensure_ascii=False, indent=2)
        except Exception:
            output.close()
            pending.unlink(missing_ok=True)
            raise
    try:
        pending.replace(dest)
    finally:
        pending.unlink(missing_ok=True)


def plan_key(row):
    try:
        month = date.fromisoformat(str(row["production_date"])[:10]).strftime("%Y%m")
    except (KeyError, TypeError, ValueError):
        return None
    return (row.get("base"), month, row["material_code"])


def trial_allocation(qty, positives):
    balances = {r["province"]: Decimal(r["remaining"]) for r in positives}
    total = sum(balances.values())
    parts = []
    for province, balance in sorted(balances.items()):
        share = Fraction(qty) * Fraction(balance) / Fraction(total)
        parts.append(dict(province=province, balance=str(balance),
                          quota=format(Decimal(share.numerator)/Decimal(share.denominator), ".6f"),
                          rounded=ceil(share)))
    allocated = sum(p["rounded"] for p in parts)
    return dict(stock=str(qty), balance_total=str(total), parts=parts,
                rounded_total=allocated, excess=str(allocated-Decimal(qty)))


def run(args):
    stock = read(args.input)
    digest = hashlib.sha256(Path(args.input).read_bytes()).hexdigest()
    groups = defaultdict(set)
    for row in stock["rows"]:
        key = plan_key(row)
        if key and all(key):
            groups["|".join(key[:2])].add(key[2])
    plan = dict(snapshot=stock["snapshot"], input_hash=digest,
                groups={k: sorted(v) for k, v in sorted(groups.items())})
    if args.mode == "plan":
        save(args.output, plan)
        return
    documents = [read(p) if p != "-" else {} for p in (args.r04, args.r05)]
    for doc in documents:
        if doc and (doc.get("input_hash") != digest or doc.get("snapshot") != stock["snapshot"]):
            raise ValueError("Evidence belongs to a different inventory input")
    inbound, plans = documents
    completed = set(inbound.get("complete_batches", []))
    events = defaultdict(list)
    unresolved = defaultdict(list)
    seen = {}
    for r in inbound.get("records", []):
        # A document line ID must identify a single return record.
        if not r["id"] or (r["id"] in seen and seen[r["id"]] != r):
            raise ValueError("Missing or conflicting inbound record ID")
        if r["id"] not in seen:
            try:
                event_date = date.fromisoformat(str(r.get("date"))[:10])
            except ValueError:
                event_date = None
            if event_date is None or event_date <= date.fromisoformat(stock["snapshot"]):
                entry = {**r, "date_verified": event_date is not None}
                if r["warehouse_code"] and r["material_code"]:
                    events[r["warehouse_code"], r["material_code"], r["batch_no"]].append(entry)
                else:
                    unresolved[r["batch_no"]].append(entry)
        seen[r["id"]] = r
    balances = {}
    source_totals = {}
    for receipt in plans.get("receipts", []):
        keys = receipt["keys"]
        for code in keys["codes"]:
            key = (keys["base"], keys["month"], code)
            if key in balances:
                raise ValueError("Overlapping plan receipts")
            source_totals[key] = receipt["source_count"]
            balances[key] = [r for r in receipt["rows"] if r["code"] == code]
    out = []
    for row in stock["rows"]:
        batch = row.get("quality_batch")
        wh = row.get("warehouse_no") or row.get("warehouse_code")
        matched = events[wh, row["material_code"], batch]
        ambiguous = [r["id"] for r in unresolved[batch]
                     if r.get("warehouse_code") in (None, "", wh)
                     and r.get("material_code") in (None, "", row["material_code"])]
        returns = [r for r in matched if r["date_verified"] and r["kind"] == "return" and r.get("quality") == "Y"]
        status = "gap"
        earliest = inbound.get("coverage_from")
        produced = row.get("production_date")
        history_ok = inbound.get("history_complete") is True or bool(
            earliest and produced and str(produced)[:10] > earliest[:10])
        if wh and batch and batch in completed:
            if returns:
                status = "hit"
            elif history_ok and not ambiguous and all(r["kind"] == "other" or r.get("quality") == "N" for r in matched):
                status = "miss"
        def add(rule, state, evidence, units):
            out.append(dict(source_id=row["source_id"], rule_id=rule, status=state,
                            evidence=evidence, responsibility_units=sorted(set(units))))
        window = (f"{earliest[:10]} 至 {stock['snapshot']}" if earliest
                  else f"截至 {stock['snapshot']}，起始日待核实")
        note = [f"仓库 {wh or '缺失'}、物料 {row['material_code']}、质检批次 {batch or '缺失'}",
                f"入库窗口 {window}"]
        if batch not in completed:
            note.append("该质检批次缺完整查询回执")
        elif matched:
            ids = "、".join(str(r["id"]) for r in matched[:3])
            tail = " 等" if len(matched) > 3 else ""
            note.append(f"匹配 {len(matched)} 条入库明细（ID {ids}{tail}）")
            if any(r["kind"] != "other" and r.get("quality") not in ("Y", "N") for r in matched):
                note.append("匹配单据的质量状态待核实")
            if any(r["kind"] == "unknown" for r in matched):
                note.append("匹配单据的 ASN 类型含义待核实")
        else:
            note.append("窗口内三键匹配 0 条")
        if ambiguous:
            note.append(f"{len(ambiguous)} 条单据的匹配键缺失")
        if not history_ok:
            note.append("批次早期入库覆盖待核实")
        if any(not r["date_verified"] for r in matched):
            note.append("单据日期待核实")
        note.append("见 r04.json")
        add("R04", status, "；".join(note), [r["province"] for r in returns if r.get("province")])
        if batch in completed:
            out[-1]["facts"] = dict(count=len(matched), documents=[str(r["id"]) for r in matched[:3]],
                                    unknown=any(r["kind"] == "unknown" for r in matched), window=window)
        key = plan_key(row)
        lines = balances.get(key)
        positives = [r for r in lines or [] if r["status"] == "positive"]
        state = "gap"
        if positives:
            state = "hit"
        elif lines is not None and all(r["status"] == "nonpositive" for r in lines):
            state = "miss"
        base, month, code = key or (row.get("base"), None, row["material_code"])
        note = [f"基地 {base or '缺失'}、生产月 {month or '缺失'}、物料 {code}"]
        if lines is None:
            note.append("缺少已对账的客户计划回执")
        else:
            material_count = sum(int(r["count_id"]) for r in lines)
            note.append(f"该物料计划 {material_count} 行，所在取证批独立计数 {source_totals[key]} 行已对平")
            if positives:
                ranked = sorted(positives, key=lambda r: (-Decimal(r["remaining"]), r["province"]))
                amounts = "、".join(f"{r['province']} {r['remaining']}" for r in ranked[:3])
                note.append(f"{len(ranked)} 个省区有正余额（{amounts}{' 等' if len(ranked)>3 else ''}）")
            else:
                note.append("未发现已核实的正余额")
            if any(r["status"] == "insufficient" for r in lines):
                note.append("部分省区或计划字段缺证")
        note.append("见 r05.json")
        add("R05", state, "；".join(note), [r["province"] for r in positives])
        if lines is not None:
            out[-1]["facts"] = dict(count=material_count)
        if positives and all(r["status"] != "insufficient" for r in lines):
            out[-1]["sales_trial"] = trial_allocation(str(row["live_qty"]), positives)
        authorization = row.get("sales_allocation_basis") or {}
        if (positives and lines and all(r["status"] != "insufficient" for r in lines)
                and authorization.get("evidence") and authorization.get("unit") == stock.get("unit")
                and authorization.get("unit") and authorization.get("attributable_qty") is not None):
            out[-1].update(attributable_qty=authorization["attributable_qty"],
                sales_pool=dict(key=json.dumps(key, ensure_ascii=False),
                    balances={r["province"]:r["remaining"] for r in positives}, unit=authorization["unit"]))
            out[-1]["evidence"] += "；分摊依据 " + str(authorization["evidence"])
    save(args.output, dict(snapshot=stock["snapshot"], input_hash=digest, branch="sales", rows=out))


if __name__ == "__main__":
    cli = argparse.ArgumentParser()
    modes = cli.add_subparsers(dest="mode", required=True)
    for mode in ("plan", "build"):
        parser = modes.add_parser(mode)
        parser.add_argument("input")
        if mode == "build":
            parser.add_argument("r04")
            parser.add_argument("r05")
        parser.add_argument("output")
    run(cli.parse_args())
