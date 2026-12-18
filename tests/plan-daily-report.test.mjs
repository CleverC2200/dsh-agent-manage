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
    const rows = name.endsWith('_groups') ? Array.from({ length: 100 }, (_, i) => ({ ...row, region_name: '地区', province_name: '省区', sales_region: '销售组' + i })) : [row]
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
