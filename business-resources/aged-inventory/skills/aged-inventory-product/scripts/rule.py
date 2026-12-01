from datetime import date

BRANCH, RULE = "product", "R03"


def key(row):
    return (row["material_code"],)


def evaluate(inventory, row, group):
    first = date.fromisoformat(group["first_valid_date"])
    produced = date.fromisoformat(row["production_date"][:10])
    snapshot = date.fromisoformat(inventory["snapshot"])
    if max(first, produced) > snapshot:
        raise ValueError("业务日期晚于快照")
    months = (produced.year - first.year) * 12 + produced.month - first.month
    status = "gap" if months < 0 or months == 3 else "hit" if months <= 2 else "miss"
    category = row.get("product_group_cl")
    evidence = f"历史首次入库 {first}，生产日期 {produced}，相差 {months} 个自然月"
    if status == "hit" and not category:
        evidence += "，品类待核实"
    return dict(status=status, evidence=evidence, responsibility_units=[category] if status == "hit" and category else [])
