'use strict'
function checkOrders(n,d) {
  if(!Number.isSafeInteger(n)||!Number.isSafeInteger(d)||n>d)throw Error('准交执行单数无效')
}
module.exports={checkOrders}
