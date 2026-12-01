"""Regression tests for the compact BKN evidence queries."""
from pathlib import Path
import sys
import unittest

sys.path.insert(0,str((Path(__file__).resolve().parents[2] / 'business-resources/aged-inventory/skills')/"aged-inventory-analysis/scripts"))
import grouped_query


def stock():
    return dict(snapshot="2026-11-23",unit="未核实",rows=[dict(source_id="7",base="郑州",material_code="P",
                 production_date="2026-09-05",quality_batch="Q",warehouse_no="W1",
                 warehouse_name="仓一",live_qty="30",product_group_cl="汤圆")])


class GroupedEvidence(unittest.TestCase):
    def test_relay_alias_uses_declared_column(self):
        self.assertEqual(grouped_query.EvidenceQuery.normalize_aliases(
            [{"n  d":2}], "RETURN count(k.production_date) AS nd"),[{"nd":2}])
        with self.assertRaises(ValueError):
            grouped_query.EvidenceQuery.normalize_aliases([{"nd":2,"n d":2}],"RETURN count(*) AS nd")

    def test_earliest_timeout_preserves_comparable_stock(self):
        inv=stock()
        inv["rows"].append(dict(inv["rows"][0],source_id="8",quality_batch="Z",material_code="P2"))
        def query(label,sql,params):
            if label=="snapshot-coverage-both":
                return [dict(day=d,base="郑州",n=500,qty="1000") for d in params["days"]],label
            if label=="stock-count":
                return [dict(day="20261023",n=1,qty="5"),dict(day="20261123",n=2,qty="60")],label
            if label=="previous-earliest": raise TimeoutError("source timeout")
            return [dict(day=d,base="郑州",code=code,batch=b,wh="W1",n=1,nn=1,qty=qty)
                    for d,code,b,qty in [("20261023","P","Q","5"),("20261123","P","Q","30"),
                                         ("20261123","P2","Z","30")]],label
        rows=grouped_query.warehouse(inv,query,dict(previous_snapshot="2026-10-23",extra_fields=dict(quality_batch="batch")))
        self.assertEqual([r["status"] for r in rows],["hit","gap"])
        self.assertEqual(rows[1]["warehouse_quantities"],dict(previous_qty="0",current_qty="30"))
        self.assertIn("超时",rows[1]["evidence"])

    def test_new_product_requires_raw_inbound_id(self):
        def query(label,sql,params):
            if label=="history":
                return [dict(earliest="2010-01-01",latest="2026-11-23",n=10000)],label
            if label=="first-asn":
                return [dict(code="P",first="2026-07-01",asn="normal",n=25)],label
            return [dict(code="P",stored="2026-07-01",asn="normal",id=record_id)],label
        for record_id,status in [(None,"gap"),("abc","hit")]:
            with self.subTest(record_id=record_id):
                row,=grouped_query.product(stock(),query,{})
                self.assertEqual(row["status"],status)

    def test_first_visible_date_without_complete_history(self):
        def query(label,sql,params):
            if label=="history":
                return [dict(earliest="2026-11-01",latest="2026-11-30",n=2000)],label
            if label=="first-visible-record":
                return [dict(code="P",stored="2026-11-03",asn="unknown",id="42")],label
            return [dict(code="P",first="2026-11-03",n=18)],label
        row,=grouped_query.product(stock(),query,{})
        self.assertEqual(row["status"],"gap")
        self.assertIn("2026-11-03",row["evidence"])
        self.assertIn("单据 42",row["evidence"])
        self.assertIn("相差 -2 个月",row["evidence"])

    def test_base_threshold_and_duplicated_version(self):
        def latest(label,sql,params):
            if label=="latest":
                return [dict(base="郑州",code="P",month="2026-09-01",cutoff="2026-09-30",n=12)],label
            return [dict(id=i,base="郑州",code="P",month="2026-09-01",cutoff="2026-09-30",
                         pa="121",pp="100",sa="100",sp="100") for i in ids],label
        for ids,status in [([12],"hit"),([12,13],"gap")]:
            with self.subTest(ids=ids):
                row,=grouped_query.base(stock(),latest,{})
                self.assertEqual(row["status"],status)

    def test_inventory_transfer_and_missing_period(self):
        def query(label,sql,params):
            if label=="snapshot-coverage-both":
                return [dict(day=d,base="郑州",n=5000,qty="10000") for d in days],label
            if label=="previous-snapshot-dates":
                return [],label
            detail=[dict(day="20261023",base="郑州",code="P",batch="Q",wh="W2",n=1,nn=1,qty="30"),
                    dict(day="20261123",base="郑州",code="P",batch="Q",wh="W1",n=1,nn=1,qty="30")]
            if label=="stock-both":
                return detail,label
            if label=="stock-count":
                return [dict(day=r["day"],n=1,qty="30") for r in detail],label
            raise AssertionError(label)
        opts=dict(previous_snapshot="2026-10-23",extra_fields=dict(quality_batch="batch"))
        days=["20261023","20261123"]
        row,=grouped_query.warehouse(stock(),query,opts)
        self.assertEqual(row["status"],"miss")
        self.assertEqual(row["warehouse_quantities"],dict(previous_qty="0",current_qty="30"))
        self.assertIn("单位待核实",row["evidence"])
        days=["20261123"]
        row,=grouped_query.warehouse(stock(),query,opts)
        self.assertEqual(row["status"],"gap")
        self.assertNotIn("warehouse_quantities",row)

    def test_corrupt_warehouse_identifier_is_requeried(self):
        inv=stock()
        inv["rows"].append(dict(inv["rows"][0],source_id="8",quality_batch="Z",material_code="P2"))
        requests=[]
        def query(label,sql,params):
            if label=="snapshot-coverage-both":
                return [dict(day=day,base="郑州",n=500,qty="1000") for day in params["days"]],label
            if label=="stock-count":
                return [dict(day=d,n=2,qty="60") for d in params["days"]],label
            requests.append(params["batches"])
            values=[]
            for d in params["days"]:
                for batch in params["batches"]:
                    code="P" if batch=="Q" else "P2"
                    if batch=="Z" and len(params["batches"])>1: code="P    2"
                    values.append(dict(day=d,base="郑州",code=code,batch=batch,wh="W1",n=1,nn=1,qty="30"))
            return values,label
        result=grouped_query.warehouse(inv,query,dict(previous_snapshot="2026-10-23",extra_fields=dict(quality_batch="batch")))
        self.assertEqual(requests,[["Q","Z"],["Z"]])
        self.assertEqual([r["status"] for r in result],["miss","miss"])


if __name__=="__main__":
    unittest.main()
