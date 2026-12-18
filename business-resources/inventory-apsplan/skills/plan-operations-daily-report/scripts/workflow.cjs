'use strict'
const {randomUUID,createHash}=require('node:crypto')
const {collect}=require('./collect.cjs')
const {brief,compose}=require('./brief.cjs')
const {build}=require('./daily.cjs')
const {periods}=require('./periods.cjs')
function createDaily({now=Date.now,ttl=1200000,draw=(...args)=>require('./card.cjs')(...args)}={}){
 const runs=new Map()
 function close(id){
  const run=runs.get(id)
  if(!run)return
  clearTimeout(run.timer)
  run.identity.removeEventListener('abort',run.drop)
  runs.delete(id)
  run.cache.clear()
 }
 return async function execute({input,session,identity,signal,call,save,present}){
  const {action,reportDate}=input
  signal.throwIfAborted()
  if(!session||!identity||identity.aborted)throw Error('业务身份不可用')
  const first=action==='prepare'
  const id=first?randomUUID():input.runId
  let run=runs.get(id)
  if(first){
   if(runs.size>=12)throw Error('待处理日报过多')
   const day=periods('daily',reportDate).day
   run={day,session,identity,cache:new Map(),expires:now()+ttl,drop:()=>close(id)}
   run.timer=setTimeout(run.drop,ttl)
   run.timer.unref()
   identity.addEventListener('abort',run.drop,{once:true})
   runs.set(id,run)
  }
  if(!run||run.identity!==identity||run.session!==session||now()>=run.expires||reportDate&&reportDate!==run.day)throw Error('任务过期或会话不匹配')
  if(run.busy)throw Error('任务正在运行')
  run.busy=true
  const check=()=>{signal.throwIfAborted();identity.throwIfAborted();if(!runs.has(id))throw Error('任务已过期')}
  try{
   if(first||action==='retry'){
    if(run.artifact)throw Error('已进入出图阶段，请重试 render')
    let state=await collect(run.day,call,signal,run.cache)
    check()
    if(state.gaps.some(x=>x.reason==='数据批次不一致')){
     run.cache.clear()
     state=await collect(run.day,call,signal,run.cache)
     check()
    }
    const summary=brief(state)
    run.summary=summary
    run.state=state
    if(!state.gaps.length)run.cache.clear()
    const stats={...state.stats,pages:state.receipts.length,rowsProcessed:state.receipts.reduce((n,r)=>n+r.count,0),summaryBytes:Buffer.byteLength(JSON.stringify(summary))}
    const result={runId:id,next:'render',canRetry:!!state.gaps.length,stats,summary}
    run.stats=stats
    if(Buffer.byteLength(JSON.stringify(result))>10240)throw Error('摘要超限')
    return result
   }
   if(action!=='render'||!run.state)throw Error('请先执行 prepare')
   if(!run.artifact){
    const json=input.adviceJson||'{}'
    if(typeof json!=='string'||json.length>4000)throw Error('洞察格式错误')
    let advice
    try{advice=JSON.parse(json)}catch{throw Error('洞察格式错误')}
    const {report,issues}=compose(run.state,run.summary,advice)
    const {html,facts,counts}=build(report)
    if(facts.length!==6||facts.some(f=>f.top.length>5)||Object.values(report.insights).some(t=>!t||t.length>75)||
      Object.values(report.actions).some(t=>!t||t.length>75)||html.includes('{{'))throw Error('报告验收失败')
    const base='po-daily-'+run.day+'-'+id+'/daily-'+run.day
    run.artifact={base,report,html,facts,counts,issues,files:[]}
    run.cache.clear()
   }
   const a=run.artifact
   if(!a.files.length){
    check()
    await save(a.base+'.html',a.html)
    a.files.push(a.base+'.html')
   }
   if(a.files.length===1){
    check()
    try{
     const png=draw(a.report,a.facts,a.counts)
     if(!Buffer.isBuffer(png)||png.toString('ascii',1,4)!=='PNG'||png.readUInt32BE(16)!==1920||png.toString('ascii',png.length-8,png.length-4)!=='IEND')throw Error('PNG')
     await save(a.base+'.png',png)
     a.files.push(a.base+'.png')
    }catch{check();return {runId:id,files:a.files.slice(),next:'render',warning:'HTML 已生成，PNG 输出失败。重试 render，无需重新取数。'}}
   }
   check()
   let warning
   if(present)try{await present(a.files.slice())}catch{check();warning='文件已生成，预览未打开'}
   check()
   const result={files:a.files,day:run.day,quality:run.summary.quality,counts:a.counts,gaps:run.state.gaps,warning,stats:run.stats,
    receiptDigest:createHash('sha256').update(JSON.stringify(run.state.receipts)).digest('hex'),
    generation:run.state.generation,topCounts:run.summary.metrics.map(x=>[x.name,a.facts.find(f=>f.name===x.name).top.length]),ignored:a.issues}
   close(id)
   return result
  }catch(e){
   if(first)close(id)
   throw e
  }finally{run.busy=false}
 }
}
module.exports={createDaily}
