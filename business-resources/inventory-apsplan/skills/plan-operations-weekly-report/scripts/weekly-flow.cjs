'use strict'

const { models, checkRule, screeningPolicy, parentRule, bySeverity } = require('./query-exceptions.cjs')
const { windows, periods, createBatchRunner } = require('./weekly-report.cjs')
const { regionalMetrics, regionalRule } = require('./regional.cjs')
const { renderReport, status, trend, format, metricOrder } = require('./weekly-html.cjs')

const high = (healthyValue, severeValue) => ({ healthyOp: '>', healthyValue, severeOp: '<', severeValue })
const low = (healthyValue, severeValue) => ({ healthyOp: '<', healthyValue, severeOp: '>', severeValue })
const service = rule => ({ 全国: rule, 基地: rule, 品类: rule, child: rule })
const defaults = {
  订单满足率: service(high(95, 90)),
  准交率: service(high(98.5, 94)),
  '60天以上货龄占比': screeningPolicy('60天以上货龄占比'),
  可发货天数: {
    全国: { ...low(12.5, 12.5), severeOp: '>=' },
    基地: { ...low(11, 11), severeOp: '>=' },
    郑州: { ...low(12.5, 12.5), healthyOp: '<=' }
  },
  作废率: { 全国: low(6, 10) },
  改单率: { 全国: low(2, 5) }
}

const object = x => x && typeof x === 'object' && !Array.isArray(x)
function request({ start, end, weeksAgo, rulesJson }, now = Date.now()) {
  if (start === undefined && end === undefined) {
    const offset = weeksAgo ?? 1
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > 5200) throw Error('weeksAgo 应为非负整数周')
    const today = new Date(now + 8 * 3600000)
    const date = n => new Date(today.getTime() - n * 86400000).toISOString().slice(0, 10)
    const days = (today.getUTCDay() + 6) % 7 + 7 * offset
    start = date(days)
    if (days === 0) throw Error('本周尚无已结束业务日，请指定已完成的日期区间')
    end = date(offset === 0 ? 1 : days - 6)
  } else if (weeksAgo !== undefined) throw Error('不能同时指定日期与相对周次')
  windows(start, end)
  const rules = structuredClone(defaults)
  const changes = JSON.parse(rulesJson ?? '{}')
  if (!object(changes)) throw Error('阈值须为对象')
  for (const [metric, scopes] of Object.entries(changes)) {
    if (!models.has(metric) || !object(scopes)) throw Error('无效指标或层级')
    for (const [scope, rule] of Object.entries(scopes)) {
      if (!scope.trim() || scope in Object.prototype || !object(rule) || Object.keys(rule).length !== 4 || !checkRule(rule) ||
        rule.healthyOp[0] !== defaults[metric].全国.healthyOp[0] ||
        Math.min(rule.healthyValue, rule.severeValue) < 0 ||
        (metric !== '可发货天数' && Math.max(rule.healthyValue, rule.severeValue) > 100)) throw Error('阈值无效或方向不符 ' + metric)
      rules[metric][scope] = rule
    }
  }
  return { start, end, rules }
}

function audit({ records, ranges, cutoff, latestGeneration }) {
  if (records.length !== models.size || new Set(records.map(r => r.metric)).size !== models.size) throw Error('周报指标重复或遗漏')
  const generations = new Set()
  const coverage = []
  let valid = 0
  for (const record of records) {
    const { metric, values } = record
    if (!models.has(metric)) throw Error('未知指标')
    if (record.gaps.some(g => /CUBE_QUERY_REJECTED|CUBE_UNAVAILABLE|GEA_NETWORK_TIMEOUT|GEA_TURN_STOPPED/.test(g)))
      throw Error(metric + ' 存在未完成查询，禁止将查询失败当成无异常交付')
    const missing = []
    const scopes = ['全国', '基地', '应责总监', '品类']
    if (regionalMetrics.includes(metric)) scopes.push('大区', '大区省区')
    for (const scope of scopes) {
      const names = periods(metric, scope)
      for (const name of names) {
        if (!ranges[name]) continue
        const rows = Object.values(values[scope]?.[name] || {})
        if (!rows.some(Number.isFinite)) missing.push(scope + '/' + name)
        else if (name === 'week' || name === 'month') valid++
      }
    }
    for (const info of Object.values(record.coverage || {})) if (info.generation) generations.add(info.generation)
    const sample = record.coverage?.week?.sample
    const partial = sample?.known < sample?.total
    const notes = [...new Set(record.gaps)]
    if (!record.coverage?.week?.generation || !record.coverage?.month?.generation) notes.push('当期加工批次未完全核实')
    if (partial) notes.push('本周可判定样本 ' + sample.known + ' / ' + sample.total)
    if (missing.length) notes.push('无有效记录 ' + missing.join('、'))
    const incomplete = [], exceptions = {}
    for (const scope of scopes.filter(s => !['全国','大区'].includes(s))) {
      for (const name of ['week','month']) {
        const detail = record.details?.find(d => d.name === name && d.scope === scope)
        if (detail?.status !== 'complete') incomplete.push(scope + '/' + name)
        if (name === 'week' && detail) exceptions[scope] = detail.exceptions.length
      }
    }
    if (incomplete.length) notes.push('下钻覆盖受限 ' + incomplete.join('、'))
    record.gaps = [...new Set(notes)]
    coverage.push({ metric, missing, incomplete, exceptions, snapshot: record.coverage?.week?.snapshot,
      notes: record.gaps.length, sample: partial ? [sample.known, sample.total] : undefined })
  }
  if (generations.size > 1) throw Error('跨指标数据批次不一致，已阻止合并交付')
  if (!valid) throw Error('全部当期窗口均无有效数据，未生成空报告')
  return { generation: [...generations][0], cutoff, latestGeneration, limited: coverage.some(c => c.notes > 0), coverage }
}

function evidence({ records, rules }) {
  const facts = []
  for (const metric of metricOrder) {
    const record = records.find(r => r.metric === metric)
    const policy = rules[metric]
    for (const scope of ['全国','基地','应责总监','品类','大区省区']) {
      const series = record.values[scope]
      const candidates = []
      for (const [key, value] of Object.entries(series?.week || {})) {
        if (!Number.isFinite(value)) continue
        const parts = JSON.parse(key)
        const official = parentRule(policy, scope, parts[0])
        const fallback = ['作废率', '改单率'].includes(metric) && policy.全国
        const { rule, reference } = scope === '大区省区' ? regionalRule(metric, policy, '省区') :
          { rule: official || fallback, reference: !official && fallback ? '全国分档' : undefined }
        const level = status(value, rule)
        if (scope !== '全国' && !['severe','warning'].includes(level)) continue
        const previous = series.prevWeek?.[key]
        candidates.push({ scope, object: parts.join(' / ') || '全国', status: level, value,
          threshold: rule?.healthyValue, target: rule && rule.healthyOp + format(metric, rule.healthyValue),
          reference, trend: trend(metric, value, previous) || undefined,
          previousStatus: Number.isFinite(previous) && rule ? status(previous, rule) : undefined,
          month: format(metric, series.month?.[key]), ...record.orders?.[scope]?.week?.[key], ...record.stock?.[scope]?.week?.[key] })
      }
      facts.push(...candidates.sort(bySeverity).slice(0, scope === '基地' ? 2 : 1).map(f => ({ ...f, metric })))
    }
    for (const d of record.details || []) {
      if (d.name !== 'week' || d.scope === '品类' || !d.exceptions.length) continue
      const x = d.exceptions[0]
      const { status, target, reference, value, inventory, agedInventory } = x
      const object = [x.region, x.base, x.parent, x.child].filter(Boolean).join(' / ')
      facts.push({ metric, scope: d.scope + '下钻', object, status, target, reference, value, inventory, agedInventory, limited: d.status !== 'complete' })
    }
  }
  return facts.map(({ threshold, value, ...f }, i) => ({ id: 'E' + (i + 1), ...f, week: format(f.metric, value) }))
}

function prepare(data, resumeId, stats = {}) {
  const quality = audit(data)
  const facts = evidence(data)
  const totals = Object.values(stats).reduce((t, s) => ({
    requests: t.requests + s.requests, reused: t.reused + s.reused, ms: t.ms + s.ms
  }), { requests: 0, reused: 0, ms: 0 })
  const brief = { status: 'analysis', resumeId, week: data.ranges.week, ...quality, facts, stats, totals }
  return { data, brief }
}

function validateAnalysis(text, facts) {
  if (typeof text !== 'string' || text.length > 6000) throw Error('请提供 analysisJson')
  const input = JSON.parse(text)
  const fields = ['judgment','action','verify','mechanism']
  if (!Array.isArray(input) || input.length > 6 || (!input.length && facts.length)) throw Error('请选择一至六项证据写分析')
  const used = new Set()
  return input.map(item => {
    const fact = facts.find(f => f.id === item?.id)
    if (!fact || used.has(item.id) || Object.keys(item).some(k => !['id',...fields].includes(k))) throw Error('证据编号无效、重复或字段越界')
    used.add(item.id)
    for (const key of fields) {
      const value = item[key]
      if (typeof value !== 'string' || !value.trim() || value.length > 160 || /[<>%％\p{N}\p{Cc}]|已确认根因|已完成|已落实|已解决/u.test(value))
        throw Error(item.id + ' ' + key + ' 只写简短分析，不填数字、标记或执行状态')
    }
    if (new Set(fields.map(key => item[key].replace(/[\s，。！？、]/g, ''))).size !== fields.length) throw Error(item.id + ' 请分开写判断、短期行动、验收依据和长期机制')
    if (fact.scope?.startsWith('大区省区') && /基地|应责总监|所属品类|下钻品类|库存归属/.test(item.judgment))
      throw Error(item.id + ' 区域证据不能推断所属基地、品类、总监或库存归属，仅分析本区域数据')
    if (['基地','应责总监','品类'].includes(fact.scope?.replace(/下钻$/, '')) && /大区|省区|销售组/.test(item.judgment))
      throw Error(item.id + ' 不得将销售区域视作基地、总监或品类的下级，请针对本项证据分析')
    if (fact.reference && /超标|未达标|不达标|考核未达|违反考核/.test(item.judgment))
      throw Error(item.id + ' 只有参考筛查线，不能写成正式超标或考核结论，请描述相对筛查线的偏差')
    if (/环比|同比|月累计|上周|上期|由.{0,12}转|转为|转入|升至|降至|进入预警|持续预警|连续.{0,6}(达标|严重|预警)|回落|回升|攀升|下降|上升|走低|走高|恶化|下滑/.test(item.judgment))
      throw Error(item.id + ' 由程序填写趋势和状态变化，请删除所有 judgment 中的比较与趋势，只写潜在业务影响和核查方向')
    return { ...item, fact }
  })
}

async function deliver(state, { directory, input, save, present, signal, template }) {
  const { data, brief } = state.prepared
  const path = directory + '/' + data.filename
  if (!state.artifact) {
    const analysis = validateAnalysis(input.analysisJson, brief.facts)
    const counts = {}
    const html = renderReport({ ...data, template, analysis, quality: brief, counts })
    state.artifact = { html, counts, analysisJson: input.analysisJson }
  }
  const artifact = state.artifact
  if (artifact.analysisJson !== input.analysisJson) throw Error('交付重试请使用原分析')
  signal.throwIfAborted()
  if (!artifact.saved) {
    await save(path, artifact.html)
    artifact.saved = true
  }
  signal.throwIfAborted()
  await present(path)
  return { status: 'delivered', path, generation: brief.generation, cutoff: brief.cutoff, latestGeneration: brief.latestGeneration, week: brief.week, limited: brief.limited || Object.values(artifact.counts).some(c => c.valid < c.total), counts: artifact.counts, coverage: brief.coverage, stats: brief.stats, totals: brief.totals }
}

function createWorkflow() {
  return createBatchRunner({ request, prepare, deliver })
}

module.exports = { createWorkflow, request, prepare, deliver, validateAnalysis }
