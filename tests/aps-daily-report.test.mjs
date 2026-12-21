import assert from 'node:assert/strict'
import test from 'node:test'
import { build, names } from '../business-resources/inventory-apsplan/skills/plan-operations-daily-report/scripts/daily.cjs'

function sample(complete) {
  const rows = Array.from({ length: 7 }, (_, i) => ({ name: '省区' + i, path: '', value: i * 10, failed: false }))
  return {
    day: '2020-01-02',
    cadence: 'daily',
    example: true,
    scope: '测试',
    source: '模拟数据',

    metrics: {
      作废率: {
        value: 5,
        previous: 6,
        comparable: true,
        sample: true,
        complete,
        groupTargets: true,
        dimension: '省区',
        range: ['2020-01-01', '2020-01-02'],
        previousRange: ['2020-01-01', '2020-01-01'],
        groupRange: ['2020-01-01', '2020-01-02'],
        rows
      }
    }
  }
}

test('complete sample groups retain named watch rows without a national verdict or delta', () => {
  const { facts, html } = build(sample(true))
  const first = facts[0]
  assert.equal(facts.length, names.length)
  assert.equal(first.status, '仅样本')
  assert.equal(first.delta, '—')
  assert.equal(first.watch, true)
  assert.deepEqual(
    first.top.map(row => row.value),
    [60, 50, 40, 30, 20]
  )
  assert.equal(first.top[0].label, '省区6')
  assert.match(html, /省区6/)
  assert.match(html, /省区（样本）/)
})

test('incomplete groups and missing daily values never produce a sample ranking', () => {
  assert.deepEqual(build(sample(false)).facts[0].top, [])
  const input = sample(true)
  input.metrics.作废率.value = null
  assert.deepEqual(build(input).facts[0].top, [])
})

test('all six cards show the matching current quantities with units, independent of rankings and rounded rates', () => {
  const input = sample(false)
  const orders = { range: input.metrics.作废率.range }
  const stock = { range: [input.day, input.day], snapshot: input.day }
  Object.assign(input.metrics.作废率, { numerator: 100, denominator: 2000 })
  input.metrics.改单率 = { ...orders, value: 0, numerator: 0, denominator: 1000 }
  input.metrics.订单满足率 = { ...orders, value: (100000 - 1287) / 1000, numerator: 98713, denominator: 100000 }
  input.metrics.准交率 = { ...orders, value: 99, numerator: 990, denominator: 1000, pending: 3 }
  input.metrics['60天以上货龄占比'] = { ...stock, value: 4, numerator: 40, denominator: 1000 }
  input.metrics.可发货天数 = { ...stock, value: 12.5, numerator: 1000, denominator: 80 }
  const { facts, html } = build(input)
  const rows = Object.fromEntries(facts.map(f => [f.name, Object.fromEntries(f.amounts.map(a => [a.label, a.text]))]))
  assert.deepEqual(rows, {
    作废率: { 订单量: '2,000 件', 作废量: '100 件' },
    改单率: { 订单量: '1,000 件', 改单量: '0 件' },
    订单满足率: { 订单量: '100,000 件', '缺货量（已开订单）': '1,287 件' },
    准交率: { 订单张数: '1,000 张', 未准交张数: '7 张' },
    '60天以上货龄占比': { 当前库存量: '1,000 件', '60天以上库存量': '40 件' },
    可发货天数: { 当前库存量: '1,000 件' }
  })
  assert.equal(html.match(/<dl class="amounts">/g).length, 6)
  assert.equal(html.match(/<dd>/g).length, 11)
})

test('missing or stale data cannot leak stale quantity values or turn into zeros', () => {
  const input = sample(false)
  input.metrics.可发货天数 = { range: [input.day, input.day], snapshot: '2020-01-01', value: 3, numerator: 300, denominator: 100 }
  const { facts } = build(input)
  assert.ok(facts.every(f => f.amounts.every(a => a.text === '—')))
})
