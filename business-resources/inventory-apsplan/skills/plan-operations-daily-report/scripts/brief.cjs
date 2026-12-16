'use strict'
const {build,display,tasks}=require('./daily.cjs')
const {salesMetric}=require('./collect.cjs')
const labels=['满足','准交','货龄','天数','作废','改单']
const round=x=>x.toFixed(2)
const count=x=>Number(x.toFixed(2)).toLocaleString('zh-CN',{maximumFractionDigits:2})
const areas={履约:[0,1],库存:[2,3],销售:[4,5]}
const checks=[
 ['核查缺货订单与配货记录','核对原订货量和实际发货量'],
 ['核对承诺时间和实际交付时间','逐单复核交期和签收记录'],
 ['排查高货龄批次和出库顺序','核对剩余保质期与消化计划'],
 ['核对可发库存和日均需求','复核需求计划及库存调拨安排'],
 ['核对作废原因和待判定明细','复核作废订单与原始数量'],
 ['复核改单时间与需求变更记录','核查改单原因及订单确认流程']
]
function describe(f,m,i){
 const gap=m.value==null
 const value=gap?'缺数':round(m.value)+f.unit
 const target=m.target?.match(/^([<>≤≥]=?)\s*([\d.]+)/)
 const diff=!gap&&target?m.value-Number(target[2]):null
 const delta=m.comparable?m.value-m.previous:null
 const unit=f.unit==='天'?'天':'个百分点'
 const grouped=new Map()
 for(const r of f.top){
  const place=r.path.split(' / ')[salesMetric(f.name)?1:0]
  grouped.set(place,(grouped.get(place)||0)+1)
 }
 const leader=[...grouped].sort((a,b)=>b[1]-a[1])[0]
 const first=f.top[0],ties=first?f.top.filter(r=>r.value===first.value).length:0
 const local=first?round(first.value)+f.unit:null
 const scope=m.groupSample||m.sample?'样本榜':'榜上'
 const evidence={}
 if(first){
  evidence.extreme=scope+'首位'+first.name+'为'+local
  if(ties>1)evidence.tie=scope+ties+'组并列'+local
  if(leader[1]>1)evidence.cluster=scope+f.top.length+'组中有'+leader[1]+'组来自'+leader[0]
  if(first.denominator!=null&&i===1)evidence.orders=first.path.split(' / ')[0]+first.name+'准交'+count(first.numerator)+'/'+count(first.denominator)+'张'
 }
 if(delta!=null)evidence.change=Math.abs(delta)<0.005?'按两位小数显示与前日持平':'较前日'+(delta>0?'上升':'下降')+round(Math.abs(delta))+unit
 if(diff!=null&&!m.sample)evidence.target=(diff>0?'高于目标线':diff<0?'低于目标线':'处于目标线')+(diff?round(Math.abs(diff))+unit:'')
 if(m.coverage!=null&&m.sample)evidence.coverage='可判定样本覆盖率为'+round(m.coverage)+'%'
 if(m.pending)evidence.pending=count(m.pending)+(i===1?'张待确认':'条待判定')
 if(m.demandDifference)evidence.demand='分组日均需求合计比全国'+(m.demandDifference>0?'多':'少')+count(Math.abs(m.demandDifference))+'件'
 const direction=delta==null?'不可比':Math.abs(delta)<0.005?'持平':(delta>0)===(i<2)?'改善':'恶化'
 return {id:i,name:f.name,value,status:f.status,target:m.target,previous:m.previous==null?null:round(m.previous)+f.unit,
  delta:f.delta,direction,sample:!!m.sample,groupSample:!!m.groupSample,groups:m.audit?.groups??m.rows.length,missing:m.audit?.missing||0,
  reason:m.reason,coverage:m.coverage,pending:m.pending,ranked:f.top.length,evidence,checks:checks[i]}
}
function brief(state){
 const {report,gaps}=state
 const {facts,counts,period}=build(report)
 const metrics=display(facts).map((f,i)=>describe(f,report.metrics[f.name],i))
 const sample=metrics.some(x=>x.sample||x.groupSample)
 const quality=gaps.length?'数据不完整':sample?'含样本':'完整'
 const out={period:period.label,counts,quality,gaps,metrics}
 const size=()=>Buffer.byteLength(JSON.stringify(out))
 if(size()>9300)for(const m of metrics){delete m.evidence.extreme;delete m.evidence.orders}
 if(size()>9300)throw Error('摘要超限')
 return out
}
const clean=x=>typeof x==='string'&&x.length<=22&&/^[\p{Script=Han}，、]+$/u.test(x)&&
 !/[零〇一二两三四五六七八九十百千万亿半倍成第]|由于|导致|造成|源于|达标|未达|超标|上升|下降|增长|减少|持续|连续|全部|均为|最高|最低|改善|恶化|正常|异常/u.test(x)
function compose(state,summary,advice={}){
 if(!advice||typeof advice!=='object'||Array.isArray(advice))throw Error('洞察格式错误')
 const report=structuredClone(state.report),ms=summary.metrics
 const {gaps}=state
 const notices=[]
 const issues=[]
 const priorities=ms.filter(m=>m.status==='未达')
 const selected=Number.isInteger(advice.focus)?ms[advice.focus]:null
 const focus=selected&&(!priorities.length||priorities.includes(selected))&&selected.value!=='缺数'?selected:priorities[0]||ms.find(m=>m.value!=='缺数')
 report.headline=(gaps.length?'数据不完整 · ':'')+focus.name+' '+focus.value+'，'+({未达:'未达目标',达标:'全国达标',待确认:'目标待确认',仅样本:'仅供样本参考'}[focus.status]||focus.status)
 if(report.headline.length>36)report.headline=report.headline.split('，')[0]
 report.insights={}
 report.actions={}
 for(const m of ms){
  const i=m.id,item=advice.insights?.[i]
  const choices=m.evidence
  const lead=(m.sample?'可判定样本':i===2||i===3?'快照':'月累计')+m.value
  const parts=[lead]
  if(m.value==='缺数')parts.push(m.reason||'等待数据补齐')
  else{
   if(m.status==='待确认')parts.push('目标待确认')
   if(m.reason)parts.push('榜单缺失')
   const keys=Array.isArray(item?.use)?item.use.slice(0,2):[]
   const preferred=['coverage','orders','tie','cluster','target','demand','change','extreme','pending']
   const included=new Set()
   for(const k of keys.concat(preferred)){
    if(included.size>=2)break
    if(typeof k!=='string'||!Object.hasOwn(choices,k)||included.has(k)||parts.join('，').length+choices[k].length>50)continue
    parts.push(choices[k]);included.add(k)
   }
   if(item?.interpretation){
    if(clean(item.interpretation)&&parts.join('，').length+item.interpretation.length<=73)parts.push(item.interpretation)
    else issues.push(m.name)
   }
  }
  report.insights[m.name]=parts.join('，')+'。'
  if(m.missing)notices.push(m.name+'样本榜排除'+m.missing+'条未映射记录')
  if(choices.demand)notices.push(choices.demand+'，榜单仅供核查')
  if(m.pending)notices.push(m.name+choices.pending+(i===1?'，已计入分母':''))
 }
 const facts=display(build(report).facts)
 for(const area of tasks){
  const action=advice.actions?.[area]
  const pool=areas[area].map(i=>ms[i])
  const m=pool.find(x=>x.id===action?.id&&x.ranked)||pool.find(x=>x.status==='未达'&&x.ranked)||pool.find(x=>x.ranked)
  if(!m){report.actions[area]='先核对'+area+'指标的数据覆盖范围及分组结果。';continue}
  const {name:title,code,path}=facts[m.id].top[0]
  const target=(salesMetric(m.name)?'':path.split(' / ')[0])+title+(code?'（'+code+'）':'')
  const step=m.checks[action?.check===1?1:0]
  const detail=action?.suggestion
  if(detail&&!clean(detail))issues.push(area)
  const subject=target.length>32?m.name+'榜首组':target
  report.actions[area]='针对'+subject+'，'+step+(detail&&clean(detail)&&subject.length+step.length+detail.length<68?'，'+detail:'')+'。'
 }
 if(gaps.length)notices.unshift('数据不完整，'+gaps.map(g=>g.name+g.stage+'缺失').join('、'))
 if(ms.slice(4).every(m=>m.ranked&&state.report.metrics[m.name].rows.every(r=>r.name===r.path.split(' / ')[1])))notices.push('销售组取销售区域，本期与省区同名')
 if(report.day.endsWith('-01'))notices.push('跨月比较，累计天数不同')
 report.note=notices.join('。')+(notices.length?'。':'')
 return {report,issues}
}
module.exports={brief,compose}
