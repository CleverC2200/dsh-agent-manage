"""Verify native BKN TOON pages against an independent inventory aggregate."""
import argparse
import csv
import json
import re
import tempfile
from decimal import Decimal
from pathlib import Path


def read_page(path):
    lines = path.read_text(encoding="utf-8-sig").splitlines()
    for index, line in enumerate(lines):
        header = re.fullmatch(r"\s*entries\[#(\d+)\]\{([^}]+)\}:\s*", line)
        if header:
            break
    else:
        raise ValueError(f"{path}: missing entries header")
    count = int(header[1])
    columns = header[2].split(",")
    required = set("snapshot source_id material_code material_name base warehouse_name batch_no production_date inventory_age live_qty quality_status".split())
    if not required.issubset(columns):
        raise ValueError(f"{path}: missing columns {required.difference(columns)}")
    records = csv.reader((line.lstrip() for line in lines[index + 1:]), strict=True)
    for _ in range(count):
        values = next(records, [])
        if len(values) != len(columns):
            raise ValueError(f"{path}: incomplete or malformed row")
        yield dict(zip(columns, values))


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("snapshot")
    parser.add_argument("expected_rows", type=int)
    parser.add_argument("expected_products", type=int)
    parser.add_argument("expected_qty", type=Decimal)
    parser.add_argument("output", type=Path)
    parser.add_argument("pages", nargs="+", type=Path)
    parser.add_argument("--min-age", type=int, default=55)
    args = parser.parse_args()
    rows, ids, products = [], set(), set()
    qty = Decimal(0)
    for page in args.pages:
        for row in read_page(page):
            source_id = row["source_id"]
            if source_id in ids or source_id in ("", "null"):
                raise ValueError(f"duplicate or missing ID: {source_id}")
            age = int(row["inventory_age"])
            amount = Decimal(row["live_qty"])
            if row["snapshot"] != args.snapshot or age < args.min_age or amount <= 0:
                raise ValueError(f"out-of-scope inventory: {source_id}")
            ids.add(source_id)
            if row["material_code"] not in ("", "null"):
                products.add(row["material_code"])
            qty += amount
            row["inventory_age"] = age
            rows.append(row)
    actual = len(rows), len(products), qty
    if actual != (args.expected_rows, args.expected_products, args.expected_qty):
        raise ValueError(f"aggregate mismatch: {actual}")
    result = dict(snapshot=args.snapshot, min_age=args.min_age, expected_rows=len(rows),
                  products=len(products), total_qty=str(qty), unit="未核实", rows=rows)
    with tempfile.NamedTemporaryFile(mode="w", dir=args.output.parent, delete=False,
                                     encoding="utf-8") as output:
        json.dump(result, output, ensure_ascii=False)
    Path(output.name).replace(args.output)
    print(f"Verified {len(rows)} rows, {len(products)} products, quantity {qty}")


if __name__ == "__main__":
    main()
