'use strict'

const { compare, parentRule, bySeverity, isStock } = require('./query-exceptions.cjs')
const { regionalMetrics, regionalRule } = require('./regional.cjs')
const metricOrder = ['订单满足率', '准交率', '60天以上货龄占比', '可发货天数', '作废率', '改单率']
const byMetric = (a, b) => metricOrder.indexOf(a.metric) - metricOrder.indexOf(b.metric)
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
function missing(record, scope, period, key) {
  const label = scope + ' ' + period
  const series = record?.values[scope]?.[period]
  const issues = record?.gaps?.filter(s => s.startsWith(label + ' · ')) || []
  if (record?.empty?.includes(label) || issues.some(s => /无记录|无来源数据/.test(s))) return '无业务数据'
  if (issues.some(s => /无同截止/.test(s))) return '无可比日期'
  if (issues.some(s => /分母为零/.test(s))) return '分母为零'
  if (issues.some(s => /缺失|部分数据|重复|不一致|排除/.test(s)) || series?.[key] === null) return '数据不全'
  if (series && !Object.hasOwn(series, key)) return '无业务数据'
  return '未查询完成'
}
function measurement(record, scope, period, key, metric = record?.metric) {
  const value = record?.values[scope]?.[period]?.[key]
  return Number.isFinite(value) ? format(metric, value) : missing(record, scope, period, key)
}
function delta(record, scope, period, prior, key) {
  const a = record.values[scope]?.[period]?.[key], b = record.values[scope]?.[prior]?.[key]
  if (!Number.isFinite(a)) return missing(record, scope, period, key)
  if (!Number.isFinite(b)) return missing(record, scope, prior, key)
  return change(record.metric, a, b)
}
function change(metric, a, b) {
  if (!Number.isFinite(a) || !Number.isFinite(b)) return '—'
  return (a > b ? '+' : '') + (a - b).toFixed(2) + (metric === '可发货天数' ? ' 天' : ' 个百分点')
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
function componentText(metric, source = {}) {
  const { numerator, denominator, inventory, agedInventory } = source
  const line = (name, value, unit = '件') =>
    '<span>' + name + ' ' + (Number.isFinite(value) ? amount(value) + ' ' + unit : '—') + '</span>'
  let text
  if (isStock(metric)) {
    text = line('当前库存量', inventory)
    if (metric === '60天以上货龄占比') text += line('60天以上库存量', agedInventory)
  } else if (metric === '准交率') {
    text = line('订单张数', denominator, '张') + line('未准交张数', denominator - numerator, '张')
  } else {
    text = line('订单量', denominator)
    if (metric === '订单满足率') text += line('缺货量（已开订单）', denominator - numerator)
    else text += line(metric === '作废率' ? '作废量' : '改单量', numerator)
  }
  return '<span class="metric-parts">' + text + '</span>'
}
function componentsFor(record, scope, period, key) {
  if (!Number.isFinite(record.values[scope]?.[period]?.[key])) return ''
  const source = isStock(record.metric) ? record.stock : record.orders
  return componentText(record.metric, source?.[scope]?.[period]?.[key] ?? {})
}
function metricCell(record, scope, period, key, mark, track) {
  const value = record.values[scope]?.[period]?.[key]
  const primary = track(measurement(record, scope, period, key))
  if (!Number.isFinite(value)) return primary
  const current = primary + mark + componentsFor(record, scope, period, key)
  if (period === 'week') return current
  const comparison = (label, prior) => {
    const result = track(delta(record, scope, period, prior, key), true)
    if (!record.values[scope]?.[prior] && result === '未查询完成') return ''
    return '<span class="period-diff">' + label + ' ' + result + '</span>'
  }
  const yearly = ['订单满足率','作废率','改单率','可发货天数'].includes(record.metric) || scope === '品类'
  return current + comparison('月环比', 'prevMonth') + (yearly ? comparison('月同比', 'yearMonth') : '')
}
function cardComparisons(record) {
  const pair = (label, value) => '<div class="delta-row"><span>' + label + '</span><b>' + value + '</b></div>'
  const diff = (label, current, prior) => pair(label, delta(record, '全国', current, prior, '[]'))
  return '<div class="delta">' + diff('月环比','month','prevMonth') + diff('月同比','month','yearMonth') +
    '<div class="week-value">' + pair('本周', measurement(record, '全国', 'week', '[]')) + componentsFor(record, '全国', 'week', '[]') + '</div>' +
    diff('周环比','week','prevWeek') + diff('周同比','week','yearWeek') + '</div>'
}

const topLimit = 5
function rankDrill(ordered) {
  for (const [priority, item] of ordered.entries()) item.priority = priority
}
function childTable(scope, items) {
  const regional = scope === '大区省区'
  const headers = [regional ? '销售组' : scope === '品类' ? '基地' : '品类', '指标', '实际值', '指标组成', '目标', '风险状态']
  if (regional) headers.splice(1,0,'所属省区')
  const metrics = [...new Set(items.map(item => item.metric))]
  const groups = metrics.map(metric => items.filter(item => item.metric === metric).sort(bySeverity).slice(0, topLimit))
  const primary = groups[0]
  const extra = groups.slice(1).flat()
  function renderItem(item) {
    const goal = esc(item.target || '—') + (item.reference ? '（参考' + esc(item.reference) + '）' : '')
    const label = (item.reference ? '筛查' : '') + names[item.status]
    const name = esc(item.child) + (item.code ? '<small class="sales-code">' + esc(item.code) + '</small>' : '')
    const cells = [name]
    if (regional) cells.push(esc(item.parent))
    const note = item.mismatch ? '（回算待核）' : item.calculated ? '（回算）' : ''
    cells.push(esc(item.metric), format(item.metric, item.value) + note)
    cells.push(componentText(item.metric, item))
    cells.push(goal)
    cells.push(label)
    const priority = item.priority == null ? '' : ' data-priority="' + item.priority + '"'
    return row(cells, ' data-status="' + item.status + '" data-metric="' + esc(item.metric) + '"' + priority, cells.length)
  }
  const counts = {}
  for (const item of items) counts[item.metric] = (counts[item.metric] || 0) + 1
  const meta = items.length > topLimit || metrics.length > 1 ? ' data-total="' + items.length + '" data-counts="' + esc(JSON.stringify(counts)) + '"' : ''
  const main = table(headers, primary.map(renderItem), headers.length).replace('<table>', '<table' + meta + '>')
  const candidates = extra.length ? '<template class="metric-candidates">' + table(headers, extra.map(renderItem), headers.length) + '</template>' : ''
  return '<template class="child-exceptions">' + main + candidates + '</template>'
}
const pathOrder = bySeverity
function drill(scope, period, records) {
  const groups = new Map()
  for (const record of records) {
    const detail = record.details.find(entry => entry.scope === scope && entry.name === period)
    const items = detail?.exceptions || []
    for (const item of items) {
      if (!['severe', 'warning'].includes(item.status)) continue
      const key = JSON.stringify(scope === '应责总监' ? [item.base, item.parent] : [item.parent])
      if (!groups.has(key)) groups.set(key, [])
      groups.get(key).push({ ...item, metric: record.metric })
    }
  }
  for (const items of groups.values()) items.sort(pathOrder)
  const ordered = [...groups.values()].flat().sort(pathOrder)
  rankDrill(ordered)
  return groups
}
const plans = {
  作废率: { evidence: '订单作废时间、原因码和原始需求', action: '按作废原因归类，逐笔核对重复下单与需求取消记录', owner: '销售运营', mechanism: '每周汇总作废原因，重复作废的客户在下单前由销售复核需求，次周检查复发记录', check: '作废原因清单和原始订单', pair: '改单率' },
  改单率: { evidence: '变更前后的订单版本、时间和审批记录', action: '区分数量、交期和品项变更，优先复核多次修改的订单', owner: '销售运营、计划管理', mechanism: '对重复改单设置复核环节，由销售和计划共同确认变更原因，每周检查重复改单量', check: '变更明细及重复改单清单', pair: '作废率' },
  订单满足率: { evidence: '未满足订单行、可用库存和预计到货日期', action: '将未满足量逐项匹配可用库存、生产入库和调拨到货计划', owner: '计划管理、供应协调', mechanism: '按需求日期滚动核对供给缺口，提前标记无法按期补足的订单', check: '未满足量清单及补货日期', pair: '准交率' },
  准交率: { evidence: '执行单承诺日期、出库和签收时间', action: '按执行单核对承诺与实际交付时间，标出延误发生的环节', owner: '交付管理、物流', mechanism: '在承诺交期前检查备货和在途节点，预计延期时通知物流协调，每周复盘延期执行单', check: '延期执行单与交付凭证', pair: '订单满足率' },
  '60天以上货龄占比': { evidence: '库存批次、剩余效期和渠道可售范围', action: '按批次列出超龄库存，优先核对近期需求和可调拨数量', owner: '库存管理、销售运营', mechanism: '按剩余效期分层跟踪超龄库存，每周核销实际去化量', check: '超龄批次清单及去化件数', pair: '可发货天数' },
  可发货天数: { evidence: '现存件数、日均计划需求和待入库数量', action: '对照需求计划复核库存覆盖天数，评估调整补货节奏的空间', owner: '计划管理、库存管理', mechanism: '定期联查库存覆盖天数和货龄，跟踪补货调整后的库存变化', check: '需求版本和调整前后的库存件数', pair: '60天以上货龄占比' }
}
const summaryCard = (title, text, kind = '') => '<div class="summary-card' + (kind ? ' ' + kind : '') + '"><strong>' + title + '</strong><p>' + text + '</p></div>'
const grid = cards => '<div class="summary-grid">' + cards.join('') + '</div>'
function trend(metric, value, previous) {
  const diff = value - previous
  if (!Number.isFinite(value) || !Number.isFinite(previous)) return ''
  if (Math.abs(diff) < 0.005) return '基本持平'
  return (diff > 0 ? '上升 ' : '下降 ') + Math.abs(diff).toFixed(2) + (metric === '可发货天数' ? ' 天' : ' 个百分点')
}
function overviewCards(healthy, risk, unknown, records) {
  const pace = []
  for (const record of records) {
    const { metric, values } = record
    const week = values.全国?.week?.['[]']
    const movement = trend(metric, week, values.全国?.prevWeek?.['[]'])
    if (movement && (risk.length ? risk.some(s => s.startsWith(metric + ' ')) : ['订单满足率','准交率'].includes(metric))) {
      pace.push(metric + '较上周' + movement)
    }
  }
  const concerns = [...risk, ...unknown]
  return grid([
    summaryCard('正向表现', healthy.length ? '本周达标的指标有' + healthy.join('、') + '。' : '本周暂无可确认达标的指标。', 'good'),
    summaryCard('主要风险', concerns.length ? '本周需关注' + concerns.join('，') + '。' : '已判级的全国指标均达标，局部异常见各维度明细。', 'risk'),
    summaryCard('周度节奏', pace.length ? pace.join('，') + '。' : '暂无可用的周环比数据。', 'rhythm')
  ])
}
function observation(record, scope, period, key, label, rule, reference) {
  const { metric, values, stock } = record
  const series = values[scope]
  const value = series[period]?.[key]
  const state = status(value, rule)
  const line = metric + ' ' + format(metric, value)
  const comparison = line + (reference ? '（参考' + esc(reference) + ' ' : '（目标 ') + target(metric, rule) + '）'
  return { metric, key, label, line, comparison, text: label + ' · ' + comparison, status: state, value, threshold: rule.healthyValue, stock: stock?.[scope]?.[period]?.[key], reference }
}
function highlights(findings, changes, fallback, review, managed) {
  const focus = findings[0] || fallback
  const cards = []
  if (findings.length) cards.push(summaryCard('重点风险', findings.slice(0, 3).map(f => f.text).join('。') + '。', 'risk'))
  else if (fallback) cards.push(summaryCard('局部异常', fallback.text + '。', 'risk'))
  changes.sort((a,b) => a.diff - b.diff)
  const movement = []
  if (changes[0]?.diff <= -0.005) movement.push(changes[0].label + '下降 ' + (-changes[0].diff).toFixed(2) + ' 个百分点')
  if (changes.at(-1)?.diff >= 0.005) movement.push(changes.at(-1).label + '提高 ' + changes.at(-1).diff.toFixed(2) + ' 个百分点')
  if (movement.length) cards.push(summaryCard('订单满足率环比', movement.join('，') + '。'))
  if (review) cards.push(summaryCard('改善建议', esc(review.fact.object + ' · ' + review.action)))
  else if (focus) cards.push(summaryCard(managed ? '常规核查建议' : '改善建议', '优先核查' + focus.label + '的' + focus.metric + '。' + plans[focus.metric].action + '。'))
  return cards.length ? grid(cards) : ''
}
function localFinding(groups) {
  const all = []
  for (const [key, items] of groups) {
    for (const it of items) {
      const leaf = it
      if (!leaf || !['severe','warning'].includes(leaf.status)) continue
      const label = JSON.parse(key).map(esc).join(' / ')
      const line = it.metric + ' ' + format(it.metric, leaf.value)
      all.push({ ...leaf, metric: it.metric, key, label, line, text: label + ' · ' + esc(leaf.child) + ' · ' + line })
    }
  }
  return all.sort(bySeverity)[0]
}
function issueCards(heading, scope, findings, records, analysis) {
  const grouped = new Map()
  for (const f of findings) {
    if (!grouped.has(f.key)) grouped.set(f.key, [])
    grouped.get(f.key).push(f)
  }
  const cards = [...grouped.values()].slice(0, 4).map(items => {
    const first = items[0]
    const displayed = [...items].sort(byMetric)
    const review = analysis?.find(a => a.fact.scope === scope && esc(a.fact.object) === first.label && items.some(it => it.metric === a.fact.metric))
    const plan = plans[first.metric]
    const pair = records.find(r => r.metric === plan.pair)?.values[scope]?.week?.[first.key]
    const check = Number.isFinite(pair) ? ['同期' + plan.pair + ' ' + format(plan.pair, pair)] : []
    const inventory = items.find(f => Number.isFinite(f.stock?.inventory))?.stock
    if (inventory) check.push('现存 ' + amount(inventory.inventory) + ' 件' + (Number.isFinite(inventory.agedInventory) ? '，其中超龄 ' + amount(inventory.agedInventory) + ' 件' : ''))
    const rows = [
      ['指标对照', displayed.map(it => it.comparison).join('。')],
      ['同期对照', check.filter(Boolean).join('，')],
      ['分析判断', review && esc(review.judgment)],
      ['原因核查', '核对' + plan.evidence + '。'],
      [analysis && !review ? '常规核查建议' : '短期行动', review ? esc(review.action) : items.slice(0, 2).map(it => plans[it.metric].action + '。').join('')],
      [analysis && !review ? '机制参考' : '长期机制', review ? esc(review.mechanism) : plan.mechanism + '。'],
      ['验收依据', review ? esc(review.verify) : plan.check]
    ].filter(([,text]) => text)
    const name = first.label + (scope === '基地' && !first.label.endsWith('基地') ? '基地' : '')
    return '<article class="issue" data-status="' + first.status + '"><div class="issue-header"><div><div class="issue-title">' + name +
      '</div><div class="issue-metric">' + displayed.map(it => it.line).join('｜') + '</div></div>' + badge(first.status) + '</div><dl>' +
      rows.map(([k,v]) => '<dt>' + k + '</dt><dd>' + v + '</dd>').join('') +
      '</dl><div class="evidence">' + (first.reference ? first.metric + '按' + esc(first.reference) + '筛查。' : '') + '本期未提供执行台账，实际原因和改善进度待核实。</div></article>'
  })
  return cards.length ? '<h3>' + heading + '</h3><div class="issue-grid">' + cards.join('') + '</div>' : ''
}
function actionPlan(items) {
  const distinct = new Map()
  for (const item of items) if (!distinct.has(item.metric)) distinct.set(item.metric, item)
  const actions = [], mechanisms = [], followup = []
  for (const item of [...distinct.values()].slice(0, topLimit).sort(byMetric)) {
    const { metric, text } = item
    const plan = plans[metric]
    actions.push(row([metric, plan.action, text, '<span class="action-status pending">待核实</span>', plan.owner, plan.check], '', 6))
    mechanisms.push(row([metric, plan.mechanism, plan.owner, '下周复核' + metric + '与本周的差异'], '', 4))
    followup.push('<div class="next-item"><span class="next-no">' + String(followup.length + 1).padStart(2,'0') + '</span><div><strong>' + item.label + ' · ' + metric + '</strong><p>核对' + plan.check + '，跟踪指标是否恢复。</p></div></div>')
  }
  const wrapped = (headers, rows) => '<div class="table-wrap">' + table(headers, rows, headers.length) + '</div>'
  return '<h3>6.1 改善建议与执行情况</h3>' + (actions.length ?
    wrapped(['指标','建议动作','本周核查对象','执行状态','建议协同角色','验收依据'], actions) +
    '<h3>6.2 长期规划</h3>' + wrapped(['指标','建议机制','建议协同角色','复核方式'], mechanisms) +
    '<h3>附：下周重点</h3><div class="next-week">' + followup.join('') + '</div>' :
    '<p class="footnote">本周暂无可列入改善清单的已核实异常，数据覆盖范围见下方说明。</p>')
}
function dimension(scope, period, records, rules, focus, track) {
  const director = scope === '应责总监'
  const columns = director ? 2 : 1
  const headings = director ? [scope, '对应基地'] : [scope]
  const month = period === 'month'
  const groups = drill(scope, period, records)
  const members = new Set(groups.keys())
  const sources = records.filter(r => r.values[scope])
  for (const source of sources) {
    for (const key of Object.keys(source.values[scope][period] || {})) members.add(key)
    headings.push(source.metric)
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
    for (const record of sources) {
      const { metric, values, stock } = record
      const series = values[scope]
      const value = series[period]?.[key]
      const priorValue = month ? series.prevMonth?.[key] : undefined
      const policy = rules[metric]
      const official = parentRule(policy, scope, labels[0])
      const reference = !official && ['作废率', '改单率'].includes(metric) && policy?.全国
      const rule = official || reference
      const state = status(value, rule)
      const flagged = state === 'warning' || state === 'severe'
      if (flagged) {
        if (state === 'severe' || !risk) risk = state
        findings.push(observation(record, scope, period, key, esc(labels.join(' / ')), rule, reference ? '全国分档' : ''))
      }
      if (metric === '订单满足率' && Number.isFinite(value) && Number.isFinite(priorValue)) changes.push({ label: esc(labels.join(' / ')), diff: value - priorValue })
      const mark = flagged ? ' ' + (reference ? '筛查' : '') + badge(state) : ''
      cells.push(metricCell(record, scope, period, key, mark, track))
    }
    rows.push(row(cells, risk ? ' data-status-row="' + risk + '"' : '', columns))
  }
  const local = localFinding(groups)
  findings.sort(bySeverity)
  const summary = highlights(findings, changes, local, focus?.analysis?.find(a => a.fact.scope.startsWith(scope)), track?.managed)
  if (!month) {
    focus.items.push(...findings)
    if (local) focus.locals.push(local)
  }
  return '<div class="table-wrap">' + table(headings, rows, columns) + '</div>' + summary
}
function regionalTable(period, records, rules, focus, track) {
  const findings = []
  const orgs = new Map()
  const key = (...parts) => JSON.stringify(parts)
  const get = (region, province) => {
    if (!orgs.has(region)) orgs.set(region, new Map())
    const areas = orgs.get(region)
    if (!areas.has(province)) areas.set(province, [])
    return areas.get(province)
  }
  const columns = metricOrder.filter(metric => regionalMetrics.includes(metric))
  const series = columns.map(metric => records.find(r => r.metric === metric))
  const all = []
  const notes = []
  for (const [i, record] of series.entries()) {
    if (!record) continue
    for (const k of Object.keys(record.values.大区?.[period] || {})) get(JSON.parse(k)[0], null)
    for (const k of Object.keys(record.values.大区省区?.[period] || {})) get(...JSON.parse(k))
    const batch = record.details.find(d => d.scope === '大区省区' && d.name === period)
    const metric = columns[i]
    if (!batch) notes.push(metric + '下钻未完成')
    else {
      if (batch.status !== 'complete') notes.push(metric + '仅覆盖有效分组')
      for (const entry of batch.exceptions) {
        const item = { ...entry, metric }
        get(item.region, item.parent).push(item)
        all.push(item)
      }
    }
  }
  if (!orgs.size) return '<p class="footnote">当前未取得区域分组，不能据此判断达标。详见数据范围与缺口。</p>'
  rankDrill(all.sort(bySeverity))
  const rows = []
  for (const [region, areas] of [...orgs].sort(([a], [b]) => a.localeCompare(b, 'zh'))) {
    const paths = [...areas].filter(([p]) => p !== null)
    for (const [, items] of paths) items.sort(bySeverity)
    paths.sort(([a, x], [b, y]) => bySeverity(x[0], y[0]) || a.localeCompare(b, 'zh'))
    const group = []
    let flagged = false
    for (const [province, items] of [[null,paths.flatMap(p=>p[1]).sort(bySeverity)], ...paths]) {
      const total = province === null
      const id = total ? key(region) : key(region, province)
      const cells = [esc(region), total ? '大区合计' : esc(province)]
      let risk = ''
      for (const [i, record] of series.entries()) {
        const metric = columns[i]
        const value = record?.values[total ? '大区' : '大区省区']?.[period]?.[id]
        const { rule, reference } = regionalRule(metric, rules[metric], total ? '大区' : '省区')
        const state = status(value, rule)
        const bad = ['severe', 'warning'].includes(state)
        if (!total && bad) findings.push(observation(record, '大区省区', period, id, esc(region + ' / ' + province), rule, reference))
        if (bad && (!risk || state === 'severe')) risk = state
        cells.push(record ? metricCell(record, total ? '大区' : '大区省区', period, id, bad ? ' ' + (reference ? '筛查' : '') + badge(state) : '', track) : track('未查询完成'))
      }
      flagged ||= !!risk || items.length > 0
      const available = series.filter(r => Number.isFinite(r?.values.大区省区?.[period]?.[id]))
      const complete = available.length && available.every(r => r.details.some(d => d.name === period && d.scope === '大区省区' && d.status === 'complete'))
      cells.push(items.length ? childTable('大区省区', items) : complete ? '无异常' : '尚未核全')
      const attrs = (total ? ' class="region-total"' : '') + (risk ? ' data-status-row="' + risk + '"' : '')
      group.push(row(cells, attrs, 2))
    }
    if (flagged) group[0] = group[0].replace('<tr ', '<tr data-branch-risk="1" ')
    rows.push(...group)
  }
  const lead = all[0]
  const label = lead && esc(lead.region + ' / ' + lead.parent)
  const local = lead && { ...lead, label, text: label + ' · ' + lead.metric + ' ' + format(lead.metric, lead.value) + '（' + esc(lead.leaf) + '）' }
  findings.sort(bySeverity)
  const summary = highlights(findings, [], local, focus?.analysis?.find(a => a.fact.scope.startsWith('大区省区')), track?.managed)
  if (period === 'week') {
    focus.items.push(...findings)
    if (local) focus.locals.push(local)
  }
  return '<div class="table-wrap region-table">' + table(['大区', '省区', ...columns, '销售组异常'], rows, 2) + '</div>' + summary +
    (notes.length ? '<p class="footnote">' + esc(notes.join('；')) + '。详见末章。</p>' : '')
}
function managementReview(selected) {
  const analysis = selected.slice(0, topLimit)
  const cards = analysis.map(({ fact, judgment, action, verify, mechanism }) => {
    const name = [fact.scope, fact.object].filter((x,i) => !i || x !== fact.scope).join(' · ')
    const facts = [fact.target && (fact.reference ? '参考' + fact.reference : '目标') + ' ' + fact.target,
      fact.trend && '周环比' + fact.trend,
      fact.previousStatus && '按本周' + (fact.reference ? '筛查线' : '目标') + '对照，上一周' + names[fact.previousStatus] + '、本周' + names[fact.status],
      Number.isFinite(fact.inventory) && '现存 ' + amount(fact.inventory) + ' 件',
      Number.isFinite(fact.agedInventory) && '超龄 ' + amount(fact.agedInventory) + ' 件'].filter(Boolean)
    const fields = [['指标对照', facts.join('，')], ['建议协同', plans[fact.metric]?.owner], ['分析判断', judgment], ['短期行动', action], ['验收依据', verify], ['长期机制', mechanism]]
    return '<article class="issue" data-status="' + fact.status + '"><div class="issue-header"><div><div class="issue-title">' + esc(name) +
      '</div><div class="issue-metric">' + esc(fact.metric + ' ' + fact.week) + '</div></div>' + badge(fact.status) +
      '</div><dl>' + fields.filter(([,v]) => v).map(([k,v]) => '<dt>' + k + '</dt><dd>' + esc(v) + '</dd>').join('') +
      '</dl><div class="evidence">按本周数据提出，业务原因和执行进度待核实。</div></article>'
  })
  const next = analysis.map(({fact, verify},i) => '<div class="next-item"><span class="next-no">' + String(i+1).padStart(2,'0') + '</span><div><strong>' + esc(fact.object + ' · ' + fact.metric) + '</strong><p>' + esc(verify) + '</p></div></div>')
  return cards.length ? '<h3>6.1 本周重点判断与改善建议</h3><div class="issue-grid">' + cards.join('') + '</div><h3>6.2 下周复核</h3><div class="next-week">' + next.join('') + '</div>' :
    '<p>本周没有足够的有效证据，暂停提出改善建议。</p>'
}

function renderReport({ ranges, records: inputRecords, rules, template, analysis, quality, counts }) {
  function track(value, comparison = false) {
    if (counts) {
      const counter = (counts[comparison ? 'comparison' : 'current'] ??= { total: 0, valid: 0 })
      counter.total++
      if (/^[-+]?\d/.test(value)) counter.valid++
      else counter[value] = (counter[value] || 0) + 1
    }
    return value
  }
  track.managed = Boolean(analysis)
  const records = inputRecords.map(r => ({ details: [], ...r })).sort(byMetric)
  const period = ranges.week.join(' 至 ')
  const title = '计划管理周报 · ' + period
  const versions = [...new Set(records.flatMap(r => [r.version, r.coverage?.week?.generation]).filter(Boolean))]
  const meta = ['月累计 ' + ranges.month.join(' 至 '), '统计截止 ' + ranges.week[1], '上海时间', 'GEA · ' + (versions.join(' / ') || 'Cube')]
  if (quality?.cutoff) meta.push('原批次已切换，查询止于' + quality.cutoff)
  if (quality) meta.push(quality.limited ? '部分数据覆盖受限，详见第六章' : '数据覆盖见第六章')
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
  for (const record of records) {
    const { metric, values, details } = record
    const get = period => values.全国?.[period]?.['[]']
    const rule = rules[metric]?.全国
    const m = get('month'),
      w = get('week')
    const state = status(m, rule),
      weekly = status(w, rule)
    if (weekly === 'healthy') healthy.push(metric + ' ' + format(metric, w))
    else if (['severe', 'warning'].includes(weekly)) risk.push(metric + ' ' + format(metric, w) + '（' + names[weekly] + '）')
    else unknown.push(metric + ' ' + names[weekly])
    const sample = record.coverage?.week?.sample
    const limited = sample?.known < sample?.total
    const links = ['month', 'week'].map(period => {
      const has = scope => details.some(d => d.name === period && d.scope === scope && d.exceptions.length)
      const id = has('品类') ? 'category' : has('基地') ? 'base' : has('应责总监') ? 'director' : has('大区省区') ? 'region' : ''
      const label = period === 'month' ? '月累计' : '本周'
      const required = ['基地','应责总监','品类',...(regionalMetrics.includes(metric) ? ['大区省区'] : [])]
      const batches = required.map(scope => details.find(d => d.name === period && d.scope === scope) || {status:'incomplete'})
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
        measurement(record, '全国', 'month', '[]') +
        '</div>' + componentsFor(record, '全国', 'month', '[]') +
        '<div class="kpi-target">目标 ' +
        target(metric, rule) +
        '</div>' +
        cardComparisons(record) +
        (limited ? '<div class="sample-note">本周可判定样本 ' + amount(sample.known) + ' / ' + amount(sample.total) + '</div>' : '') +
        '<div class="local-risk">' + links + '</div>' +
        '</article>'
    )
    rows.push(
      row([
        metric,
        track(measurement(record, '全国', 'month', '[]')) + componentsFor(record, '全国', 'month', '[]'),
        track(delta(record, '全国', 'month', 'prevMonth', '[]'), true),
        track(delta(record, '全国', 'month', 'yearMonth', '[]'), true),
        track(measurement(record, '全国', 'week', '[]')) + componentsFor(record, '全国', 'week', '[]'),
        track(delta(record, '全国', 'week', 'prevWeek', '[]'), true),
        track(delta(record, '全国', 'week', 'yearWeek', '[]'), true),
        badge(weekly)
      ])
    )
  }
  html = html.replace('以指标达成、责任对象、问题证据与改善闭环为主线的管理例会视图', '从全国指标查看各维度异常，核对本周风险、短期行动与长期机制。')
  const filters = html.match(/<div class="filters"[^>]*>[\s\S]*?<\/div>/)[0]
  const tasks = [], localTasks = []
  section(
    'overview',
    '卡片按月累计判级，表格末列显示本周状态。',
    filters +
      '<div class="kpis">' +
      cards.join('') +
      '</div><div id="metric-focus" hidden></div><p class="footnote">各项订单量按对应指标的统计范围取数。组成数量标“—”表示缺失或未通过校验。展开明细后可切换指标，每项按严重程度、相对偏差取 TOP 5。指标卡按所选指标和维度独立排名，仅统计已核实分组。基地与品类使用同一组交叉数据，两种查看方向各自排序。周环比对照期为 ' + esc(ranges.prevWeek.join(' 至 ')) + '。维度表未查完的比较列省略，详见第六章。比率变化用百分点，天数用天。作废率、改单率无局部目标时参考全国分档，仅作筛查。货龄按超龄件数与现库存件数的比值判级，使用未舍入值。</p><h3>本期结论摘要</h3>' +
      overviewCards(healthy, risk, unknown, records) +
      (analysis?.length ? grid(analysis.slice(0, 3).map(({fact, judgment}) => summaryCard(esc(fact.object + ' · ' + fact.metric + ' ' + fact.week), esc([fact.trend && '周环比' + fact.trend, judgment].filter(Boolean).join('。'))))) : '') +
      '<div class="table-wrap">' +
      table(['指标', '月累计', '月环比', '月同比', '本周', '周环比', '周同比', '本周状态'], rows) +
      '</div>'
  )
  for (const [i, id, scope] of [
    [2, 'base', '基地'],
    [3, 'director', '应责总监'],
    [4, 'category', '品类']
  ]) {
    const focus = { items: [], locals: localTasks, analysis }
    const hint = scope === '品类' ? '展开查看该品类在哪些基地出现异常。' : scope === '应责总监' ? '按应责总监及对应基地查看异常品类。' : '展开查看该基地的异常品类。'
    section(
      id,
      hint + '切换指标查看各自的前五项异常，按严重程度和相对偏差排序。标注参考的阈值仅用于筛查。',
      '<h3 id="' + id + '-month">' +
        i +
        '.1 ' +
        scope +
        '月度达成</h3>' +
        dimension(scope, 'month', records, rules, undefined, track) +
        '<h3 id="' + id + '-week">' +
        i +
        '.2 ' +
        scope +
        '周度达成</h3>' +
        dimension(scope, 'week', records, rules, focus, track) +
        issueCards(i + '.3 重点' + scope + '原因分析与改善措施（本周）', scope, focus.items, records, analysis)
    )
    tasks.push(...focus.items)
  }
  const areas = { items: [], locals: localTasks, analysis }
  section('region', '大区合计和省区均直接展开至销售组。每个指标最多展示五项已核实异常，覆盖限制见各表下方。',
    '<p class="footnote">各大区合计独立取数。作废率、改单率无区域目标时参考全国分档。销售组按客户与区域唯一匹配。同一销售组可从大区或省区查看，异常条数不可相加。“尚未核全”表示部分分组缺失或查询尚未完成。</p>' +
    '<h3 id="region-month">5.1 大区、省区月累计达成</h3>' + regionalTable('month', records, rules, undefined, track) +
    '<h3 id="region-week">5.2 大区、省区本周达成</h3>' + regionalTable('week', records, rules, areas, track))
  const labels = { month: '本月', week: '本周', prevMonth: '上月同期', prevWeek: '上周', yearMonth: '去年同期', yearWeek: '去年可比周' }
  const gaps = []
  for (const record of records) {
    const issues = record.gaps.map(s => s.replace(/prevMonth|prevWeek|yearMonth|yearWeek|month|week/g, k => labels[k]))
    const missing = ['全国', '基地', '应责总监', '品类'].filter(scope => record.values[scope] && !rules[record.metric]?.[scope])
    if (missing.length) issues.push(missing.join('、') + '判级阈值待确认')
    if (record.details.some(d => d.exceptions.some(item => item.reference))) issues.push('无独立目标的子项已标注参考依据，仅用于筛查')
    if (issues.length) gaps.push('<li>' + record.metric + ' · ' + esc(issues.join('；')) + '</li>')
  }
  const coverage = counts && [counts.current, counts.comparison].map((c,i) => {
    const reasons = Object.entries(c).filter(([k]) => !['valid','total'].includes(k)).map(([k,n]) => k + ' ' + n + ' 格')
    return (i ? '比较期' : '当期') + '有数值 ' + c.valid + ' / ' + c.total + ' 格' + (reasons.length ? '（' + reasons.join('、') + '）' : '')
  }).join('。')
  const snapshots = records.filter(r => isStock(r.metric)).map(r => r.metric + ' ' + (r.coverage?.week?.snapshot || '日期待核'))
  const mappingNote = '<p>库存快照（件） ' + esc(snapshots.join('、')) + '。基地与品类使用同一组交叉数据。准交率按执行单去重，销售组仅展示已核实的异常。</p>'
  section(
    'actions',
    '具体业务原因、责任及执行状态待当期台账核实。',
    (analysis ? managementReview(analysis) : actionPlan([...tasks.sort(bySeverity), ...areas.items, ...localTasks.sort(bySeverity)])) +
    '<h3>数据范围与缺口</h3><p>本期采用 GEA 授权范围内的加工指标。同比周按前推 52 周计算。“无业务数据”表示该口径未返回记录，“数据不全”表示记录无法完整校验，“未查询完成”表示本次未取到该窗口。各维度分别观察，异常条数不可跨维度相加。</p>' +
      (coverage ? '<p class="footnote">主表覆盖情况 · ' + esc(coverage) + '。按表格单元格统计，不代表业务样本覆盖率。</p>' : '') +
      mappingNote +
      '<ul>' +
      gaps.join('') +
      '</ul>'
  )
  html = html.replace("status !== 'healthy'", "['warning','severe'].includes(status)")
  if (/DEMO-V1|页面演示|总监 [ABCD]|西南基地×水饺/.test(html) || cards.length !== 6 || (html.match(/<section class="section"/g) || []).length !== 6) throw Error('周报模板校验失败')
  return html
}
module.exports = { renderReport, status, trend, format, metricOrder }
