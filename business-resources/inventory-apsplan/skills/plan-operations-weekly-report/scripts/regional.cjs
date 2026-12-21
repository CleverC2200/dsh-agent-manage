'use strict'

const { models, numeric, orderQuantities, evaluate, validDate, bySeverity, checkRule } = require('./query-exceptions.cjs')
const { fetchRows, loadMapping } = require('./material-groups.cjs')
const regionalMetrics = ['作废率', '改单率', '订单满足率', '准交率']
const sales = metric => regionalMetrics.slice(0, 2).includes(metric)
const key = (...parts) => JSON.stringify(parts)
const org = ['region_name', 'province_name']
const amounts = ['numerator_final', 'denominator_final', 'value_final']
const text = v => String(v ?? '').trim()
const valid = v => v && !['合计', '全国', '未归属', '归属待补全', '未映射', '待确认'].includes(v)
const parse = v => typeof v === 'string' ? JSON.parse(v) : v

function regionalRule(metric, policy = {}, level = '省区') {
  if (policy[level]) return { rule: policy[level] }
  if (level !== '大区' && level !== '省区') {
    if (policy.child) return { rule: policy.child }
    if (policy.省区) return { rule: policy.省区, reference: '省区目标' }
  }
  if (level !== '大区' && policy.大区) return { rule: policy.大区, reference: '大区目标' }
  if (sales(metric) && policy.全国) return { rule: policy.全国, reference: '全国分档' }
  if (!sales(metric) && policy.child) return { rule: policy.child, reference: '统一筛查目标' }
  return {}
}

async function dealerIndex(call, signal, codes, cache) {
  const view = 'dealer_data_qa'
  const source = 'agents_dim_dealer_data_d'
  const names = ['cust_code', 'region_name', 'province_region_name', 'sales_group_code', 'sales_group_name']
  if (!cache.dealers) {
    const info = parse(await call('inspect_cube_model', { model: view, limit: 50 }))
    const dims = info.semanticModel?.find(b => b.name === view)?.dimensions || []
    const fields = new Map(dims.map(d => [d.aliasMember, d.aliasMember]))
    if (!names.every(k => fields.has(source + '.' + k))) throw Error('销售组映射字段未发布')
    cache.dealers = { fields, loaded: new Set(), index: new Map() }
  }
  const { fields, loaded, index } = cache.dealers
  const needed = [...new Set(codes.map(text).filter(v => valid(v) && !loaded.has(v)))]
  for (let i = 0; i < needed.length; i += 500) {
    const values = needed.slice(i, i + 500)
    const rows = await fetchRows(call, signal, source, names, [], null, fields, 2000, {
      name: 'sales_lookup', filters: [{ member: source + '.cust_code', operator: 'equals', values }]
    })
    for (const row of rows) {
      const [customer, region, province, code, name] = row.map(text)
      const id = key(region, province, customer)
      const prev = index.get(id)
      if (![customer, region, province, code, name].every(valid) || (index.has(id) && (prev?.code !== code || prev?.name !== name))) index.set(id, null)
      else index.set(id, { code, name })
    }
    for (const code of values) loaded.add(code)
  }
  return index
}

function exactOrHealthy(item, rule) {
  if (!item.checked) return
  if (item.sources === 1) return item.rate
  if (!rule.healthyOp.startsWith('>')) return
  const minimum = (1 - item.other / item.maxOrders) * 100
  if (minimum > rule.healthyValue + 1e-9) return 'healthy'
}

async function collectRegional(args, call, signal = new AbortController().signal) {
  const { metric, start, end, policy = {}, cache = {}, generation, binding } = args
  if (!regionalMetrics.includes(metric) || !validDate(start) || !validDate(end) || start > end || !Object.values(policy).every(checkRule))
    throw Error('区域指标、期间或目标无效')
  const gateway = call
  call = (method, params) => {
    if (cache.expired?.()) throw Error('已预留报告生成时间')
    return gateway(method, params)
  }
  const model = models.get(metric)
  const bySalesGroup = args.salesOnly || sales(metric)
  const leaf = bySalesGroup ? '销售组' : '物料组'
  const result = { metric, scope: '大区省区', leaf, status: 'complete', examined: 0, exceptions: [], gaps: [] }
  const gap = reason => {
    result.status = 'incomplete'
    if (!result.gaps.includes(reason)) result.gaps.push(reason)
  }
  const { rule, reference } = regionalRule(metric, policy, leaf)
  const accept = (region, province, code, name, value, n, d) => {
    if (![region, province, name].every(valid) || value === null || value < 0 || value > 100) return gap(leaf + '归属或数值不完整')
    result.examined++
    const pair = args.includeQuantities ? orderQuantities(metric, n, d, value) : undefined
    const item = evaluate(metric, rule, reference, { region, parent: province, child: name, code, leaf, value, ...pair })
    if (item) result.exceptions.push(item)
  }
  try {
    if (!rule) throw Error('缺少区域' + leaf + '筛查目标')
    const meta = binding || parse(await call('inspect_cube_model', { model, limit: 50 })).semanticModel?.find(m => m.name === model)
    const fields = new Map([...(meta?.dimensions || []), ...(meta?.measures || [])].map(d => [d.name, d.aliasMember || d.name]))
    const has = k => fields.has(model + '.' + k)
    const filters = generation && has('expected_generation') ? [{ member: model + '.expected_generation', operator: 'equals', values: [generation] }] : []
    const fetch = (dims, measures = amounts, extra = []) => fetchRows(call, signal, model, dims, measures, [start, end], fields, 4000, {
      name: 'regional_groups', filters: filters.concat(extra), gap
    })
    const direct = bySalesGroup ? 'sales_group_name' : 'material_group_name'
    if (has(direct)) {
      const coded = bySalesGroup && has('sales_group_code')
      const dims = coded ? [...org, direct, 'sales_group_code'] : [...org, direct]
      const measures = args.includeQuantities && amounts.every(has) ? ['value_final', 'numerator_final', 'denominator_final'] : ['value_final']
      for (const row of await fetch(dims, measures)) {
        const [region, province, name, code] = row
        const [value, n, d] = row.slice(dims.length).map(numeric)
        accept(text(region), text(province), coded ? text(code) : '', text(name), value, n, d)
      }
    } else {
      const ontime = metric === '准交率'
      if (bySalesGroup && ontime) throw Error('未发布销售组执行单去重值，不能累加客户准交率')
      if (bySalesGroup && !has('customer_code')) throw Error('销售组及客户编码未发布')
      if (!ontime && meta?.meta?.reconciliation?.contract?.grouping?.additive !== true) throw Error('指标未确认分子分母可加总')
      const provinces = new Map()
      if (!bySalesGroup) {
        const paths = args.provinces ? Object.keys(args.provinces).map(v => JSON.parse(v)) : await fetch(org, ['value_final'])
        for (const [region, province] of paths) {
          const r = text(region), p = text(province)
          provinces.set(p, provinces.has(p) && provinces.get(p) !== r ? null : r)
        }
      }
      const rows = await fetch(bySalesGroup ? [...org, 'customer_code'] : ['base_name', 'province_name', 'sku_code'])
      const verifiedRows = ontime && result.status === 'complete'
      const index = bySalesGroup
        ? await dealerIndex(call, signal, rows.map(r => r[2]), cache)
        : await (cache.mapping ??= loadMapping(call, signal))
      const buckets = new Map()
      let unmapped = 0
      for (const [first, area, rawCode, rawN, rawD, rawRate] of rows) {
        const province = text(area), id = text(rawCode)
        const region = bySalesGroup ? text(first) : provinces.get(province)
        const entry = index.get(bySalesGroup ? key(region, province, id) : id)
        if (!valid(region) || !valid(province) || !valid(id) || !entry) {
          unmapped++
          continue
        }
        const k = key(region, province, entry.code)
        const group = buckets.get(k) || { region, province, ...entry, n: 0, d: 0, skus: new Set(), valid: true, checked: verifiedRows, sources: 0, maxOrders: 0, other: 0 }
        buckets.set(k, group)
        const n = numeric(rawN), d = numeric(rawD)
        if (entry.name !== group.name || n === null || d === null || n < 0 || d < 0 || n > d) group.valid = false
        else if (ontime) {
          group.skus.add(id)
          if (n < d) group.hasLate = true
          if (d > 0) {
            group.hasOrders = true
            group.sources++
            group.rate = numeric(rawRate)
            group.maxOrders = Math.max(group.maxOrders, d)
            group.other += d - n
            group.checked &&= Number.isSafeInteger(n) && Number.isSafeInteger(d) && group.rate !== null &&
              Math.abs(group.rate - 100 * n / d) < 0.00001
          }
        } else {
          group.n += n
          group.d += d
        }
      }
      if (unmapped) gap(unmapped + ' 行缺少唯一的大区、省区或' + leaf + '映射，已排除')
      const candidates = new Map()
      if (ontime) result.verification = { single: 0, healthyBound: 0, lookups: 0 }
      for (const item of buckets.values()) {
        const { region, province, code, name, n, d } = item
        if (!item.valid || (ontime ? !item.hasOrders : !d)) {
          gap(leaf + '基础量无效或分母为零，已排除')
          continue
        }
        if (!ontime) accept(region, province, code, name, n * 100 / d, n, d)
        else if (!item.hasLate) accept(region, province, code, name, 100)
        else {
          const resolved = exactOrHealthy(item, rule)
          if (resolved === 'healthy') {
            result.verification.healthyBound++
            result.examined++
            continue
          }
          if (resolved !== undefined) {
            result.verification.single++
            accept(region, province, code, name, resolved)
            continue
          }
          if (!candidates.has(code)) candidates.set(code, { skus: new Set(), items: [] })
          const batch = candidates.get(code)
          for (const sku of item.skus) batch.skus.add(sku)
          batch.items.push(item)
        }
      }
      let rejected = 0
      const batches = [...candidates.values()]
      if (ontime) result.verification.lookups = batches.length
      const width = cache.width || 1
      for (let i = 0; i < batches.length; i += width) {
        const part = batches.slice(i, i + width)
        const replies = await Promise.allSettled(part.map(({ skus }) =>
          fetch(org, ['value_final'], [{ member: model + '.sku_code', operator: 'equals', values: [...skus].sort() }])))
        for (const [offset, reply] of replies.entries()) {
          const { items } = part[offset]
          if (reply.status === 'rejected') {
            signal.throwIfAborted()
            if (cache.managed || !String(reply.reason.message).includes('CUBE_QUERY_REJECTED') || ++rejected >= 2) throw reply.reason
            gap('物料组 ' + items[0].code + ' 未完成 · CUBE_QUERY_REJECTED')
            continue
          }
          rejected = 0
          const rates = new Map(reply.value.map(([r, p, value]) => [key(text(r), text(p)), numeric(value)]))
          for (const { region, province, code, name } of items) accept(region, province, code, name, rates.get(key(region, province)) ?? null)
        }
      }
    }
    if (!result.examined) gap('没有可判定的' + leaf)
  } catch (error) {
    signal.throwIfAborted()
    gap(leaf + '取数未完成 · ' + (String(error.message).match(/(?:CUBE|GEA|MCP)_[A-Z_]+/)?.[0] || String(error.message).split('：')[0].slice(0,60)))
  }
  result.exceptions.sort(bySeverity)
  return result
}

module.exports = { regionalMetrics, regionalRule, collectRegional }
