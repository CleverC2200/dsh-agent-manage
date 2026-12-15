"""Exercise the priority-sensitive evidence boundaries used by the test agents."""
from pathlib import Path
from runpy import run_path
import unittest
import hashlib
from tempfile import TemporaryDirectory
from types import SimpleNamespace

AGENT = (Path(__file__).resolve().parents[2] / 'business-resources/aged-inventory/skills')


def evaluate(branch, row, group):
    rule = run_path(str(AGENT/f"aged-inventory-{branch}/scripts/rule.py"))
    return rule["evaluate"]({"snapshot":"2026-11-23","unit":"箱"},row,group)


class EvidenceBoundaries(unittest.TestCase):
    def test_trial_reports_rounding_excess(self):
        trial = run_path(str(AGENT/"aged-inventory-sales/scripts/sales.py"))["trial_allocation"]
        values = [dict(province=province, remaining=balance) for province,balance in [("甲","2"),("乙","3"),("丙","5")]]
        result = trial("2", values)
        self.assertEqual({r["province"]:r["quota"] for r in result["parts"]},
                         {"甲":"0.400000","乙":"0.600000","丙":"1.000000"})
        self.assertEqual((result["rounded_total"],result["excess"]),(3,"1"))

    def test_return_quality_evidence(self):
        sales = run_path(str(AGENT/"aged-inventory-sales/scripts/sales.py"))
        with TemporaryDirectory() as folder:
            stock, inbound, output = (Path(folder)/name for name in ("stock", "inbound", "out"))
            item = dict(source_id="1", material_code="P", quality_batch="Q", warehouse_no="W")
            sales["save"](stock, dict(snapshot="2026-12-13", rows=[item]))
            digest = hashlib.sha256(stock.read_bytes()).hexdigest()
            for kind, quality, expected in [("return", {}, "gap"), ("unknown", {}, "gap"),
                                            ("return", {"quality": None}, "gap"),
                                            ("return", {"quality": "Y"}, "hit"),
                                            ("return", {"quality": "N"}, "miss"), ("other", {}, "miss")]:
                with self.subTest(kind=kind, quality=quality):
                    event = dict(id=1, material_code="P", batch_no="Q", warehouse_code="W",
                                 date="2026-11-01", kind=kind, **quality)
                    sales["save"](inbound, dict(snapshot="2026-12-13", input_hash=digest,
                                  complete_batches=["Q"], history_complete=True, records=[event]))
                    sales["run"](SimpleNamespace(input=stock, output=output, mode="build", r04=inbound, r05="-"))
                    row = sales["read"](output)["rows"][0]
                    self.assertEqual(row["status"], expected)
                    if expected == "gap":
                        self.assertIn("质量状态待核实", row["evidence"])

    def test_product_window(self):
        row = {"production_date":"2026-10-15","product_group_cl":"点心"}
        for month, state in [(10,"hit"),(8,"hit"),(7,"gap"),(6,"miss")]:
            with self.subTest(month=month):
                group = {"first_valid_date":f"2026-{month:02d}-01"}
                self.assertEqual(evaluate("product",row,group)["status"],state)

    def test_base_version_and_strict_threshold(self):
        row = {"base":"郑州"}
        record = dict(id=11,as_of="2026-11-20",production_plan=100,production_actual=120,
                      sales_plan=100,sales_actual=100)
        for actual,status in [(120,"miss"),(121,"hit")]:
            record["production_actual"]=actual
            self.assertEqual(evaluate("base",row,{"records":[record]})["status"],status)
        with self.assertRaises(ValueError):
            evaluate("base",row,{"records":[record,record]})
        with self.assertRaises(ValueError):
            evaluate("base",row,{"records":[dict(record,sales_plan=0)]})

    def test_warehouse_provenance_transfer_and_cap(self):
        row = dict(base="郑州",material_code="P",quality_batch="Q",warehouse_no="A",
                   warehouse_name="一仓",live_qty="7",production_date="2026-10-01")
        group = dict(previous_snapshot="2026-10-23",previous={"A":100,"B":30},
                     current={"A":130,"B":0},unit="箱",explained_qty="10",explained_by_warehouse={"A":"10"})
        with self.assertRaises(ValueError):
            evaluate("warehouse",row,group)
        group["coverage"] = {p:dict(snapshot=d,base="郑州",unit="箱",complete=True,
                                all_warehouses=True,all_ages=True,total_rows=10,locator=p+"-load-report")
                             for p,d in [("previous","2026-10-23"),("current","2026-11-23")]}
        self.assertEqual(evaluate("warehouse",row,group)["status"],"miss")
        group["current"]["B"]=30
        hit=evaluate("warehouse",row,group)
        self.assertEqual(hit["unexplained_pool"]["qty"],"20")
        self.assertEqual(hit["unexplained_pool"]["warehouse_key"],"A")
        for changes in ({"total_rows":0},{"snapshot":"2026-10-22"},{"all_ages":False}):
            with self.subTest(changes=changes), self.assertRaises(ValueError):
                coverage = dict(group["coverage"],previous=dict(group["coverage"]["previous"],**changes))
                evaluate("warehouse",row,dict(group,coverage=coverage))
        row.pop("warehouse_no")
        with self.assertRaises(ValueError):
            evaluate("warehouse",row,group)


if __name__ == "__main__":
    unittest.main()
