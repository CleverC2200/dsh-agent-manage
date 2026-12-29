'use strict'
const assert = require('node:assert/strict')
const {periods} = require('./periods.cjs')
const {checkOrders} = require('./ontime.cjs')
const salesMetric = name => ['作废率','改单率'].includes(name)
const stockMetric = name => ['60天以上货龄占比','可发货天数'].includes(name)
const dimension = name => salesMetric(name) ? '省区' : '基地 × 品类'
const fields = name => salesMetric(name) ? ['province_name'] : ['base_name','category_name']
const excludedOrgs=new Map([
 ['郑州营销总部',['郑州营销总部']],
 ['港澳大区',['香港省区']],
 ['国外大区',['亚太区','北美区','欧洲区']],
 ['思念食品有限公司',['生产及供应链运营','生产及供应链运营中心']],
 ['供应链中心','上海 乌鲁木齐 北京 南京 南昌 哈尔滨 广东 成都 昆明 杭州 武汉 沈阳 济南 贵阳 郑州 重庆 长沙'.split(' ').map(city=>city+'分仓')]
])
function excludedOrg(region,province){
 const area=String(region??'').trim(),name=String(province??'').trim()
 if(area)return excludedOrgs.get(area)?.includes(name)??false
 return [...excludedOrgs.values()].some(names=>names.includes(name))
}
const valid = s => !!s && !['合计','全国','归属待补全','未归属','未映射','待确认','未知'].includes(s)
const equal = (a,b) => Math.abs(a-b)<=1e-7*Math.max(1,Math.abs(b))
function number(x) {
  assert(['string','number'].includes(typeof x) && String(x).trim() && Number.isFinite(+x) && +x>=0,'基础量无效')
  return +x
}
function group({metric,data,day,cadence}) {
  const period=periods(cadence,day)
  const stock=stockMetric(metric),days=metric==='可发货天数'
  const groupRange=stock?period.stock:period.orders
  assert.deepEqual(data.range,groupRange,'原始分组查询期间错误')
  assert(data.complete && data.rows.length && data.rows.length===data.total,'分页不完整')
  const seen=new Set(),rows=[]
  const ontime=metric==='准交率'
  let missing=0,zero=0,excluded=0,missingDetail=''
  for(const r of data.rows) {
    if(salesMetric(metric)&&excludedOrg(r.region_name,r.province_name)){excluded++;continue}
    const keys=fields(metric).map(k=>String(r[k]??'').trim())
    const id=JSON.stringify(keys)
    if(seen.has(id))throw Error('明细重复')
    seen.add(id)
    const numerator=number(r.numerator_final),denominator=number(r.denominator_final)
    if(!denominator){zero++;continue}
    if(ontime){
      checkOrders(numerator,denominator)
      if(keys.some(k=>k==='合计'||k==='全国'))throw Error('分组归属缺失')
    }
    if(!keys.every(valid)){
      missing++
      if(ontime&&missing===1){
        const [base,category]=keys
        missingDetail=valid(base)?base+'基地缺品类':valid(category)?category+'缺基地':'基地和品类均缺失'
      }
      continue
    }
    const value=number(r.value_final)
    if((!days&&numerator>denominator)||!equal(numerator/denominator*(days?1:100),value))throw Error('分组指标与基础量不符')
    rows.push({path:keys.length===2?keys[0]:'',name:keys.at(-1),value,numerator,denominator})
  }
  if(missing&&!stock&&!ontime)throw Error('分组归属缺失')
  if(!rows.length&&excluded!==data.total)throw Error(missing?'分组归属缺失':'没有有效分母')
  const audit={total:data.total,missing,zero,groups:rows.length}
  if(salesMetric(metric))audit.excluded=excluded
  if(ontime&&missing===1&&missingDetail.length<=32)audit.missingDetail=missingDetail
  return {dimension:dimension(metric),groupRange,groupDay:day,complete:true,groupTargets:false,
    groupSample:!!(missing||data.hasWarning),rows,audit}
}
module.exports={group,fields,dimension,number,stockMetric,salesMetric,equal,valid,excludedOrg}
if(require.main===module) {
  const fs=require('node:fs')
  const input=JSON.parse(fs.readFileSync(process.argv[2],'utf8').replace(/^\uFEFF/,''))
  const result=group(input)
  fs.writeFileSync(process.argv[3],JSON.stringify(result,null,2))
  console.log(result.audit)
}
