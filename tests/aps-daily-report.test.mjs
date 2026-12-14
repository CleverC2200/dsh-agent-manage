import assert from 'node:assert/strict'
import test from 'node:test'
import { build, names } from '../business-resources/inventory-apsplan/skills/plan-operations-daily-report/scripts/daily.cjs'

function sample(complete) {
  const rows = Array.from({ length: 7 }, (_, i) => ({ name: '客户 00' + i, value: i * 10, failed: false }))
  return {
    day: '2020-01-01',
    example: true,
    scope: '测试',
    source: '模拟数据',
    directory: { customer: { '006': '示例客户' } },
    metrics: {
      作废率: {
        value: 5,
        previous: 6,
        comparable: true,
        sample: true,
        complete,
        groupTargets: true,
        dimension: '客户',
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
  assert.match(html, /示例客户/)
  assert.match(html, /客户（样本）/)
})

test('incomplete groups and missing daily values never produce a sample ranking', () => {
  assert.deepEqual(build(sample(false)).facts[0].top, [])
  const input = sample(true)
  input.metrics.作废率.value = null
  assert.deepEqual(build(input).facts[0].top, [])
})
