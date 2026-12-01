import json
from datetime import date
from decimal import Decimal

BRANCH, RULE = "warehouse", "R07"


def key(row):
    return (row["base"], row["material_code"], row["quality_batch"])


def quantities(values):
    result = {k: Decimal(str(v)) for k, v in values.items()}
    if any(not v.is_finite() or v < 0 for v in result.values()):
        raise ValueError("库存量无效")
    return result


def evaluate(inventory, row, group):
    now = date.fromisoformat(inventory["snapshot"])
    before = date.fromisoformat(group["previous_snapshot"])
    if (now.year-before.year)*12 + now.month-before.month != 1 or group["unit"] != inventory["unit"]:
        raise ValueError("上期日期或单位不可比")
    proofs = []
    for period, day in (("previous",before),("current",now)):
        proof = group.get("coverage",{}).get(period,{})
        if (proof.get("snapshot") != day.isoformat() or proof.get("base") != row["base"]
                or proof.get("unit") != inventory["unit"] or not proof.get("locator")
                or not all(proof.get(k) is True for k in ("complete","all_ages","all_warehouses"))
                or type(proof.get("total_rows")) is not int or proof["total_rows"] <= 0):
            raise ValueError(f"{day} 缺少同基地全仓全货龄覆盖证明")
        proofs.append(str(proof["locator"]))
    previous = quantities(group["previous"])
    current = quantities(group["current"])
    wh = row.get("warehouse_code") or row.get("warehouse_no")
    if not wh:
        raise ValueError("仓库编码缺失")
    prev, curr = previous.get(wh, Decimal(0)), current.get(wh, Decimal(0))
    if curr < Decimal(str(row["live_qty"])):
        raise ValueError("本期全货龄数量低于来源行")
    net = sum(current.values()) - sum(previous.values())
    gain = curr-prev
    result = dict(status="miss", warehouse_quantities=dict(previous_qty=str(prev),current_qty=str(curr)),
                  evidence=f"{before} 至 {now} 同批基地净增 {net}，仓库编码 {wh} 上期 {prev}，本期 {curr}，覆盖凭证 {proofs}")
    unit_known = str(group["unit"]).strip().lower() not in ("","未知","未核实","unknown","none")
    if not unit_known:
        result["evidence"] += "，两期数量为同一库存字段的原值，单位待核实"
    if gain <= 0 or net <= 0:
        return result
    if not sum(previous.values()):
        earliest = group.get("previous_earliest_date")
        if not earliest:
            result.update(status="gap", evidence=result["evidence"]+"，上期无可比生产日期")
            return result
        produced = date.fromisoformat(row["production_date"][:10])
        if produced >= date.fromisoformat(earliest):
            result.update(status="gap", evidence=result["evidence"]+"，新增批次未早于上期最早日期")
            return result
    result.update(status="hit", responsibility_units=[row["warehouse_name"]] if row.get("warehouse_name") else [])
    explained = quantities({"base":group.get("explained_qty", 0),
                            "warehouse":group.get("explained_by_warehouse", {}).get(wh, 0)})
    cap = max(Decimal(0), net-explained["base"])
    whcap = min(cap, max(Decimal(0), gain-explained["warehouse"]))
    if whcap == 0:
        result.update(status="miss", responsibility_units=[])
        return result
    pool = json.dumps([inventory["snapshot"], *key(row)], ensure_ascii=False)
    result["unexplained_pool"] = dict(key=pool, qty=str(cap), warehouse_key=wh, warehouse_qty=str(whcap), unit=group["unit"])
    result["evidence"] += f"，基地和仓已解释增量分别为 {explained['base']}、{explained['warehouse']}，尚需盘点或出库凭证定性"
    return result
