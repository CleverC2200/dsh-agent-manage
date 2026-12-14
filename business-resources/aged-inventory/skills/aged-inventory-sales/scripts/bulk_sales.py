"""Bulk native reads for the local four-role acceptance run."""
import argparse
import hashlib
import importlib.util
import json
import re
import sys
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from types import SimpleNamespace
from threading import Lock

import sales


def module(path,name):
    spec=importlib.util.spec_from_file_location(name,path)
    mod=importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def execute(args, native_query=None):
    inventory=sales.read(args.inventory)
    digest=hashlib.sha256(args.inventory.read_bytes()).hexdigest()
    common=dict(input_hash=digest,snapshot=inventory["snapshot"])
    args.output.mkdir(exist_ok=True,parents=True)
    cache=args.output / digest[:16]
    cache.mkdir(exist_ok=True)
    native=module(args.r05,"r05_native")
    if native_query is None:
        client=module(args.client,"local_transport").BknClient()
        client.start()
        context=sales.read(args.context)

        def native_query(request):
            return native.limited_query(client, dict(request, bkn_context=context))
    def cache_file(sql, parameters):
        signature=hashlib.sha256(json.dumps([sql,parameters],ensure_ascii=False,sort_keys=True).encode()).hexdigest()
        return cache / (signature+".json")
    def query(sql,parameters):
        native.QUERY_STAGE.set("sales")
        file=cache_file(sql, parameters)
        if file.exists():
            return sales.read(file)
        response=native_query(dict(kn_id=native.NETWORK,query=sql,parameters=parameters,response_format="json"))
        if response.get("isError"):
            raise ValueError("Native read failed: "+str(response.get("content",""))[:340])
        result=native.extract(response)
        native.write_json(file,result)
        print("saved",file.stem[:8],len(result),flush=True,file=sys.stderr)
        return result
    def pages(prefix,projection,order,params):
        out=[]
        first = prefix + projection + " ORDER BY " + order + " SKIP 0 LIMIT 9000"
        if cache_file(first, params).exists():
            rows = query(first, params)
            if len(rows) < 9000:
                return rows
            out.extend(rows)
        size = 450
        while True:
            try:
                page=query(prefix+projection+" ORDER BY "+order+f" SKIP {len(out)} LIMIT {size}",params)
            except ValueError as exc:
                if size <= 30 or not any(s in str(exc) for s in ("terminal decode", "Truncated", "truncated")):
                    raise
                size //= 2
                continue
            out.extend(page)
            if len(page)<size:
                return out
    groups=defaultdict(lambda:defaultdict(set))
    for row in inventory["rows"]:
        key=sales.plan_key(row)
        if key and all(key): groups[key[0]][key[1]].add(key[2])
    def plans(item):
        base,months=item
        params={"base":base}
        parts=[]
        for i,(month,codes) in enumerate(sorted(months.items())):
            params["m"+str(i)]=month
            params["c"+str(i)]=sorted(codes)
            parts.append(f"(c.month = $m{i} AND c.product_no IN $c{i})")
        prefix=f"MATCH (c:客户计划执行情况记录) WHERE c.base = $base AND {native.REGION_FILTER} AND ("+" OR ".join(parts)+") "
        if len((prefix + json.dumps(params, ensure_ascii=False)).encode()) > 5100:
            pairs = [(m, code) for m, codes in sorted(months.items()) for code in sorted(codes)]
            if len(pairs) < 2:
                raise ValueError("Single key exceeds transport budget")
            combined = []
            for half in (pairs[:len(pairs)//2], pairs[len(pairs)//2:]):
                subset = defaultdict(set)
                for month, code in half:
                    subset[month].add(code)
                combined.extend(plans((base, subset)))
            return combined
        totals=query(prefix+"RETURN c.month AS month, count(c.id) AS total",params)
        expected={str(r["month"]):int(r["total"]) for r in totals}
        proj=native.QUERIES["detail"].split("RETURN ",1)[1].split(" ORDER BY",1)[0]
        rows=pages(prefix,"RETURN "+proj,"month, code, province",params)
        bymonth=defaultdict(list)
        for row in rows:
            bymonth[str(row["month"])].append(row)
        if set(bymonth)-months.keys() or set(expected)-months.keys():
            raise ValueError("Unexpected month")
        return [native.reconcile(dict(base=base,month=m,codes=sorted(codes)),bymonth[m],
            [dict(total=expected.get(m,0))],joined=True) for m,codes in months.items()]
    options_path = getattr(args, "options", None)
    options = sales.read(options_path) if options_path else {}
    schema = options.get("sales", {}).get("inbound_schema") or sales.read(
        Path(__file__).resolve().parents[1] / "references" / "inbound-schema.json")
    fields = schema["fields"]
    source = schema["object"]
    names = [source, *(fields[key] for key in ("id", "warehouse_code", "material_code",
             "batch_no", "date", "quality", "kind"))]
    if fields.get("province"):
        names.append(fields["province"])
    if not all(isinstance(n,str) and re.fullmatch(r"[^\W\d]\w*", n) for n in names):
        raise ValueError("Invalid inbound field or object mapping")
    kinds = schema.get("asn_types", {})
    if not isinstance(kinds, dict) or any(v not in ("return","other","unknown") for v in kinds.values()):
        raise ValueError("Invalid verified ASN mapping")
    inbound_keys=sorted({r["quality_batch"] for r in inventory["rows"] if r.get("quality_batch")})
    def inbound(keys):
        prefix=f'MATCH (r:{source}) WHERE r.{fields["batch_no"]} IN $batches '
        params={"batches":keys}
        count=query(prefix+f'RETURN count(r.{fields["id"]}) AS total',params)
        projection = [f"r.{fields[k]} AS {k}" for k in ("id","warehouse_code","material_code",
                      "batch_no","date","quality")]
        projection.append(f'r.{fields["kind"]} AS raw_asn')
        if fields.get("province"):
            projection.append(f'r.{fields["province"]} AS province')
        rows=pages(prefix,"RETURN "+", ".join(projection),"id",params)
        if len(rows)!=int(count[0]["total"]) or len({r["id"] for r in rows})!=len(rows):
            raise ValueError("Inbound completeness check failed")
        for r in rows:
            if r["batch_no"] not in keys:
                raise ValueError("Inbound record outside requested scope")
            r.update(kind=kinds.get(r.get("raw_asn"),"unknown"),province=r.get("province"))
        return rows
    receipts,records,complete=[],[],[]
    failures=[]
    with ThreadPoolExecutor(max_workers=2) as executor:
        jobs=[("plan",base,executor.submit(plans,(base,months))) for base,months in groups.items()]
        for i in range(0,len(inbound_keys),350):
            keys=inbound_keys[i:i+350]
            jobs.append(("return",keys,executor.submit(inbound,keys)))
        for kind,scope,job in jobs:
            try:
                result=job.result()
                if kind=="plan":
                    receipts.extend(result)
                else:
                    records.extend(result)
                    complete.extend(scope)
            except Exception as exc:
                failures.append(dict(kind=kind,scope=scope,error=str(exc)))
                print("failure",kind,str(exc)[:350],flush=True,file=sys.stderr)
    r04,r05=[args.output / x for x in ("r04.json","r05.json")]
    source_range = query(f'MATCH (r:{source}) RETURN min(r.{fields["date"]}) AS earliest',{})
    if not source_range or not source_range[0].get("earliest"):
        raise ValueError("Missing inbound history coverage")
    native.write_json(r04,dict(**common,complete_batches=complete,records=records,
        coverage_from=source_range[0]["earliest"]))
    native.write_json(r05,dict(**common,receipts=receipts))
    out=args.output / "sales.json"
    sales.run(SimpleNamespace(mode="build",input=args.inventory,r04=r04,r05=r05,output=out))
    results = sales.read(out)["rows"]
    expected = {(row["source_id"], rule) for row in inventory["rows"] for rule in ("R04", "R05")}
    actual = {(row["source_id"], row["rule_id"]) for row in results}
    if len(results) != len(expected) or actual != expected:
        raise ValueError("Sales output does not cover the exact inventory source IDs")
    native.write_json(args.output/"failures.json",failures)
    print("done",len(receipts),len(complete),len(records),"failures",len(failures),flush=True,file=sys.stderr)
    return bool(failures)

def host_query():
    sys.stdin.reconfigure(encoding="utf-8")
    sys.stdout.reconfigure(encoding="utf-8")
    lock = Lock()

    def invoke(request):
        with lock:
            print(json.dumps(request, ensure_ascii=False), flush=True)
            line = sys.stdin.readline()
            if not line:
                raise RuntimeError("DSH MCP channel closed")
            reply = json.loads(line)
            if "error" in reply:
                raise RuntimeError(reply["error"])
            return reply["result"]

    return invoke


if __name__=="__main__":
    cli=argparse.ArgumentParser()
    if sys.argv[1:2] == ["--dsh-host"]:
        for arg in ("inventory", "r05", "output"):
            cli.add_argument(arg, type=Path)
        cli.add_argument("--options", type=Path)
        raise SystemExit(execute(cli.parse_args(sys.argv[2:]), host_query()))
    for arg in ("inventory","context","client","r05","output"):
        cli.add_argument(arg,type=Path)
    cli.add_argument("--options",type=Path,help="业务已核实的销售字段映射及 ASN 字典")
    raise SystemExit(execute(cli.parse_args()))
