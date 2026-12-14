"""Fetch one immutable inventory input using the DSH workstation's BKN client."""
import argparse
import importlib.util
import json
import re
from datetime import date
from decimal import Decimal
from pathlib import Path

from coordinate import save
from r05_query import NETWORK, extract, limited_query

FIELDS = dict(source_id="id", material_code="product_no", batch_no="batch", base="base",
              warehouse_no="warehouse_no", warehouse_name="warehouse_name", production_date="production_date",
              inventory_age="goods_age", live_qty="live_qty", warehouse_classify="warehouse_type",
              product_categ="product_item", ck_nx="ck_nx")


def collect(query, day, min_age, extra, page_size=500, *, bases=None, warehouses=None):
    if not set(extra) <= {"quality_batch","material_name","product_group_cl"} or any(
            not re.fullmatch(r"[a-zA-Z_]\w*", s) for s in extra.values()):
        raise ValueError("附加字段须来自已核对的库存对象属性")
    where = "MATCH (k:库存记录) WHERE k.real_date = $day AND k.goods_age >= $age AND k.live_qty > 0"
    params = dict(day=day.strftime("%Y%m%d"), age=min_age)
    # BKN exposes product_no as a string. Its Cypher subset rejects toString in WHERE.
    where += " AND NOT (k.product_no >= '19' AND k.product_no < '20') AND k.base IN $allowed_bases"
    params["allowed_bases"] = ["西南", "郑州", "华南", "华东", "遂平"]
    scope = ["所属基地 " + "/".join(params["allowed_bases"]), "剔除 19 开头中试品"]
    where += " AND k.warehouse_type IN $factory_classes"
    params["factory_classes"] = ["01", "02"]
    scope.append("仅 01 工厂成品仓、02 工厂外租库")
    where += " AND k.product_item <> '' AND k.product_item <> '饺鲜说' AND k.ck_nx = '内销'"
    scope.append("SAP 大类有值且剔除饺鲜说，出口/内销为内销")
    for field, values, label in (("base",bases,"基地"),("warehouse_no",warehouses,"仓库编码")):
        if values:
            params[field] = sorted(set(values))
            where += f" AND k.{field} IN ${field}"
            scope.append(label+" "+"/".join(params[field]))
    totals, = query(where + " RETURN count(*) AS n, sum(k.live_qty) AS qty, count(DISTINCT k.product_no) AS products", params)
    cols = ", ".join(f"k.{v} AS {k}" for k,v in (FIELDS | extra).items())
    rows, ids, products = [], set(), set()
    qty = Decimal(0)
    cursor = None
    while len(rows) < int(totals["n"]):
        clause = "" if cursor is None else " AND k.id > $cursor"
        args = params if cursor is None else dict(params, cursor=cursor)
        page = query(f"{where}{clause} RETURN {cols} ORDER BY k.id LIMIT {page_size}",args)
        if not page:
            raise ValueError("库存分页提前结束")
        cursor = page[-1]["source_id"]
        for raw in page:
            sid = str(raw["source_id"])
            amount = Decimal(str(raw["live_qty"]))
            age = int(raw["inventory_age"])
            if (raw["warehouse_classify"] not in params["factory_classes"]
                    or raw["base"] not in params["allowed_bases"]
                    or str(raw["material_code"]).startswith("19")
                    or (raw["product_categ"] or "").strip() in ("", "饺鲜说")
                    or raw["ck_nx"] != "内销"):
                raise ValueError(f"库存行与筛选条件不符 {sid}")
            if raw["source_id"] is None or not sid or sid in ids or amount <= 0 or age < min_age:
                raise ValueError(f"库存明细异常 {sid}")
            ids.add(sid)
            if raw.get("material_code") is not None:
                products.add(raw["material_code"])
            qty += amount
            row = dict(raw, source_id=sid, live_qty=format(amount,"f"), inventory_age=age)
            if raw.get("production_date"):
                row["production_date"] = date.fromisoformat(str(raw["production_date"])[:10]).isoformat()
            rows.append(row)
    if (len(rows),qty,len(products)) != (int(totals["n"]),Decimal(str(totals["qty"] or 0)),int(totals["products"])):
        raise ValueError("库存条数、产品数或数量与独立汇总不符")
    return dict(snapshot=day.isoformat(), min_age=min_age, scope="，".join(scope) or "全部仓库", expected_rows=len(rows),
                products=len(products), total_qty=format(qty,"f"), unit="未核实", rows=rows)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("snapshot",type=date.fromisoformat)
    parser.add_argument("output",type=Path)
    parser.add_argument("--client",type=Path,required=True)
    parser.add_argument("--context",type=Path,required=True)
    parser.add_argument("--extra-fields",type=Path)
    parser.add_argument("--min-age",type=int,default=55)
    parser.add_argument("--unit",default="未核实")
    parser.add_argument("--base",action="append",help="按基地筛选，可重复")
    parser.add_argument("--warehouse",action="append",help="按仓库编码筛选，可重复")
    args = parser.parse_args()
    spec = importlib.util.spec_from_file_location("authorized_client",args.client)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    client = module.BknClient()
    client.start()
    context = json.loads(args.context.read_bytes())
    def query(sql, parameters):
        return extract(limited_query(client,dict(query=sql,parameters=parameters,kn_id=NETWORK,
                                                     response_format="json",bkn_context=context)))
    extra = json.loads(args.extra_fields.read_bytes()) if args.extra_fields else {}
    data = collect(query,args.snapshot,args.min_age,extra,bases=args.base,warehouses=args.warehouse)
    data["unit"] = args.unit
    save(args.output,data)
    print(json.dumps(dict(rows=data["expected_rows"],total_qty=data["total_qty"],path=str(args.output))))


if __name__ == "__main__":
    import sys
    if sys.argv[1:2] == ["--dsh-host"]:
        from grouped_query import HostReader
        sys.stdin.reconfigure(encoding="utf8")
        sys.stdout.reconfigure(encoding="utf8")
        snapshot = date.fromisoformat(sys.argv[2])
        reader = HostReader()
        def read(sql, params):
            return extract(reader.tool("run_cypher", dict(query=sql, parameters=params, kn_id=NETWORK, response_format="json")))
        result = collect(read, snapshot, 55, dict(quality_batch="batch", material_name="material_name"), page_size=150)
        if not result["expected_rows"]:
            check, = read("MATCH (k:库存记录) WHERE k.real_date = $day RETURN count(*) AS n", {"day": snapshot.strftime("%Y%m%d")})
            if not int(check["n"]):
                raise ValueError("所选日期无库存快照")
        save(Path(sys.argv[3]), result)
    else:
        main()
