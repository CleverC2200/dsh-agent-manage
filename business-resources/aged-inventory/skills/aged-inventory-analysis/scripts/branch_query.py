"""Fetch fixed native BKN queries directly into validated, restartable local pages."""
import argparse
from collections import defaultdict
from datetime import date, timedelta
from hashlib import sha256
import importlib.util
import json
from pathlib import Path
import re
import sys

from branch_receipt import records
from coordinate import save
from r05_query import extract, limited_query, NETWORK, write_json


def batches(branch, inventory, options):
    by_key = defaultdict(set)
    quality = defaultdict(set)
    for row in inventory["rows"]:
        code = row["material_code"]
        if branch == "product":
            by_key[()].add(code)
        elif row.get("base"):
            if branch == "base":
                if row.get("production_date"):
                    month = date.fromisoformat(row["production_date"][:10]).strftime("%Y%m")
                    by_key[(row["base"],month)].add(code)
            elif row.get("quality_batch"):
                by_key[(row["base"],)].add(code)
                quality[row["base"],code].add(row["quality_batch"])
    for key, codes in sorted(by_key.items()):
        codes = sorted(codes)
        for n in range(0,len(codes),16):
            chunk = codes[n:n+16]
            batch = dict(codes=chunk)
            if branch != "product":
                batch["base"] = key[0]
            if branch == "base":
                batch.update(month=key[1],as_of_by_id=options.get("as_of_by_id",{}))
            if branch == "warehouse":
                batch.update(keys=[[code,q] for code in chunk for q in sorted(quality[key[0],code])],
                             unit=inventory["unit"], previous_snapshot=options["previous_snapshot"],
                             current_snapshot=inventory["snapshot"],quality_by_id=options.get("quality_by_id",{}),
                             coverage=options.get("coverage_by_base",{}).get(key[0],{}),
                             explained=options.get("explained_by_base",{}).get(key[0],{}))
            yield batch


def fetch(query, template, params, folder):
    folder.mkdir(parents=True,exist_ok=True)
    receipt = folder/"complete.json"
    if receipt.exists():
        try:
            existing = json.loads(receipt.read_bytes())
            records(existing,folder.parent.parent)
            return existing
        except (OSError,KeyError,TypeError,ValueError):
            # Rebuild this batch from the source. Other verified receipts remain reusable.
            pass
    where, projection = template.strip().split(" RETURN ")
    alias = re.match(r"MATCH \((\w+):",where)[1]
    projection = projection.split(" ORDER BY ")[0]
    count, = query(where+" RETURN count(*) AS n",params)
    total = int(count["n"])
    ids, pages, hashes = set(), [], {}
    cursor = None
    while len(ids) < total:
        cursor_clause = "" if cursor is None else f" AND {alias}.id > $cursor"
        p = params if cursor is None else dict(params,cursor=cursor)
        result = query(f"{where}{cursor_clause} RETURN {projection} ORDER BY {alias}.id LIMIT 500",p)
        if not result:
            raise ValueError("分页提前结束")
        for item in result:
            if item.get("id") is None or str(item["id"]) in ids:
                raise ValueError("明细缺少唯一主键")
            ids.add(str(item["id"]))
        cursor = result[-1]["id"]
        path = folder/f"page-{len(pages):04d}.json"
        write_json(path,dict(entries=result))
        pages.append(path.relative_to(folder.parent.parent).as_posix())
        hashes[pages[-1]] = sha256(path.read_bytes()).hexdigest()
    if len(ids) != total:
        raise ValueError("明细与独立计数不符")
    result = dict(pages=pages,total=total,page_hashes=hashes)
    save(receipt,result)
    return result


def main(argv=None):
    p=argparse.ArgumentParser()
    p.add_argument("branch",choices=("product","base","warehouse"))
    for n in ("inventory","template","work"):
        p.add_argument(n,type=Path)
    p.add_argument("--client",type=Path,required=True)
    p.add_argument("--context",type=Path,required=True)
    p.add_argument("--options",type=Path)
    a=p.parse_args(argv)
    raw=a.inventory.read_bytes()
    inv=json.loads(raw)
    opts=json.loads(a.options.read_bytes()) if a.options else {}
    digest=sha256(raw).hexdigest()
    template=a.template.read_text(encoding="utf-8-sig").strip()
    # Optional aliases must have been verified against this installation's schema.
    for name, attr in opts.get("extra_fields",{}).items():
        if (a.branch,name) not in {("base","as_of"),("warehouse","quality_batch")} or not re.fullmatch(r"[A-Za-z_]\w*",attr):
            raise ValueError("附加字段不在允许范围")
        alias = "c" if a.branch=="base" else "k"
        template=template.replace(" ORDER BY",f",{alias}.{attr} AS {name} ORDER BY")
    spec=importlib.util.spec_from_file_location("authorized_client",a.client)
    mod=importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    client=mod.BknClient()
    client.start()
    context=json.loads(a.context.read_bytes())
    def query(sql,params):
        return extract(limited_query(client,dict(kn_id=NETWORK,query=sql,parameters=params,
                                                response_format="json",bkn_context=context)))
    prefix=sha256((template+json.dumps(opts,sort_keys=True)).encode()).hexdigest()
    target=a.work/digest/a.branch/prefix
    target.mkdir(parents=True,exist_ok=True)
    output=dict(snapshot=inv["snapshot"],input_hash=digest,branch=a.branch,batches=[],failures=[])
    for i,batch in enumerate(batches(a.branch,inv,opts)):
        params={k:v for k,v in batch.items() if k in {"base","codes"}}
        if a.branch=="product":
            following=date.fromisoformat(inv["snapshot"])+timedelta(days=1)
            params["snapshot_end"]=following.isoformat()+"T00:00:00"
        if a.branch=="base":
            year,month=int(batch["month"][:4]),int(batch["month"][4:])
            params.update(month_start=f"{year:04d}-{month:02d}-01T00:00:00",
                          month_end=f"{year+(month==12):04d}-{month%12+1:02d}-01T00:00:00")
        try:
            if a.branch=="warehouse":
                for day in ("previous","current"):
                    day_params=dict(params,day=batch[day+"_snapshot"].replace("-",""))
                    batch[day]=fetch(query,template,day_params,target/str(i)/day)
            else:
                batch.update(fetch(query,template,params,target/str(i)/"detail"))
            output["batches"].append(batch)
        except Exception as exc:
            output["failures"].append(dict(batch=i,params=params,error=str(exc)[:300]))
    path=target/(a.branch+".manifest.json")
    save(path,output)
    if argv is not None:
        return path
    print(path)
    if output["failures"]:
        sys.exit(2)


if __name__ == "__main__":
    main()
