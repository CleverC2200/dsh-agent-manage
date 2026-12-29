'use strict'
const {build,display,tasks}=require('./daily.cjs')
const round=x=>x.toFixed(2)
const count=x=>Number(x.toFixed(2)).toLocaleString('zh-CN',{maximumFractionDigits:2})
const areas={销售:[4,5],基地:[0,1],计划:[2,3]}
const checks=[
 ['逐单核对订货量与实发量，确认缺口和补发时间','核查缺货订单与配货记录，列出待补发清单'],
 ['核对承诺及签收时间，单列待确认订单','逐单复核交期和签收记录，反馈待确认清单'],
 ['按剩余保质期排查高货龄批次，列出优先出库计划','核对剩余保质期，确认分批消化计划'],
 ['核对可发库存和日均需求，复核后续排产量','复核需求计划，列出可调拨批次与数量'],
 ['逐单核对作废原因，反馈待判定明细','复核作废订单与原始数量，标记需确认的需求'],
 ['核对改单时间与需求变更记录，确认最终订货量','按原因整理改单明细，确认订单变更截止时间']
]
function describe(f,m,i){
 const gap=f.value==null
 const value=gap?'缺数':round(m.value)+f.unit
 const target=m.target?.match(/^([<>≤≥]=?)\s*([\d.]+)/)
 const diff=!gap&&target?m.value-Number(target[2]):null
 const delta=!gap&&!m.sample&&m.comparable&&m.previous!=null?m.value-m.previous:null
 const unit=f.unit
 const grouped=new Map()
 for(const r of f.top){
  const place=r.path||r.name
  grouped.set(place,(grouped.get(place)||0)+1)
 }
 const leader=[...grouped].sort((a,b)=>b[1]-a[1])[0]
 const first=f.top[0],ties=first?f.top.filter(r=>r.value===first.value).length:0
 const local=first?round(first.value)+f.unit:null
 const scope=m.groupSample||m.sample?'样本榜':'榜上'
 const evidence={}
 if(first){
  evidence.extreme=scope+'首位'+first.label+'为'+local
  if(ties>1)evidence.tie=scope+ties+'组并列'+local
  if(leader[1]>1)evidence.cluster=scope+f.top.length+'组中有'+leader[1]+'组来自'+leader[0]
  if(first.denominator!=null&&first.numerator!=null&&i===1)evidence.orders=first.label+'准交'+count(first.numerator)+'/'+count(first.denominator)+'张'
 }
 if(delta!=null)evidence.change=Math.abs(delta)<0.005?'按两位小数显示与前日持平':'较前日'+(delta>0?'上升':'下降')+round(Math.abs(delta))+unit
 if(diff!=null&&!m.sample)evidence.target=(diff>0?'高于目标线':diff<0?'低于目标线':'处于目标线')+(diff?round(Math.abs(diff))+unit:'')
 if(m.coverage!=null&&m.sample)evidence.coverage='可判定样本覆盖率为'+round(m.coverage)+'%'
 if(m.pending)evidence.pending=count(m.pending)+(i===1?'张待确认':'条待判定')
 if(m.demandDifference)evidence.demand='分组日均需求合计比全国'+(m.demandDifference>0?'多':'少')+count(Math.abs(m.demandDifference))+'件'
 const direction=delta==null?'不可比':Math.abs(delta)<0.005?'持平':(delta>0)===(i<2)?'改善':'恶化'
 const audit=m.audit
 const rankingNote=i===1&&audit?.missing&&f.complete?
  '准交率按'+audit.groups+'个有效分组'+(f.top.length?'排名':'核查')+'，排除'+audit.missing+'个归属缺失组'+(audit.missingDetail?'（'+audit.missingDetail+'）':'')+'，全国准交率仍按执行单去重统计':undefined
 return {id:i,name:f.name,value,status:f.status,target:m.target,previous:m.previous==null?null:round(m.previous)+f.unit,
  rankingNote,suppressed:f.suppressed,excluded:audit?.excluded,eligible:f.eligible,screening:f.screening,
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
 const primary=ms.slice(0,4).filter(m=>m.value!=='缺数')
 const candidates=primary.length?primary:ms.filter(m=>m.value!=='缺数')
 const failed=candidates.filter(m=>m.status==='未达')
 const priorities=failed.length?failed:candidates.filter(m=>m.status==='达标'&&m.ranked&&m.screening!=='风险排序')
 const selected=Number.isInteger(advice.focus)?ms[advice.focus]:null
 const focus=selected&&candidates.includes(selected)&&(!priorities.length||priorities.includes(selected))&&selected.value!=='缺数'?selected:priorities[0]||candidates.find(m=>m.direction==='恶化')||candidates[0]
 const verdict=({未达:'未达目标',达标:'全国达标',待确认:'目标待确认',仅样本:'仅供样本参考'}[focus.status]||focus.status)
 const head=(gaps.length?'数据不完整 · ':'')+focus.name+' '+focus.value
 const trend=focus.direction==='恶化'?focus.evidence.change:null
 const local=focus.status==='达标'&&focus.ranked&&focus.screening==='全国参考线'?focus.eligible+'组需核查':''
 const full=[head,trend,verdict].filter(Boolean).join('，')
 const headline=[head,verdict,local].join('，')
 report.headline=local&&headline.length<=36?headline:full.length<=36?full:head+'，'+verdict
 report.insights={}
 report.actions={}
 for(const m of ms){
  const i=m.id,item=advice.insights?.[i]
  const choices=m.evidence
  const lead=(m.sample?'可判定样本':i===2||i===3?'':'月累计')+m.value
  const parts=[lead]
  if(m.value==='缺数')parts.push(m.reason||'等待数据补齐')
  else{
   if(m.status==='待确认')parts.push('目标待确认')
   if(m.reason)parts.push('分组缺失')
   if(m.eligible!==null&&!m.groups)parts.push('筛选后无有效分组')
   else if(m.screening==='全国参考线')parts.push(m.eligible?m.groups+'组中'+m.eligible+'组需核查':m.groups+'个有效分组均在参考范围内')
   else if(m.screening==='分组阈值')parts.push(m.groups+'组中'+m.eligible+'组未达分组目标')
   else if(m.screening==='混合口径')parts.push(m.groups+'组中'+m.eligible+'组需核查')
   const keys=Array.isArray(item?.use)?item.use.slice(0,2):[]
   const preferred=['coverage','pending','change','target','demand','cluster','tie','orders','extreme']
   const included=new Set()
   for(const k of ['coverage','pending','change','target',...keys,...preferred]){
    if(included.size>=2)break
    if(typeof k!=='string'||!Object.hasOwn(choices,k)||included.has(k)||parts.join('，').length+choices[k].length>69)continue
    parts.push(choices[k]);included.add(k)
   }
   if(m.ranked&&item?.interpretation){
    if(clean(item.interpretation)&&parts.join('，').length+item.interpretation.length<=73)parts.push(item.interpretation)
    else issues.push(m.name)
   }
  }
  report.insights[m.name]=parts.join('，')+'。'
  if(m.rankingNote)notices.push(m.rankingNote)
  else if(m.missing)notices.push(m.name+'排除'+m.missing+'条归属缺失记录')
  if(choices.demand)notices.push(choices.demand+'，分组仅供核查')
  if(m.pending)notices.push(m.name+choices.pending+(i===1?'，计入订单张数，不计入未准交张数':''))
 }
 const facts=display(build(report).facts)
 for(const area of tasks){
  const action=advice.actions?.[area]
  const pool=areas[area].map(i=>ms[i])
  const m=pool.find(x=>x.id===action?.id&&x.ranked)||pool.find(x=>x.status==='未达'&&x.ranked)||pool.find(x=>x.direction==='恶化'&&x.ranked)||pool.find(x=>x.ranked)
  if(!m){
   const pending=pool.find(x=>x.pending)
   report.actions[area]=pending?pending.name+'有'+pending.evidence.pending+'，'+pending.checks[0]+'。':
    pool.every(x=>x.suppressed)?{基地:'按原计划履约，跟踪缺货及签收进度。',计划:'按原计划出库，跟踪库存和日均需求。',销售:'跟踪订单变更及作废记录。'}[area]:
    '先核对'+area+'指标的数据覆盖范围及分组结果。'
   continue
  }
  const target=facts[m.id].top[0].label
  const step=m.checks[action?.id===m.id&&action.check===1?1:0]
  const suggestion=action?.id===m.id?action.suggestion:null
  const detail=typeof suggestion==='string'&&![...suggestion.matchAll(/(?=([\p{Script=Han}]{4}))/gu)].some(match=>step.includes(match[1]))?suggestion:null
  if(detail&&!clean(detail))issues.push(area)
  const subject=target.length>32?m.name+'首位分组':target
  report.actions[area]='针对'+subject+'，'+step+(detail&&clean(detail)&&subject.length+step.length+detail.length<68?'，'+detail:'')+'。'
 }
 if(ms.some(m=>m.screening==='全国参考线'||m.screening==='混合口径'))notices.unshift('无独立阈值的分组按全国目标线筛查，仅供核查')
 if(ms.some(m=>m.id!==3&&(m.evidence.change||m.evidence.target)))notices.push('洞察中的比率变化以 % 表示两期比率之差')
 if(gaps.length)notices.unshift('数据不完整，'+gaps.map(g=>g.name+g.stage+'（'+g.reason+'）').join('、'))
 const filtered=ms.filter(m=>m.excluded)
 if(filtered.length)notices.push('省区筛选仅影响榜单及相关建议，'+filtered.map(m=>m.name+'剔除'+m.excluded+'组').join('、')+'，全国汇总不变')
 if(report.day.endsWith('-01'))notices.push('跨月比较，累计天数不同')
 report.note=notices.join('。')+(notices.length?'。':'')
 return {report,issues}
}
module.exports={brief,compose}
