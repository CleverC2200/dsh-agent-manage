import importlib.util
import json
import subprocess
import tempfile
import unittest
from pathlib import Path


ROOT = Path(__file__).resolve().parents[2] / "business-resources" / "aged-inventory"
SKILLS = ROOT / "skills"
RENDER = SKILLS / "aged-inventory-report/scripts/generate-report.mjs"
SPEC = importlib.util.spec_from_file_location(
    "live_coordinator", SKILLS / "aged-inventory-analysis/scripts/coordinate.py")
coordinator = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(coordinator)


class FastReportTest(unittest.TestCase):
    def test_reject_stale_or_incomplete_branch(self):
        row = dict(source_id="a", rule_id="R03", status="miss", evidence="已核对")
        valid = dict(snapshot="2026-12-11", branch="product", input_hash="a"*64, rows=[row])
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "product.json"
            def load(**changes):
                path.write_text(json.dumps({**valid, **changes}), encoding="utf-8")
                return coordinator.load_branch(path, "product", "2026-12-11", "a"*64, {"a"})
            self.assertEqual(len(load()), 1)
            for changes in (dict(snapshot="2026-12-12"), dict(input_hash="b"*64),
                            dict(rows=[]), dict(rows=[row, row]), dict(branch="base")):
                with self.subTest(changes=changes), self.assertRaises(ValueError):
                    load(**changes)

    def test_main_agent_and_both_skills_use_the_same_tools(self):
        for source in (ROOT / "prompt.md", SKILLS / "aged-inventory-report/SKILL.md",
                       SKILLS / "aged-inventory-analysis/SKILL.md"):
            text = source.read_text(encoding="utf-8")
            self.assertNotIn("subagents_run", text)
            start = text.index("gea_aged_prepare_report")
            finish = text.index("gea_aged_finish_report", start)
            for branch in ("product", "sales", "base", "warehouse"):
                self.assertIn(f"gea_aged_{branch}_evidence", text[start:finish])
            self.assertIn("report-summary", text[finish:])

    def render(self, rows):
        data = dict(snapshot="2026-12-11", min_age=55, input_hash="a"*64,
                    expected_rows=len(rows), rows=rows)
        with tempfile.TemporaryDirectory() as directory:
            src = Path(directory) / "analysis.json"
            dst = Path(directory) / "report.html"
            src.write_text(json.dumps(data), encoding="utf-8")
            subprocess.run(["node", str(RENDER), str(src), str(dst)], check=True, capture_output=True)
            header = dst.read_text(encoding="utf-8").splitlines()[:5]
            line, = [line for line in header if 'id="report-summary">' in line]
            summary = json.loads(line.split(">", 1)[1].split("<", 1)[0])
            for key in ("snapshot", "input_hash", "expected_rows"):
                self.assertEqual(summary[key], data[key])
            return summary

    def test_partial_pending_and_mixed_precision(self):
        result = self.render([
            dict(source_id="a", inventory_age=55, live_qty="2.5", material_code="10",
                 analysis_state="candidate", rule_id="R03", reason="新品", responsibility_units=["水饺"]),
            dict(source_id="b", inventory_age=61, live_qty="1000.125", material_code="10",
                 analysis_state="candidate", rule_id="R07", reason="库存增加", responsibility_units=["甲仓"],
                 warehouse_quantities={"responsibility_qty":"990"}),
            dict(source_id="c", inventory_age=62, live_qty="4", material_code="11",
                 analysis_state="insufficient"),
        ])
        self.assertEqual(result["quantity"], "1,006.625")
        self.assertEqual(result["products"], 2)
        self.assertEqual(result["allocated_61_plus"], "990")
        self.assertEqual(result["allocated_under_61"], "2.5")
        self.assertEqual(result["pending_rows"], 2)
        self.assertEqual(result["pending_qty"], "14.125")
        self.assertEqual(result["partial_qty"], "10.125")
        self.assertEqual(result["full_pending_qty"], "4")
        self.assertEqual(result["by_first_hit"]["仓库问题"], 1)

    def test_no_pending(self):
        result = self.render([dict(source_id="a", inventory_age=91, live_qty="3", material_code="10",
                                   analysis_state="candidate", rule_id="R03", reason="新品",
                                   responsibility_units=["水饺"])])
        self.assertEqual(result["pending_rows"], 0)
        self.assertEqual(result["pending_qty"], "0")
