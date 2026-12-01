from datetime import date
from decimal import Decimal

BRANCH, RULE = "base", "R06"


def key(row):
    return (row["base"], row["material_code"], date.fromisoformat(row["production_date"][:10]).strftime("%Y%m"))


def evaluate(inventory, row, group):
    snapshot = date.fromisoformat(inventory["snapshot"])
    versions = [r for r in group["records"] if date.fromisoformat(r["as_of"]) <= snapshot]
    if not versions:
        raise ValueError("缺少快照前的有效累计版本")
    latest = max(r["as_of"] for r in versions)
    current = [r for r in versions if r["as_of"] == latest]
    if len(current) != 1:
        raise ValueError(f"{latest} 有多个累计版本")
    r = current[0]
    pp, pa, sp, sa = [Decimal(str(r[k])) for k in ("production_plan","production_actual","sales_plan","sales_actual")]
    if not all(x.is_finite() for x in (pp,pa,sp,sa)) or pp <= 0 or sp <= 0:
        raise ValueError(f"记录 {r['id']} 计划分母或实际量无效，生产 {pa}/{pp}，销售 {sa}/{sp}")
    hit = pa * sp - sa * pp > Decimal("0.2") * pp * sp
    return dict(status="hit" if hit else "miss", responsibility_units=[row["base"]] if hit else [],
                evidence=f"产销存记录 {r['id']}，累计日 {latest}，生产 {pa}/{pp}，销售 {sa}/{sp}，达成率相差 {(pa/pp-sa/sp)*100:.2f} 个百分点")
