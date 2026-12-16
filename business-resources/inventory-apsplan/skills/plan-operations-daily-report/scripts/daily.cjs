const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict')
const names=['作废率','改单率','订单满足率','准交率','60天以上货龄占比','可发货天数']
const displayNames=['订单满足率','准交率','60天以上货龄占比','可发货天数','作废率','改单率']
const display=items=>displayNames.map(name=>items[names.indexOf(name)])
const tasks=['履约','库存','销售']
const date=x=>typeof x==='string'&&/^\d{4}-\d\d-\d\d$/.test(x)&&new Date(x).toISOString().slice(0,10)===x
const shift=(d,n)=>new Date(Date.parse(d)+86400000*n).toISOString().slice(0,10)
const esc=x=>String(x??'').replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;')
const {periods}=require('./periods.cjs')
function build(input){
 const period=periods(input.cadence,input.day)
 const {day,scope,source,metrics,example,headline,insights,actions,note,url}=input
 assert(date(day)&&day===period.day&&scope&&source&&typeof example==='boolean')
 assert(metrics&&Object.keys(metrics).every(k=>names.includes(k)))
 const count={'达标':0,'未达':0,'待确认':0,'缺数':0,'仅样本':0}
 const ranks=[],facts=[]
 const cards=names.map((name,j)=>{
 const m=metrics[name]||{},v=m.value,stock=j>=4,unit=j===5?'天':'%',low=j===2||j===3
 const current=stock?period.stock:period.orders,prior=stock?period.stockBaseline:period.baseline
 assert(m.mtd==null,name+' 旧版双口径输入不可复用')
 if(v!=null)assert.deepEqual(m.range,current,name+' 汇总期间不符')
 if(m.previous!=null)assert.deepEqual(m.previousRange,prior,name+' 对比期间不符')
 if(m.complete||m.rows?.length)assert.deepEqual(m.groupRange,current,name+' 榜单期间不符')
 for(const x of [v,m.previous])assert(x==null||Number.isFinite(x)&&x>=0)
 if(stock&&v!=null)assert(date(m.snapshot)&&m.snapshot<=day,'库存必须有快照日')
 const stale=stock&&v!=null&&m.snapshot!==day
 const status=v==null||stale?'缺数':m.sample?'仅样本':!m.target?'待确认':m.status||'待确认'
 assert(Object.hasOwn(count,status));count[status]++
 const valid=v!=null&&!stale && status!=='缺数'
 const diff=valid&&status!=='仅样本'&&m.previous!=null&&m.comparable===true?v-m.previous:null
 const delta=diff==null?'—':(diff>0?'+':'')+diff.toFixed(2)+(j===5?' 天':' 个百分点')
 const expected=j<2?'大区 → 省区 → 销售组':'基地 → 品类 → 物料组'
 const rows=m.rows||[]
 if(m.complete||rows.length||m.dimension)assert.equal(m.dimension?.replaceAll(' ','') ,expected.replaceAll(' ',''),name+' 必须按 '+expected+' 重新查询')
 const seen=new Set()
 for(const row of rows){
  const parents=String(row.path||'').split('/').map(x=>x.trim())
  assert(parents.length===2&&parents.every(Boolean)&&typeof row.name==='string'&&row.name.trim()&&!/^(客户|SKU)\s*[0-9A-Za-z_-]+$/i.test(row.name)&&!row.customerCode&&!row.skuCode,name+' 分组路径或组名无效')
  assert(row.code==null||typeof row.code==='string',name+' 组编码须为字符串')
  const key=JSON.stringify([...parents,row.code?.trim()||row.name.trim()])
  assert(!seen.has(key),name+' 分组重复')
  seen.add(key)
  if(row.denominator!=null)assert(Number.isFinite(row.denominator)&&row.denominator>0)
 }
 for(const r of rows)assert(r.name&&Number.isFinite(r.value)&&r.value>=0)
 const sample=status==='仅样本'||m.groupSample===true
 const separate=stock&&m.groupSample===true&&m.groupDay===day&&m.audit?.groups===rows.length&&rows.length>0
 const complete=(valid||separate)&&(!m.groupDay||m.groupDay===day)&&m.complete===true&&!!m.dimension
 const dimension=expected+(sample&&!m.dimension?.includes('样本')?'（样本）':'')
 const watch=sample || m.groupTargets!==true || (complete && rows.some(r=>typeof r.failed!=="boolean"))
 const top=complete?rows.filter(r=>watch||r.failed===true).sort((a,b)=>
  (low?a.value-b.value:b.value-a.value)||(b.denominator??0)-(a.denominator??0)||
  (a.code||a.name).localeCompare(b.code||b.name,'zh-CN')||a.path.localeCompare(b.path,'zh-CN')
 ).slice(0,5).map(row=>{
  const code=row.code?.trim()||'',fullName=row.name.trim()
  return {...row,code,fullName,label:fullName,detail:[code,row.path].filter(Boolean).join(' · ')}
 }):[]
 const msg=String(m.reason||'')
 const reason=complete?(watch?'暂无可核查记录':'无未达项'):msg.includes('SEMANTIC_MISMATCH')?'指标口径校验失败，暂不排名':msg.includes('MEMBER_MISSING')?'缺少基地字段，无法核实分组排名':msg.includes('NOT_PUBLISHED')?'指标尚未发布，暂无快照':msg.length>32?'明细不完整，暂不排名':msg||'明细不完整，暂不排名'
 facts.push({complete,reason,name,status,value:valid?v:null,delta,unit,dimension,watch,top,stock})
 const worst=top[0]?.value
 ranks.push('<aside class="'+(watch?'pending':'')+'"><div><h3>'+name+'<small>'+(watch?'待核查 · ':'')+(low?'低 → 高':'高 → 低')+'</small></h3><small>'+esc(dimension)+'</small></div>'+
 (top.map((r,i)=>'<div class="line"><span>0'+(i+1)+'</span><div><b>'+esc(r.label||r.name)+'</b><small>'+esc(r.detail||r.path)+'</small></div><strong style="--w:'+Math.max(0,Math.min(100,100*(low?(100-r.value)/(100-worst||1):r.value/(worst||1))))+'%">'+r.value.toFixed(2)+unit+'</strong></div>').join('')||'<p>'+esc(reason)+'</p>')+'</aside>')
 return '<article><div>'+name+'<i class="'+(status==='达标'?'':status==='未达'?'bad':'na')+'">'+status+'</i></div><div><span><strong>'+(valid?v.toFixed(2):'—')+'</strong> '+unit+'</span><small>目标 '+esc(m.target||'待确认')+'</small></div><div>'+period.compare+'<span>'+delta+'</span></div><div>'+(stock?'快照日':'累计区间')+'<span>'+esc(stock?m.snapshot||'—':period.orders.map(x=>x.slice(5)).join(' 至 '))+'</span></div></article>'
 })
 const counts=Object.entries(count).filter(([,n])=>n).map(([s,n])=>n+' 项'+s).join('　·　')
 if(url)assert(/^https:\/\/([a-z0-9-]+\.)*feishu\.cn\//i.test(url))

 const rows=(keys,values)=>keys.map(k=>'<div><b>'+esc(k)+'</b><span>'+esc(values?.[k])+'</span></div>').join('')
 const fields={title:period.title,date:period.label,scope:esc(scope),source:(example?'模拟数据 · ':'')+esc(source),counts,cards:display(cards).join(''),ranks:display(ranks).join(''),headline:esc(headline||counts),insights:rows(displayNames,insights),actions:rows(tasks,actions),note:esc(note||source),legend:example?'模拟明细，仅供版式演示':'待核查榜仅按数值排序，不判定未达',link:url?'<a href="'+esc(url)+'">在飞书查看完整报告 ↗</a>':'<small>飞书链接待配置</small>'}
 return {period,facts,counts,html:fs.readFileSync(path.join(__dirname,'../assets/card.html'),'utf8').replace(/{{(\w+)}}/g,(_,k)=>fields[k])}
}
async function main(){
 const [file,out,flag]=process.argv.slice(2)
 if(file==='dates'){
 const day=out==='-'?undefined:out
 return console.log(JSON.stringify(periods(flag||'daily',day)))
 }
 const input=JSON.parse(fs.readFileSync(file,'utf8').replace(/^\uFEFF/,''))
 const {facts,counts,html}=build(input)
  if(out==='codes'){
  const codes=i=>[...new Set(facts.slice(...i).flatMap(f=>f.top.map(r=>r.code).filter(Boolean)))]
  return console.log(JSON.stringify({salesGroup:codes([0,2]),materialGroup:codes([2])}))
 }
 if(out==='check')return console.log(JSON.stringify({period:periods(input.cadence,input.day),counts,facts}))
 assert(out&&typeof input.headline==='string'&&input.headline.trim()&&input.headline.length<=36,'需要综合判断，最多36字')
 for(const [obj,keys] of [[input.insights,names],[input.actions,tasks]]){
  assert(obj&&Object.keys(obj).length===keys.length,'请补齐六项 insights 和三项 actions')
  for(const k of keys)assert(typeof obj[k]==='string'&&obj[k].trim()&&obj[k].length<=75,k+'需要独立文案，最多75字')
 }
 assert(input.example||!facts.every(f=>f.status==="缺数"),"无有效本期数据");const base=path.resolve(out,((input.example?'sample-':'')+input.cadence+'-')+input.day)
 fs.mkdirSync(out,{recursive:true});fs.writeFileSync(base+'.html',html);console.log(counts,base+'.html')
 if(flag==='--html')return
 if(flag==='--canvas'){
  fs.writeFileSync(base+'.png',require('./card.cjs')(input,facts,counts))
  console.log(base+'.png');return
 }
 const {chromium}=require(require.resolve('playwright',{paths:[__dirname,path.join(require('node:os').homedir(),'.cache','codex-runtimes','codex-primary-runtime','dependencies','node')]}))
 const browser=await chromium.launch(process.platform==='win32'?{channel:'msedge'}:{})
 try{const p=await browser.newPage({viewport:{width:920,height:1200},deviceScaleFactor:2})
 await p.setContent(html)
 for(const width of [390,920]){
 await p.setViewportSize({width,height:1200})
 assert(await p.evaluate(()=>document.body.scrollWidth<=innerWidth&&document.querySelectorAll(".insights>div").length===6&&document.querySelectorAll(".actions>div").length===3&&document.querySelectorAll('article').length===6&&document.querySelectorAll('aside').length===6&&[...document.querySelectorAll('aside,article')].every(a=>a.scrollWidth<=a.clientWidth)))
 }
 await p.locator('main').screenshot({path:base+'.png'});console.log(base+'.png')
 }finally{await browser.close()}
}
module.exports={build,names,display,tasks}
if(require.main===module)main().catch(e=>{console.error(e);process.exitCode=1})
