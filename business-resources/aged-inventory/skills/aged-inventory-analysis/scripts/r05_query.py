"""Plan and reconcile R05 batches on the DSH workstation."""

import argparse
import os
import errno
import csv
import hashlib
import importlib.util
import time
import json
import re
import tempfile
from contextvars import ContextVar
from decimal import Decimal
from pathlib import Path

NETWORK = "aged_product_handsmade"
QUERY_STAGE = ContextVar("aged_bkn_query_stage", default="inventory")


def limited_query(client, arguments):
    """Bound concurrent native BKN reads across the four local worker processes."""
    limit = int(os.environ.get("AGED_BKN_CONCURRENCY", "2"))
    if limit not in (1, 2, 4):
        raise ValueError("AGED_BKN_CONCURRENCY must be 1, 2 or 4")
    folder = Path(tempfile.gettempdir()) / "dsh-aged-inventory-query-slots"
    folder.mkdir(exist_ok=True)
    start = time.perf_counter()
    while True:
        for index in range(limit):
            with (folder / f"{index}.lock").open("a+b") as slot:
                slot.seek(0)
                try:
                    if os.name == "nt":
                        import msvcrt
                        msvcrt.locking(slot.fileno(), msvcrt.LK_NBLCK, 1)
                    else:
                        import fcntl
                        fcntl.flock(slot, fcntl.LOCK_EX | fcntl.LOCK_NB)
                except OSError as exc:
                    if exc.errno not in (errno.EACCES, errno.EAGAIN, errno.EDEADLK):
                        raise
                    continue
                issued = time.perf_counter()
                state = "error"
                try:
                    response = client.tool("run_cypher", arguments)
                    state = "error" if response.get("isError") else "ok"
                    return response
                finally:
                    logs = os.environ.get("AGED_BKN_METRICS_DIR")
                    if logs:
                        directory = Path(logs)
                        directory.mkdir(parents=True, exist_ok=True)
                        with (directory / f"queries-{os.getpid()}.jsonl").open("a",encoding="utf8") as out:
                            print(json.dumps(dict(stage=QUERY_STAGE.get(),queue_s=issued-start, query_s=time.perf_counter()-issued,
                                                  state=state, template=hashlib.sha256(arguments["query"].encode()).hexdigest())),file=out)
        time.sleep(0.05)


REGION_FILTER = "(c.region_name IS NULL OR c.region_name <> '供应链中心')"
FILTER = (
    "MATCH (c:客户计划执行情况记录) "
    f"WHERE c.base = $base AND c.month = $month AND c.product_no IN $codes AND {REGION_FILTER} "
)
QUERIES = {
    "detail": FILTER
    + "RETURN c.base AS base, c.month AS month, c.product_no AS code, c.province_region_name AS province, "
    "count(c.id) AS count_id, count(c.final_plan) AS count_plan, "
    "count(c.total_shipments) AS count_shipments, sum(c.final_plan) AS final_plan, "
    "sum(c.total_shipments) AS shipments ORDER BY code, province LIMIT 501",
    "total": FILTER + "RETURN count(c.id) AS total",
}


def read_json(path):
    return json.loads(path.read_text(encoding="utf-8-sig"), parse_float=Decimal)


def write_json(path, value):
    with tempfile.NamedTemporaryFile(
        mode="w", encoding="utf-8", dir=path.parent, delete=False
    ) as stream:
        pending = Path(stream.name)
        try:
            json.dump(value, stream, ensure_ascii=False, default=str)
        except Exception:
            stream.close()
            pending.unlink()
            raise
    try:
        pending.replace(path)
    finally:
        pending.unlink(missing_ok=True)


def plan(path):
    source = read_json(path)
    identity = hashlib.sha256(path.read_bytes() + b"/r05-local-v3").hexdigest()
    batches = {}
    for key, values in sorted(source["groups"].items()):
        base, month = key.rsplit("|", 1)
        if not base or not re.fullmatch(r"[0-9]{4}(0[1-9]|1[0-2])", month):
            raise ValueError(f"Invalid base/month: {key}")
        if not isinstance(values, list) or not all(isinstance(v, str) and v for v in values):
            raise ValueError(f"Invalid product codes: {key}")
        codes = sorted(set(values))
        for start in range(0, len(codes), 10):
            batches[str(len(batches) + 1)] = {
                "base": base, "month": month, "codes": codes[start:start + 10]
            }
    return identity, batches


def decode_native_text(raw):
    if raw.lstrip().startswith("{"):
        return json.loads(raw, parse_float=Decimal)
    lines = raw.splitlines()
    for i, line in enumerate(lines):
        header = re.fullmatch(r"entries\[#(\d+)\]\{([^}]+)\}:", line)
        if header:
            break
    else:
        raise ValueError("Missing native entries table")
    size = int(header[1])
    columns = header[2].split(",")
    entries = []
    for line in lines[i + 1:i + 1 + size]:
        if not line.startswith("  "):
            raise ValueError("Truncated entries table")
        values = next(csv.reader([line[2:]], strict=True))
        if len(values) != len(columns):
            raise ValueError("Malformed entries table")
        entries.append(dict(zip(columns, (None if v == "null" else v for v in values))))
    if len(entries) != size or any(line.strip() in ("limited: true", "truncated: true") for line in lines):
        raise ValueError("Truncated native entries")
    return {"entries": entries}


def extract(result):
    if result.get("isError"):
        error = str(result.get("content", ""))[:600]
        raise ValueError("BKN query timeout" if "timeout" in error.lower() else "BKN returned an error")
    if "structuredContent" in result:
        result = result["structuredContent"]
    elif "content" in result:
        blocks = result["content"]
        if len(blocks) != 1 or blocks[0].get("type") != "text":
            raise ValueError("BKN response is not a single complete JSON result")
        result = decode_native_text(blocks[0]["text"])
    if result.get("limited"):
        raise ValueError("Truncated result")
    if "entries" not in result and isinstance(result.get("rows"), list) and "columns" in result:
        if not all(isinstance(row, dict) for row in result["rows"]):
            raise ValueError("Unrecognized BKN row format")
        result = {**result, "entries": result["rows"]}
    if result.get("truncated") or result.get("isError") or not isinstance(result.get("entries"), list):
        raise ValueError("Missing or incomplete BKN response")
    return result["entries"]


def reconcile(keys, detail, total, *, joined=False):
    if (not joined and len(detail) > 500) or len(total) != 1:
        raise ValueError("Unexpected result size; split the batch or check the response")
    checked = []
    seen = set()
    count = 0
    for row in detail:
        key = row["code"], row["province"]
        if row.get("base") != keys["base"] or str(row.get("month")) != keys["month"]:
            raise ValueError("Unexpected base/month in plan detail")
        if key in seen or key[0] not in keys["codes"]:
            raise ValueError("Duplicate or unexpected product/province group")
        seen.add(key)
        group_count = int(row["count_id"])
        count_plan, count_ship = int(row["count_plan"]), int(row["count_shipments"])
        if group_count < 1 or not (0 <= count_plan <= group_count and 0 <= count_ship <= group_count):
            raise ValueError("Invalid source counts")
        count += group_count
        remaining = None
        if count_plan == count_ship == group_count:
            remaining = Decimal(str(row["final_plan"])) - Decimal(str(row["shipments"]))
            if not remaining.is_finite():
                raise ValueError("Invalid plan quantity")
        checked.append({
            **row,
            "remaining": None if remaining is None else str(remaining),
            "status": "insufficient" if remaining is None or not key[1]
            else ("positive" if remaining > 0 else "nonpositive"),
        })
    if count != int(total[0]["total"]):
        raise ValueError("BKN group totals disagree with the independent source count")
    return {"keys": keys, "source_count": count, "rows": checked}


def verified_cache(path, keys):
    cached = read_json(path)
    if cached["keys"] != keys:
        raise ValueError("Receipt keys differ from the requested batch")
    return reconcile(keys,cached["rows"],[{"total":cached["source_count"]}],joined=True)


def fetch_batch(client, context, keys, directory, label):
    """Split only oversized/time-limited queries; reuse completed halves."""
    path = directory / f"{label}.json"
    if path.is_file():
        return verified_cache(path,keys)
    try:
        responses = {}
        for name, query in QUERIES.items():
            result = limited_query(client, dict(kn_id=NETWORK, query=query,
                parameters=keys, response_format="json", bkn_context=context))
            responses[name] = extract(result)
        receipt = reconcile(keys, responses["detail"], responses["total"])
    except Exception as exc:
        detail = str(exc).lower()
        if len(keys["codes"]) < 2 or not any(word in detail for word in
                ("timeout", "timed out", "result size", "truncated")):
            raise
        middle = len(keys["codes"]) // 2
        parts = [fetch_batch(client, context, dict(keys, codes=codes), directory, f"{label}-{i}")
                 for i, codes in enumerate((keys["codes"][:middle], keys["codes"][middle:]))]
        receipt = dict(keys=keys, rows=parts[0]["rows"] + parts[1]["rows"],
                       source_count=sum(p["source_count"] for p in parts))
    write_json(path, receipt)
    return receipt


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("plan", type=Path)
    parser.add_argument("workspace", type=Path, help="Local directory for verified receipts")
    commands = parser.add_subparsers(dest="command", required=True)
    next_batch = commands.add_parser("next")
    next_batch.add_argument("--after", type=int, default=0)
    commit = commands.add_parser("commit")
    commit.add_argument("batch")
    commit.add_argument("detail", type=Path)
    commit.add_argument("total", type=Path)
    run = commands.add_parser("run")
    run.add_argument("--client", type=Path, required=True)
    run.add_argument("--context", type=Path, required=True)
    export = commands.add_parser("export")
    export.add_argument("output", type=Path)
    args = parser.parse_args(argv)
    identity, batches = plan(args.plan)
    directory = args.workspace / identity
    directory.mkdir(parents=True, exist_ok=True)
    missing = [key for key in batches if not (directory / f"{key}.json").is_file()]
    if args.command == "next":
        output = {"done": len(batches) - len(missing), "total": len(batches)}
        batch = next((key for key in missing if int(key) > args.after), None)
        if batch is not None:
            output.update(batch=batch, requests={
                name: {"kn_id": NETWORK, "query": sql, "parameters": batches[batch],
                       "response_format": "json"}
                for name, sql in QUERIES.items()
            })
    elif args.command == "commit":
        receipt = reconcile(batches[args.batch], extract(read_json(args.detail)), extract(read_json(args.total)))
        write_json(directory / f"{args.batch}.json", receipt)
        output = {"committed": args.batch, "source_count": receipt["source_count"]}
    elif args.command == "run":
        failures = {}
        if missing:
            spec = importlib.util.spec_from_file_location("bkn_transport", args.client)
            transport = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(transport)
            client = transport.BknClient()
            client.start()
            context = read_json(args.context)
        for batch in missing:
            began = time.perf_counter()
            keys = batches[batch]
            try:
                receipt = fetch_batch(client, context, keys, directory, batch)
                receipt["elapsed_s"] = round(time.perf_counter() - began, 3)
                write_json(directory / f"{batch}.json", receipt)
            except Exception as exc:
                failures[batch] = type(exc).__name__ + ": " + str(exc)[:300]
        output = {"total": len(batches), "failed": failures, "done": len(batches)-len(failures)}
        if failures:
            print(json.dumps(output))
            raise SystemExit(2)
    else:
        source = read_json(args.plan)
        output = {"snapshot": source.get("snapshot"), "input_hash": source.get("input_hash"), "total": len(batches), "missing": {key: batches[key] for key in missing},
                  "done": len(batches) - len(missing)}
        write_json(args.output, {**output, "receipts": [
            verified_cache(directory / f"{key}.json",batches[key]) for key in batches if key not in missing
        ]})
    print(json.dumps(output))


if __name__ == "__main__":
    main()
