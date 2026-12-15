'use strict'

const { models, levels, validDate, numeric, checkRule, queryExceptions, canDrill, canMapGroups, bySeverity, quantities, isStock, screeningPolicy } = require('./query-exceptions.cjs')
const { renderReport, categoryPaths } = require('./weekly-html.cjs')

const dimensions = {
  全国: [],
  基地: ['base_name'],
  应责总监: ['base_name', 'director_name'],
  品类: ['category_name']
}

function windows(start, end) {
  if (!validDate(start) || !validDate(end) || start > end || Date.parse(end) - Date.parse(start) > 6 * 86400000) throw Error('周报起止日须为同一报告周内的有效日期')
  const shift = (date, days) => new Date(Date.parse(date) + days * 86400000).toISOString().slice(0, 10)
  const month = end.slice(0, 8) + '01'
  const prior = shift(month, -1).slice(0, 8) + '01'
  const lastYear = String(Number(end.slice(0, 4)) - 1) + end.slice(4)
  const previousEnd = prior.slice(0, 8) + end.slice(8)
  return {
    month: [month, end],
    week: [start, end],
    prevMonth: validDate(previousEnd) ? [prior, previousEnd] : null,
    prevWeek: [shift(start, -7), shift(end, -7)],
    yearMonth: validDate(lastYear) ? [lastYear.slice(0, 8) + '01', lastYear] : null,
    yearWeek: [shift(start, -364), shift(end, -364)]
  }
}

function periods(metric, scope) {
  const result = ['month', 'week', 'prevMonth', 'prevWeek']
  if (scope === '全国' || metric === '订单满足率') result.push('yearMonth', 'yearWeek')
  else if (metric === '可发货天数' || (scope === '品类' && metric === '60天以上货龄占比')) result.push('yearMonth')
  return result
}

function drillSummary(record) {
  function counts(batch, label) {
    const keys = new Set()
    const codes = new Set()
    const sources = new Set()
    let severe = 0,
      reference = 0
    for (const [i, item] of batch.exceptions.entries()) {
      const key = JSON.stringify([item.base, item.owner, item.parent, item.code || item.child])
      if (keys.has(key) || !Number.isFinite(item.value) || !['warning', 'severe'].includes(item.status) || (i > 0 && bySeverity(batch.exceptions[i - 1], item) > 0))
        throw Error(record.metric + ' ' + label + ' 异常明细重复、无效或排序错误')
      keys.add(key)
      if (item.code) codes.add(item.code)
      if (item.status === 'severe') severe++
      if (record.metric === '60天以上货龄占比' && !(item.agedInventory >= 0 && item.agedInventory <= item.inventory && item.inventory > 0))
        throw Error('超龄库存数量不符')
      if (item.reference) {
        reference++
        sources.add(item.reference)
      }
    }
    if (batch.examined < keys.size) throw Error(record.metric + ' ' + label + ' 异常条数超过有效分组数')
    return { examined: batch.examined, exceptions: keys.size, severe, warning: keys.size - severe, reference, ...(reference ? { referenceSources: [...sources] } : {}), ...(codes.size ? { distinctCodes: codes.size } : {}) }
  }
  return record.details.map(d => {
    const label = d.name + ' ' + d.scope
    const result = { period: d.name, scope: d.scope, status: d.status, ...(d.unassignedOnly ? { coverageNote: '部分总监归属待补全' } : {}), ...counts(d, label) }
    if (d.scope === '品类' && d.source) {
      result.snapshot = d.snapshot
      result.directorGroups = d.directorGroups ? counts(d.directorGroups, label + ' 总监物料组') : null
      for (const scope of ['基地', '应责总监']) {
        const parent = record.details.find(p => p.name === d.name && p.scope === scope)
        const material = scope === '基地' ? d : d.directorGroups
        if (!material) continue
        const paths = categoryPaths(record, scope, d.name).filter(item => item.groups.length)
        if (paths.some(item => item.mismatch)) {
          const message = label + ' ' + scope + ' · 物料组回算值与品类值不符，已标注待核，保留同归属异常明细'
          if (!record.gaps.includes(message)) record.gaps.push(message)
        }
        const summary = scope === '基地' ? result : result.directorGroups
        summary.linkedCategories = paths.length
        summary.descendantOnly = paths.filter(item => item.status === 'context').length
        summary.parentExceptions = parent?.exceptions.length || 0
        summary.linkedGroups = paths.reduce((sum, item) => sum + item.groups.length, 0)
        if (summary.linkedGroups !== summary.exceptions) throw Error(label + ' ' + scope + ' 物料组路径不完整')
      }
    }
    return result
  })
}

function failure(error) {
  const message = String(error?.message || error)
  return message.match(/(?:CUBE|GEA|MCP)_[A-Z_]+/)?.[0] || (message.includes('timeout') ? '查询超时' : '查询失败或响应格式异常')
}

async function collect(metric, ranges, rules, call, signal, pending, cache) {
  const model = models.get(metric)
  const result = { metric, values: {}, details: [], gaps: [], fetched: 0 }
  const gap = (scope, message) => result.gaps.push(scope + ' · ' + message)
  const parse = raw => (typeof raw === 'string' ? JSON.parse(raw) : raw)
  let inspection
  try {
    inspection = parse(await call('inspect_cube_model', { model, limit: 50 }))
  } catch (error) {
    signal.throwIfAborted()
    gap('模型', failure(error))
    return result
  }
  const binding = inspection.semanticModel?.find(item => item.name === model)
  const fields = new Map([...(binding?.dimensions || []), ...(binding?.measures || [])].map(item => [item.name, item.aliasMember || item.name]))
  const field = key => model + '.' + key
  const supports = key => fields.has(field(key))
  const read = (row, key) => row[fields.get(field(key))] ?? row[field(key)]
  result.version = binding?.meta?.model_revision
  if (!supports('value_final') || !supports('stat_time')) {
    gap('模型', '缺少指标或时间字段')
    return result
  }
  async function fetchWindow(scope, job) {
    signal.throwIfAborted()
    let datasets
    try {
      const response = parse(await call('query_business_data', { action: 'query', response_mode: 'inline_complete', queries: [job] }))
      if (!Array.isArray(response.datasets)) throw Error(response.code || '响应缺失')
      datasets = response.datasets
    } catch (error) {
      signal.throwIfAborted()
      gap(scope + ' ' + job.name, failure(error))
      return
    }
    const data = datasets.find(entry => entry.name === job.name)
    const label = scope + ' ' + job.name
    if (data?.dataStatus === 'empty') {
      gap(label, '无记录')
      return
    }
    if (!data || !['ok', 'partial'].includes(data.dataStatus) || !Array.isArray(data.rows) || data.offset !== job.query.offset) {
      gap(label, '查询结果缺失或分页不匹配')
      return
    }
    if (data.dataStatus !== 'ok') gap(label, '返回部分数据')
    if (!data.rows.length) {
      gap(label, '无记录')
      return
    }
    const values = (result.values[scope][job.name] ??= {})
    let repeated = false
    for (const row of data.rows) {
      const names = dimensions[scope].map(k => read(row, k))
      const value = numeric(read(row, 'value_final'))
      if (scope === '全国' && read(row, 'metric_result')) {
        let info
        try {
          info = parse(read(row, 'metric_result'))
        } catch {
          gap(label, '缺少完整口径信息')
        }
        if (info) {
          result.coverage ??= {}
          result.coverage[job.name] = {
            generation: info.dataset_generation,
            snapshot: info.snapshotDate,
            reason: info.missingReason,
            sample: info.sample,
            scope: info.scope,
            provisional: info.provisional
          }
          if (info.missingReason && value === null) {
            gap(label, info.missingReason)
            continue
          }
          if (info.provisional || /可判定样本|非全量/.test(info.scope || '') || info.sample?.known < info.sample?.total) gap(label, '暂算或仅覆盖可判定样本')
          if (info.snapshotDate && info.snapshotDate !== ranges[job.name][1]) gap(label, '实际快照日 ' + info.snapshotDate)
        }
      }
      if (names.some(n => typeof n !== 'string' || !n.trim()) || value === null) {
        gap(label, '部分维度或数值缺失')
        continue
      }
      const key = JSON.stringify(names)
      if (Object.hasOwn(values, key)) {
        repeated = true
        values[key] = null
        gap(label, '重复分组已剔除')
        continue
      }
      if (scope === '全国') {
        const numerator = numeric(read(row, 'numerator_final'))
        const denominator = numeric(read(row, 'denominator_final'))
        if (denominator === 0) {
          gap(label, '分母为零')
          continue
        }
        if (numerator === null || denominator === null) gap(label, '缺少校验基础量')
        else if (Math.abs((numerator / denominator) * (metric === '可发货天数' ? 1 : 100) - value) > 0.01) {
          gap(label, '全国值与基础量不一致，暂缓展示')
          continue
        }
      }
      if (isStock(metric) && ['week', 'month'].includes(job.name)) {
        const byScope = ((result.stock ??= {})[scope] ??= {})
        const stock = quantities(metric, numeric(read(row, 'numerator_final')), numeric(read(row, 'denominator_final')), value, message => gap(label, message))
        if (stock.inventory != null) (byScope[job.name] ??= {})[key] = stock
      }
      const stock = result.stock?.[scope]?.[job.name]?.[key]
      values[key] = stock?.agedInventory != null ? stock.agedInventory * 100 / stock.inventory : value
    }
    if (data.hasMorePages && !repeated) {
      await fetchWindow(scope, { name: job.name, query: { ...job.query, offset: data.offset + data.rows.length } })
    }
    result.fetched++
  }
  const current = [],
    groups = [],
    history = []
  const unavailable = new Set()
  const viaSku =
    canMapGroups(metric, '品类', rules, binding) &&
    ['base_name', 'director_name', 'sku_code', 'numerator_final', 'denominator_final'].every(supports) &&
    (!supports('material_group_name') || !canDrill(rules, '品类', metric))
  for (const [scope, keys] of Object.entries(dimensions)) {
    if (!keys.every(supports)) {
      gap(scope, '所需分组未发布')
      continue
    }
    result.values[scope] = {}
    const measures = scope === '全国' || isStock(metric) ? ['value_final', 'numerator_final', 'denominator_final'].filter(supports) : ['value_final']
    const jobs = []
    for (const name of periods(metric, scope)) {
      if (!ranges[name]) {
        gap(scope + ' ' + name, '无同截止比较期')
        continue
      }
      const query = { measures: measures.map(field), timeDimensions: [{ dimension: field('stat_time'), dateRange: ranges[name] }], limit: 500, offset: 0 }
      if (keys.length) {
        query.dimensions = keys.map(field)
        query.order = Object.fromEntries(query.dimensions.map(k => [k, 'asc']))
      } else if (supports('metric_result')) {
        query.dimensions = [field('metric_result')]
      }
      jobs.push({ name, query })
    }
    const now = jobs.filter(job => ['month', 'week'].includes(job.name))
    if (scope === '全国') {
      for (const job of now) await fetchWindow(scope, job)
      for (const name of ['month', 'week']) {
        if (/无记录|无来源数据/.test(result.coverage?.[name]?.reason || '')) unavailable.add(name)
      }
      if (unavailable.size) gap('全国', '缺数期间跳过全国对比，下级独立筛查')
    } else {
      for (const job of now) current.push(() => fetchWindow(scope, job))
    }
    const previous = jobs.filter(job => !now.includes(job) && !unavailable.has(job.name.endsWith('Month') ? 'month' : 'week'))
    for (const job of previous) history.push(() => fetchWindow(scope, job))
  }
  for (const [scope, keys] of levels) {
    const mapped = scope === '品类' && viaSku
    if (!mapped && !keys.every(supports)) {
      gap(scope, scope === '品类' ? (metric === '准交率' ? '物料组维度未发布，执行单去重不可按 SKU 相加，展示到品类' : '物料组维度未发布') : '下钻所需维度未发布')
      continue
    }
    if (!mapped && !canDrill(rules, scope, metric)) {
      gap(scope, '缺少子级及适用的父级目标，未筛查')
      continue
    }
    const { month, week } = result.coverage || {}
    const shared =
      ['可发货天数', '60天以上货龄占比'].includes(metric) &&
      month?.generation &&
      month?.snapshot &&
      week?.generation === month.generation &&
      month.snapshot === week.snapshot &&
      !unavailable.size
    for (const name of shared ? ['week'] : ['month', 'week']) {
      const queue = mapped && !isStock(metric) ? groups : current
      queue.push(async () => {
        const [start, end] = ranges[name]
        const batch = await queryExceptions(
          { metric, scope, start, end, policy: rules, keepCategoryValues: viaSku, cache },
          (method, params) => (method === 'inspect_cube_model' && params.model === model ? inspection : call(method, params)),
          signal
        )
        for (const message of batch.gaps) gap(scope + ' ' + (shared ? '月周同快照' : name) + ' 下钻', message.includes('取数失败') ? message.split('取数失败')[0] + failure(message) : message)
        for (const period of shared ? ['week', 'month'] : [name])
          result.details.push({
            scope,
            name: period,
            status: batch.status,
            ...(batch.gaps.length === 1 && batch.gaps[0] === '部分总监归属待补全' ? { unassignedOnly: true } : {}),
            examined: batch.examined,
            exceptions: batch.exceptions,
            categoryValues: batch.categoryValues,
            categoryStock: batch.categoryStock,
            directorGroups: batch.directorGroups,
            source: batch.source,
            snapshot: result.coverage?.[period]?.snapshot
          })
      })
    }
  }
  pending.push({ result, current, groups, history })
  return result
}

async function runWeekly({ start, end, rules }, call, save, signal, template, now = Date.now) {
  const comparisonDeadline = now() + 16 * 60 * 1000
  rules = { ...rules, '60天以上货龄占比': screeningPolicy('60天以上货龄占比', rules['60天以上货龄占比']) }
  const ranges = windows(start, end)
  for (const [metric, scopes] of Object.entries(rules)) {
    if (!models.has(metric) || !Object.values(scopes).every(checkRule)) throw Error('无效指标或阈值 ' + metric)
  }
  const records = [],
    pending = []
  let stopped
  async function request(method, params) {
    signal.throwIfAborted()
    if (stopped) throw Error(stopped)
    try {
      return await call(method, params)
    } catch (error) {
      const code = failure(error)
      if (['GEA_TURN_STOPPED', 'CUBE_UNAVAILABLE', 'GEA_NETWORK_TIMEOUT', 'GEA_MCP_RESPONSE_TOO_LARGE'].includes(code)) stopped ??= code
      throw error
    }
  }
  const saveRecord = record => save(models.get(record.metric) + '.json', JSON.stringify({ ranges, record }))
  const cache = {}
  for (const metric of models.keys()) {
    signal.throwIfAborted()
    const record = await collect(metric, ranges, rules[metric], request, signal, pending, cache)
    records.push(record)
    if (pending.at(-1)?.result !== record) await saveRecord(record)
  }
  await save('current.json', JSON.stringify({ ranges, records }))
  const filename = '计划管理周报-' + start + '至' + end + '.html'
  const stages = { current: '当期维度', groups: '订单物料组', history: '比较期' }
  for (const phase of Object.keys(stages)) {
    const tasks = phase === 'current' ? [...pending].sort((a, b) => Number(isStock(b.result.metric)) - Number(isStock(a.result.metric))) : pending
    for (const task of tasks) {
      const jobs = task[phase]
      const scheduled = jobs.length
      while (jobs.length && !stopped) {
        signal.throwIfAborted()
        if (phase !== 'current' && now() >= comparisonDeadline) {
          stopped = '已预留报告生成时间'
          break
        }
        await jobs.shift()()
      }
      if (jobs.length) task.result.gaps.push(stages[phase] + ' · ' + stopped + '，剩余查询未执行')
      if (phase === 'current' || (phase === 'groups' && scheduled)) {
        task.result.drill = drillSummary(task.result)
      } else if (phase === 'history') {
        task.result.gaps = [...new Set(task.result.gaps)]
        await saveRecord(task.result)
      }
    }
    if (phase === 'current' && pending.some(task => task.history.length) && !stopped) {
      await save('current-drill.json', JSON.stringify({ ranges, records }))
      const title = pending.some(task => task.groups.length) ? '当期快照（未含订单物料组和比较期）' : '当期快照（未含比较期）'
      const preview = renderReport({ ranges, records, rules, template }).replace('<h1>', '<h1>' + title + ' · ')
      await save('当期下钻-' + filename, preview)
    }
  }
  const html = renderReport({ ranges, records, rules, template })
  await save(filename, html)
  return {
    filename,
    ...(stopped ? { stopped } : {}),
    metrics: records.map(r => ({
      metric: r.metric,
      month: r.values.全国?.month?.['[]'] ?? null,
      week: r.values.全国?.week?.['[]'] ?? null,
      pages: r.fetched,
      drill: r.drill || [],
      gaps: r.gaps.length,
      firstGap: r.gaps[0] || ''
    }))
  }
}
module.exports = { runWeekly, windows, drillSummary }
