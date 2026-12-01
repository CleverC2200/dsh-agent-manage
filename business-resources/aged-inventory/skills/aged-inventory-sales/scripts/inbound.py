"""Fetch native inbound evidence directly, with document-count reconciliation."""
import argparse
import hashlib
import importlib.util
import json
import re
from pathlib import Path

from sales import read


def module(path, name):
    spec = importlib.util.spec_from_file_location(name, path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def run(args):
    source = read(args.inventory)
    schema = read(args.schema)
    context = read(args.context)
    r05 = module(args.r05, "r05_query")
    batches = sorted({r["quality_batch"] for r in source["rows"] if r.get("quality_batch")})
    fields = ["id", "warehouse_code", "material_code", "batch_no", "date", "quality", "kind", "province"]
    names = [schema["object"], *(schema["fields"][f] for f in fields if schema["fields"].get(f))]
    if not all(re.fullmatch(r"[^\W\d]\w*", n) for n in names):
        raise ValueError("Invalid BKN schema identifier")
    mandatory = set(fields) - {"province"}
    if not all(schema["fields"].get(f) for f in mandatory):
        raise ValueError("Incomplete inbound object schema")
    def expr(field):
        value = schema["fields"].get(field)
        return "k." + value if value else "null"
    prefix = f'MATCH (k:{schema["object"]}) WHERE {expr("batch_no")} IN $batches '
    columns = ", ".join(f"{expr(f)} AS {f}" for f in fields)
    digest = hashlib.sha256(Path(args.inventory).read_bytes()).hexdigest()
    revision = hashlib.sha256(Path(args.schema).read_bytes()).hexdigest()
    folder = args.cache / digest / revision
    folder.mkdir(parents=True, exist_ok=True)
    client = None
    failures, complete, records = [], [], []
    def collect(keys):
        nonlocal client
        name = hashlib.sha256(json.dumps(keys).encode()).hexdigest()
        file = folder / (name + ".json")
        if file.exists():
            return read(file)
        if client is None:
            client = module(args.client, "native_transport").BknClient()
            client.start()
        def query(sql):
            return r05.extract(r05.limited_query(client, dict(kn_id=r05.NETWORK,
                bkn_context=context, query=prefix + sql, parameters=dict(batches=keys),
                response_format="json")))
        total = query("RETURN count(k." + schema["fields"]["id"] + ") AS total")
        expected = int(total[0]["total"])
        if expected > 500 and len(keys) > 1:
            mid = len(keys) // 2
            return collect(keys[:mid]) + collect(keys[mid:])
        if expected > 500:
            raise ValueError("Single batch exceeds detail limit")
        rows = query("RETURN " + columns + " LIMIT 501") if expected else []
        if len(rows) != expected or len({r["id"] for r in rows}) != expected:
            raise ValueError("Incomplete or duplicate inbound records")
        for r in rows:
            if r["batch_no"] not in keys:
                raise ValueError("Inbound record outside requested quality batches")
            r["raw_asn"] = r["kind"]
            r["kind"] = schema.get("asn_types", {}).get(r["raw_asn"], "unknown")
            if r["kind"] not in ("return", "other", "unknown"):
                raise ValueError("Invalid ASN meaning")
        r05.write_json(file, rows)
        return rows
    for offset in range(0, len(batches), 40):
        group = batches[offset:offset + 40]
        try:
            records.extend(collect(group))
            complete.extend(group)
        except Exception as exc:
            failures.append(dict(batches=group, error=str(exc)[:300]))
    r05.write_json(args.output, dict(input_hash=digest, snapshot=source["snapshot"],
        records=records, complete_batches=complete, failed=failures))
    print(json.dumps(dict(covered=len(complete), missing=len(batches)-len(complete))))
    return 2 if failures else 0


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    for key in ("inventory", "schema", "context", "client", "r05", "cache", "output"):
        cli.add_argument(key, type=Path)
    raise SystemExit(run(cli.parse_args()))
