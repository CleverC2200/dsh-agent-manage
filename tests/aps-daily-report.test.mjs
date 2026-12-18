import assert from 'node:assert/strict'
import test from 'node:test'
import { build, names } from '../business-resources/inventory-apsplan/skills/plan-operations-daily-report/scripts/daily.cjs'

function sample(complete) {
  const rows = Array.from({ length: 7 }, (_, i) => ({ name: '销售组' + i, code: '00' + i, path: '大区 / 省区', value: i * 10, failed: false }))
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
        dimension: '大区 → 省区 → 销售组',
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
  assert.equal(first.top[0].code, '006')
  assert.match(html, /销售组6/)
  assert.match(html, /销售组（样本）/)
})

test('incomplete groups and missing daily values never produce a sample ranking', () => {
  assert.deepEqual(build(sample(false)).facts[0].top, [])
  const input = sample(true)
  input.metrics.作废率.value = null
  assert.deepEqual(build(input).facts[0].top, [])
})
