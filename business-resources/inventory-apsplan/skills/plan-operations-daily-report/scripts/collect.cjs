'use strict'
const {periods}=require('./periods.cjs')
const {group,mapModel,mapFields,number}=require('./groups.cjs')
const ontime=require('./ontime.cjs')
const models={
  订单满足率:'workbench_fulfillment_qa',准交率:'workbench_ontime_qa',
  '60天以上货龄占比':'workbench_stock_age_qa',可发货天数:'workbench_stock_turnover_qa',
  作废率:'workbench_cancellation_qa',改单率:'workbench_amendment_qa'
}
const parse=x=>typeof x==='string'?JSON.parse(x):x
const requireOk=(x,code)=>{if(!x)throw Error(code)}
const codes=new Set(['模型字段不全','数据批次不一致','分页不完整','快照日不符','查询告警','分组口径不可加','全国值校验失败','明细重复','汇总与明细不符','物料字典缺失','准交去重失败','数据缺失','口径版本不一致','授权范围变化'])
const safeCode=e=>String(e?.code||e?.message||'').match(/\b(?:DATA_QUERY|CUBE|GEA|AI_GATEWAY|MCP|QUERY|INVALID|SEMANTIC|METRIC|MODEL|MEMBER|ERR)_[A-Z_]{2,52}\b/)?.[0]
const reason=e=>codes.has(e?.message)?e.message:
 /CUBE_UNAVAILABLE/.test(e?.message)?'Cube 暂不可用':
 /GEA_TURN_STOPPED/.test(e?.message)?'网关暂停本轮查询':
 /GENERATION_MISMATCH|GENERATION_CHANGED/.test(e?.message)?'数据批次不一致':
 /TIMEOUT|ETIMEDOUT|超时/i.test(e?.message)?'查询超时':
 /PERMISSION|SCOPE|FORBIDDEN|AUTH|权限/i.test(e?.message)?'授权范围变化':
 /TOO_LARGE|超限/i.test(e?.message)?'单页超限':
 e instanceof SyntaxError?'数据格式异常':safeCode(e)||({TypeError:'字段类型异常',AssertionError:'基础量校验失败',ReferenceError:'程序引用异常'}[e?.name]||'取数或校验失败')
const measures=['numerator_final','denominator_final','value_final']
const salesKeys=['region_name','province_name','sales_region']
const materialKeys=['base_name','category_name','sku_code']
const equal=(a,b)=>Math.abs(a-b)<=1e-7*Math.max(1,Math.abs(b))
const statuses={健康:'达标',达标:'达标',预警:'未达',严重:'未达',未达:'未达',未达标:'未达'}
const stockMetric=k=>k==='60天以上货龄占比'||k==='可发货天数'
const salesMetric=k=>k==='作废率'||k==='改单率'
function batchKey(raw){
 if(typeof raw!=='string')return raw
 const parts=/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})(?:\.(\d{1,9}))?$/.exec(raw)
 if(!parts)return raw
 return parts[1]+'T'+parts[2]+'.'+(parts[3]||'').padEnd(9,'0')
}
const sameBatch=(a,b)=>batchKey(a)===batchKey(b)

function bind(model,response){
 const b=response.semanticModel?.find(x=>x.name===model)
 requireOk(b,'模型字段不全')
 const fields=new Map([...b.dimensions,...(b.measures||[])].map(x=>[x.name,x.aliasMember||x.name]))
 const field=k=>model+'.'+k
 const has=k=>fields.has(field(k))
 const read=(row,k)=>row[fields.get(field(k))]??row[field(k)]??row[k]
 const meta=b.meta||{}
 const contract=meta.reconciliation?.contract
 return {model,field,has,read,version:meta.model_revision,additive:contract?.grouping?.additive}
}

function national(name,r,range){
 const info=parse(r.metric_result)||{}
 const detail=info.current||info
 const generation=info.dataset_generation??r.dataset_generation
 requireOk(typeof generation==='string'&&generation.trim(),'数据批次不一致')
 if(r.dataset_generation&&info.dataset_generation)requireOk(sameBatch(r.dataset_generation,info.dataset_generation),'数据批次不一致')
 const stock=stockMetric(name),days=name==='可发货天数'
 const snapshot=info.snapshotDate??detail.snapshotDate??r.snapshot_date
 if(stock)requireOk(snapshot===range[1],'快照日不符')
 const n=number(r.numerator_final),d=number(r.denominator_final),value=number(r.value_final)
 requireOk(d>0&&(days||n<=d)&&equal(n/d*(days?1:100),value),'全国值校验失败')
 if(detail.value!=null)requireOk(equal(number(detail.value),value),'全国值校验失败')
 const sample=parse(r.sample??info.sample??detail.sample)
 const pending=r.pending_final??detail.pending
 const partial=!!info.provisional||/仅可判定样本|非全量/.test(String(info.scope))||
   (name!=='准交率'&&!!sample&&sample.known<sample.total)
 const raw=String(r.target??detail.target??'').trim()
 const target=raw.match(/^(?:全国\s*)?([<>≤≥]=?\s*\d+(?:\.\d+)?(?:%|天)?)/)?.[1]||null
 const status=target?statuses[r.status??detail.status]||'待确认':'待确认'
 return {range,value,generation,snapshot,numerator:n,denominator:d,pending:pending==null?null:number(pending),
   sample:partial,coverage:sample?.coverage==null?null:number(sample.coverage),target,status}
}

async function collect(day,call,signal,cache=new Map()){
 const period=periods('daily',day)
 const report={day:period.day,cadence:'daily',scope:'全国',example:false,metrics:{},source:'GEA Cube'}
 const gaps=[],receipts=[],bindings=new Map(),verifyModels=new Set(),pinIssues=new Set()
 let generation,version,calls=0,retries=0,hits=0
 async function fetch(method,args){
  for(let attempt=0;;attempt++){
   signal.throwIfAborted()
   try{
    calls++
    const response=parse(await call(method,args,signal))
    signal.throwIfAborted()
    if(response?.status==='error'||response?.isError||response?.error||response?.code&&!response?.semanticModel&&!response?.datasets)throw Error(response.code||response.error?.code||'QUERY_FAILED')
    return response
   }catch(e){
    signal.throwIfAborted()
    if(attempt>=1||!/TIMEOUT|NETWORK|ECONNRESET|ETIMEDOUT|TEMPORAR|超时|\b50[234]\b/i.test(e.message))throw e
    retries++
   }
  }
 }
 async function inspect(model){
  if(!bindings.has(model))bindings.set(model,bind(model,await fetch('inspect_cube_model',{model,limit:50})))
  return bindings.get(model)
 }
 async function query(b,name,q,keys,{partial=false,pin=false,fresh=false}={}){
  const query=structuredClone(q)
  if(pin&&b.has('expected_generation'))query.filters=[...(query.filters||[]),{member:b.field('expected_generation'),operator:'equals',values:[generation]}]
  const key=JSON.stringify([b.model,b.version,generation,name,query])
  if(!fresh&&cache.has(key)){hits++;const saved=cache.get(key);receipts.push(saved.receipt);return saved}
  const request=q=>fetch('query_business_data',{action:'query',response_mode:'inline_complete',queries:[{name,query:q}]})
  let res
  try{res=await request(query)}
  catch(e){
   signal.throwIfAborted()
   const label=reason(e)
   const filter=query.filters?.find(f=>f.member===b.field('expected_generation'))
   if(!filter||!/取数或校验失败|INVALID|UNSUPPORTED|ARGUMENT|BAD_REQUEST|QUERY_FAILED|VALIDATION|PARAMETER|FILTER|MEMBER_NOT_PUBLISHED|GEA_MCP_TOOL_ERROR/.test(label))throw e
   verifyModels.add(b.model)
   pinIssues.add(label)
   const other=query.filters.filter(f=>f!==filter)
   if(other.length)query.filters=other
   else delete query.filters
   retries++
   res=await request(query)
   fresh=true
  }
  requireOk(!res.pageScope,'授权范围变化')
  const page=res.datasets?.[0]
  requireOk(res.datasets?.length===1&&page.name===name&&Array.isArray(page.rows),'数据缺失')
  const total=page.totalRowCount??page.total
  requireOk(Number.isSafeInteger(total)&&total>=0&&page.offset===query.offset&&page.rowCount===page.rows.length&&
    page.rows.length<=query.limit&&page.offset+page.rows.length<=total&&page.hasMorePages===(page.offset+page.rows.length<total),'分页不完整')
  const warnings=page.warnings||[]
  requireOk(page.dataStatus==='ok'&&!warnings.length||partial&&page.dataStatus==='partial'&&warnings.length&&warnings.every(w=>w.code==='METRIC_VALUE_UNAVAILABLE'),'查询告警')
  const meta=page.modelContext?.[0]?.meta
  if(meta?.model_revision&&b.version)requireOk(meta.model_revision===b.version,'口径版本不一致')
  const rows=page.rows.map(row=>{
   const batch=keys.includes('metric_result')?parse(b.read(row,'metric_result'))?.dataset_generation??b.read(row,'dataset_generation'):b.read(row,'dataset_generation')
   if(generation&&batch)requireOk(sameBatch(batch,generation),'数据批次不一致')
   return Object.fromEntries(keys.map(k=>[k,b.read(row,k)]))
  })
  const receipt={name,offset:query.offset,total,count:rows.length,range:query.timeDimensions?.[0]?.dateRange,
    version:b.version,fingerprint:page.queryFingerprint,checksum:page.checksum,partial:page.dataStatus==='partial'}
  const result={rows,total,receipt,more:page.hasMorePages}
  receipts.push(receipt)
  if(!fresh)cache.set(key,result)
  return result
 }
 async function summary(name,b,range,kind){
  const dims=['unit','target','status','sample','dataset_generation','metric_result'].filter(b.has)
  const nums=measures.concat(name!=='可发货天数'&&b.has('pending_final')?['pending_final']:[])
  requireOk(['stat_time',...nums].every(b.has)&&(b.has('dataset_generation')||b.has('metric_result')),'模型字段不全')
  const q={dimensions:dims.map(b.field),measures:nums.map(b.field),timeDimensions:[{dimension:b.field('stat_time'),dateRange:range}],offset:0,limit:1}
  const pin=!!generation&&kind!=='verify'&&b.has('expected_generation')&&!verifyModels.has(b.model)
  const data=await query(b,b.model+'_'+kind,q,[...dims,...nums],{pin,fresh:!pin})
  requireOk(data.total===1,'数据缺失')
  const item=national(name,data.rows[0],range)
  generation??=item.generation
  requireOk(sameBatch(generation,item.generation),'数据批次不一致')
  return item
 }
 async function pages(b,keys,range,partial=false){
  const dict=b.model===mapModel,cols=dict?keys:[...keys,...measures]
  requireOk(cols.every(b.has),'模型字段不全')
  const dimensions=keys.map(b.field),rows=[],seen=new Set()
  let total,hasWarning=false,limit=dict?1000:4000
  do{
   const q={dimensions,order:dimensions.map(k=>[k,'asc']),limit,offset:rows.length}
   if(!dict)Object.assign(q,{measures:measures.map(b.field),timeDimensions:[{dimension:b.field('stat_time'),dateRange:range}]})
   let part
   const verify=!dict&&(verifyModels.has(b.model)||!b.has('expected_generation'))
   try{part=await query(b,b.model+'_groups',q,cols,{partial,pin:!dict&&!verify,fresh:verify})}
   catch(e){
    signal.throwIfAborted()
    if(limit<=500||reason(e)!=='单页超限')throw e
    limit/=2
    retries++
    continue
   }
   total??=part.total
   requireOk(total===part.total&&part.rows.length&&total<=200000,'分页不完整')
   hasWarning||=part.receipt.partial
   for(const r of part.rows){
    const key=JSON.stringify(keys.map(k=>r[k]))
    requireOk(!seen.has(key),'明细重复')
    seen.add(key)
    rows.push(r)
   }
  }while(total==null||rows.length<total)
  return {complete:true,range,total,rows,hasWarning}
 }
 const fail=(name,stage,e)=>{
  signal.throwIfAborted()
  const message=reason(e)
  gaps.push({name,stage,reason:message})
  return message
 }
 for(const [name,model] of Object.entries(models)){
  const stock=stockMetric(name),range=stock?period.stock:period.orders
  const m=report.metrics[name]={range,value:null,complete:false,rows:[],dimension:salesMetric(name)?'大区 → 省区 → 销售组':'基地 → 品类 → 物料组'}
  try{
   const b=await inspect(model)
   version??=b.version
   requireOk(b.version&&version===b.version,'口径版本不一致')
   Object.assign(m,await summary(name,b,range,'current'))
  }catch(e){m.reason=fail(name,'全国',e);continue}
 }
 if(!generation||!Object.values(report.metrics).some(m=>m.value!=null)){
  const err=Error('数据缺失')
  err.dailyGaps=gaps
  throw err
 }
 let dict
 if(Object.entries(report.metrics).some(([name,m])=>!salesMetric(name)&&m.value!=null)){
  try{dict=await pages(await inspect(mapModel),mapFields)}catch(e){fail('物料组','字典',e)}
 }
 for(const [name,m] of Object.entries(report.metrics)){
  if(m.value==null)continue
  const b=bindings.get(models[name]),stock=stockMetric(name),sales=salesMetric(name)
  try{
   const previousRange=stock?period.stockBaseline:period.baseline
   const previous=await summary(name,b,previousRange,'baseline')
   Object.assign(m,{previousRange,previous:previous.value,comparable:!m.sample&&!previous.sample})
  }catch(e){fail(name,'比较期',e)}
  try{
   requireOk(sales||dict,'物料字典缺失')
   const data=await pages(b,sales?salesKeys:materialKeys,m.range,stock)
   let result
   if(name==='准交率'){
    const expectedGeneration=b.has('expected_generation')&&!verifyModels.has(b.model)
    const plan=ontime.plan({day:period.day,generation,data,dict,expectedGeneration})
    const replies=[]
    for(const request of plan.queries){
     const page=await query(b,request.name,request.query,['base_name',...measures],{fresh:!expectedGeneration})
     replies.push({...request,generation,rows:page.rows,totalRowCount:page.total,hasMorePages:page.more})
    }
    result=ontime.resolve(plan,replies)
    requireOk(result.complete,'准交去重失败')
   }else{
    if(!sales)requireOk(stock?b.additive!==false:b.additive===true,'分组口径不可加')
    let mismatch=false
    if(!sales){
     const sum=k=>data.rows.reduce((s,r)=>s+number(r[k]),0)
     const diff=sum('denominator_final')-m.denominator
     requireOk(equal(sum('numerator_final'),m.numerator),'汇总与明细不符')
     mismatch=!equal(diff+m.denominator,m.denominator)
     requireOk(!mismatch||name==='可发货天数','汇总与明细不符')
     if(mismatch)m.demandDifference=diff
    }
    result=group({metric:name,data,dict,additive:b.additive,allowMappedSample:stock,day:period.day,cadence:'daily'})
    if(stock)result.groupSample=!!(result.audit.missing||data.hasWarning||mismatch)
    if(!result.complete)throw Error('数据缺失')
   }
   Object.assign(m,result)
  }catch(e){m.reason=fail(name,'分组',e)}
 }
 for(const [name,m] of Object.entries(report.metrics)){
  const b=bindings.get(models[name])
  if(m.value==null||b.has('expected_generation')&&!verifyModels.has(b.model))continue
  try{
   const after=await summary(name,b,m.range,'verify')
   requireOk(after.numerator===m.numerator&&after.denominator===m.denominator,'数据批次不一致')
  }catch(e){
   m.complete=false;m.rows=[];m.previous=null;m.comparable=false;m.value=null;m.reason=fail(name,'批次复核',e)
   cache.clear()
  }
 }
 if(!Object.values(report.metrics).some(m=>m.value!=null)){
  const err=Error('数据缺失')
  err.dailyGaps=gaps
  throw err
 }
 report.source='GEA Cube · '+generation.replace('T',' ').slice(0,19)+' · '+version
 return {report,gaps,generation,version,receipts,stats:{calls,retries,hits,verifiedAfter:verifyModels.size,pinIssues:[...pinIssues]}}
}
module.exports={collect,models,stockMetric,salesMetric,sameBatch}
