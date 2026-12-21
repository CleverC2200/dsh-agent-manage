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
  assert.match(html, /基地 × 品类（样本） · Top 5<\/small><ol><li><span>01<\/span><b>基地0 \/ 品类0/)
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
