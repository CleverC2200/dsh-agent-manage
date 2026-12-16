const assert=require('node:assert/strict')
const shift=(d,n)=>new Date(Date.parse(d)+86400000*n).toISOString().slice(0,10)
const shanghai=new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai'})
function periods(cadence,day){
 assert(cadence==='daily','只支持日报 daily')
 const today=shanghai.format(new Date())
 day??=shift(today,-1)
 assert(/^\d{4}-\d{2}-\d{2}$/.test(day)&&shift(day,0)===day&&day<today,'截止日必须是已结束的自然日')
 const previous=shift(day,-1)
 const mtd=d=>[d.slice(0,8)+'01',d]
 const orders=mtd(day),baseline=mtd(previous)
 return {cadence,day,previous,orders,baseline,stock:[day,day],stockBaseline:[previous,previous],
 endExclusive:shift(day,1),previousEndExclusive:shift(previous,1),monthStart:orders[0],
 title:'计划运营日报',compare:'较前日',
 label:orders.join(' 至 ')+'　·　对比 '+baseline.join(' 至 ')}
}
module.exports={periods}
