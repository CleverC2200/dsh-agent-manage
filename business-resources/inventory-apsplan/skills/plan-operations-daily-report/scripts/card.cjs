const path=require('node:path')
const {display,tasks}=require('./daily.cjs')
const {createCanvas,GlobalFonts}=require(require.resolve('@napi-rs/canvas',{paths:[__dirname,path.join(require('node:os').homedir(),'.cache','codex-runtimes','codex-primary-runtime','dependencies','node')]}))
module.exports=function render(input,facts,counts){
 facts=display(facts)
 const font=GlobalFonts.families.find(x=>/^(Microsoft YaHei|Noto Sans CJK SC|PingFang SC)$/.test(x.family))
 if(!font)throw Error('缺少中文字体')
 const c=createCanvas(1920,6000),g=c.getContext('2d')
 g.scale(2,2)
 const red='#c91029',dark='#20232a',gray='#555d68',muted='#667085',border='#e3e6ea'
 const box=(x,y,w,h,fill,stroke,r=12)=>{g.beginPath();g.roundRect(x,y,w,h,r);g.fillStyle=fill;g.fill();if(stroke){g.strokeStyle=stroke;g.stroke()}}
 function text(s,x,y,size=15,color=dark,bold=false,width=900,right=false){
 g.font=(bold?'bold ':'')+size+'px "'+font.family+'"'
 g.fillStyle=color;g.textAlign=right?'right':'left';g.textBaseline='middle'
 g.fillText(String(s),x,y,width)
 }
 function paragraph(s,x,y,w,size=16,color=gray){
 let line=''
 g.font=size+'px "'+font.family+'"'
 for(const ch of s){if(g.measureText(line+ch).width>w){text(line,x,y,size,color);line='';y+=size+10}line+=ch}
 text(line,x,y,size,color);return y+size+10
 }
 box(0,0,960,3000,'white',null,0)
 const gradient=g.createLinearGradient(0,0,960,0);gradient.addColorStop(0,'white');gradient.addColorStop(1,'#fff0f2')
 box(0,0,960,152,gradient,null,0)
 for(let i=0;i<38;i++){g.beginPath();g.moveTo(510,148);g.bezierCurveTo(650,145-i*3.7,690,5+i*5,820,58+i*1.6);g.bezierCurveTo(900,100,935,20+i*2,975,5+i*2);g.strokeStyle='rgba(201,16,41,0.22)';g.stroke()}
 box(32,22,42,30,red,null,7);text('PO',40,37,17,'white',true)
 text('计划运营管理驾驶舱   /   '+input.scope,85,37,15,gray,true,450)
 const period=require('./periods.cjs').periods(input.cadence,input.day)
 text(period.title,32,87,36,dark,true)
 text(period.label+'   ·   '+(input.example?'模拟数据，仅供演示':'GEA 实查   /   '+(counts.includes('缺数')?'部分数据可用':'本期结果')),34,130,15,muted)
 const lines=(str,w)=>{
 g.font='15px "'+font.family+'"'
 let a=['']
 for(const word of str.match(/[0-9.,]+%?|[A-Za-z]+|./gu)||[]){
 if(g.measureText(a.at(-1)+word).width>w)a.push('')
 a[a.length-1]+=word
 }
 return a
 }
 const all=[...facts.map(f=>[f.name,input.insights[f.name]]),...tasks.map(k=>[k+'行动',input.actions[k]])].map(([k,v])=>[k,lines(v,696)])
 const h=112+all.reduce((n,[k,l])=>n+8+23*l.length,0)
 box(32,162,896,h,'#fff8f9','#efcdd2')
 text('AI 洞察',52,188,16,red,true)
 text(input.headline,52,223,24,dark,true,850)
 let y=262
 for(const [i,[k,l]] of all.entries()){
 if(i===6){box(52,y-9,856,1,'#efcdd2',null,0);y+=14}
 text(k,52,y,15,i<6?dark:red,true,145)
 for(const line of l){text(line,208,y,15,gray,false,696);y+=23}
 y+=8
 }
 const offset=h-209
 text('月累计与库存快照',32,407+offset,21,dark,true);text(counts,928,407+offset,16,gray,false,590,true)
 const money=(n,u)=>n==null?'—':n.toFixed(2)+u
 for(const [i,f] of facts.entries()){
 const m=input.metrics[f.name]||{},x=32+i%3*303,y=438+offset+Math.floor(i/3)*168,bad=f.status==='未达'
 box(x,y,290,156,'white',border)
 text(f.name,x+16,y+25,15,dark,true)
 text(f.status,x+274,y+25,14,bad?red:f.status==='达标'?'#168e58':muted,true,80,true)
 text(money(f.value,f.unit),x+16,y+67,31,f.value==null?muted:dark,true,154)
 text('目标 '+(m.target||'待确认'),x+274,y+69,13,muted,false,105,true)
 box(x+16,y+94,258,1,border,null,0)
 text(period.compare,x+16,y+111,14,gray);text(f.delta,x+274,y+111,14,gray,false,180,true)
 text(f.stock?'快照日':'累计区间',x+16,y+137,14,gray);text(f.stock?m.snapshot||'—':period.orders.map(x=>x.slice(5)).join(' 至 '),x+274,y+137,14,gray,false,180,true)
 }
 text('各指标异常 Top 5',32,803+offset,21,dark,true)
 text(input.example?'模拟榜单':facts.some(f=>f.top.length)?'待核查项仅按数值排序':'分组数据缺失，暂不排名',928,803+offset,15,muted,false,510,true)
 y=832+offset
 for(const row of [facts.slice(0,3),facts.slice(3)]){
 const splitName=r=>{
  g.font='bold 14px "'+font.family+'"'
  const lines=['']
  for(const ch of (r.label||r.name).match(/[（(][^（）()]{1,12}[）)]|[a-zA-Z0-9.]+|./gu)||[]){
   if(g.measureText(lines.at(-1)+ch).width>235)lines.push('')
   lines[lines.length-1]+=ch
  }
  return lines
 }
 const sizes=Array.from({length:Math.max(...row.map(f=>f.top.length))},(_,j)=>Math.max(...row.map(f=>f.top[j]?splitName(f.top[j]).length:0))*19+44)
 const h=Math.max(150,68+sizes.reduce((a,b)=>a+b,0))
 row.forEach((f,i)=>{
 const x=32+i*303
 box(x,y,290,h,'#fff',border)
 text(f.name,x+14,y+23,15,dark,true)
 text(f.complete?(f.watch?'待核查':'未达榜'):'缺明细',x+275,y+23,13,muted,false,75,true)
 text(f.dimension||'分组待核实',x+14,y+47,13,muted,false,260)
 if(!f.top.length)paragraph(f.reason,x+14,y+86,259,14)
 f.top.forEach((r,j)=>{
 const yy=y+64+sizes.slice(0,j).reduce((a,b)=>a+b,0)
 box(x+12,yy,266,1,border,null,0)
 text('0'+(j+1),x+13,yy+19,12,j?muted:red,true)
 splitName(r).forEach((line,n)=>text(line,x+38,yy+19+n*19,14,dark,true,237))
 text(money(r.value,f.unit),x+277,yy+sizes[j]-18,14,dark,true,79,true)
 text(r.detail||r.path||'',x+38,yy+sizes[j]-18,12,muted,false,158)
 })
 })
 y+=h+13
 }
 box(32,y+7,896,1,border,null,0)
 y=paragraph(input.note||'比例变化用百分点，库存按快照日展示。',32,y+34,890,14)
 text(input.source,32,y+9,13,muted,false,730)
 text(input.url?'飞书详见随附链接':'飞书链接待配置',928,y+9,13,input.url?red:muted,false,153,true)
 if(y+40>3000)throw Error('超出画布')
 const crop=createCanvas(1920,2*(y+40));crop.getContext('2d').drawImage(c,0,0)
 return crop.toBuffer('image/png')
}
