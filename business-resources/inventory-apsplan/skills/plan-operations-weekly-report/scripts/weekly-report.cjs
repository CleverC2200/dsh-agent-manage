'use strict'

const { models, validDate, numeric, checkRule, quantities, orderQuantities, isStock, screeningPolicy, queryExceptions, bySeverity } = require('./query-exceptions.cjs')
const { renderReport } = require('./weekly-html.cjs')
const { regionalMetrics } = require('./regional.cjs')

const dimensions = {
  全国: [],
  基地: ['base_name'],
  应责总监: ['base_name', 'director_name'],
  品类: ['category_name'],
  大区: ['region_name'],
  大区省区: ['region_name', 'province_name']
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
  if (scope === '全国') return ['month', 'week', 'prevMonth', 'prevWeek', 'yearMonth', 'yearWeek']
  const result = ['month', 'week', 'prevMonth']
  if (scope !== '大区') result.push('prevWeek')
  if (['订单满足率', '作废率', '改单率', '可发货天数'].includes(metric) || scope === '品类') result.push('yearMonth')
  return result
}

function failure(error) {
  const message = String(error?.code || error?.message || error)
  if (/GEA_NETWORK_FAILED|ENOTFOUND|EAI_AGAIN|ECONNRESET|ECONNREFUSED|ENETUNREACH|fetch failed/i.test(message)) return 'GEA_NETWORK_FAILED'
  return message.match(/(?:CUBE|GEA|MCP|AI_GATEWAY)_[A-Z_0-9]+/)?.[0] || (message.includes('timeout') ? '查询超时' : '查询失败或响应格式异常')
}

function transient(code) {
  return ['GEA_MCP_RATE_LIMITED','GEA_MCP_HTTP_429','CUBE_UNAVAILABLE','GEA_NETWORK_TIMEOUT','GEA_NETWORK_FAILED','查询超时'].includes(code) || /^GEA_MCP_HTTP_5/.test(code)
}

async function collect(metric, ranges, policy, call, signal, pending, cache) {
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
  if (cache.managed && (!supports('expected_generation') || !supports('metric_result')))
    throw Error(metric + ' 未发布批次校验字段，已停止生成')
  const batchSize = cache.managed && supports('expected_generation') &&
    /允许单模型批量queries/i.test(binding?.meta?.ai_context || '') ? 2 : 1
  async function fetchWindows(scope, jobs) {
    signal.throwIfAborted()
    const generation = cache.generation || result.coverage?.week?.generation || result.coverage?.month?.generation
    if (generation && supports('expected_generation')) {
      for (const job of jobs) job.query.filters = [{ member: field('expected_generation'), operator: 'equals', values: [generation] }]
    }
    let response
    try {
      response = parse(await call('query_business_data', { action: 'query', response_mode: 'inline_complete', queries: jobs }))
      if (!Array.isArray(response.datasets)) throw Error(response.code || '响应缺失')
    } catch (error) {
      signal.throwIfAborted()
      for (const job of jobs) gap(scope + ' ' + job.name, failure(error))
      return
    }
    for (const job of jobs) {
      const data = response.datasets.find(entry => entry.name === job.name)
      await acceptWindow(scope, job, data, generation)
    }
  }
  const fetchWindow = (scope, job) => fetchWindows(scope, [job])
  function enqueue(queue, scope, jobs) {
    for (let index = 0; index < jobs.length; index += batchSize) {
      const group = jobs.slice(index, index + batchSize)
      queue.push(() => fetchWindows(scope, group))
    }
  }
  async function acceptWindow(scope, job, data, generation) {
    const label = scope + ' ' + job.name
    if (data?.dataStatus === 'empty') {
      result.empty ??= []
      result.empty.push(label)
      gap(label, '无记录')
      return
    }
    if (!data || !['ok', 'partial'].includes(data.dataStatus) || !Array.isArray(data.rows) || data.offset !== job.query.offset) {
      gap(label, '查询结果缺失或分页不匹配')
      return
    }
    if (data.dataStatus !== 'ok') gap(label, '返回部分数据')
    if (!data.rows.length) {
      if (data.dataStatus === 'ok') (result.empty ??= []).push(label)
      gap(label, '无记录')
      return
    }
    const values = (result.values[scope][job.name] ??= {})
    let repeated = false
    for (const row of data.rows) {
      const names = dimensions[scope].map(k => read(row, k))
      const value = numeric(read(row, 'value_final'))
      if (scope === '全国') {
        let info
        try {
          info = parse(read(row, 'metric_result'))
        } catch {
          gap(label, '缺少完整口径信息')
        }
        if (cache.managed && !generation && value !== null &&
            (typeof info?.dataset_generation !== 'string' || !info.dataset_generation.trim())) {
          cache.unverified = true
          gap(label, '首笔数据缺少加工批次，已停止生成')
          continue
        }
        if (info) {
          if (generation && info.dataset_generation && generation !== info.dataset_generation) {
            if (cache.managed) cache.mixed = true
            gap(label, '数据批次变化，已排除')
            continue
          }
          if (cache.managed && info.dataset_generation) {
            cache.pin(info.dataset_generation)
            cache.generation ??= info.dataset_generation
            if (!generation && !job.query.offset && ['week','month'].includes(job.name)) {
              cache.probe = async verify => {
                const response = parse(await verify({ action: 'query', response_mode: 'inline_complete', queries: [job] }))
                const data = response?.datasets?.find(d => d.name === job.name)
                if (!['ok','partial'].includes(data?.dataStatus) || data.rows?.length !== 1 || data.hasMorePages) return
                return parse(read(data.rows[0], 'metric_result'))?.dataset_generation
              }
            }
          }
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
      if (!isStock(metric) && ['week', 'month'].includes(job.name)) {
        const n = numeric(read(row, 'numerator_final'))
        const d = numeric(read(row, 'denominator_final'))
        const pair = orderQuantities(metric, n, d, value)
        if (pair) {
          const byScope = ((result.orders ??= {})[scope] ??= {})
          const amounts = (byScope[job.name] ??= {})
          amounts[key] = pair
        } else if (n !== null || d !== null) {
          const issue = '订单基础量不完整或与指标不符，未展示数量'
          if (!result.gaps.includes(label + ' · ' + issue)) gap(label, issue)
        }
      }
      const stock = result.stock?.[scope]?.[job.name]?.[key]
      values[key] = stock?.agedInventory != null ? stock.agedInventory * 100 / stock.inventory : value
    }
    if (data.hasMorePages && !repeated) {
      await fetchWindow(scope, { name: job.name, query: { ...job.query, offset: data.offset + data.rows.length } })
    }
    result.fetched++
  }
  const main = [], national = [], history = []
  const unavailable = new Set()
  for (const [scope, keys] of Object.entries(dimensions)) {
    const area = scope === '大区' || scope === '大区省区'
    if (area && !regionalMetrics.includes(metric)) continue
    if (!keys.every(supports)) {
      gap(scope, '所需分组未发布')
      continue
    }
    result.values[scope] = {}
    const measures = ['value_final', 'numerator_final', 'denominator_final'].filter(supports)
    const jobs = []
    for (const name of periods(metric, scope)) {
      if (!ranges[name]) {
        gap(scope + ' ' + name, '无同截止比较期')
        continue
      }
      const query = { measures: (scope === '全国' || isStock(metric) || ['month', 'week'].includes(name) ? measures : ['value_final']).map(field), timeDimensions: [{ dimension: field('stat_time'), dateRange: ranges[name] }], limit: 500, offset: 0 }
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
      if (batchSize > 1 && cache.generation) await fetchWindows(scope, now)
      else for (const job of now) await fetchWindow(scope, job)
      for (const name of ['month', 'week']) {
        if (/无记录|无来源数据/.test(result.coverage?.[name]?.reason || '')) unavailable.add(name)
      }
      if (unavailable.size) gap('全国', '缺数期间跳过全国对比，下级独立筛查')
    } else {
      const { week, month } = result.coverage || {}
      const shared = cache.managed && isStock(metric) && week?.snapshot && week.snapshot === month?.snapshot &&
        week.generation && week.generation === month.generation && !unavailable.size && supports('expected_generation')
      if (shared) main.push(async () => {
        const before = result.gaps.length
        await fetchWindow(scope, now[1])
        if (result.gaps.length !== before || !result.values[scope].week) return fetchWindow(scope, now[0])
        result.values[scope].month = result.values[scope].week
        if (result.stock?.[scope]?.week) result.stock[scope].month = result.stock[scope].week
      })
      else enqueue(main, scope, now)
    }
    const previous = jobs.filter(job => !now.includes(job) && !unavailable.has(job.name.endsWith('Month') ? 'month' : 'week'))
    enqueue(scope === '全国' ? national : history, scope, previous)
  }
  const cross = [], regional = []
  const { week, month } = result.coverage || {}
  const shared = isStock(metric) && week?.snapshot && week.snapshot === month?.snapshot &&
    week.generation && week.generation === month.generation && !unavailable.size && supports('expected_generation')
  for (const name of ['week','month']) {
    if (name === 'month' && shared) continue
    for (const scope of ['基地','应责总监',...(regionalMetrics.includes(metric) ? ['大区省区'] : [])]) {
      const queue = scope === '大区省区' ? regional : cross
      queue.push(async () => {
        const [start, end] = ranges[name]
        const generation = result.coverage?.[name]?.generation || cache.generation
        const batch = await queryExceptions({ metric, scope, start, end, policy, generation, cache, binding, salesOnly: true, includeQuantities: true },
          (method, params) => method === 'inspect_cube_model' && params.model === model ? inspection : call(method, params), signal)
        if (cache.expired()) return
        for (const issue of batch.gaps) gap(scope + ' ' + (shared ? '月周同快照' : name) + ' 下钻', issue.startsWith('取数失败') ? failure(issue) : issue)
        for (const period of shared ? ['week','month'] : [name]) {
          const detail = { scope, name: period, status: batch.status, examined: batch.examined, exceptions: batch.exceptions }
          result.details.push(detail)
          if (scope === '基地') result.details.push({ ...detail, scope: '品类',
            exceptions: batch.exceptions.map(({ parent, child, ...rest }) => ({ ...rest, parent: child, child: parent })).sort(bySeverity) })
        }
      })
    }
  }
  pending.push({ result, national, main, cross, regional, history })
  return result
}

async function runWeekly({ start, end, rules }, call, save, signal, template, now = Date.now, checkpoint) {
  const deadline = now() + (checkpoint?.managed ? 4 : 16) * 60 * 1000
  const budget = checkpoint?.managed ? '进度更新' : '已预留报告生成时间'
  rules = { ...rules, '60天以上货龄占比': screeningPolicy('60天以上货龄占比', rules['60天以上货龄占比']) }
  const ranges = windows(start, end)
  for (const [metric, scopes] of Object.entries(rules)) {
    if (!models.has(metric) || !Object.values(scopes).every(checkRule)) throw Error('无效指标或阈值 ' + metric)
  }
  const records = [],
    pending = []
  let stopped, failedQuery
  async function request(method, params) {
    signal.throwIfAborted()
    if (cache.unverified) stopped ??= 'GEA_WEEKLY_GENERATION_MISSING'
    if (cache.mixed) stopped ??= 'GEA_WEEKLY_GENERATION_CHANGED'
    if (now() >= deadline) stopped ??= budget
    if (stopped) throw Error(stopped)
    try {
      return checkpoint ? await checkpoint.query(call, method, params) : await call(method, params)
    } catch (error) {
      const code = failure(error)
      const blocked = checkpoint?.managed && code === 'CUBE_QUERY_REJECTED'
      const terminal = (checkpoint?.managed && !blocked) || ['GEA_TURN_STOPPED', 'CUBE_UNAVAILABLE', 'GEA_NETWORK_TIMEOUT', 'GEA_NETWORK_FAILED', 'GEA_MCP_RESPONSE_TOO_LARGE', 'AI_GATEWAY_MCP_RESULT_TOO_LARGE', 'GEA_WEEKLY_CACHE_LIMIT'].includes(code) || /^GEA_MCP_HTTP_5/.test(code)
      if ((terminal || blocked) && (!stopped || stopped === budget || (terminal && stopped === 'CUBE_QUERY_REJECTED'))) {
        stopped = code
        failedQuery = undefined
      }
      if (checkpoint?.managed && stopped === code && !failedQuery) {
        const job = params.queries?.[0]
        const range = job?.query.timeDimensions?.[0]?.dateRange
        failedQuery = { metric: checkpoint.metric, stage: checkpoint.stage, range, generation: cache.generation,
          pinned: Boolean(job?.query.filters?.some(f => f.member?.endsWith('.expected_generation'))) }
      }
      throw error
    }
  }
  const saveRecord = record => save(models.get(record.metric) + '.json', JSON.stringify({ ranges, record }))
  const cache = { managed: checkpoint?.managed, width: checkpoint?.width || 1, expired: () => Boolean(stopped),
    pin(generation) {
      if (checkpoint.generation && checkpoint.generation !== generation) cache.mixed = true
      checkpoint.generation ??= generation
    }
  }
  for (const metric of models.keys()) {
    signal.throwIfAborted()
    if (checkpoint?.managed && !stopped) checkpoint.metric = metric
    const record = await collect(metric, ranges, rules[metric], request, signal, pending, cache)
    records.push(record)
  }
  if (!checkpoint?.managed) await save('current.json', JSON.stringify({ ranges, records }))
  const filename = '计划管理周报-' + start + '至' + end + '.html'
  const stages = { national: '全国比较期', main: '当期维度', history: '维度比较期', cross: '品类交叉明细', regional: '销售组明细' }
  for (const phase of checkpoint?.managed ? Object.keys(stages) : ['main', 'cross', 'regional', 'national', 'history']) {
    if (checkpoint?.managed && !stopped) checkpoint.stage = stages[phase]
    for (const task of pending) {
      if (checkpoint?.managed && !stopped) checkpoint.metric = task.result.metric
      const jobs = task[phase]
      while (jobs.length && !stopped) {
        signal.throwIfAborted()
        if (now() >= deadline) {
          stopped = budget
          break
        }
        const parallel = phase !== 'regional' && (phase !== 'main' || !isStock(task.result.metric))
        const group = jobs.splice(0, parallel ? cache.width : 1)
        const results = await Promise.allSettled(group.map(job => job()))
        for (const result of results) if (result.status === 'rejected') throw result.reason
      }
      if (jobs.length) {
        task.result.gaps.push(stages[phase] + ' · ' + (stopped || '等待续查') + '，剩余查询未执行')
      }
    }
  }
  if (cache.unverified) stopped = 'GEA_WEEKLY_GENERATION_MISSING'
  if (cache.mixed) stopped = 'GEA_WEEKLY_GENERATION_CHANGED'
  if (stopped === 'CUBE_QUERY_REJECTED' && failedQuery?.pinned && cache.probe && (checkpoint.managed || now() < deadline)) {
    checkpoint.stage = '批次复核'
    try {
      const current = await cache.probe(params => checkpoint.query(call, 'query_business_data', params, true))
      if (current && current !== cache.generation) failedQuery.latestGeneration = current
    } catch (error) {
      signal.throwIfAborted()
      failedQuery.checkFailed = failure(error)
      if (failedQuery.checkFailed === 'GEA_TURN_STOPPED' || transient(failedQuery.checkFailed)) stopped = failedQuery.checkFailed
    }
  }
  const cutoff = stopped === 'CUBE_QUERY_REJECTED' && failedQuery?.latestGeneration && !cache.mixed &&
    ['品类交叉明细','销售组明细','维度比较期'].includes(failedQuery.stage) &&
    records.every(r => ['week','month'].every(p => r.coverage?.[p]?.generation === cache.generation))
  if (cutoff) {
    for (const record of records) {
      record.gaps = record.gaps.map(g => g.replaceAll('CUBE_QUERY_REJECTED', '原批次已切换，未查询完成'))
      record.gaps.push('仅保留原批次已核实数据，后续查询已停止')
    }
    stopped = undefined
  }
  const blocked = stopped && stopped !== budget
  const tooLarge = ['GEA_WEEKLY_CACHE_LIMIT', 'GEA_MCP_RESPONSE_TOO_LARGE', 'AI_GATEWAY_MCP_RESULT_TOO_LARGE'].includes(stopped)
  const nextPhase = stopped && !tooLarge && (!blocked || checkpoint) ? 0 : undefined
  for (const record of records) {
    record.gaps = [...new Set(record.gaps)]
    if (!checkpoint?.managed) await saveRecord(record)
  }
  if (checkpoint?.managed) return { ranges, records, rules, filename, nextPhase, stopped, blocked, failedQuery,
    cutoff: cutoff ? failedQuery.stage : undefined, latestGeneration: cutoff ? failedQuery.latestGeneration : undefined }
  const html = renderReport({ ranges, records, rules, template })
  await save(filename, nextPhase === undefined ? html : html.replace('<h1>', '<h1>阶段报告（尚待续查） · '))
  return {
    filename,
    ...(stopped ? { stopped } : {}),
    ...(checkpoint && nextPhase !== undefined ? { nextPhase, blocked: Boolean(blocked) } : {}),
    metrics: records.map(r => ({
      metric: r.metric,
      month: r.values.全国?.month?.['[]'] ?? null,
      week: r.values.全国?.week?.['[]'] ?? null,
      pages: r.fetched,
      comparison: Object.fromEntries(['全国','基地','应责总监','品类'].map(scope => {
        const required = periods(r.metric, scope).slice(2).filter(name => ranges[name])
        return [scope, { required: required.length, missing: required.filter(name => !Object.values(r.values[scope]?.[name] || {}).some(Number.isFinite)) }]
      })),
      gaps: r.gaps.length,
      firstGap: r.gaps[0] || ''
    }))
  }
}
function createBatchRunner(flow) {
  const { createHash, randomUUID } = require('node:crypto')
  const { deflateRawSync, inflateRawSync } = require('node:zlib')
  const sessions = new WeakMap()
  return async function runBatch({ identity, session, workspace, turn, input, call, save, present, signal, template, now = Date.now }) {
    identity.throwIfAborted()
    let active = sessions.get(identity)
    if (!active) {
      active = new Map()
      sessions.set(identity, active)
      identity.addEventListener('abort', () => active.clear(), { once: true })
    }
    const startedAt = now()
    const progress = entry => ({ stage: entry.stage, metric: entry.metric, generation: entry.generation, completedRequests: entry.replies.size, elapsedMs: Math.max(0, now() - entry.startedAt) })
    const deliver = flow && input.action === 'deliver'
    const resume = input.action === 'resume' || deliver
    let state = active.get(session)
    if (state?.busy) throw Error('本会话周报仍在运行')
    if (flow && turn != null && state?.blockedTurn === turn) return state.blockedResult
    const duplicateOf = key => key && [...active.values()].find(x => x !== state && x.key === key && (x.busy || x.holdUntil > now()))
    const running = entry => ({ status: 'already_running', week: [entry.start, entry.end], ...progress(entry) })
    if (resume) {
      if (!state || state.id !== input.resumeId || (input.start ?? state.start) !== state.start || (input.end ?? state.end) !== state.end) throw Error('无匹配的周报断点，请核对会话、日期与续查编号')
      const duplicate = duplicateOf(state.key)
      if (!deliver && duplicate) return running(duplicate)
    } else {
      const { start, end, rules } = flow ? flow.request(input, now()) : input
      const key = flow && workspace && JSON.stringify([workspace, start, end, rules])
      const duplicate = duplicateOf(key)
      if (duplicate) return running(duplicate)
      if (key && state?.key === key && state.prepared) return state.prepared.brief
      if (key && state?.key === key && state.holdUntil > now())
        return { status: 'progress', ...progress(state), next: { action: 'resume', resumeId: state.id } }
      clearTimeout(state?.timer)
      state = { id: randomUUID(), key, startedAt, start, end, rules, stats: {}, replies: new Map(), size: 0, attempt: 0 }
      active.set(session, state)
    }
    state.holdUntil = 0
    const { start, end } = state
    const directory = 'weekly-report-' + state.id + (flow ? '' : '/batch-' + (++state.attempt))
    const checkpoint = {
      managed: Boolean(flow),
      get generation() { return state.generation },
      set generation(value) { state.generation = value },
      width: flow && !state.throttled ? 2 : 1,
      stage: '模型与全国当期',
      async query(dispatch, method, params, verifyOnly = false) {
        signal.throwIfAborted()
        const key = createHash('sha256').update(JSON.stringify([method, params])).digest('hex')
        const cached = !verifyOnly && state.replies.get(key)
        const stats = (state.stats[this.stage] ??= { requests: 0, reused: 0, ms: 0 })
        if (cached) {
          stats.reused++
          return JSON.parse(inflateRawSync(cached).toString())
        }
        if (flow && method === 'query_business_data' && !verifyOnly) {
          for (const { query } of params.queries) {
            const model = query.measures?.[0]?.split('.')[0]
            if (![...models.values()].includes(model)) continue
            const pin = query.filters?.find(f => f.member === model + '.expected_generation')
            if (state.generation && (pin?.operator !== 'equals' || pin.values.length !== 1 || pin.values[0] !== state.generation))
              throw Error('GEA_WEEKLY_GENERATION_CHANGED')
            if (!state.generation && !query.dimensions?.includes(model + '.metric_result')) throw Error('GEA_WEEKLY_GENERATION_CHANGED')
          }
        }
        if (method === 'query_business_data' && params.queries?.length !== 1) {
          const jobs = params.queries
          const model = jobs?.[0]?.query.measures[0]?.split('.')[0]
          if (jobs?.length !== 2 || !state.generation || jobs[0].name === jobs[1].name ||
              !jobs.every(({ query }) => query.measures.every(m => m.startsWith(model + '.')))) throw Error('批量查询必须绑定同一指标和批次')
        }
        state.stage = this.stage
        state.metric = this.metric
        const started = now()
        stats.requests++
        let result
        try {
          result = await dispatch(method, params)
        } finally {
          const duration = now() - started
          stats.ms += duration
          stats.slowestMs = Math.max(stats.slowestMs || 0, duration)
        }
        signal.throwIfAborted()
        if (flow) {
          const payload = typeof result === 'string' ? JSON.parse(result) : result
          if (payload?.code && !payload.datasets?.length) throw Error(String(payload.code))
          if (method === 'query_business_data' && !Array.isArray(payload?.datasets)) throw Error('GEA_MCP_RESULT_INVALID')
          if (params.queries?.length > 1 && (payload.datasets.length !== params.queries.length ||
            params.queries.some(job => !payload.datasets.some(d => d.name === job.name && d.offset === job.query.offset))))
            throw Error('GEA_MCP_RESULT_INVALID')
        }
        if (verifyOnly) return result
        if (result !== undefined) {
          const data = deflateRawSync(JSON.stringify(result), { level: 1 })
          if (state.size + data.length > 96 * 1024 * 1024) throw Error('GEA_WEEKLY_CACHE_LIMIT')
          state.size += data.length
          state.replies.set(key, data)
        }
        return result
      }
    }
    state.busy = true
    clearTimeout(state.timer)
    const before = state.replies.size
    try {
      if (deliver) {
        if (!state.prepared) throw Error('周报尚未完成取数校验')
        const receipt = await flow.deliver(state, { directory, input, save, present, signal, template })
        active.delete(session)
        return receipt
      }
      if (state.prepared) return state.prepared.brief
      const result = await runWeekly({ start, end, rules: state.rules }, call, (file, data) => save(directory + '/' + file, data), signal, template, now, checkpoint)
      signal.throwIfAborted()
      const { nextPhase, blocked, ...report } = result
      if (flow) {
        if (result.stopped) {
          const next = { action: 'resume', resumeId: state.id }
          if (result.stopped === '进度更新' && state.replies.size > before) {
            state.holdUntil = now() + 90000
            return { status: 'progress', ...progress(state), next }
          }
          if (transient(result.stopped)) state.throttled = true
          const diagnostic = { reason: result.stopped, failedQuery: result.failedQuery, stats: state.stats }
          if (['CUBE_QUERY_REJECTED', 'GEA_WEEKLY_GENERATION_CHANGED', 'GEA_WEEKLY_GENERATION_MISSING'].includes(result.stopped) || nextPhase === undefined || (!blocked && state.replies.size === before)) {
            state.replies.clear()
            active.delete(session)
            return { status: 'stopped', ...diagnostic }
          }
          const pause = { status: 'paused', ...diagnostic, ...(blocked ? { resumeAfterTurn: next } : { next }) }
          if (blocked && turn != null) {
            state.blockedTurn = turn
            state.blockedResult = pause
          }
          return pause
        }
        state.replies.clear()
        state.prepared = flow.prepare(result, state.id, state.stats)
        state.prepared.brief.totals.elapsedMs = now() - state.startedAt
        return state.prepared.brief
      }
      if (nextPhase === undefined || (!blocked && state.replies.size === before)) {
        active.delete(session)
        return { directory, ...report }
      }
      const next = { action: 'resume', resumeId: state.id, start, end, rulesJson: '{}' }
      if (blocked) return { directory, resumeAfterTurn: next, ...report }
      return { directory, next, remaining: '主表及比较期', ...report }
    } finally {
      state.busy = false
      if (active.get(session) === state) {
        state.timer = setTimeout(() => { if (active.get(session) === state) active.delete(session) }, 60 * 60 * 1000)
        state.timer.unref?.()
      }
    }
  }
}

module.exports = { runWeekly, createBatchRunner, windows, periods }
