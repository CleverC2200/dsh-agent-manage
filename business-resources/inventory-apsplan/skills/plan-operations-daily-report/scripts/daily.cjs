const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict')
const names=['作废率','改单率','订单满足率','准交率','60天以上货龄占比','可发货天数']
const displayNames=['订单满足率','准交率','60天以上货龄占比','可发货天数','作废率','改单率']
const display=items=>displayNames.map(name=>items[names.indexOf(name)])
const tasks=['销售','基地','计划']
const {dimension:groupDimension,valid:validName}=require('./groups.cjs')
const date=x=>typeof x==='string'&&/^\d{4}-\d\d-\d\d$/.test(x)&&new Date(x).toISOString().slice(0,10)===x
const esc=x=>String(x??'').replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;')
const {periods}=require('./periods.cjs')
const formatQuantity = new Intl.NumberFormat('zh-CN',{maximumFractionDigits:3})
function quantities(name,metric){
 const {numerator:n,denominator:d,pending}=metric
 const orders=name==='准交率'
 const unit=orders?'张':'件'
 const amount=(label,value)=>({label,text:Number.isFinite(value)&&value>=0?formatQuantity.format(value)+' '+unit:'—'})
 const total=amount(orders?'订单张数':'订单量',d)
 switch(name){
  case '作废率':return [total,amount('作废量',n)]
  case '改单率':return [total,amount('改单量',n)]
  case '订单满足率':return [total,amount('缺货量（已开订单）',Number.isFinite(d)&&Number.isFinite(n)?d-n:null)]
  case '准交率':{
   const late=Number.isSafeInteger(d)&&Number.isSafeInteger(n)&&Number.isSafeInteger(pending)&&pending>=0?d-n-pending:null
   return [total,amount('未准交张数',late)]
  }
  case '60天以上货龄占比':return [amount('当前库存量',d),amount('60天以上库存量',n)]
  case '可发货天数':return [amount('当前库存量',n)]
 }
}
function build(input){
 const period=periods(input.cadence,input.day)
 const {day,scope,source,metrics,example,headline,insights,actions,note,url}=input
 assert(date(day)&&day===period.day&&scope&&source&&typeof example==='boolean')
 assert(metrics&&Object.keys(metrics).every(k=>names.includes(k)))
 const count={'达标':0,'未达':0,'待确认':0,'缺数':0,'仅样本':0}
 const facts=[]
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
 const expected=groupDimension(name)
 const rows=m.rows||[]
 if(m.complete||rows.length||m.dimension)assert.equal(m.dimension,expected,name+' 必须按 '+expected+' 重新查询')
 const seen=new Set()
 for(const row of rows){
  const parent=String(row.path??'').trim()
  assert((j<2?!parent:validName(parent)&&!parent.includes(' / '))&&typeof row.name==='string'&&validName(row.name.trim())&&!row.code&&!row.customerCode&&!row.skuCode,name+' 分组路径或组名无效')
  const key=JSON.stringify([parent,row.name.trim()])
  assert(!seen.has(key),name+' 分组重复')
  seen.add(key)
  if(row.denominator!=null)assert(Number.isFinite(row.denominator)&&row.denominator>0)
 }
 for(const r of rows)assert(r.name&&Number.isFinite(r.value)&&r.value>=0)
 const sample=status==='仅样本'||m.groupSample===true
 const complete=valid&&(!m.groupDay||m.groupDay===day)&&m.complete===true&&!!m.dimension
 const dimension=expected+(sample&&!m.dimension?.includes('样本')?'（样本）':'')
 const watch=sample || m.groupTargets!==true || (complete && rows.some(r=>typeof r.failed!=="boolean"))
 const top=complete?rows.filter(r=>watch||r.failed===true).sort((a,b)=>
  (low?a.value-b.value:b.value-a.value)||(b.denominator??0)-(a.denominator??0)||
  a.name.localeCompare(b.name,'zh-CN')||(a.path||'').localeCompare(b.path||'','zh-CN')
 ).slice(0,5).map(row=>({...row,label:[row.path,row.name].filter(Boolean).join(' / ')})):[]
 const msg=String(m.reason||'')
 const reason=complete?(watch?'暂无可核查记录':'无未达项'):msg.includes('SEMANTIC_MISMATCH')?'指标口径校验失败，暂不排名':msg.includes('MEMBER_MISSING')?'缺少基地字段，无法核实分组排名':msg.includes('NOT_PUBLISHED')?'指标尚未发布，暂无快照':msg.length>32?'明细不完整，暂不排名':msg||'明细不完整，暂不排名'
 const amounts=quantities(name,valid?m:{})
 const details=amounts.map(({label,text})=>'<div><dt>'+label+'</dt><dd>'+text+'</dd></div>').join('')
 facts.push({complete,reason,name,status,value:valid?v:null,delta,unit,dimension,watch,top,stock,amounts})
 return '<article><div>'+name+'<i class="'+(status==='达标'?'':status==='未达'?'bad':'na')+'">'+status+'</i></div><div><span><strong>'+(valid?v.toFixed(2):'—')+'</strong> '+unit+'</span><small>目标 '+esc(m.target||'待确认')+'</small></div><div>'+period.compare+'<span>'+delta+'</span></div><div>'+(stock?'快照日':'累计区间')+'<span>'+esc(stock?m.snapshot||'—':period.orders.map(x=>x.slice(5)).join(' 至 '))+'</span></div><dl class="amounts">'+details+'</dl></article>'
 })
 const counts=Object.entries(count).filter(([,n])=>n).map(([s,n])=>n+' 项'+s).join('　·　')
 if(url)assert(/^https:\/\/([a-z0-9-]+\.)*feishu\.cn\//i.test(url))

 const parts=display(facts).map(f=>{
  const entries=f.top.map((r,i)=>'<li><span>'+String(i+1).padStart(2,'0')+'</span><b>'+esc(r.label)+'</b><strong>'+r.value.toFixed(2)+f.unit+'</strong></li>').join('')
  return '<div class="metric"><div class="summary"><b>'+f.name+'</b><span>'+esc(insights?.[f.name]||(f.value==null?'缺数':f.value.toFixed(2)+f.unit))+'</span></div><div class="ranking"><small>'+esc(f.dimension)+' · Top 5</small>'+(entries?'<ol>'+entries+'</ol>':'<p>'+esc(f.reason)+'</p>')+'</div></div>'
 })
 const fields={title:period.title,date:period.label,scope:esc(scope),source:(example?'模拟数据 · ':'')+esc(source),counts,cards:display(cards).join(''),headline:esc(headline||counts),insights:parts.join(''),actions:tasks.map(k=>'<div><b>'+k+'行动</b><span>'+esc(actions?.[k])+'</span></div>').join(''),note:esc(note),legend:(example?'模拟数据 · ':'')+'满足率、准交率从低到高，其余从高到低，仅供核查',link:url?'<a href="'+esc(url)+'">在飞书查看完整报告 ↗</a>':''}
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
 for(const width of [320,360,390,550,551,768,851,920,960]){
 await p.setViewportSize({width,height:1200})
 assert(await p.evaluate(()=>document.body.scrollWidth<=innerWidth&&document.querySelectorAll(".insights>div").length===6&&document.querySelectorAll(".actions>div").length===3&&document.querySelectorAll('article').length===6&&document.querySelectorAll('.ranking').length===6&&document.querySelectorAll('article .amounts dd').length===11&&[...document.querySelectorAll('.metric,article,li,.amounts')].every(a=>a.scrollWidth<=a.clientWidth)))
 }
 await p.locator('main').screenshot({path:base+'.png'});console.log(base+'.png')
 }finally{await browser.close()}
}
module.exports={build,names,display,tasks}
if(require.main===module)main().catch(e=>{console.error(e);process.exitCode=1})
