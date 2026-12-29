const path=require('node:path')
const {display,tasks,rankingLayout}=require('./daily.cjs')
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
 for(let i=0;i<38;i++){g.beginPath();g.moveTo(630,148);g.bezierCurveTo(735,145-i*3.7,690,5+i*5,820,58+i*1.6);g.bezierCurveTo(900,100,935,20+i*2,975,5+i*2);g.strokeStyle='rgba(201,16,41,0.22)';g.stroke()}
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
 const items=facts.map(f=>{
   const summary=lines(input.insights[f.name],700)
   const {label,columns,rows}=rankingLayout(f)
   const height=rows?rows*43-7:f.complete?0:30
   return {f,summary,label,columns,height}
 })
 const actions=tasks.map(k=>[k,lines(input.actions[k],686)])
 const ah=24+actions.reduce((n,[,l])=>n+8+23*l.length,0)
 const h=94+items.reduce((n,t)=>n+24+23*Math.max(2,t.summary.length)+t.height,0)+ah+18
 box(32,162,896,h,'white','#efcdd2')
 text('AI 洞察',52,188,16,red,true)
 text('满足率、准交率从低到高，其余从高到低，仅供核查',908,188,13,muted,false,450,true)
 text(input.headline,52,223,24,dark,true,850)
 let y=256
 for(const {f,summary,label,columns,height} of items){
   text(f.name,52,y+10,15,dark,true,148)
   text(f.threshold,52,y+32,13,muted,false,148)
   if(summary.length===1)y+=11.5
   for(const line of summary){text(line,208,y+10,15,gray,false,700);y+=23}
   if(summary.length===1)y+=11.5
   y+=4
   if(f.top.length)text(label,52,y+18,12,muted,false,146)
   else if(!f.complete)text(f.reason,208,y+height/2,14,muted,false,696)
   const width=(700-(columns-1)*7)/columns
   f.top.forEach((row,i)=>{
     const x=208+(i%columns)*(width+7),cy=y+Math.floor(i/columns)*43+18
     const value=row.value.toFixed(2)+f.unit
     box(x,cy-18,width,36,'#f5f7fa',null,6)
     text('0'+(i+1),x+9,cy,11,i?muted:red,true)
     text(value,x+width-9,cy,15,dark,true,76,true)
     const reserved=Math.min(76,g.measureText(value).width)
     text(row.label,x+29,cy,13,gray,false,width-44-reserved)
   })
   y+=height+10
   if(f!==facts.at(-1))box(52,y,856,1,border,null,0)
   y+=10
 }
 box(52,y,856,ah,'#fff5f6',null,8)
 y+=16
 for(const [k,l] of actions){
   text(k+'行动',66,y+9,15,red,true,124)
   for(const line of l){text(line,208,y+9,15,gray,false,686);y+=23}
   y+=8
 }
 const offset=h-209
 text('月累计与库存快照',32,407+offset,21,dark,true);text(counts,928,407+offset,16,gray,false,590,true)
 const money=(n,u)=>n==null?'—':n.toFixed(2)+u
 for(const [i,f] of facts.entries()){
 const m=input.metrics[f.name]||{},x=32+i%3*303,y=438+offset+Math.floor(i/3)*232,bad=f.status==='未达'
 box(x,y,290,220,'white',border)
 text(f.name,x+16,y+25,15,dark,true)
 text(f.status,x+274,y+25,14,bad?red:f.status==='达标'?'#168e58':muted,true,80,true)
 text(money(f.value,f.unit),x+16,y+67,31,f.value==null?muted:dark,true,154)
 text('目标 '+(m.target||'待确认'),x+274,y+69,13,muted,false,105,true)
 box(x+16,y+94,258,1,border,null,0)
 text(period.compare,x+16,y+111,14,gray);text(f.delta,x+274,y+111,14,gray,false,180,true)
 text(f.stock?'快照日':'累计区间',x+16,y+137,14,gray);text(f.stock?m.snapshot||'—':period.orders.map(x=>x.slice(5)).join(' 至 '),x+274,y+137,14,gray,false,180,true)
 box(x+16,y+154,258,1,border,null,0)
 f.amounts.forEach(({label,text:value},index)=>{
   const cy=y+(f.amounts.length===1?186:174+index*26)
   text(label,x+16,cy,14,gray,false,132)
   text(value,x+274,cy,15,dark,true,123,true)
 })
 }
 y=906+offset
 box(32,y+7,896,1,border,null,0)
 y=paragraph(input.note||'比例变化用百分点，库存按快照日展示。',32,y+34,890,14)
 text(input.source,32,y+9,13,muted,false,730)
 if(input.url)text('飞书详见随附链接',928,y+9,13,input.url?red:muted,false,153,true)
 if(y+40>3000)throw Error('超出画布')
 const crop=createCanvas(1920,2*(y+40));crop.getContext('2d').drawImage(c,0,0)
 return crop.toBuffer('image/png')
}
