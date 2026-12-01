"""Build evidence receipts from DSH-exported pages and verified query metadata."""
import argparse
from collections import defaultdict
from datetime import date
from decimal import Decimal
from hashlib import sha256
import json
from pathlib import Path
from tempfile import NamedTemporaryFile


def read(path):
    return json.loads(path.read_bytes(), parse_float=Decimal)


def records(batch, folder):
    seen = set()
    result = []
    for rel in batch["pages"]:
        raw = (folder / rel).read_bytes()
        if "page_hashes" in batch and sha256(raw).hexdigest() != batch["page_hashes"][rel]:
            raise ValueError("分页校验和不一致")
        page = json.loads(raw, parse_float=Decimal)
        for row in page["entries"]:
            rid = "" if row["id"] is None else str(row["id"])
            if not rid or rid in seen:
                raise ValueError(f"页间主键缺失或重复 {rid}")
            seen.add(rid)
            result.append(row)
    if len(result) != batch["total"]:
        raise ValueError("明细未与独立查询总数对齐")
    return result


def product(batch, rows, snapshot):
    by_code = defaultdict(list)
    for row in rows:
        day = date.fromisoformat(row["storage_date"][:10])
        if day <= date.fromisoformat(snapshot):
            by_code[row["material_code"]].append((day,row["id"]))
    for code in batch["codes"]:
        items = by_code[code]
        first = min((day for day, _ in items), default=None)
        yield dict(key=[code], complete=first is not None,
                   first_valid_date=first.isoformat() if first else None,
                   locator=f"{batch['pages']} 首日入库 ID {[rid for day,rid in items if day == first]}")


def base(batch, rows, snapshot):
    versions = defaultdict(list)
    for row in rows:
        r = dict(row)
        # Some published objects only expose a business month. Use effective dates
        # only from a source explicitly reconciled by primary key.
        as_of = r.get("as_of") or batch.get("as_of_by_id", {}).get(str(r["id"]))
        r["as_of"] = as_of
        versions[r["material_code"]].append(r)
    for code in batch["codes"]:
        items = versions[code]
        yield dict(key=[batch["base"], code, batch["month"]], records=items,
                   complete=bool(items and all(r["as_of"] for r in items)), locator=str(batch["pages"]))


def warehouse(batch, rows, snapshot):
    if batch["current_snapshot"] != snapshot:
        raise ValueError("本期库存快照不符")
    dates = {}
    totals = defaultdict(lambda: defaultdict(Decimal))
    unresolved = set()
    for day, raw in rows:
        for r in raw:
            if str(r["snapshot"]).replace("-", "") != batch[day + "_snapshot"].replace("-", ""):
                raise ValueError("分页快照日期不属于该期")
            code, wh = r["material_code"], r.get("warehouse_code")
            qty = Decimal(str(r["live_qty"]))
            if not qty.is_finite() or qty < 0 or not wh:
                unresolved.add(code)
                continue
            if qty == 0:
                continue
            q = r.get("quality_batch") or batch.get("quality_by_id", {}).get(day, {}).get(str(r["id"]))
            if not q:
                unresolved.add(code)
                continue
            totals[day,code,q][wh] += qty
            if day == "previous":
                prod = r.get("production_date")
                if prod:
                    d = date.fromisoformat(prod[:10])
                    dates[code] = min(dates.get(code, d), d)
                else:
                    unresolved.add(code)
    for code, q in batch["keys"]:
        item = dict(key=[batch["base"], code, q], previous_snapshot=batch["previous_snapshot"],
                    previous=totals["previous",code,q], current=totals["current",code,q],
                    unit=batch["unit"], previous_earliest_date=str(dates[code]) if code in dates else None,
                    coverage=batch.get("coverage",{}), complete=code not in unresolved,
                    locator=str([batch[d]["pages"] for d in ("previous","current")]))
        adjustments = batch.get("explained", {}).get(code, {}).get(q)
        if adjustments and adjustments.get("locator"):
            item.update(explained_qty=adjustments["qty"], explained_by_warehouse=adjustments["by_warehouse"])
            item["locator"] += " " + str(adjustments["locator"])
        yield item


def main(argv=None):
    p = argparse.ArgumentParser()
    for name in ("inventory","manifest","output"):
        p.add_argument(name, type=Path)
    args = p.parse_args(argv)
    raw = args.inventory.read_bytes()
    snapshot = json.loads(raw)["snapshot"]
    m = read(args.manifest)
    signature = dict(snapshot=snapshot, input_hash=sha256(raw).hexdigest(), branch=m["branch"])
    if any(m.get(k) != v for k,v in signature.items()):
        raise ValueError("批次清单不属于本次任务")
    groups = []
    for batch in m["batches"]:
        folder = args.manifest.parent
        if m["branch"] == "warehouse":
            rows = [(d, records(batch[d],folder)) for d in ("previous","current")]
            for _, part in rows:
                if any(r["base"] != batch["base"] or r["material_code"] not in batch["codes"] for r in part):
                    raise ValueError("仓库批次返回范围异常")
            group_rows = warehouse(batch,rows,snapshot)
        elif m["branch"] in ("base","product"):
            rows = records(batch,folder)
            for r in rows:
                if r["material_code"] not in batch["codes"]:
                    raise ValueError("批次返回其他产品")
                if m["branch"] == "base":
                    month = str(r["month"])
                    normalized = date.fromisoformat(month[:10]).strftime("%Y%m") if "-" in month else month
                    if r["base"] != batch["base"] or normalized != batch["month"]:
                        raise ValueError("产销存批次范围异常")
            group_rows = (base if m["branch"] == "base" else product)(batch,rows,snapshot)
        else:
            raise ValueError("未知分支")
        groups.extend(group_rows)
    with NamedTemporaryFile("w", encoding="utf-8", dir=args.output.parent, delete=False) as output:
        json.dump(dict(**signature,groups=groups), output, default=str, ensure_ascii=False)
    Path(output.name).replace(args.output)


if __name__ == "__main__":
    main()
