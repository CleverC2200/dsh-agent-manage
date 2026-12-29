import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { URL } from 'node:url'
import { Buffer } from 'node:buffer'

const load = createRequire(new URL('../business-resources/inventory-apsplan/skills/plan-operations-daily-report/scripts/workflow.cjs', import.meta.url))
const { periods } = load('./periods.cjs')
const { createDaily } = load('./workflow.cjs')
const { models, sameBatch } = load('./collect.cjs')
const day = '2024-03-01'

test('日报榜单按整格换行，货龄保留样本说明，长名称减少列数', () => {
  const { build, rankingLayout } = load('./daily.cjs')
  const report = globalThis.structuredClone(load('../assets/sample.json'))
  const age = report.metrics['60天以上货龄占比']
  age.groupSample = true
  const { html, facts } = build(report)
  assert.deepEqual(rankingLayout(facts[4]), { label: '问题区域或品类（样本）', columns: 3, rows: 2 })
  assert.match(html, /问题区域或品类（样本）<\/small><ol class="cols-3"><li><span>01<\/span><b>[^<]+<\/b><strong>[0-9.]+%<\/strong><\/li>/)
  age.rows = [
    { path: '西南', name: '粽子', value: 100, denominator: 10 },
    { path: '郑州', name: '粽子', value: 100, denominator: 20 }
  ]
  assert.deepEqual(
    build(report).facts[4].top.map(row => row.path),
    ['郑州', '西南']
  )
  const m = report.metrics.可发货天数
  m.rows = ['面点', '饺子', '休闲', '汤圆'].map((name, i) => ({ name, path: '华东', value: 18.29 - i }))
  const layout = () => rankingLayout(build(report).facts[5])
  assert.equal(layout().columns, 4)
  assert.equal(layout().rows, 1)
  assert.match(build(report).html, /<li><span>01<\/span><b>华东 \/ 面点<\/b><strong>18.29天<\/strong><\/li>/)
  m.rows[0].name = '调理肉制品'
  assert.equal(layout().columns, 2)
  assert.equal(layout().rows, 2)
  m.rows = [{ name: '面点', path: '华东', value: 10 }]
  assert.equal(build(report).facts[5].suppressed, true)
  assert.equal(build(report).html.split('<div class="metric">')[4].includes('class="ranking"'), false)
  m.rows = []
  assert.equal(layout().rows, 0)
  assert.equal(build(report).html.split('<div class="metric">')[4].includes('class="ranking"'), false)
})

test('全国达标仍查分组，严格边界、原始精度和不足五组不补位', () => {
  const { build } = load('./daily.cjs')
  const report = globalThis.structuredClone(load('../assets/sample.json'))
  const m = report.metrics.订单满足率
  m.rows = [95.0001, 94.9999, 95, 96, 98].map((value, i) => ({ value, path: '甲', name: '产品' + i }))
  const fact = () => build(report).facts[2]
  assert.equal(fact().status, '达标')
  assert.deepEqual(
    fact().top.map(r => r.value),
    [94.9999, 95]
  )
  m.target = '≥95%'
  assert.deepEqual(
    fact().top.map(r => r.value),
    [94.9999]
  )
  m.target = '>90%'
  assert.equal(fact().suppressed, true)
  assert.equal(fact().top.length, 0)
})
test('准交率无越线组时保留未归属、待确认和安全阈值，库存摘要直接展示数值', () => {
  const { build } = load('./daily.cjs')
  const { brief, compose } = load('./brief.cjs')
  const report = globalThis.structuredClone(load('../assets/sample.json'))
  const m = report.metrics.准交率
  m.rows = m.rows.filter(r => r.value > 98.5)
  Object.assign(m, { pending: 2, groupSample: true, audit: { groups: m.rows.length, missing: 1 } })
  const state = { report, gaps: [] },
    summary = brief(state)
  const result = compose(state, summary).report
  assert.equal(summary.metrics[1].ranked, 0)
  assert.match(result.note, /排除1个归属缺失组/)
  assert.match(result.insights.准交率, /2张待确认/)
  assert.match(result.insights.可发货天数, /^10.32天/)
  assert.doesNotMatch(JSON.stringify(result.insights) + result.headline, /个百分点|快照/)
  const html = build(result).html
  assert.equal((html.match(/<small>安全阈值/g) || []).length, 6)
  assert.match(html, /安全阈值 &gt; 98.5%/)
})

test('目标边界、仅样本、无目标和独立分组目标', () => {
  const { build } = load('./daily.cjs')
  const sample = load('../assets/sample.json')
  assert.deepEqual(
    build(sample).facts.map(f => f.eligible),
    [6, 5, 5, 5, 8, 5]
  )
  const check = (value, target, status, extra = {}) => {
    const rows = [{ name: '测试省区', value }]
    const m = { ...sample.metrics.改单率, value: 1.1, target, status, rows, ...extra }
    return build({ ...sample, metrics: { 改单率: m } }).facts[1].top.length
  }
  assert.equal(check(1.9999, '<2%', '达标'), 0)
  assert.equal(check(2, '<2%', '未达'), 1)
  assert.equal(check(2, '≤2%', '达标'), 0)
  assert.equal(check(2, '>=2%', '达标'), 0)
  assert.equal(check(2, null, '待确认'), 1)
  assert.equal(check(1, '<2%', '仅样本', { sample: true }), 0)
  assert.equal(check(3, '<2%', '仅样本', { sample: true }), 1)
  assert.equal(
    check(1, '<2%', '达标', {
      rows: [
        { name: '甲', value: 5, target: '<6%' },
        { name: '乙', value: 1.99, target: '<1%' },
        { name: '丙', value: 2 }
      ]
    }),
    2
  )
  for (const n of [0, 1, 3]) {
    const rows = sample.metrics.改单率.rows.map((r, i) => ({ ...r, failed: i < n }))
    assert.equal(check(1, '<2%', '达标', { groupTargets: true, rows }), n)
  }
})
test('指定组织在排序之前排除，同名省区及未列入名单的分仓保留', () => {
  const { group, excludedOrg } = load('./groups.cjs')
  const names = ['上海', '乌鲁木齐', '北京', '南京', '南昌', '哈尔滨', '广东', '成都', '昆明', '杭州', '武汉', '沈阳', '济南', '贵阳', '郑州', '重庆', '长沙']
  const pairs = [
    ...names.map(c => ['供应链中心', c + '分仓']),
    ['港澳大区', '香港省区'],
    ['国外大区', '亚太区'],
    ['国外大区', '北美区'],
    ['国外大区', '欧洲区'],
    ['郑州营销总部', '郑州营销总部'],
    ['思念食品有限公司', '生产及供应链运营中心']
  ]
  assert.equal(pairs.length, 23)
  assert.ok(pairs.every(([r, p]) => excludedOrg(' ' + r, p + ' ')))
  assert.ok(!excludedOrg('华东大区', '上海分仓'))
  assert.ok(!excludedOrg('供应链中心', '测试分仓'))
  const run = orgs => {
    const rows = orgs.map(([region_name, province_name]) => ({ region_name, province_name, numerator_final: 1, denominator_final: 4, value_final: 25 }))
    return group({ metric: '改单率', day, cadence: 'daily', data: { complete: true, rows, total: rows.length, range: [day, day] } })
  }
  assert.equal(run(pairs).audit.excluded, 23)
  assert.equal(run(pairs).rows.length, 0)
  assert.deepEqual(
    run([...pairs, ['华东大区', '上海分仓']]).rows.map(r => r.name),
    ['上海分仓']
  )
})

test('省区筛选先于截取，洞察和建议只引用保留省区，全国及比较期保持原值', () => {
  const { group } = load('./groups.cjs')
  const { build } = load('./daily.cjs')
  const { brief, compose } = load('./brief.cjs')
  const report = globalThis.structuredClone(load('../assets/sample.json'))
  const m = report.metrics.改单率
  const orgs = [
    ['供应链中心', '长沙分仓'],
    ['国外大区', '北美区'],
    ['郑州营销总部', '郑州营销总部'],
    ['港澳大区', '香港省区'],
    ['供应链中心', '成都分仓'],
    ...Array.from({ length: 6 }, (_, i) => ['普通大区', '保留省区' + i])
  ]
  const rows = orgs.map(([region_name, province_name], i) => ({ region_name, province_name, numerator_final: 30 - i, denominator_final: 100, value_final: 30 - i }))
  const fields = ['value', 'previous', 'numerator', 'denominator']
  const baseline = fields.map(k => m[k])
  Object.assign(m, group({ metric: '改单率', day: report.day, cadence: 'daily', data: { complete: true, rows, total: rows.length, range: m.range } }))
  const state = { report, gaps: [] },
    summary = brief(state)
  const composed = compose(state, summary, { actions: { 销售: { id: 5 } } }).report
  const result = build(composed)
  assert.deepEqual(
    fields.map(k => composed.metrics.改单率[k]),
    baseline
  )
  assert.deepEqual(
    result.facts[1].top.map(r => r.label),
    ['保留省区0', '保留省区1', '保留省区2', '保留省区3', '保留省区4']
  )
  assert.equal(summary.metrics[5].excluded, 5)
  assert.match(composed.actions.销售, /保留省区0/)
  assert.doesNotMatch(JSON.stringify(summary) + result.html, /长沙分仓|北美区|郑州营销总部|香港省区|成都分仓|保留省区5/)
  assert.equal((result.html.match(/class="ranking"/g) || []).length, 6)
  assert.equal((result.html.match(/<article>/g) || []).length, 6)
})

test('batch comparison accepts equivalent timestamp encodings while preserving submillisecond precision', () => {
  const iso = '2026-12-15T16:00:02.753'
  assert.ok(sameBatch(iso, '2026-12-15 16:00:02.753000'))
  assert.ok(sameBatch('2026-12-15T16:00:02', '2026-12-15 16:00:02.000000'))
  assert.ok(!sameBatch(iso, '2026-12-15 16:00:02.753001'))
  assert.ok(!sameBatch(iso, '2026-12-15 16:00:02.754000'))
  assert.ok(!sameBatch(iso, '2026-12-15 16:00:02.753Z'))
  assert.ok(!sameBatch('v1.000', 'v1'))
})

test('Shanghai daily boundary advances in a persistent host and handles leap days', t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2024-03-01T15:59:59Z') })
  assert.equal(periods('daily').day, '2024-02-29')
  t.mock.timers.tick(1000)
  const range = periods('daily')
  assert.equal(range.day, day)
  assert.deepEqual(range.baseline, ['2024-02-01', '2024-02-29'])
  assert.deepEqual(range.stock, [day, day])
  assert.throws(() => periods('weekly'))
  assert.throws(() => periods('daily', '2024-03-02'))
})

test('no raw service error or file is returned when every metric is unavailable', async () => {
  const { signal } = new globalThis.AbortController()
  const execute = createDaily()
  const call = async () => {
    throw Error('CUBE_UNAVAILABLE PRIVATE_RECORD')
  }
  await assert.rejects(execute({ session: 'test', identity: signal, signal, input: { action: 'prepare', reportDate: day }, call }), error => {
    assert.equal(error.dailyGaps.length, 6)
    assert.doesNotMatch(JSON.stringify(error.dailyGaps), /PRIVATE_RECORD/)
    return true
  })
})

test('limited summary, session isolation, output recovery and missing metrics', async () => {
  const identity = new globalThis.AbortController()
  const execute = createDaily({
    draw: () => {
      throw Error('no PNG')
    }
  })
  const names = [
    'unit',
    'target',
    'status',
    'stat_time',
    'dataset_generation',
    'region_name',
    'province_name',
    'sales_region',
    'numerator_final',
    'denominator_final',
    'value_final'
  ]
  const model = models.改单率
  let queries = 0
  const call = async (method, args) => {
    if (method === 'inspect_cube_model') {
      if (args.model !== model) throw Error('CUBE_UNAVAILABLE')
      return { semanticModel: [{ name: model, meta: { model_revision: 'v' }, dimensions: names.map(key => ({ name: model + '.' + key })) }] }
    }
    queries++
    const { name } = args.queries[0]
    const row = { dataset_generation: 'batch', unit: '%', status: '预警', target: '<2%', numerator_final: 3, denominator_final: 100, value_final: 3 }
    const rows = name.endsWith('_groups') ? Array.from({ length: 100 }, (_, i) => ({ ...row, region_name: '地区', province_name: '省区' + i })) : [row]
    return { datasets: [{ name, offset: 0, rows, dataStatus: 'ok', totalRowCount: rows.length, rowCount: rows.length, hasMorePages: false }] }
  }
  const files = []
  const env = { identity: identity.signal, signal: identity.signal, session: 'a', call, save: (file, html) => files.push({ file, html }) }
  const ready = await execute({ ...env, input: { action: 'prepare', reportDate: day } })
  const count = queries
  assert.ok(count > 0)
  const fresh = await execute({ ...env, input: { action: 'prepare', reportDate: day } })
  assert.notEqual(fresh.runId, ready.runId)
  assert.equal(fresh.stats.hits, 0)
  assert.equal(queries, 2 * count)
  assert.equal(ready.summary.quality, '数据不完整')
  assert.equal(ready.summary.metrics.at(-1).ranked, 5)
  assert.ok(Buffer.byteLength(JSON.stringify(ready)) <= 10240)
  assert.doesNotMatch(JSON.stringify(ready), /"rows"|"top"|销售组99|sales_region/)
  const input = { action: 'render', runId: ready.runId, adviceJson: '{"focus":5,"insights":[null,null,null,null,null,{"interpretation":"上升123"}]}' }
  await assert.rejects(execute({ ...env, input, session: 'b' }), /会话不匹配/)
  for (let i = 0; i < 2; i++) {
    const result = await execute({ ...env, input })
    assert.equal(result.next, 'render')
    assert.equal(result.files.length, 1)
  }
  assert.equal(queries, 2 * count)
  assert.equal(files.length, 1)
  assert.match(files[0].html, /数据不完整/)
  assert.doesNotMatch(files[0].html, /上升123/)
  identity.abort()
  await assert.rejects(execute({ ...env, input }))
})

test('daily report queries final province or base-category values and embeds all six rankings in insights', async () => {
  const signal = new globalThis.AbortController().signal
  const execute = createDaily({
    draw: () => {
      throw Error('HTML only')
    }
  })
  const groups = []
  const call = async (method, args) => {
    if (method === 'inspect_cube_model') {
      const model = args.model
      assert.ok(Object.values(models).includes(model))
      const names = ['stat_time', 'metric_result', 'expected_generation', 'province_name', 'base_name', 'category_name', 'numerator_final', 'denominator_final', 'value_final']
      return {
        semanticModel: [
          {
            name: model,
            meta: { model_revision: 'v', reconciliation: { contract: { grouping: { additive: model !== models.准交率 } } } },
            dimensions: names.map(key => ({ name: model + '.' + key }))
          }
        ]
      }
    }
    const { name, query } = args.queries[0]
    const model = name.replace(/_(current|baseline|groups)$/, '')
    const sales = [models.作废率, models.改单率].includes(model)
    const days = model === models.可发货天数
    const date = query.timeDimensions[0].dateRange[1]
    const metric_result = { dataset_generation: 'batch', snapshotDate: date, pending: model === models.准交率 ? 1 : 0 }
    const groupRows = Array.from({ length: 6 }, (_, i) => ({
      ...(sales ? { province_name: '省区' + i } : { base_name: '基地' + (i % 2), category_name: '品类' + Math.floor(i / 2) }),
      numerator_final: i + 1,
      denominator_final: 10,
      value_final: (i + 1) * (days ? 0.1 : 10)
    }))
    const national =
      model === models.准交率 ? { numerator_final: 8, denominator_final: 10, value_final: 80 } : { numerator_final: 21, denominator_final: 60, value_final: days ? 0.35 : 35 }
    const grouped = name.endsWith('_groups')
    if (grouped) groups.push(query.dimensions.map(d => d.split('.').at(-1)))
    const rows = grouped ? groupRows : [{ metric_result, ...national }]
    return { datasets: [{ name, offset: 0, rows, dataStatus: 'ok', totalRowCount: rows.length, rowCount: rows.length, hasMorePages: false }] }
  }
  let html
  const env = {
    identity: signal,
    signal,
    session: 'demo',
    call,
    save: (_, value) => {
      html = value
    }
  }
  const ready = await execute({ ...env, input: { action: 'prepare', reportDate: day } })
  assert.deepEqual(ready.summary.gaps, [])
  assert.deepEqual(groups, [...Array(4).fill(['base_name', 'category_name']), ['province_name'], ['province_name']])
  assert.deepEqual(
    ready.summary.metrics.map(m => m.ranked),
    [5, 5, 5, 5, 5, 5]
  )
  assert.equal(ready.summary.metrics[1].value, '80.00%')
  assert.match(ready.summary.metrics[1].evidence.orders, /准交1\/10张/)
  await execute({
    ...env,
    input: { action: 'render', runId: ready.runId, adviceJson: JSON.stringify({ focus: 5, actions: { 销售: { id: 5 }, 基地: { id: 1 }, 计划: { id: 3 } } }) }
  })
  const parts = html.split('<div class="metric">').slice(1)
  assert.equal(parts.length, 6)
  for (const [i, part] of parts.entries()) {
    assert.ok(part.includes(ready.summary.metrics[i].name))
    assert.ok(part.indexOf('class="summary"') < part.indexOf('class="ranking"'))
    assert.equal(part.match(/<li>/g).length, 5)
    assert.ok(part.includes(i < 4 ? '基地 × 品类' : '省区'))
  }
  assert.match(parts[0], /01<\/span><b>基地0 \/ 品类0/)
  assert.match(parts[2], /01<\/span><b>基地1 \/ 品类2/)
  assert.match(parts[4], /01<\/span><b>省区5/)
  assert.match(html, /销售行动.*省区5.*基地行动.*基地0 \/ 品类0.*计划行动.*基地1 \/ 品类2/)
  assert.match(html, /订单张数<\/dt><dd>10 张<\/dd>.*未准交张数<\/dt><dd>1 张<\/dd>/)
  assert.match(html, /缺货量（已开订单）<\/dt><dd>39 件<\/dd>/)
  assert.match(html, /计入订单张数，不计入未准交张数/)
  const partial = await execute({
    ...env,
    session: 'partial-ontime',
    input: { action: 'prepare', reportDate: day },
    call: async (method, args) => {
      const response = await call(method, args)
      const page = response.datasets?.[0]
      if (page?.name === models.准交率 + '_groups') {
        page.rows.push({ base_name: '示例', category_name: null, numerator_final: 0, denominator_final: 1, value_final: 0 })
        page.totalRowCount++
        page.rowCount++
      }
      return response
    }
  })
  assert.equal(partial.canRetry, false)
  assert.equal(partial.summary.quality, '含样本')
  assert.deepEqual(partial.summary.gaps, [])
  const ontime = partial.summary.metrics[1]
  assert.equal(ontime.rankingNote, '准交率按6个有效分组排名，排除1个归属缺失组（示例基地缺品类），全国准交率仍按执行单去重统计')
  assert.deepEqual([ontime.value, ontime.pending, ontime.groupSample, ontime.sample, ontime.groups, ontime.missing, ontime.ranked], ['80.00%', 1, true, false, 6, 1, 5])
  await execute({ ...env, session: 'partial-ontime', input: { action: 'render', runId: partial.runId } })
  assert.match(html, /准交率按6个有效分组排名，排除1个归属缺失组（示例基地缺品类）/)
  assert.ok(html.includes(ontime.rankingNote))
  assert.match(html, /订单张数<\/dt><dd>10 张<\/dd>.*未准交张数<\/dt><dd>1 张<\/dd>/)
  assert.match(html, /基地 × 品类（样本） · Top 5<\/small><ol class="cols-3"><li><span>01<\/span><b>基地0 \/ 品类0/)
  assert.doesNotMatch(html, /分组缺失|数据不完整|示例 \/ null/)
  const unknown = await execute({
    ...env,
    session: 'no-pending',
    input: { action: 'prepare', reportDate: day },
    call: async (method, args) => {
      const response = await call(method, args)
      const result = response.datasets?.[0].rows[0].metric_result
      if (result) delete result.pending
      return response
    }
  })
  assert.equal(unknown.summary.quality, '数据不完整')
  assert.deepEqual(unknown.summary.gaps, [{ name: '准交率', stage: '未准交张数', reason: '缺少待确认张数' }])
  await execute({ ...env, session: 'no-pending', input: { action: 'render', runId: unknown.runId } })
  assert.match(html, /订单张数<\/dt><dd>10 张<\/dd>.*未准交张数<\/dt><dd>—<\/dd>/)
  assert.doesNotMatch(html, /各指标异常 Top 5|销售组|物料组|履约行动|库存行动|<aside/)
})

test('on-time rankings keep fewer than five named groups and still reject invalid queries or counts', () => {
  const { group } = load('./groups.cjs')
  const { build } = load('./daily.cjs')
  const range = [day, day]
  const row = { base_name: '郑州', category_name: '面点', numerator_final: 2, denominator_final: 4, value_final: 50 }
  const run = (rows, complete = true) => group({ metric: '准交率', day, cadence: 'daily', data: { complete, total: rows.length, rows, range } })
  const missing = [
    { ...row, category_name: ' ' },
    { ...row, base_name: '未归属' }
  ]
  const result = run([row, ...missing])
  assert.deepEqual(result.audit, { total: 3, missing: 2, zero: 0, groups: 1 })
  const report = { day, cadence: 'daily', scope: '全国', source: '测试', example: true, metrics: { 准交率: { ...result, range, value: 90 } } }
  assert.deepEqual(
    build(report)
      .facts.find(f => f.name === '准交率')
      .top.map(r => r.label),
    ['郑州 / 面点']
  )
  assert.throws(() => run(missing), /归属缺失/)
  assert.throws(() => run([row, ...missing], false), /分页不完整/)
  assert.throws(() => run([row, row, ...missing]), /明细重复/)
  assert.throws(() => run([row, { ...row, base_name: '全国' }]), /归属缺失/)
  assert.throws(() => run([row, { ...row, category_name: null, numerator_final: 5 }]), /执行单/)
  assert.throws(() => run([{ ...row, value_final: 35 }, ...missing]), /基础量/)
})

test('rankings reject invalid results and distinguish incomplete stock samples from empty groups', () => {
  const { group } = load('./groups.cjs')
  const row = { base_name: '郑州', category_name: '面点', numerator_final: 2, denominator_final: 4, value_final: 50 }
  const run = (metric, rows) => group({ metric, day, cadence: 'daily', data: { complete: true, total: rows.length, rows, range: [day, day] } })
  assert.throws(() => run('订单满足率', [row, { ...row, base_name: ' 郑州 ' }]), /明细重复/)
  assert.throws(() => run('准交率', [{ ...row, numerator_final: 1.5 }]), /执行单/)
  assert.throws(() => run('准交率', [{ ...row, value_final: 55 }]), /基础量/)
  assert.throws(() => run('改单率', [{ ...row, province_name: '', sales_region: '销售组' }]), /归属缺失/)
  assert.throws(() => run('可发货天数', [{ ...row, denominator_final: 0 }]), /有效分母/)
  const stock = run('60天以上货龄占比', [row, { ...row, category_name: null }, { ...row, category_name: '水饺', denominator_final: 0 }])
  assert.equal(stock.groupSample, true)
  assert.deepEqual(stock.audit, { total: 3, missing: 1, zero: 1, groups: 1 })
})
