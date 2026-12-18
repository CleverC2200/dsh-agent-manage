'use strict'

const { numeric, localRule, drillRule, evaluate, bySeverity, quantities } = require('./query-exceptions.cjs')
const mapModel = 'agents_scm_material_in_out_summary_d'
const mapFields = ['material_code', 'product_categ_name', 'material_group', 'material_group_name']
const parse = v => (typeof v === 'string' ? JSON.parse(v) : v)
const text = v => (v == null ? '' : String(v).trim())
const valid = v => v && !['合计', '全国', '归属待补全', '未归属', '未映射', '待确认'].includes(v)

async function fetchRows(call, signal, model, names, measures, range, members, limit, options = {}) {
  const field = k => model + '.' + k
  const keys = [...names, ...measures]
  if (!keys.every(k => members.has(field(k)))) throw Error('模型缺少物料组映射或基础量字段')
  const dimensions = names.map(field)
  const rows = [],
    seen = new Set()
  let total
  for (;;) {
    signal.throwIfAborted()
    const query = { dimensions, order: dimensions.map(k => [k, 'asc']), offset: rows.length, limit }
    if (options.filters?.length) query.filters = options.filters
    if (range) {
      query.timeDimensions = [{ dimension: field('stat_time'), dateRange: range }]
      query.measures = measures.map(field)
    }
    const name = options.name || 'material_groups'
    const payload = parse(await call('query_business_data', { action: 'query', response_mode: 'inline_complete', queries: [{ name, query }] }))
    const b = payload.datasets?.find(b => b.name === name)
    if (!b || !Array.isArray(b.rows) || b.offset !== rows.length || !(range ? ['ok', 'partial'] : ['ok']).includes(b.dataStatus))
      throw Error(payload.code || '物料组分组或分页不完整')
    if (range && b.dataStatus === 'partial' && b.warnings?.some(w => w.code !== 'METRIC_VALUE_UNAVAILABLE')) throw Error('基础量返回未解决的警告')
    if (b.dataStatus === 'partial') options.gap?.('取数覆盖不完整，仅展示有效分组')
    const count = numeric(b.totalRowCount ?? b.total)
    if (total !== undefined && count !== total) throw Error('分页总数不一致')
    total = count
    for (const row of b.rows) {
      const values = keys.map(k => row[members.get(field(k))] ?? row[field(k)])
      const key = JSON.stringify(values.slice(0, names.length))
      if (seen.has(key)) throw Error('物料分组重复，已停止汇总')
      seen.add(key)
      rows.push(values)
    }
    if (!b.hasMorePages) break
    if (!b.rows.length) throw Error('物料组分页无进展')
  }
  if (!rows.length || (total !== null && rows.length !== total)) throw Error('物料组数据缺失或页数不完整')
  return rows
}

function mapping(rows) {
  const index = new Map()
  for (const row of rows) {
    const [sku, category, code, name] = row.map(text)
    if (!sku) continue
    const prior = index.get(sku)
    if (!valid(category) || !valid(code) || !valid(name) || (index.has(sku) && (!prior || prior.code !== code || prior.category !== category || prior.name !== name)))
      index.set(sku, null)
    else index.set(sku, { category, code, name })
  }
  return index
}

function screen(rows, index, metric, policy, director, gap) {
  const groups = new Map(),
    skipped = new Set(),
    totals = new Map()
  let unmapped = 0,
    invalid = 0,
    empty = 0,
    examined = 0
  const common = drillRule(policy, '品类', '')
  for (const [area, level, material, rawN, rawD] of rows) {
    const base = text(area),
      sku = text(material),
      label = text(level),
      entry = index.get(sku)
    const n = numeric(rawN),
      d = numeric(rawD)
    if (!valid(base) || !valid(label) || !entry || (!director && label !== entry.category)) {
      unmapped++
      continue
    }
    const { category, code, name } = entry
    const owner = director ? label : null
    const k = JSON.stringify([base, owner, category, code])
    const group = groups.get(k) || { base, owner, parent: category, code, child: name, n: 0, d: 0 }
    groups.set(k, group)
    if (n === null || d === null || d < 0 || name !== group.child) {
      skipped.add(k)
      continue
    }
    group.n += n
    group.d += d
    const parent = JSON.stringify([base, owner, category])
    const sum = totals.get(parent) || [0, 0]
    sum[0] += n
    sum[1] += d
    totals.set(parent, sum)
  }
  const exceptions = []
  for (const [key, { n, d, ...group }] of groups) {
    if (skipped.has(key) || n < 0 || (metric === '60天以上货龄占比' && n > d)) {
      invalid++
      continue
    }
    if (!d) {
      empty++
      continue
    }
    const { rule, reference } = common || localRule(metric, policy, director ? '应责总监' : '基地', group.base) || {}
    if (!rule) {
      invalid++
      continue
    }
    const scale = metric === '可发货天数' ? 1 : 100
    const [pn, pd] = totals.get(JSON.stringify([group.base, group.owner, group.parent]))
    const value = (n / d) * scale
    const item = evaluate(metric, rule, reference, { ...group, value, parentValue: (pn / pd) * scale, ...quantities(metric, n, d, value, gap) })
    examined++
    if (item) exceptions.push(item)
  }
  const label = director ? '总监' : '基地'
  if (unmapped) gap(label + '有 ' + unmapped + ' 条商品记录缺少唯一映射、品类或归属，已排除')
  if (invalid) gap(label + '有 ' + invalid + ' 个物料组基础量或目标不完整，未判级')
  if (empty) gap(label + '有 ' + empty + ' 个物料组分母为零，未判级')
  return { examined, exceptions: exceptions.sort(bySeverity) }
}

async function loadMapping(call, controller) {
  const metadata = parse(await call('inspect_cube_model', { model: mapModel, limit: 50 }))
  const binding = metadata.semanticModel?.find(m => m.name === mapModel)
  const fields = new Map((binding?.dimensions || []).map(d => [d.name, d.aliasMember || d.name]))
  return mapping(await fetchRows(call, controller, mapModel, mapFields, [], null, fields, 20000))
}

async function collectMaterialGroups({ metric, model, start, end, members, policy, result, gap, call, signal, cache = {}, generation }) {
  const filters = generation && members.has(model + '.expected_generation') ? [{ member: model + '.expected_generation', operator: 'equals', values: [generation] }] : []
  const controller = signal || new AbortController().signal
  cache.mapping ??= loadMapping(call, controller)
  const index = await cache.mapping
  result.source = mapModel
  for (const director of [false, true]) {
    const dims = ['base_name', director ? 'director_name' : 'category_name', 'sku_code']
    try {
      const rows = await fetchRows(call, controller, model, dims, ['numerator_final', 'denominator_final', 'value_final'], [start, end], members, 4000, { filters })
      const batch = screen(rows, index, metric, policy, director, gap)
      if (director) result.directorGroups = batch
      else Object.assign(result, batch)
    } catch (error) {
      controller.throwIfAborted()
      gap((director ? '总监' : '基地') + '物料组取数失败：' + String(error.message || error).slice(0, 140))
    }
  }
}
module.exports = { collectMaterialGroups, screen, mapping, fetchRows, loadMapping }
