const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict')
const names=['作废率','改单率','订单满足率','准交率','60天以上货龄占比','可发货天数']
const date=x=>typeof x==='string'&&/^\d{4}-\d\d-\d\d$/.test(x)&&new Date(x).toISOString().slice(0,10)===x
const shift=(d,n)=>new Date(Date.parse(d)+86400000*n).toISOString().slice(0,10)
const today=new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai'}).format(new Date())
const esc=x=>String(x??'').replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;')
function build(input){
 const {day,scope,source,metrics,example,headline,insights,actions,note,url}=input
 assert(date(day)&&day<today&&scope&&source&&typeof example==='boolean')
 assert(metrics&&Object.keys(metrics).every(k=>names.includes(k)))
 const count={'达标':0,'未达':0,'待确认':0,'缺数':0,'仅样本':0}
 const ranks=[],facts=[]
 const cards=names.map((name,j)=>{
 const m=metrics[name]||{},v=m.value,stock=j>=4,unit=j===5?'天':'%',low=j===2||j===3
 const fmt=x=>x==null?'—':x.toFixed(2)+unit
 for(const x of [v,m.previous,m.mtd])assert(x==null||Number.isFinite(x)&&x>=0)
 if(stock&&v!=null)assert(date(m.snapshot)&&m.snapshot<=day,'库存必须有快照日')
 const stale=stock&&v!=null&&m.snapshot!==day
 const status=v==null||stale?'缺数':m.sample?'仅样本':!m.target?'待确认':m.status||'待确认'
 assert(Object.hasOwn(count,status));count[status]++
 const valid=v!=null&&!stale && status!=='缺数'
 const diff=valid&&status!=='仅样本'&&m.previous!=null&&m.comparable===true?v-m.previous:null
 const delta=diff==null?'—':(diff>0?'+':'')+diff.toFixed(2)+(j===5?' 天':' 个百分点')
 const rows=m.rows||[]
 for(const r of rows)assert(r.name&&Number.isFinite(r.value)&&r.value>=0)
 const sample=status==='仅样本'
 const complete=valid&&m.complete===true&&!!m.dimension
 const dimension=String(m.dimension||'分组待核实')+(sample&&!m.dimension?.includes('样本')?'（样本）':'')
 const watch=sample || m.groupTargets!==true || (complete && rows.some(r=>typeof r.failed!=="boolean"))
 const top=complete?rows.filter(r=>watch||r.failed===true).sort((a,b)=>low?a.value-b.value:b.value-a.value).slice(0,5):[]
 const kind=j<2?'customer':'sku'
 for(const [ix,row] of top.entries()){
  const legacy=row.name.match(j<2?/^客户\s*([0-9A-Za-z_-]+)$/:/^SKU\s*([0-9A-Za-z_-]+)$/i)
  const code=String(row.code??legacy?.[1]??'').trim()
  if(!code)continue
  const lookup=input.directory?.[kind]
  const raw=lookup&&Object.hasOwn(lookup,code)?lookup[code]:null
  const labels=[...new Set([raw,row.fullName,row.code&&!legacy?row.name:null].flat().filter(x=>typeof x==='string'&&x.trim()&&x.trim()!==code).map(x=>x.trim()))]
  const fullName=labels.length===1?(j<2?labels[0]:labels[0].split('｜规格')[0]):''
  top[ix]={...row,code,fullName,label:fullName||(j<2?'客户名称待核实':'产品名称待核实'),detail:[code,row.path].filter(Boolean).join(' · ')}
 }
 const msg=String(m.reason||'')
 const reason=complete?(watch?'暂无可核查记录':'无未达项'):msg.includes('SEMANTIC_MISMATCH')?'指标口径校验失败，暂不排名':msg.includes('MEMBER_MISSING')?'缺少基地字段，无法核实分组排名':msg.includes('NOT_PUBLISHED')?'指标尚未发布，暂无快照':msg.length>32?'明细不完整，暂不排名':msg||'明细不完整，暂不排名'
 facts.push({complete,reason,name,status,value:valid?v:null,delta,unit,dimension,watch,top})
 const worst=top[0]?.value
 ranks.push('<aside class="'+(watch?'pending':'')+'"><div><h3>'+name+'<small>'+(watch?'待核查 · ':'')+(low?'低 → 高':'高 → 低')+'</small></h3><small>'+esc(dimension)+'</small></div>'+
 (top.map((r,i)=>'<div class="line"><span>0'+(i+1)+'</span><div><b>'+esc(r.label||r.name)+'</b><small>'+esc(r.detail||r.path)+'</small></div><strong style="--w:'+Math.max(0,Math.min(100,100*(low?(100-r.value)/(100-worst||1):r.value/(worst||1))))+'%">'+fmt(r.value)+'</strong></div>').join('')||'<p>'+esc(reason)+'</p>')+'</aside>')
 return '<article><div>'+name+'<i class="'+(status==='达标'?'':status==='未达'?'bad':'na')+'">'+status+'</i></div><div><span><strong>'+(valid?v.toFixed(2):'—')+'</strong> '+unit+'</span><small>目标 '+esc(m.target||'待确认')+'</small></div><div>日环比<span>'+delta+'</span></div><div>'+(stock?'快照日':'月累计')+'<span>'+esc(stock?m.snapshot||'—':fmt(m.mtd))+'</span></div></article>'
 }).join('')
 const counts=Object.entries(count).filter(([,n])=>n).map(([s,n])=>n+' 项'+s).join('　·　')
 if(url)assert(/^https:\/\/([a-z0-9-]+\.)*feishu\.cn\//i.test(url))

 const tasks=['销售','履约','库存']
 const rows=(keys,values)=>keys.map(k=>'<div><b>'+esc(k)+'</b><span>'+esc(values?.[k])+'</span></div>').join('')
 const fields={date:day,scope:esc(scope),source:(example?'模拟数据 · ':'')+esc(source),counts,cards,ranks:ranks.join(''),headline:esc(headline||counts),insights:rows(names,insights),actions:rows(tasks,actions),note:esc(note||source),legend:example?'模拟明细，仅供版式演示':'待核查榜仅按数值排序，不判定未达',link:url?'<a href="'+esc(url)+'">在飞书查看完整报告 ↗</a>':'<small>飞书链接待配置</small>'}
 return {facts,counts,html:fs.readFileSync(path.join(__dirname,'../assets/card.html'),'utf8').replace(/{{(\w+)}}/g,(_,k)=>fields[k])}
}
async function main(){
 const [file,out,flag]=process.argv.slice(2)
 if(file==='dates'){
 const day=out||shift(today,-1);assert(date(day)&&day<today)
 return console.log(JSON.stringify({day,previous:shift(day,-1),endExclusive:shift(day,1),monthStart:day.slice(0,8)+'01'}))
 }
 const input=JSON.parse(fs.readFileSync(file,'utf8').replace(/^\uFEFF/,''))
 const namesFile=path.join(path.dirname(path.resolve(file)),'names.json')
 if(!input.example && !input.directory && fs.existsSync(namesFile))input.directory=JSON.parse(fs.readFileSync(namesFile,'utf8').replace(/^\uFEFF/,''))
 const {facts,counts,html}=build(input)
  if(out==='codes'){
  const codes=i=>[...new Set(facts.slice(...i).flatMap(f=>f.top.map(r=>r.code).filter(Boolean)))]
  return console.log(JSON.stringify({customer:codes([0,2]),sku:codes([2])}))
 }
 if(out==='check')return console.log(JSON.stringify({counts,facts}))
 assert(out&&typeof input.headline==='string'&&input.headline.trim()&&input.headline.length<=36,'需要综合判断，最多36字')
 for(const [obj,keys] of [[input.insights,names],[input.actions,['销售','履约','库存']]]){
  assert(obj&&Object.keys(obj).length===keys.length,'请补齐六项 insights 和三项 actions')
  for(const k of keys)assert(typeof obj[k]==='string'&&obj[k].trim()&&obj[k].length<=75,k+'需要独立文案，最多75字')
 }
 assert(input.example||!facts.every(f=>f.status==="缺数"),"无有效当日数据");const base=path.resolve(out,(input.example?'sample-':'daily-')+input.day)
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
module.exports={build,names}
if(require.main===module)main().catch(e=>{console.error(e);process.exitCode=1})
