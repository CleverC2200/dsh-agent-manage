'use strict'
const fs=require('node:fs')
const assert=require('node:assert/strict')
const {periods}=require('./periods.cjs')
const {mapFields,mapping,valid,text,number}=require('./groups.cjs')
const model='workbench_ontime_qa'
const field=k=>model+'.'+k
const read=f=>JSON.parse(fs.readFileSync(f,'utf8').replace(/^\uFEFF/,''))
function rows(d){
 const b=d.datasets?.[0]??d
 if(d.status)assert.equal(d.status,'completed','查询状态异常')
 assert(!d.datasets||d.datasets.length===1,'每次只核查一个查询')
 assert(b.hasMorePages===false||b.complete===true&&b.hasMorePages==null,'缺页')
 assert(!b.offset&&b.rows?.length>0&&b.rows.length===(b.totalRowCount??b.total),'分组总数不符')
 assert(!b.dataStatus||b.dataStatus==='ok'||(b.dataStatus==='partial'&&b.warnings?.length&&b.warnings.every(w=>w.code==='METRIC_VALUE_UNAVAILABLE')),'查询未完成')
 return b.rows.map(r=>Object.fromEntries(Object.entries(r).map(([k,v])=>[k.split('.').pop(),v])))
}
function counts(r){
 const n=number(r.numerator_final),d=number(r.denominator_final)
 assert(Number.isSafeInteger(n)&&Number.isSafeInteger(d)&&n<=d,'准交执行单数无效')
 if(d&&r.value_final!=null)assert(Math.abs(n/d*100-number(r.value_final))<0.00001,'服务端比率与基础量不符')
 return {n,d}
}
function plan({day,generation,data,dict,expectedGeneration=false}){
 const range=periods('daily',day).orders
 assert.deepEqual(data.range??data.period?.dateRange,range,'准交率必须按月累计查询')
 assert(generation&&typeof generation==='string','缺少批次')
 const index=mapping(rows(dict).map(r=>mapFields.map(k=>r[k])))
 const groups=new Map(),seen=new Set(),byCode=new Map()
 let empty=0,missing=0
 for(const r of rows(data)){
  const base=text(r.base_name),sku=text(r.sku_code),id=JSON.stringify([base,sku])
  assert(!seen.has(id),'基地与物料重复');seen.add(id)
  if(r.dataset_generation)assert.equal(r.dataset_generation,generation,'批次不一致')
  const {n,d}=counts(r)
  if(!d){empty++;continue}
  const entry=index.get(sku)
  if(!entry||!valid(base)||r.category_name!=null&&text(r.category_name)!==entry.category){missing++;continue}
  const {category,code,name}=entry
  const prior=byCode.get(code)
  if(prior)assert(prior.category===category&&prior.name===name,'物料组编码对应多个名称或品类')
  else byCode.set(code,entry)
  const key=JSON.stringify([base,code])
  const g=groups.get(key)??{base,category,code,name,items:[]}
  g.items.push({sku,n,d})
  groups.set(key,g)
 }
 const all=[...groups.values()]
 const affected=all.filter(g=>g.items.some(x=>x.n<x.d))
 const singles=affected.filter(g=>g.items.length===1)
 const cutoff=singles.map(({items:[x]})=>x.n/x.d).sort((a,b)=>a-b)[4]??1
 const candidates=affected.filter(g=>{
  if(g.items.length===1)return true
  const n=Math.max(...g.items.map(x=>x.n))
  const other=g.items.reduce((sum,x)=>sum+(x.d-x.n),0)
  return n/(n+other)<=cutoff+1e-12
 })
 const queries=[]
 for(const code of new Set(candidates.filter(g=>g.items.length>1).map(g=>g.code))){
  const skus=[...new Set(all.filter(g=>g.code===code).flatMap(g=>g.items.map(x=>x.sku)))].sort()
  const filters=[{member:field('sku_code'),operator:'equals',values:skus}]
  if(expectedGeneration)filters.push({member:field('expected_generation'),operator:'equals',values:[generation]})
  const bases=all.filter(g=>g.code===code).map(g=>g.base).sort()
  queries.push({name:'ontime_'+code,bases,query:{dimensions:[field('base_name')],measures:['numerator_final','denominator_final','value_final'].map(field),
    timeDimensions:[{dimension:field('stat_time'),dateRange:range}],filters,limit:4000,offset:0}})
 }
 return {range,generation,queries,candidates,audit:{total:seen.size,missing,empty,groups:all.length,affected:affected.length,singles:singles.length,cutoff,excluded:affected.length-candidates.length,candidates:candidates.length,queries:queries.length}}
}
function resolve(p,replies){
 const result={dimension:'基地 → 品类 → 物料组',groupRange:p.range,groupTargets:false,audit:{...p.audit,generation:p.generation},rows:[],complete:false}
 replies=replies?.replies??replies
 assert(Array.isArray(replies),'需要查询回执数组')
 if(p.audit.missing)return {...result,reason:'存在未唯一映射的执行单关联物料，暂不排名'}
 const verified=[]
 assert(replies.every(r=>p.queries.some(q=>q.name===r.name)),'非计划内回执')
 for(const code of new Set(p.candidates.map(g=>g.code))){
  const request=p.queries.find(q=>q.name==='ontime_'+code)
  const matches=replies.filter(x=>x.name==='ontime_'+code)
  const needs=p.candidates.filter(g=>g.code===code)
  let answers
  if(matches.length){
   assert.equal(matches.length,1,'重复回执')
   const b=matches[0]
   assert.deepEqual({offset:0,...b.query},request.query,'查询区间、分组或物料过滤不符')
   assert.equal(b.generation,p.generation,'批次不一致')
   answers=new Map()
   for(const r of rows(b)){
    if(r.dataset_generation)assert.equal(r.dataset_generation,p.generation)
    const base=text(r.base_name)
    assert(valid(base)&&!answers.has(base),'基地为空或重复')
    answers.set(base,counts(r))
   }
   assert.deepEqual([...answers.keys()].sort(),request.bases,'分组回执与候选明细的基地范围不一致')
  }
  for(const g of needs){
   const v=answers?.get(g.base)??(g.items.length===1?g.items[0]:null)
   if(!v)return {...result,reason:'部分物料组缺少服务端去重结果，暂不排名'}
   const {n,d}=v
   for(const f of [x=>x.n,x=>x.d-x.n]){
    const values=g.items.map(f)
    assert(f(v)>=Math.max(...values)&&f(v)<=values.reduce((a,b)=>a+b,0),'去重后数量超出候选明细范围')
   }
   verified.push({name:g.name,code:g.code,path:g.base+' / '+g.category,value:n/d*100,numerator:n,denominator:d})
  }
 }
 return {...result,complete:true,rows:verified,reason:verified.length?'':'无未准交记录'}
}
module.exports={plan,resolve}
if(require.main===module){
 const [cmd,file,other,out]=process.argv.slice(2)
 assert(['plan','resolve'].includes(cmd))
 const input=read(file)
 const result=cmd==='plan'?plan({...input,dict:read(other)}):resolve(input,read(other))
 fs.writeFileSync(out,JSON.stringify(result,null,2))
 console.log(result.audit,result.reason??'')
}
