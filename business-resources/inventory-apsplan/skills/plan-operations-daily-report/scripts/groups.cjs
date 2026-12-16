'use strict'
const fs=require('node:fs'),assert=require('node:assert/strict')
const mapModel = 'agents_scm_material_in_out_summary_d'
const mapFields = ['material_code', 'product_categ_name', 'material_group', 'material_group_name']
const parse = v => (typeof v === 'string' ? JSON.parse(v) : v)
const text = v => (v == null ? '' : String(v).trim())
const valid = v => v && !['合计', '全国', '归属待补全', '未归属', '未映射', '待确认'].includes(v)

function mapping(rows) {
  const index = new Map()
  for (const row of rows) {
    const [sku, category, code, name] = row.map(text)
    if (!sku) continue
    const prior = index.get(sku)
    if (!valid(category) || !valid(code) || !valid(name) || (index.has(sku) && (!prior || prior.code !== code || prior.category !== category || prior.name !== name)))
      index.set(sku, null)
    else index.set(sku, { category, code, name })
  }
  return index
}


function page(p){
 assert(p?.complete===true && Array.isArray(p.rows) && p.rows.length>0 && p.rows.length===p.total,'请核对全量分页和总行数')
 return p.rows
}
function number(x){
 assert(['string','number'].includes(typeof x)&&text(x)&&Number.isFinite(+x)&&+x>=0,'基础量无效')
 return +x
}
function group({metric,data,dict,additive,allowMappedSample=false,day,cadence}){
 const period=require('./periods.cjs').periods(cadence,day)
 const stock=['60天以上货龄占比','可发货天数'].includes(metric)
 const groupRange=stock?period.stock:period.orders
 assert.deepEqual(data.range,groupRange,'原始分组查询期间错误')
 const groupDay=period.day
 const sales=['作废率','改单率'].includes(metric)
 const dimension=sales?'大区 → 省区 → 销售组':'基地 → 品类 → 物料组'
 const seen=new Set(),out=new Map()
 let missing=0,zero=0
 const rows=page(data)
 if(!sales){
  assert(['订单满足率','60天以上货龄占比','可发货天数'].includes(metric),'准交率须按组去重执行单')
  assert(metric==='订单满足率'?additive===true:additive!==false,'不可累加基础量')
 }
 const index=sales?null:mapping(page(dict).map(r=>mapFields.map(k=>r[k])))
 for(const r of rows){
  const keys=(sales?[r.region??r.region_name,r.province??r.province_name,r.salesArea??r.sales_region]:[r.base_name,r.category_name??index.get(text(r.sku_code))?.category,r.sku_code]).map(text)
  const [a,b,c]=keys,id=JSON.stringify(keys)
  assert(!seen.has(id),'重复分组或分页');seen.add(id)
  if(!keys.every(valid)){missing++;continue}
  const path=a+' / '+b
  if(sales){
   if(r.denominator_final!=null&&!number(r.denominator_final)){zero++;continue}
   out.set(id,{path,name:c,value:number(r.value_final),...(r.denominator_final!=null?{denominator:+r.denominator_final}:{})})
   continue
  }
  const entry=index.get(c)
  if(!entry||entry.category!==b){missing++;continue}
  const key=JSON.stringify([a,b,entry.code])
  const g=out.get(key)||{path,name:entry.name,code:entry.code,n:0,denominator:0}
  assert.equal(g.name,entry.name,'物料组编码与名称冲突')
  g.n+=number(r.numerator_final);g.denominator+=number(r.denominator_final)
  out.set(key,g)
 }
 const result=[]
 for(const g of out.values()){
  if(!sales){
   if(!g.denominator){zero++;continue}
   if(metric==='60天以上货龄占比')assert(g.n<=g.denominator)
   g.value=g.n/g.denominator*(metric==='可发货天数'?1:100)
   delete g.n
  }
  result.push(g)
 }
 const groupSample=allowMappedSample===true&&['60天以上货龄占比','可发货天数'].includes(metric)&&/^\d{4}-\d{2}-\d{2}$/.test(groupDay)
 const complete=(!missing||groupSample)&&result.length>0
 return {dimension,groupRange,complete,groupSample,groupDay,groupTargets:false,rows:complete?result:[],reason:complete?'':missing?missing+' 条归属缺失或冲突，暂不排名':'没有有效分母',audit:{total:rows.length,missing,zero,groups:result.length}}
}
module.exports={group,mapModel,mapFields,mapping,valid,text,number}
if(require.main===module){
 const input=JSON.parse(fs.readFileSync(process.argv[2],'utf8').replace(/^\uFEFF/,''))
 const result=group(input)
 fs.writeFileSync(process.argv[3],JSON.stringify(result,null,2))
 console.log(result.audit)
}
