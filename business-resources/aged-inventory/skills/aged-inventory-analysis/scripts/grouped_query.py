"""Read group-level BKN evidence once and map it to an immutable inventory snapshot."""
import argparse
from collections import defaultdict
from datetime import date, timedelta
from decimal import Decimal
from hashlib import sha256
import importlib.util
import json
from pathlib import Path
import re
import sys
from time import perf_counter

from coordinate import save
from r05_query import NETWORK, extract, limited_query, write_json


class EvidenceQuery:
    def __init__(self,client,context,folder):
        self.client,self.context,self.folder=client,context,folder
        self.folder.mkdir(parents=True,exist_ok=True)

    def __call__(self,label,sql,params):
        key=sha256(json.dumps([sql,params],sort_keys=True).encode()).hexdigest()[:12]
        path=self.folder/f"{label}-{key}.json"
        if path.exists():
            saved=json.loads(path.read_bytes())
            if saved.get("query")!=sql or saved.get("parameters")!=params or not isinstance(saved.get("entries"),list):
                raise ValueError(f"{path.name} 中的查询或参数不匹配")
            if "entries_hash" in saved and saved["entries_hash"]!=self.entries_hash(saved["entries"]):
                raise ValueError(f"{path.name} 查询结果内容校验失败")
            return self.normalize_aliases(saved["entries"],sql),path.name
        split_hint=path.with_suffix(".split")
        if split_hint.exists():
            raise ValueError(f"{label} 输出过大，请拆批")
        if self.client is None:
            raise ValueError(f"缺少原始回执 {path.name}")
        start=perf_counter()
        result=limited_query(self.client,dict(kn_id=NETWORK,bkn_context=self.context,
                           query=sql,parameters=params,response_format="json"))
        if result.get("isError") or "error" in result:
            error=str(result.get("error") or result.get("content"))[:300]
            if label in ("cumulative","stock-both") and any(s in error.lower() for s in ("too large","terminal decode","truncated")):
                split_hint.write_text("split",encoding="ascii")
            raise ValueError(f"{label} 查询失败：{error}")
        if "result" in result and result["result"] is None:
            count_sql=sql.split(" RETURN ",1)[0]+" RETURN count(*) AS verified_rows"
            count_result=limited_query(self.client,dict(kn_id=NETWORK,bkn_context=self.context,
                               query=count_sql,parameters=params,response_format="json"))
            counts=extract(count_result)
            if len(counts)!=1 or int(counts[0]["verified_rows"])!=0:
                raise ValueError(f"{label} 结果为空且未通过独立零行校验")
            write_json(path,dict(query=sql,parameters=params,entries=[],zero_count=counts[0],elapsed_s=perf_counter()-start))
            return [],path.name
        try:
            entries=extract(result)
        except ValueError as exc:
            metadata={k:str(v)[:260] for k,v in result.items() if k not in {"bkn_receipt","entries","rows"}}
            raise ValueError(f"{label} 无法校验查询结果 {exc} {list(result)} {metadata}") from exc
        receipt=dict(query=sql,parameters=params,entries=entries,entries_hash=self.entries_hash(entries),
                     elapsed_s=perf_counter()-start)
        if result.get("bkn_receipt"):
            receipt["bkn_receipt"]=result["bkn_receipt"]
        write_json(path,receipt)
        print(label,len(entries),flush=True,file=sys.stderr)
        return self.normalize_aliases(entries,sql),path.name

    @staticmethod
    def entries_hash(entries):
        canonical=json.dumps(entries,default=str,sort_keys=True,separators=(",",":"))
        return sha256(canonical.encode()).hexdigest()

    @staticmethod
    def normalize_aliases(entries,sql):
        expected=set(re.findall(r"\sAS\s+(\w+)",sql,re.IGNORECASE))
        rows=[]
        for row in entries:
            clean={}
            for key,value in row.items():
                alias="".join(key.split())
                if alias not in expected or alias in clean:
                    raise ValueError("响应列名无法与查询的唯一别名对应")
                clean[alias]=value
            rows.append(clean)
        return rows


def candidate(row,rule,status,evidence,units=None,**more):
    return dict(source_id=row["source_id"],rule_id=rule,status=status,evidence=evidence,
                responsibility_units=units or [],**more)


def visible_first_receipts(groups, query):
    first = {code: min(str(item["first"]) for item in entries) for code, entries in groups.items()}
    found = defaultdict(list)
    def fetch(codes):
        parameters = {}
        conditions = []
        for i, code in enumerate(codes):
            day = date.fromisoformat(first[code][:10])
            parameters.update({f"c{i}":code, f"s{i}":day.isoformat()+"T00:00:00",
                               f"e{i}":(day+timedelta(days=1)).isoformat()+"T00:00:00"})
            conditions.append(f"(r.product_no=$c{i} AND r.storage_date>=datetime($s{i}) AND r.storage_date<datetime($e{i}))")
        sql = ("MATCH (r:入库记录) WHERE "+" OR ".join(conditions)+
               " RETURN r.product_no AS code,r.storage_date AS stored,r.ASH_type AS asn,r.id AS id ORDER BY r.storage_date,r.id LIMIT 401")
        rows, ref = query("first-visible-record", sql, parameters)
        if len(rows)>=401 and len(codes)>1:
            mid=len(codes)//2
            fetch(codes[:mid])
            fetch(codes[mid:])
            return
        for row in rows:
            if row.get("id") and row["code"] in codes and str(row["stored"])==first[row["code"]]:
                found[row["code"]].append((row["id"],row.get("asn"),ref))
    codes=sorted(first)
    for start in range(0,len(codes),12):
        fetch(codes[start:start+12])
    return found


def product(inv, query, options):
    snapshot = date.fromisoformat(inv["snapshot"])
    codes = sorted({row["material_code"] for row in inv["rows"]})
    groups = {}
    refs = {}
    for i in range(0, len(codes), 80):
        chunk = codes[i:i+80]
        entries, ref = query("first-asn", "MATCH (r:入库记录) WHERE r.product_no IN $codes"
                             " RETURN r.product_no AS code,min(r.storage_date) AS first,count(*) AS n LIMIT 401",
                             {"codes": chunk})
        for code in chunk:
            refs[code] = ref
        for entry in entries:
            code = entry["code"]
            if code not in chunk or code in groups:
                raise ValueError("首次入库查询返回重复或范围外的产品")
            if entry.get("first") and date.fromisoformat(str(entry["first"])[:10]) <= snapshot:
                groups[code] = [entry]
    receipts = visible_first_receipts(groups, query)
    results = []
    for row in inv["rows"]:
        code = row["material_code"]
        evidence = f"产品 {code}，快照 {snapshot}。"
        status = "gap"
        if code not in groups:
            evidence += "截至快照查无入库历史。"
        else:
            first = date.fromisoformat(str(groups[code][0]["first"])[:10])
            evidence += f"历史首次入库 {first}。"
            records = receipts[code]
            if records:
                rid, _, locator = records[0]
                evidence += f"首笔入库单据 {rid}，来源 {locator}。"
            try:
                produced = date.fromisoformat(str(row.get("production_date"))[:10])
            except ValueError:
                produced = None
            if not records:
                evidence += "首笔单据未核对。"
            if produced is None or produced > snapshot:
                evidence += "生产日期缺失或异常。"
            else:
                months = (produced.year-first.year)*12 + produced.month-first.month
                evidence += f"生产日期 {produced}，相差 {months} 个月。"
                if months < 0:
                    evidence += "生产月早于首次入库月，日期待核实。"
                elif months == 3:
                    evidence += "相差3个月，边界待确认。"
                elif records:
                    status = "hit" if months <= 2 else "miss"
        units = [row["product_group_cl"]] if status=="hit" and row.get("product_group_cl") else []
        if status=="hit" and not units:
            evidence += "品类待核实。"
        results.append(candidate(row,"R03",status,evidence+" 来源 "+refs[code]+"。",units))
        if code in groups:
            results[-1]["facts"] = dict(first=first.isoformat(), document=str(records[0][0]) if records else None)
    by_code = defaultdict(list)
    for row, result in zip(inv["rows"], results):
        by_code[row["material_code"]].append(result)
    for i in range(0, len(codes), 80):
        chunk = codes[i:i+80]
        entries, ref = query("product-category", "MATCH (p:产品主数据) WHERE p.product_no IN $codes "
                             "RETURN DISTINCT p.product_no AS code,p.product_group AS category,"
                             "p.product_name AS product_name LIMIT 401",
                             {"codes": chunk})
        if len(entries) >= 401:
            raise ValueError("产品主数据品类查询可能截断")
        categories = defaultdict(set)
        names = defaultdict(set)
        for entry in entries:
            if entry["code"] not in chunk:
                raise ValueError("产品主数据返回范围外物料")
            category = str(entry.get("category") or "").strip()
            if category and category.lower() != "null":
                categories[entry["code"]].add(category)
            name = str(entry.get("product_name") or "").strip()
            if name and name.lower() != "null":
                names[entry["code"]].add(name)
        for code in chunk:
            values = sorted(categories[code])
            for result in by_code[code]:
                if len(names[code]) == 1:
                    result["product_name"] = next(iter(names[code]))
                if len(values) == 1:
                    result["product_category"] = values[0]
                if result["status"] != "hit" or result["responsibility_units"]:
                    continue
                if len(values) == 1:
                    result["responsibility_units"] = values
                    result["evidence"] = result["evidence"].replace("品类待核实。","")
                note = "、".join(values) if values else "未查到非空品类"
                result["evidence"] += f" 产品主数据 {code}，品类 {note}，来源 {ref}。"
    return results


def base(inv,query,options):
    needed={(r["base"],r["material_code"],r["production_date"][:7]) for r in inv["rows"]
            if r.get("base") and r.get("material_code") and r.get("production_date")}
    groups=[]
    records=defaultdict(list)
    refs={}
    where="MATCH (c:产销存记录) WHERE c.the_date <= $snapshot"
    keys=sorted(needed)
    for i in range(0,len(keys),100):
        by_group=defaultdict(list)
        for b,code,m in keys[i:i+100]:
            by_group[b,m].append(code)
        clauses=[]
        args=dict(snapshot=inv["snapshot"])
        for n,((b,m),codes) in enumerate(by_group.items()):
            last=date.fromisoformat(m+"-01")
            end=date(last.year+(last.month==12),last.month%12+1,1)
            args.update({f"b{n}":b,f"m{n}":m+"-01T00:00:00",f"e{n}":end.isoformat()+"T00:00:00",f"c{n}":codes})
            clauses.append(f"(c.base=$b{n} AND c.date >= datetime($m{n}) AND c.date < datetime($e{n}) AND c.sap_no IN $c{n})")
        scoped=where+" AND ("+" OR ".join(clauses)+")"
        part,ref=query("latest",scoped+" RETURN c.base AS base,c.sap_no AS code,c.date AS month,max(c.the_date) AS cutoff,count(*) AS n LIMIT 201",args)
        expected=set(keys[i:i+100])
        returned={(r["base"],r["code"],r["month"][:7]) for r in part}
        if len(returned)!=len(part) or not returned<=expected:
            raise ValueError("分组返回超出查询范围")
        groups.extend(part)
        for key in keys[i:i+100]:
            refs[key]=[ref]
        if not part:
            continue
        by_version=defaultdict(list)
        for r in part:
            by_version[r["base"],r["month"][:7],r["cutoff"]].append(r["code"])
        selections=[]
        p={}
        for n,((b,m,cutoff),codes) in enumerate(by_version.items()):
            last=date.fromisoformat(m+"-01")
            end=date(last.year+(last.month==12),last.month%12+1,1)
            p.update({f"b{n}":b,f"m{n}":m+"-01T00:00:00",f"e{n}":end.isoformat()+"T00:00:00",f"c{n}":codes,f"d{n}":cutoff})
            selections.append(f"(c.base=$b{n} AND c.date >= datetime($m{n}) AND c.date < datetime($e{n}) AND c.sap_no IN $c{n} AND c.the_date=$d{n})")
        filtered="MATCH (c:产销存记录) WHERE "+" OR ".join(selections)
        projection=(" RETURN c.id AS id,c.base AS base,c.sap_no AS code,c.date AS month,c.the_date AS cutoff,"
                    "c.monthly_production AS pa,c.plan_correct_version AS pp,c.sales_shipments AS sa,"
                    "c.sales_plan_ajustment AS sp LIMIT 401")
        def details(codes, split=False):
            sql=filtered
            values=p
            if split:
                sql="MATCH (c:产销存记录) WHERE ("+" OR ".join(selections)+") AND c.sap_no IN $detail_codes"
                values=dict(p,detail_codes=codes)
            try:
                data,rref=query("cumulative",sql+projection,values)
                if len(data)>400:
                    raise ValueError("有效版本明细需要拆批")
            except ValueError as exc:
                if len(codes)<2 or not any(s in str(exc).lower() for s in ("decode","timeout","过大","拆批","too large","缺少原始回执","truncat")):
                    raise
                half=len(codes)//2
                details(codes[:half],True)
                details(codes[half:],True)
                return
            for r in data:
                key=r["base"],r["code"],r["month"][:7]
                if key not in returned or r["code"] not in codes or not r.get("id"):
                    raise ValueError("有效版本明细缺少业务键或来源 ID")
                if rref not in refs[key]:
                    refs[key].append(rref)
                records[key].append(r)
        details(sorted({r["code"] for r in part}))
    latest={(r["base"],r["code"],r["month"][:7]):r["cutoff"] for r in groups}
    results=[]
    for row in inv["rows"]:
        key=row.get("base"),row["material_code"],(row.get("production_date") or "")[:7]
        parts=records[key]
        prefix=f"基地、物料、生产月 {key}，有效日期 {latest.get(key)}"
        units=[]
        status="gap"
        if len(parts)==1 and parts[0]["cutoff"]==latest.get(key):
            r=parts[0]
            evidence=f"{prefix}，记录 {r['id']}，生产 {r['pa']}/{r['pp']}、销售 {r['sa']}/{r['sp']}。"
            try:
                pa,pp,sa,sp=(Decimal(str(r[k])) for k in ("pa","pp","sa","sp"))
                if not all(v.is_finite() for v in (pa,pp,sa,sp)) or min(pp,sp)<=0:
                    raise ValueError()
                hit=pa*sp-sa*pp>Decimal("0.2")*pp*sp
                evidence+=f"达成率相差 {(pa/pp-sa/sp)*100:.2f} 个百分点。"
                status="hit" if hit else "miss"
                if hit: units=[key[0]]
            except (ArithmeticError,ValueError):
                evidence+="计划分母或实际值待核实。"
        else:
            evidence=f"{prefix}，有效累计版本 {len(parts)} 条，缺失或版本有冲突。"
        results.append(candidate(row,"R06",status,evidence+" 来源 "+"、".join(refs.get(key,[]))+"。",units))
        if len(parts)==1 and parts[0]["cutoff"]==latest.get(key):
            results[-1]["facts"] = {k:str(parts[0][k]) for k in ("pa","pp","sa","sp","cutoff","id")}
    return results


def warehouse(inv,query,options):
    if not options.get("previous_snapshot"):
        return [candidate(row,"R07","gap","缺少上个自然月可比快照，无法核对两期库存。") for row in inv["rows"]]
    days=[options["previous_snapshot"],inv["snapshot"]]
    before,now=map(date.fromisoformat,days)
    if (now.year-before.year)*12+now.month-before.month!=1:
        raise ValueError("R07 必须比较上个自然月的可比快照")
    quality=options.get("extra_fields",{}).get("quality_batch")
    if not isinstance(quality,str) or not re.fullmatch(r"[A-Za-z_]\w*",quality):
        return [candidate(row,"R07","gap","库存对象的质检批次字段映射尚未核实。") for row in inv["rows"]]
    amounts,earliest={},{}
    references=defaultdict(list)
    requested=sorted({r["quality_batch"] for r in inv["rows"] if r.get("quality_batch")})
    dayargs=[d.replace("-","") for d in days]
    factory = "MATCH (k:库存记录) WHERE k.warehouse_type IN ['01','02'] AND "
    coverage_query = (factory + "k.real_date IN $days "
                      "RETURN k.real_date AS day,k.base AS base,count(*) AS n,sum(k.live_qty) AS qty LIMIT 200")
    scopes,ref=query("snapshot-coverage-both",coverage_query,dict(days=dayargs))
    if not any(str(row["day"]) == dayargs[0] and int(row["n"]) > 0 for row in scopes):
        dates, date_ref = query("previous-snapshot-dates",
            factory + "k.real_date >= $start AND k.real_date < $end "
            "RETURN DISTINCT k.real_date AS day ORDER BY day LIMIT 32",
            dict(start=before.strftime("%Y%m")+"01",end=now.strftime("%Y%m")+"01"))
        candidates = [date.fromisoformat(str(row["day"])) for row in dates]
        if not candidates:
            return [candidate(row,"R07","gap",f"上个自然月没有可比快照。来源 {date_ref}。") for row in inv["rows"]]
        closest = min(candidates,key=lambda day:(abs((day-before).days),day))
        days[0], dayargs[0] = closest.isoformat(), closest.strftime("%Y%m%d")
        scopes,ref=query("snapshot-coverage-both",coverage_query,dict(days=dayargs))
    if len(scopes)>=200:
        raise ValueError("全仓独立汇总截断")
    for d in days:
        by_base={r["base"]:int(r["n"]) for r in scopes if str(r["day"])==d.replace("-","")}
        amounts[d]=(by_base,defaultdict(dict),set())
    prefix=factory + f"k.real_date IN $days AND k.{quality} IN $batches"
    projection=(f" RETURN k.real_date AS day,k.base AS base,k.product_no AS code,k.{quality} AS batch,k.warehouse_no AS wh,"
                "sum(k.live_qty) AS qty,count(*) AS n,count(k.live_qty) AS nn LIMIT 401")
    observed=defaultdict(lambda:[0,Decimal(0)])
    def fetch_part(keys):
        args=dict(days=dayargs,batches=keys)
        try:
            values,detail=query("stock-both",prefix+projection,args)
            if len(values)>400:
                raise ValueError("组数超出单批")
        except ValueError as exc:
            if len(keys)==1 or not any(s in str(exc).lower() for s in ("decode","timeout","拆批","超出","too large","缺少原始回执","truncat")):
                raise
            half=len(keys)//2
            fetch_part(keys[:half])
            fetch_part(keys[half:])
            return
        # A terminal relay can add whitespace inside an otherwise valid JSON
        # string. A count and a sum cannot detect a misattributed business key.
        suspect=set()
        for row in values:
            if row.get("batch") not in keys:
                raise ValueError("库存分组返回了其他质检批次")
            if any(any(char.isspace() for char in str(row.get(k) or "")) for k in ("base","code","batch","wh","day")):
                suspect.add(row["batch"])
        if suspect:
            if len(keys)==1:
                raise ValueError(f"单批原始查询仍返回含空白的业务键，需核对来源：{keys[0]}")
            for batch in sorted(suspect):
                fetch_part([batch])
            values=[r for r in values if r["batch"] not in suspect]
        for batch in keys:
            if batch not in suspect:
                references[batch].append(detail)
        for r in values:
            ds=str(r["day"])
            d=next(d for d in days if d.replace("-","")==ds)
            key=r["base"],r["code"],r["batch"]
            if r["batch"] not in keys:
                raise ValueError("库存分组批次不匹配")
            groups,invalid=amounts[d][1:]
            observed[d][0]+=int(r["n"])
            observed[d][1]+=Decimal(str(r["qty"] or 0))
            if not r["wh"] or int(r["nn"])!=int(r["n"]) or r["qty"] is None or Decimal(str(r["qty"]))<0:
                invalid.add(key)
            elif r["wh"] in groups[key]:
                raise ValueError("库存分组重复")
            else:
                groups[key][r["wh"]]=Decimal(str(r["qty"]))
    for i in range(0,len(requested),64):
        fetch_part(requested[i:i+64])
    totals=defaultdict(lambda:[0,Decimal(0)])
    for i in range(0,len(requested),160):
        rows,check=query("stock-count",prefix+" RETURN k.real_date AS day,count(*) AS n,sum(k.live_qty) AS qty",dict(days=dayargs,batches=requested[i:i+160]))
        for batch in requested[i:i+160]:
            references[batch].append(check)
        for r in rows:
            d=next(d for d in days if d.replace("-","")==str(r["day"]))
            totals[d][0]+=int(r["n"])
            totals[d][1]+=Decimal(str(r["qty"] or 0))
    if totals!=observed:
        raise ValueError("两期数量、行数独立对账未通过")
    day=days[0].replace("-","")
    code_groups=sorted({code for base,code,batch in amounts[days[1]][1] if code
                        and not sum(amounts[days[0]][1][base,code,batch].values())})
    earliest={}
    earliest_timeouts=set()
    for i in range(0,len(code_groups),64):
        codes=code_groups[i:i+64]
        sql=(factory + "k.real_date = $day AND k.live_qty > 0 AND k.product_no IN $codes "
             "RETURN k.base AS base,k.product_no AS code,min(k.production_date) AS first,count(*) AS n,"
             "count(k.production_date) AS nd LIMIT 401")
        try:
            raw,src=query("previous-earliest",sql,dict(day=day,codes=codes))
        except (TimeoutError,ValueError) as exc:
            if not isinstance(exc,TimeoutError) and not any(s in str(exc).lower() for s in ("timeout","timed out","超时")):
                raise
            earliest_timeouts.update(codes)
            continue
        if len(raw)>400:
            raise ValueError("上期日期分组超出单批")
        for r in raw:
            if r["code"] not in code_groups[i:i+64]:
                raise ValueError("上期最早生产日期返回了范围外的物料编码")
            if r.get("first") and int(r["n"])==int(r["nd"]):
                earliest_day=date.fromisoformat(str(r["first"])[:10]).isoformat()
                earliest[r["base"],r["code"]]=(earliest_day,src)
    previous,current=[amounts[d] for d in days]
    results=[]
    for r in inv["rows"]:
        key=(r.get("base"),r["material_code"],r.get("quality_batch"))
        wh=r.get("warehouse_no") or r.get("warehouse_code")
        evidence=f"比较 {days[0]} 至 {days[1]}，基地产品质检批次 {key}，仓库编码 {wh}。"
        source=" 来源 "+"、".join([ref,*references[key[2]]])+"。"
        if not all(key) or not wh or any(key in pair[2] or not pair[0].get(key[0]) for pair in (previous,current)):
            results.append(candidate(r,"R07","gap",evidence+"基地产生的快照、关联键或数量不完整。"+source))
            continue
        pv,cv=previous[1][key],current[1][key]
        p,c=pv.get(wh,Decimal(0)),cv.get(wh,Decimal(0))
        total_prev=sum(pv.values())
        net=sum(cv.values())-total_prev
        gain=c-p
        quantities=dict(previous_qty=format(p,"f"),current_qty=format(c,"f"))
        evidence+=(f"BKN 工厂仓全货龄快照中该基地上期 {previous[0][key[0]]} 条、本期 {current[0][key[0]]} 条；"
                   f"同仓上期 {p}，本期 {c}，基地工厂仓净增 {net}。")
        if c<Decimal(str(r["live_qty"])):
            results.append(candidate(r,"R07","gap",evidence+"本期全货龄库存与输入不一致。"+source))
            continue
        status="miss"
        if net>0 and gain>0:
            status="hit"
            if total_prev==0:
                first,earliest_source=earliest.get(key[:2],(None,None))
                if not first or not r.get("production_date") or r["production_date"][:10]>=first:
                    status="gap"
                evidence+=f"同基地同品上期最早日期 {first}。"
                if key[1] in earliest_timeouts:
                    evidence+="上期最早生产日期取证超时，保留已核实的两期数量。"
                if earliest_source: source+=earliest_source+"。"
        if status=="hit":
            deduction=options.get("explained",{}).get(key[0],{}).get(key[1],{}).get(key[2],{})
            if deduction:
                if not deduction.get("locator"):
                    raise ValueError("仓库已解释量缺少来源凭据")
                explained={w:Decimal(str(q)) for w,q in deduction["by_warehouse"].items()}
                if any(not q.is_finite() or q<0 for q in explained.values()) or sum(explained.values())!=Decimal(str(deduction["qty"])):
                    raise ValueError("仓库已解释量未对平")
                net-=sum(explained.values())
                gain-=explained.get(wh,0)
                evidence+=f"按 {deduction['locator']} 扣除已解释量，剩余基地净增 {net}、同仓净增 {gain}。"
                if net<=0 or gain<=0:
                    status="miss"
            if status=="hit":
                evidence+="可比快照的剩余净增按仓承担，同一增量只分配一次。"
        if inv.get("unit") in (None,"","未核实","未知"):
            evidence+="两期数量沿用库存字段原值，数量单位待核实。"
        results.append(candidate(r,"R07",status,evidence+source,[r["warehouse_name"]] if status=="hit" and r.get("warehouse_name") else [],warehouse_quantities=quantities))
        results[-1]["facts"] = dict(previous=days[0], net=format(sum(cv.values())-total_prev,"f"))
        if status=="hit":
            results[-1]["unexplained_pool"]=dict(key=json.dumps(key,ensure_ascii=False),
                unit=inv.get("unit"),qty=format(net,"f"),warehouse_key=wh,warehouse_qty=format(gain,"f"))
    return results


class HostReader:
    def tool(self, name, arguments):
        if name != "run_cypher":
            raise ValueError("unexpected tool")
        request = {key: value for key, value in arguments.items() if key != "bkn_context"}
        print(json.dumps(request, ensure_ascii=False), flush=True)
        line = sys.stdin.readline()
        if not line:
            raise RuntimeError("DSH MCP channel closed")
        reply = json.loads(line)
        if "error" in reply:
            raise ValueError(reply["error"])
        return reply["result"]


def host_main(argv):
    parser = argparse.ArgumentParser()
    parser.add_argument("branch", choices=("product", "base", "warehouse"))
    parser.add_argument("inventory", type=Path)
    parser.add_argument("folder", type=Path)
    parser.add_argument("--options", type=Path)
    args = parser.parse_args(argv)
    sys.stdin.reconfigure(encoding="utf-8")
    sys.stdout.reconfigure(encoding="utf-8")
    raw = args.inventory.read_bytes()
    inv = json.loads(raw)
    inv["snapshot"] = date.fromisoformat(inv["snapshot"]).isoformat()
    digest = sha256(raw).hexdigest()
    options = json.loads(args.options.read_bytes()).get(args.branch, {}) if args.options else {}
    if args.branch == "warehouse":
        day = date.fromisoformat(inv["snapshot"])
        last = day.replace(day=1) - timedelta(days=1)
        previous = last.replace(day=min(day.day, last.day))
        options.setdefault("previous_snapshot", previous.isoformat())
        options.setdefault("extra_fields", {"quality_batch": "batch"})
    query = EvidenceQuery(HostReader(), {}, args.folder / "evidence" / digest / args.branch)
    rows = {"product": product, "base": base, "warehouse": warehouse}[args.branch](inv, query, options)
    expected = [str(row["source_id"]) for row in inv["rows"]]
    actual = [str(row["source_id"]) for row in rows]
    if len(set(expected)) != len(expected) or sorted(actual) != sorted(expected):
        raise ValueError("分支回执未完整覆盖输入库存")
    save(args.folder / (args.branch + ".json"), dict(input_hash=digest, snapshot=inv["snapshot"],
         branch=args.branch, rows=rows))


def main(argv=None):
    p=argparse.ArgumentParser()
    p.add_argument("branch",choices=("product","base","warehouse"))
    for n in ("inventory","folder","client","context","options"):
        p.add_argument(n,type=Path)
    p.add_argument("--cached-only",action="store_true",help="只从已绑定本任务的原始回执重新生成结果")
    a=p.parse_args(argv)
    data=a.inventory.read_bytes()
    digest=sha256(data).hexdigest()
    inv=json.loads(data)
    client=None
    context={}
    if not a.cached_only:
        spec=importlib.util.spec_from_file_location("bkn_client",a.client)
        mod=importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        client=mod.BknClient()
        client.start()
        context=json.loads(a.context.read_bytes())
    q=EvidenceQuery(client,context,a.folder/"evidence"/digest/a.branch)
    rows=globals()[a.branch](inv,q,json.loads(a.options.read_bytes()).get(a.branch,{}))
    save(a.folder/(a.branch+".json"),dict(input_hash=digest,snapshot=inv["snapshot"],branch=a.branch,rows=rows))
    print("complete",a.branch,len(rows))


if __name__=="__main__":
    if sys.argv[1:2] == ["--dsh-host"]:
        host_main(sys.argv[2:])
    else:
        main()
