'use strict'

const { compare, parentRule, bySeverity, isStock } = require('./query-exceptions.cjs')
const esc = text => String(text).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;')
const unit = metric => (metric === '可发货天数' ? '天' : '%')
const format = (metric, value) => (Number.isFinite(value) ? value.toFixed(2) + unit(metric) : '—')
const target = (metric, rule) => (rule ? esc(rule.healthyOp) + ' ' + rule.healthyValue + unit(metric) : '待确认')
const names = { healthy: '达标', warning: '预警', severe: '严重', unknown: '口径待确认', missing: '数据不足' }
function status(value, rule) {
  if (!Number.isFinite(value)) return 'missing'
  if (!rule) return 'unknown'
  if (compare.get(rule.healthyOp)(value, rule.healthyValue)) return 'healthy'
  return compare.get(rule.severeOp)(value, rule.severeValue) ? 'severe' : 'warning'
}
function change(metric, a, b) {
  if (!Number.isFinite(a) || !Number.isFinite(b)) return '—'
  return (a > b ? '+' : '') + (a - b).toFixed(2) + (metric === '可发货天数' ? ' 天' : ' pct')
}
const badge = state => '<span class="status ' + state + '">' + names[state] + '</span>'
function table(headers, rows, textColumns = 1) {
  const heads = headers.map((h, i) => '<th' + (i >= textColumns ? ' class="num"' : '') + '>' + esc(h) + '</th>').join('')
  return '<table><thead><tr>' + heads + '</tr></thead><tbody>' + rows.join('') + '</tbody></table>'
}
function row(cells, attr = '', textColumns = 1) {
  return '<tr' + attr + '>' + cells.map((c, i) => '<td' + (i >= textColumns ? ' class="num"' : '') + '>' + c + '</td>').join('') + '</tr>'
}
const amount = value => Number.isFinite(value) ? value.toLocaleString('zh-CN', { maximumFractionDigits: 3 }) : '—'
function stockText(metric, stock) {
  if (!isStock(metric)) return ''
  const aged = metric === '60天以上货龄占比' ? '<span>超龄 ' + amount(stock?.agedInventory) + ' 件</span>' : ''
  return '<span class="stock-quantity">' + aged + '<span>现存 ' + amount(stock?.inventory) + ' 件</span></span>'
}
function childTable(scope, items) {
  const material = scope === '品类'
  const headers = material ? ['物料组', '基地', '指标', '实际值', '目标', '偏离目标', '风险状态'] : ['品类', '指标', '实际值', '目标', '风险状态']
  const hasStock = items.some(item => isStock(item.metric))
  if (hasStock) headers.splice(headers.indexOf('目标'), 0, '库存数量')
  const rows = items.map(item => {
    const goal = esc(item.target || '—') + (item.reference ? '（参考' + esc(item.reference) + '）' : '')
    const label = item.status === 'context' ? '下级异常' : (item.reference ? '筛查' : '') + names[item.status]
    const name = esc(item.child) + (item.code ? '<small class="material-code">' + esc(item.code) + '</small>' : '')
    const detail = item.groups?.length ? childTable('品类', item.groups) : ''
    const cells = [name + detail]
    if (material) cells.push(esc(item.base || '全部'))
    const note = item.mismatch ? '（回算待核）' : item.calculated ? '（回算）' : ''
    cells.push(esc(item.metric), format(item.metric, item.value) + note)
    if (hasStock) cells.push(stockText(item.metric, item) || '—')
    cells.push(goal)
    if (material) cells.push(Number.isFinite(item.threshold) ? change(item.metric, item.value, item.threshold) : '—')
    cells.push(label)
    const priority = item.priority == null ? '' : ' data-priority="' + item.priority + '"'
    return row(cells, ' data-status="' + item.status + '" data-metric="' + esc(item.metric) + '"' + priority, cells.length)
  })
  return '<template class="child-exceptions">' + table(headers, rows, headers.length) + '</template>'
}
function categoryPaths(record, scope, period) {
  const director = scope === '应责总监'
  const detail = record.details.find(d => d.name === period && d.scope === scope)
  const category = record.details.find(d => d.name === period && d.scope === '品类' && d.source)
  const material = director ? category?.directorGroups : category
  const paths = new Map()
  for (const item of detail?.exceptions || []) {
    if (!['warning', 'severe'].includes(item.status)) continue
    const key = JSON.stringify(director ? [item.base, item.parent, item.child] : [item.parent, item.child])
    paths.set(key, { ...item, groups: [] })
  }
  for (const group of material?.exceptions || []) {
    if (!['warning', 'severe'].includes(group.status) || !group.base || !group.parent || (director && !group.owner)) continue
    const key = JSON.stringify(director ? [group.base, group.owner, group.parent] : [group.base, group.parent])
    if (!paths.has(key)) {
      const value = detail?.categoryValues?.[key]
      paths.set(key, {
        ...(director ? { base: group.base } : {}),
        parent: director ? group.owner : group.base,
        child: group.parent,
        ...detail?.categoryStock?.[key],
        value: value ?? group.parentValue,
        calculated: value == null && Number.isFinite(group.parentValue),
        status: 'context',
        groups: []
      })
    }
    const path = paths.get(key)
    if (Math.abs(group.parentValue - path.value) >= 0.005) path.mismatch = true
    path.groups.push({ ...group, metric: record.metric })
  }
  return [...paths.values()]
}
function strongest(item) {
  const first = item?.groups?.[0]
  return first && bySeverity(first, item) < 0 ? first : item
}
function pathOrder(a, b) {
  return bySeverity(strongest(a), strongest(b))
}
function drill(scope, period, records) {
  const groups = new Map()
  for (const record of records) {
    const detail = record.details.find(entry => entry.scope === scope && entry.name === period)
    const items = scope === '品类' ? detail?.exceptions || [] : categoryPaths(record, scope, period)
    for (const item of items) {
      if (!['severe', 'warning'].includes(item.status) && !item.groups?.length) continue
      const key = JSON.stringify(scope === '应责总监' ? [item.base, item.parent] : [item.parent])
      if (!groups.has(key)) groups.set(key, [])
      groups.get(key).push({ ...item, metric: record.metric })
    }
  }
  for (const items of groups.values()) items.sort(pathOrder)
  const ordered = [...groups.values()].flat().sort(pathOrder)
  for (const [priority, item] of ordered.entries()) item.priority = priority
  return groups
}
function dimension(scope, period, records, rules) {
  const director = scope === '应责总监'
  const columns = director ? 2 : 1
  const headings = director ? [scope, '对应基地'] : [scope]
  const month = period === 'month'
  const prev = month ? 'prevMonth' : 'prevWeek'
  const prior = month ? 'yearMonth' : 'yearWeek'
  const groups = drill(scope, period, records)
  const members = new Set(groups.keys())
  const sources = records.filter(r => r.values[scope])
  const comparisons = new Set()
  for (const source of sources) {
    const metric = source.metric
    for (const key of Object.keys(source.values[scope][period] || {})) members.add(key)
    headings.push(metric, '环比')
    if (metric === '订单满足率' || (month && (metric === '可发货天数' || scope === '品类'))) {
      comparisons.add(metric)
      headings.push('同比')
    }
  }
  if (!members.size) return '<p class="footnote">本期无可用分组数据，详见末章数据缺口。</p>'
  const rows = []
  const findings = []
  const changes = []
  for (const key of [...members].sort((a, b) => pathOrder(groups.get(a)?.[0], groups.get(b)?.[0]) || a.localeCompare(b, 'zh'))) {
    const labels = JSON.parse(key)
    const cells = (director ? [labels[1], labels[0]] : labels).map(esc)
    const details = groups.get(key)
    if (details) cells[0] += childTable(scope, details)
    let risk = ''
    for (const { metric, values, stock } of sources) {
      const series = values[scope]
      const value = series[period]?.[key],
        priorValue = series[prev]?.[key]
      const policy = rules[metric]
      const official = parentRule(policy, scope, labels[0])
      const reference = !official && ['作废率', '改单率'].includes(metric) && policy?.全国
      const rule = official || reference
      const state = status(value, rule)
      const flagged = state === 'warning' || state === 'severe'
      if (flagged) {
        if (state === 'severe' || !risk) risk = state
        const repeated = !month && state === 'severe' && status(priorValue, rule) === 'severe'
        findings.push({
          state,
          text: esc(labels.join(' / ')) + ' · ' + metric + ' ' + format(metric, value) + (reference ? '（参考全国分档 ' : '（目标 ') + target(metric, rule) + '）' + (repeated ? '，连续两周严重' : '')
        })
      }
      if (metric === '订单满足率' && Number.isFinite(value) && Number.isFinite(priorValue)) changes.push({ label: esc(labels.join(' / ')), diff: value - priorValue })
      const mark = flagged ? ' ' + (reference ? '筛查' : '') + badge(state) : ''
      cells.push(format(metric, value) + mark + (Number.isFinite(value) ? stockText(metric, stock?.[scope]?.[period]?.[key]) : ''), change(metric, value, priorValue))
      if (comparisons.has(metric)) cells.push(change(metric, value, series[prior]?.[key]))
    }
    rows.push(row(cells, risk ? ' data-status-row="' + risk + '"' : '', columns))
  }
  findings.sort((a, b) => Number(b.state === 'severe') - Number(a.state === 'severe'))
  changes.sort((a, b) => a.diff - b.diff)
  const summary = findings.slice(0, 3).map(item => item.text)
  if (changes[0]?.diff < 0) summary.push('满足率降幅最大为 ' + changes[0].label + '，下降 ' + (-changes[0].diff).toFixed(2) + ' 个百分点')
  if (changes.at(-1)?.diff > 0) summary.push('满足率提升最大为 ' + changes.at(-1).label + '，提高 ' + changes.at(-1).diff.toFixed(2) + ' 个百分点')
  return '<div class="table-wrap">' + table(headings, rows, columns) + '</div><p>' + summary.join('。') + '</p>'
}
function renderReport({ ranges, records, rules, template }) {
  const period = ranges.week.join(' 至 ')
  const title = '计划运营周度管理报告 · ' + period
  const versions = [...new Set(records.flatMap(r => [r.version, r.coverage?.week?.generation]).filter(Boolean))]
  const meta = ['月累计 ' + ranges.month.join(' 至 '), '统计截止 ' + ranges.week[1], '上海时间', 'GEA · ' + (versions.join(' / ') || 'Cube')]
  let html = template
    .replace(/<title>.*?<\/title>/, '<title>' + title + '</title>')
    .replace(/<h1>[\s\S]*?<\/h1>/, '<h1>' + title + '</h1>')
    .replace(/<div class="meta">[\s\S]*?<div class="demo-note">[\s\S]*?<\/div>/, () => '<div class="meta">' + meta.map(s => '<span>' + esc(s) + '</span>').join('') + '</div>')
  function section(id, desc, body) {
    const pattern = new RegExp('(<section class="section" id="' + id + '">[\\s\\S]*?<div class="section-desc">)[\\s\\S]*?</section>')
    html = html.replace(pattern, (_, start) => start + esc(desc) + '</div></div>' + body + '</section>')
  }
  const cards = [],
    rows = [],
    healthy = [],
    risk = [],
    unknown = []
  for (const { metric, values, details, stock } of records) {
    const get = period => values.全国?.[period]?.['[]']
    const rule = rules[metric]?.全国
    const m = get('month'),
      w = get('week')
    const state = status(m, rule),
      weekly = status(w, rule)
    if (weekly === 'healthy') healthy.push(metric)
    else if (['severe', 'warning'].includes(weekly)) risk.push(metric + ' ' + format(metric, w))
    else unknown.push(metric + ' ' + names[weekly])
    const links = ['month', 'week'].map(period => {
      const has = scope => details.some(d => d.name === period && d.scope === scope && d.exceptions.length)
      const director = details.some(d => d.name === period && d.directorGroups?.exceptions.length)
      const id = has('品类') ? 'category' : has('基地') ? 'base' : has('应责总监') || director ? 'director' : ''
      const label = period === 'month' ? '月累计' : '本周'
      const batches = details.filter(d => d.name === period)
      if (!id) {
        const partial = batches.filter(d => d.status !== 'complete')
        if (partial.length && partial.every(d => d.unassignedOnly) && batches.some(d => d.examined > 0))
          return '<span>' + label + '已核分组未见异常（部分总监归属待补全）</span>'
        return '<span>' + label + (batches.length && !partial.length ? '未见异常' : '数据不全') + '</span>'
      }
      return '<a href="#' + id + '-' + period + '">' + label + '局部异常</a>'
    }).join('')
    cards.push(
      '<article class="kpi ' +
        state +
        '" data-status="' +
        state +
        '"><div class="kpi-top"><span class="kpi-name">' +
        metric +
        '</span>' +
        badge(state) +
        '</div>' +
        '<div class="kpi-value">' +
        format(metric, m) +
        '</div><div class="kpi-target">目标 ' +
        target(metric, rule) +
        '</div>' +
        '<div class="delta"><div class="delta-row"><span>月环比</span><b>' +
        change(metric, m, get('prevMonth')) +
        '</b></div>' +
        '<div class="delta-row"><span>本周</span><b>' +
        format(metric, w) +
        '</b></div></div>' +
        '<div class="local-risk">' + links + '</div>' +
        '</article>'
    )
    rows.push(
      row([
        metric,
        format(metric, m) + stockText(metric, stock?.全国?.month?.['[]']),
        change(metric, m, get('prevMonth')),
        change(metric, m, get('yearMonth')),
        format(metric, w) + stockText(metric, stock?.全国?.week?.['[]']),
        change(metric, w, get('prevWeek')),
        change(metric, w, get('yearWeek')),
        badge(weekly)
      ])
    )
  }
  const filters = html.match(/<div class="filters"[^>]*>[\s\S]*?<\/div>/)[0]
  const summary = [healthy.length ? '本周达标的指标有' + healthy.join('、') : '', risk.length ? '本周需关注' + risk.join('、') : '', ...unknown].filter(Boolean)
  section(
    'overview',
    '卡片按月累计判级，表格末列显示本周状态。',
    filters +
      '<div class="kpis">' +
      cards.join('') +
      '</div><div id="metric-focus" hidden></div><p class="footnote">点击指标卡上的局部异常，按该指标查看各维度明细。作废率、改单率无局部目标时参考全国分档，仅作筛查。60 天以上货龄占比低于 2% 达标，2% 至 4% 预警，超过 4% 严重。按未舍入值判级。</p><h3>本期结论摘要</h3><p>' +
      summary.join('。') +
      '。</p><div class="table-wrap">' +
      table(['指标', '月累计', '月环比', '月同比', '本周', '周环比', '周同比', '本周状态'], rows) +
      '</div>'
  )
  for (const [i, id, scope] of [
    [2, 'base', '基地'],
    [3, 'director', '应责总监'],
    [4, 'category', '品类']
  ]) {
    const detail = scope === '品类' ? '物料组' : '品类'
    const details = records.flatMap(r => r.details.filter(d => d.scope === scope).flatMap(d => d.exceptions))
    const note = details.some(item => item.reference) ? '标注“参考”的明细仅用于筛查，不作独立考核。' : ''
    const mapped = records.some(r => r.details.some(d => d.scope === '品类' && d.source && (scope === '应责总监' ? d.directorGroups : d)?.exceptions.length))
    const hint = mapped ? (scope === '品类' ? '按基地展示异常物料组。' : '汇总达标也可展开。“下级异常”只提示物料组风险。') : '展开可查看该对象的异常' + detail + '。'
    const empty =
      scope === '品类' && records.some(r => r.gaps.some(g => g.includes('物料组维度未发布'))) ? '相关指标未发布物料组维度，无法下钻。' : '本期没有可展示的' + detail + '异常明细。'
    section(
      id,
      (details.length || mapped ? hint + '按本级及下级最严重的问题排序。' + note : empty) + '缺数和未判级项目见末章。',
      '<h3 id="' + id + '-month">' +
        i +
        '.1 ' +
        scope +
        '月度达成</h3>' +
        dimension(scope, 'month', records, rules) +
        '<h3 id="' + id + '-week">' +
        i +
        '.2 ' +
        scope +
        '周度达成</h3>' +
        dimension(scope, 'week', records, rules)
    )
  }
  const labels = { month: '本月', week: '本周', prevMonth: '上月同期', prevWeek: '上周', yearMonth: '去年同期', yearWeek: '去年可比周' }
  const gaps = []
  for (const record of records) {
    const issues = record.gaps.map(s => s.replace(/prevMonth|prevWeek|yearMonth|yearWeek|month|week/g, k => labels[k]))
    const missing = ['全国', '基地', '应责总监', '品类'].filter(scope => record.values[scope] && !rules[record.metric]?.[scope])
    if (missing.length) issues.push(missing.join('、') + '判级阈值待确认')
    if (record.details.some(d => d.exceptions.some(item => item.reference))) issues.push('无独立目标的子项已标注参考依据，仅用于筛查')
    if (issues.length) gaps.push('<li>' + record.metric + ' · ' + esc(issues.join('；')) + '</li>')
  }
  const checks = records
    .flatMap(r => r.details.filter(d => d.name === 'week' && d.scope === '基地').flatMap(d => d.exceptions.map(e => ({ ...e, metric: r.metric }))))
    .sort(bySeverity)
    .map(e => esc(e.parent + ' / ' + e.child) + ' ' + e.metric + ' ' + format(e.metric, e.value) + (e.reference ? '（参考' + esc(e.reference) + '）' : ''))
  const mappingNote = records.some(r => r.details.some(d => d.source === 'agents_scm_material_in_out_summary_d'))
    ? '<p>按商品编码关联唯一品类、物料组。可加总指标按分子、分母分别汇总后计算，准交率按执行单去重，未发布物料组时仅展示到品类。周转天数取现库存除以计划日均需求，货龄取 60 天以上库存除以现库存，均为截止日快照，单位为件。分母为零或归属不明确的记录不判级。</p>'
    : ''
  section(
    'actions',
    '具体业务原因、责任及执行状态待当期台账核实。',
    '<h3>5.1 本周核查事项</h3><p>' +
      (checks.length ? '优先核对以下异常对应的订单、库存和交付记录。' + checks.slice(0, 5).join('，') : '本期缺少可核实的改善执行记录。') +
      '</p><h3>5.2 下周跟踪</h3><p>按相同对象复核指标变化，结合执行记录和验收证据判断是否关闭。</p>' +
      '<h3>数据范围与缺口</h3><p>本期采用 GEA 授权范围内的加工指标。同比周按前推 52 周计算。缺失值以 — 标注。各维度分别观察，异常条数不可跨维度相加。</p>' +
      mappingNote +
      '<ul>' +
      gaps.join('') +
      '</ul>'
  )
  html = html.replace("status !== 'healthy'", "['warning','severe'].includes(status)")
  if (/DEMO-V1|页面演示|总监 [ABCD]|西南基地×水饺/.test(html) || cards.length !== 6 || (html.match(/<section class="section"/g) || []).length !== 5) throw Error('周报模板校验失败')
  return html
}
module.exports = { renderReport, categoryPaths }
