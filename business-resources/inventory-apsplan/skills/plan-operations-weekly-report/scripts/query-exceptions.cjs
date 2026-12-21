'use strict'

const models = new Map(
  Object.entries({
    作废率: 'workbench_cancellation_qa',
    改单率: 'workbench_amendment_qa',
    订单满足率: 'workbench_fulfillment_qa',
    准交率: 'workbench_ontime_qa',
    '60天以上货龄占比': 'workbench_stock_age_qa',
    可发货天数: 'workbench_stock_turnover_qa'
  })
)
const levels = new Map(
  Object.entries({
    基地: ['base_name', 'category_name'],
    应责总监: ['base_name', 'director_name', 'category_name'],
    品类: ['category_name', 'material_group_name']
  })
)
const compare = new Map([
  ['<', (x, y) => x < y],
  ['<=', (x, y) => x <= y],
  ['>', (x, y) => x > y],
  ['>=', (x, y) => x >= y]
])
function validDate(date) {
  return typeof date === 'string' && /^\d{4}-\d\d-\d\d$/.test(date) && Number.isFinite(Date.parse(date)) && new Date(date).toISOString().slice(0, 10) === date
}
function checkRule(rule) {
  if (!rule || !compare.has(rule.healthyOp) || !compare.has(rule.severeOp) || !Number.isFinite(rule.healthyValue) || !Number.isFinite(rule.severeValue)) return false
  const lowGood = rule.healthyOp.startsWith('<')
  if (lowGood === rule.severeOp.startsWith('<')) return false
  if (rule.healthyValue === rule.severeValue) return !(rule.healthyOp.endsWith('=') && rule.severeOp.endsWith('='))
  return lowGood ? rule.healthyValue < rule.severeValue : rule.healthyValue > rule.severeValue
}
function numeric(value) {
  if (typeof value !== 'number' && !(typeof value === 'string' && value.trim())) return null
  const n = Number(value)
  return Number.isFinite(n) ? n : null
}
function parentRule(policy, scope, base) {
  if (!policy) return
  if (scope !== '基地') return policy[scope]
  return isBaseKey(base) && Object.hasOwn(policy, base) ? policy[base] : policy.基地
}
function isBaseKey(key) {
  return !!key && !['全国', '基地', '品类', '物料组', 'child', '应责总监', '大区', '省区', '大区省区', '销售组'].includes(key)
}
function drillRule(policy, scope, base) {
  if (!policy) return
  const child = policy.child || policy[scope === '品类' ? '物料组' : '品类']
  if (child) return { rule: child }
  const parent = parentRule(policy, scope, base)
  if (parent) return { rule: parent, reference: scope + '目标' }
  if (scope === '应责总监') {
    const rule = parentRule(policy, '基地', base)
    if (rule) return { rule, reference: '对应基地目标' }
  }
}
function isStock(metric) {
  return metric === '可发货天数' || metric === '60天以上货龄占比'
}
function orderQuantities(metric, n, d, value) {
  if (!Number.isFinite(n) || !Number.isFinite(d) || !Number.isFinite(value) || n < 0 || d <= 0) return
  if (metric !== '改单率' && n > d) return
  if (metric === '准交率' && !(Number.isSafeInteger(n) && Number.isSafeInteger(d))) return
  if (Math.abs(n * 100 / d - value) <= 0.01) return { numerator: n, denominator: d }
}
function quantities(metric, n, d, value, gap) {
  if (!isStock(metric)) return {}
  const age = metric === '60天以上货龄占比'
  if (n == null || d == null || n < 0 || d <= 0 || (age && n > d) || Math.abs(n / d * (age ? 100 : 1) - value) > 0.01) {
    gap('库存基础量缺失或与指标不符，库存量未展示')
    return {}
  }
  return age ? { inventory: d, agedInventory: n } : { inventory: n }
}
function screeningPolicy(metric, policy) {
  if (metric !== '60天以上货龄占比') return policy
  const standard = { healthyOp: '<', healthyValue: 2, severeOp: '>', severeValue: 4 }
  return { 全国: standard, 基地: standard, 应责总监: standard, 品类: standard, 物料组: standard, ...policy }
}
function localRule(metric, policy, scope, base) {
  const explicit = drillRule(policy, scope, base)
  if (explicit) return explicit
  if (scope === '品类' && base) {
    const rule = parentRule(policy, '基地', base)
    if (rule) return { rule, reference: '基地目标' }
  }
  if (['作废率', '改单率'].includes(metric) && policy?.全国) return { rule: policy.全国, reference: '全国分档' }
}
function canDrill(policy, scope, metric) {
  if (localRule(metric, policy, scope, '')) return true
  if (!policy) return false
  return scope !== '品类' && Object.keys(policy).some(isBaseKey)
}
function deviation(item) {
  const threshold = numeric(item.threshold ?? String(item.target || '').match(/-?\d+(?:\.\d+)?/)?.[0])
  return threshold === null ? 0 : Math.abs(item.value - threshold) / (Math.abs(threshold) || 1)
}
function bySeverity(a, b) {
  const rank = { severe: 2, warning: 1 }
  return (
    (rank[b?.status] || 0) - (rank[a?.status] || 0) ||
    (a && b ? deviation(b) - deviation(a) : 0) ||
    String(a?.child || '').localeCompare(String(b?.child || ''), 'zh') ||
    String(a?.base || '').localeCompare(String(b?.base || ''), 'zh')
  )
}
function evaluate(metric, rule, reference, item) {
  if (metric === '60天以上货龄占比' && item.inventory > 0 && item.agedInventory != null)
    item.value = item.agedInventory * 100 / item.inventory
  if (compare.get(rule.healthyOp)(item.value, rule.healthyValue)) return null
  return {
    ...item,
    ...(reference ? { reference } : {}),
    threshold: rule.healthyValue,
    target: rule.healthyOp + ' ' + rule.healthyValue + (metric === '可发货天数' ? '天' : '%'),
    status: compare.get(rule.severeOp)(item.value, rule.severeValue) ? 'severe' : 'warning'
  }
}
function canMapGroups(metric, scope, policy, binding) {
  const additive = binding?.meta?.reconciliation?.contract?.grouping?.additive
  return scope === '品类' && metric !== '准交率' && (isStock(metric) ? additive !== false : additive === true) &&
    (canDrill(policy, '基地', metric) || canDrill(policy, '品类', metric))
}
async function queryExceptions(args, call, signal) {
  const { metric, scope, start, end, rules } = args
  const supplied = args.policy || rules?.policy
  const policy = supplied || !Object.keys(rules || {}).length ? screeningPolicy(metric, supplied) : undefined
  if (scope === '大区省区') return require('./regional.cjs').collectRegional({ ...args, policy: policy || rules }, call, signal)
  const model = models.get(metric),
    dimensions = levels.get(scope)
  if (!model || !dimensions || !validDate(start) || !validDate(end) || start > end) throw Error('指标、维度或期间无效')
  const result = { metric, scope, start, end, status: 'complete', examined: 0, exceptions: [], gaps: [] }
  const gap = message => {
    result.status = 'incomplete'
    if (!result.gaps.includes(message)) result.gaps.push(message)
  }
  if (policy ? !canDrill(policy, scope, metric) && !(scope === '品类' && canDrill(policy, '基地', metric)) : !rules || !Object.keys(rules).length) {
    gap('缺少子级及适用的父级目标')
    return result
  }
  if (!Object.values(policy || rules).every(checkRule)) throw Error('阈值无效或区间重叠')
  const parse = value => (typeof value === 'string' ? JSON.parse(value) : value)
  try {
    const inspected = parse(await call('inspect_cube_model', { model, limit: 50 }))
    const binding = inspected.semanticModel?.find(entry => entry.name === model)
    const members = new Map([...(binding?.dimensions || []), ...(binding?.measures || [])].map(item => [item.name, item.aliasMember || item.name]))
    const field = key => model + '.' + key
    if (
      policy && canMapGroups(metric, scope, policy, binding) &&
      (!members.has(field('material_group_name')) || !canDrill(policy, scope, metric)) &&
      ['base_name', 'director_name', 'sku_code', 'stat_time', 'numerator_final', 'denominator_final'].every(k => members.has(field(k)))
    ) {
      await require('./material-groups.cjs').collectMaterialGroups({ metric, model, start, end, members, policy, result, gap, call, signal, cache: args.cache, generation: args.generation })
      return result
    }
    const missing = [...dimensions, 'stat_time', 'value_final'].filter(key => !members.has(field(key)))
    if (missing.length) {
      gap('模型未返回所需成员：' + missing.join(', '))
      return result
    }
    const fullDims = dimensions.map(field)
    let offset = 0
    const seen = new Set()
    for (;;) {
      signal?.throwIfAborted()
      const request = {
        dimensions: fullDims,
        measures: (isStock(metric) || args.includeQuantities ? ['value_final', 'numerator_final', 'denominator_final'] : ['value_final']).map(field).filter(k => members.has(k)),
        timeDimensions: [{ dimension: field('stat_time'), dateRange: [start, end] }],
        order: Object.fromEntries(fullDims.map(key => [key, 'asc'])),
        limit: 500,
        offset
      }
      if (args.generation && members.has(field('expected_generation'))) request.filters = [{ member: field('expected_generation'), operator: 'equals', values: [args.generation] }]
      const payload = parse(await call('query_business_data', { action: 'query', response_mode: 'inline_complete', queries: [{ name: 'exceptions', query: request }] }))
      const data = payload.datasets?.find(item => item.name === 'exceptions')
      if (!data || !['ok', 'partial'].includes(data.dataStatus) || !Array.isArray(data.rows) || data.offset !== offset) {
        gap('查询结果不可完整使用：' + String(data?.dataStatus || payload.code || '响应缺失'))
        break
      }
      if (data.dataStatus === 'partial') gap('返回部分数据，仅筛查维度和数值完整的记录')
      for (const row of data.rows) {
        const read = key => row[members.get(field(key))] ?? row[field(key)]
        const names = dimensions.map(read)
        const value = numeric(read('value_final'))
        if (names.some(n => typeof n !== 'string' || !n.trim() || ['归属待补全', '未归属', '全国', '合计'].includes(n.trim())) || value === null) {
          const unassigned = scope === '应责总监' && ['归属待补全', '未归属'].includes(names[1]?.trim?.()) &&
            [names[0], names[2]].every(n => typeof n === 'string' && n.trim() && !['归属待补全', '未归属', '全国', '合计'].includes(n.trim())) && value !== null
          gap(unassigned ? '部分总监归属待补全' : '部分行缺少维度或有效数值')
          continue
        }
        const key = JSON.stringify(names)
        if (seen.has(key)) {
          gap('分组键重复，需核对分页或口径')
          continue
        }
        seen.add(key)
        result.examined++
        const parent = names.at(-2),
          child = names.at(-1)
        const { rule, reference } = policy ? localRule(metric, policy, scope, scope === '品类' ? '' : names[0]) || {} : { rule: Object.hasOwn(rules, parent) ? rules[parent] : rules['*'] }
        if (!rule) {
          gap('部分对象缺少适用的筛查目标')
          continue
        }
        const n = numeric(read('numerator_final'))
        const d = numeric(read('denominator_final'))
        const stock = quantities(metric, n, d, value, gap)
        if (metric === '60天以上货龄占比' && stock.agedInventory == null) continue
        const item = { parent, child, ...(scope === '应责总监' ? { base: names[0] } : {}), value, ...stock }
        if (args.includeQuantities && !isStock(metric)) Object.assign(item, orderQuantities(metric, n, d, value))
        const exception = evaluate(metric, rule, reference, item)
        if (exception) result.exceptions.push(exception)
        else if (args.keepCategoryValues && scope !== '品类') {
          (result.categoryValues ??= {})[key] = value
          if (stock.inventory != null) (result.categoryStock ??= {})[key] = stock
        }
      }
      if (!data.hasMorePages) break
      if (!data.rows.length || result.gaps.includes('分组键重复，需核对分页或口径')) {
        gap('分页未完整结束')
        break
      }
      offset += data.rows.length
    }
    if (!result.examined && result.status === 'complete') gap('本期查询返回零行')
  } catch (error) {
    signal?.throwIfAborted()
    gap('取数失败：' + String(error.message || error).slice(0, 450))
  }
  result.exceptions.sort(bySeverity)
  return result
}
module.exports = { queryExceptions, models, levels, validDate, numeric, checkRule, compare, parentRule, canDrill, canMapGroups, evaluate, bySeverity, drillRule, localRule, isStock, quantities, orderQuantities, screeningPolicy }
