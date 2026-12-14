import sys
import unittest
from datetime import date
from pathlib import Path

sys.path.insert(0, str((Path(__file__).resolve().parents[2] / 'business-resources/aged-inventory/skills') / "aged-inventory-analysis" / "scripts"))
from coordinate import DIRECTION, merge
from snapshot import collect
from r05_query import reconcile


class MergeTest(unittest.TestCase):
    def setUp(self):
        self.stock = dict(unit="件", allocation_scale=0, allocation_rounding="largest_remainder",
                          rows=[dict(source_id=s, live_qty=q, allocation_order=i)
                                for i,(s,q) in enumerate([("a","100"),("b","60"),("c","50")])])
        self.ev = {(s,r): dict(source_id=s,rule_id=r,status="miss",evidence=f"记录 {s}/{r}")
                   for s in "abc" for r in DIRECTION}

    def sales(self):
        for s in "abc":
            self.ev[s,"R05"].update(status="hit", attributable_qty="100",
                sales_pool=dict(key="同一计划",balances={"甲":"50","乙":"30"},unit="件"))

    def test_multiple_hits_and_shared_balance(self):
        self.sales()
        self.ev["a","R03"]["status"] = "hit"
        a,b,c = merge(self.stock,self.ev)["rows"]
        self.assertEqual(a["rule_id"],"R03")
        self.assertNotIn("sales_allocations",a)
        self.assertEqual([b["sales_responsibility_qty"],c["sales_responsibility_qty"]],["60","20"])
        for province, total in [("甲",50),("乙",30)]:
            self.assertEqual(sum(int(x["qty"]) for r in [b,c] for x in r["sales_allocations"]
                                 if x["province"]==province),total)

    def test_unresolved_predecessor(self):
        self.sales()
        self.ev["a","R03"]["status"] = "gap"
        a = merge(self.stock,self.ev)["rows"][0]
        self.assertIn("暂定",a["reason"])
        self.assertNotIn("sales_responsibility_qty",a)

    def test_unknown_order_leaves_quantities_open(self):
        self.sales()
        self.stock["rows"][0].pop("allocation_order")
        rows = merge(self.stock,self.ev)["rows"]
        self.assertTrue(all("sales_allocations" not in r for r in rows))

    def test_warehouse_double_cap(self):
        for s,wh in zip("abc",["A","A","B"]):
            self.ev[s,"R07"].update(status="hit",warehouse_quantities=dict(current_qty="110"),
                warehouse_pool=dict(key="同批",qty="90",warehouse_key=wh,warehouse_qty="50",unit="件"))
        rows = merge(self.stock,self.ev)["rows"]
        self.assertEqual([r["warehouse_quantities"]["responsibility_qty"] for r in rows],["50","0","40"])
        self.assertNotIn("previous_qty",rows[0]["warehouse_quantities"])

    def test_sales_priority_and_conservation(self):
        for sid,qty in zip("abc",["1","10","1.125"]):
            self.stock["rows"]["abc".index(sid)]["live_qty"]=qty
            self.ev[sid,"R05"].update(status="hit",sales_trial={"parts":[
                {"province":"甲","balance":"7"},{"province":"乙","balance":"2"},{"province":"丙","balance":"1"}]})
        rows=merge(self.stock,self.ev)["rows"]
        self.assertEqual(rows[0]["rule_evidence"]["R05"]["total"], "10")
        self.assertEqual([r["sales_responsibility_qty"] for r in rows],["1","10","1.125"])
        self.assertEqual([{a["province"]:a["qty"] for a in r["sales_allocations"]} for r in rows],
                         [{"甲":"1"},{"甲":"7","乙":"2","丙":"1"},{"甲":"1.125"}])

    def test_unexplained_stock_charged_once_across_rows(self):
        self.stock["unit"]="未核实"
        for i,row in enumerate(self.stock["rows"]):
            row["inventory_age"]=100-i
            self.ev[row["source_id"],"R03"]["status"]="gap"
            self.ev[row["source_id"],"R07"].update(status="hit",warehouse_quantities={"previous_qty":"0","current_qty":"210"},
                unexplained_pool={"key":"pool","qty":"120","warehouse_key":"W","warehouse_qty":"210","unit":"未核实"})
        rows=merge(self.stock,self.ev)["rows"]
        self.assertEqual([r["warehouse_quantities"]["responsibility_qty"] for r in rows],["100","20","0"])

    def test_snapshot_page_and_independent_total(self):
        scope = dict(warehouse_classify="01", base="郑州", product_categ="水饺", ck_nx="内销")
        def run(total):
            pages = iter([[{"n":2,"qty":total,"products":1}],
                          [dict(**scope, source_id=1, material_code="P", live_qty=3, inventory_age=55)],
                          [dict(**scope, source_id=2, material_code="P", live_qty=4, inventory_age=56)]])
            return collect(lambda sql,p: next(pages),date(2026,11,23),55,{},1)
        self.assertEqual(run("7")["total_qty"],"7")
        with self.assertRaises(ValueError):
            run("8")

    def test_factory_scope(self):
        def fetch(**changes):
            row = dict(source_id=1, material_code="1001", live_qty=3, inventory_age=55,
                       warehouse_classify="02", base="西南", product_categ="水饺", ck_nx="内销")
            row.update(changes)
            pages = iter([[dict(n=1, qty=3, products=1)], [row]])
            def query(sql, params):
                self.assertEqual(params["factory_classes"], ["01", "02"])
                self.assertIn("k.warehouse_type IN $factory_classes", sql)
                self.assertIn("k.ck_nx = '内销'", sql)
                self.assertIn("k.product_item <> '饺鲜说'", sql)
                return next(pages)
            return collect(query, date(2026, 12, 10), 55, {})
        self.assertEqual(fetch()["total_qty"], "3")
        for changes in (dict(warehouse_classify="03"), dict(material_code="1901"),
                        dict(base="其他"), dict(ck_nx="出口"), dict(product_categ="饺鲜说"),
                        dict(product_categ="")):
            with self.subTest(changes=changes), self.assertRaises(ValueError):
                fetch(**changes)

    def test_empty_scoped_inventory(self):
        def query(sql,params):
            self.assertIn("k.base IN $base",sql)
            self.assertIn("k.warehouse_no IN $warehouse_no",sql)
            self.assertEqual(params["warehouse_no"],["N411"])
            return [{"n":0,"qty":None,"products":0}]
        result = collect(query,date(2026,11,23),55,{},bases=["郑州"],warehouses=["N411"])
        self.assertEqual(result["rows"],[])
        self.assertEqual(result["total_qty"],"0")

    def test_plan_rejects_same_material_from_other_month_or_base(self):
        keys = dict(base="郑州",month="202610",codes=["A"])
        item = dict(base="郑州",month="202610",code="A",province="湖北",count_id=1,
                    count_plan=1,count_shipments=1,final_plan="13.5",shipments="10")
        count = [dict(total=1)]
        self.assertEqual(reconcile(keys,[item],count)["rows"][0]["remaining"],"3.5")
        for wrong in (dict(base="成都"),dict(month="202609"),dict(code="B")):
            with self.assertRaises(ValueError):
                reconcile(keys,[dict(item,**wrong)],count)


if __name__ == "__main__":
    unittest.main()
