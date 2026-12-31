import test from 'node:test'
import assert from 'node:assert/strict'
import { productionAttainment } from '../src/mps-compute/production-attainment.ts'

const sample = (code, adjusted, inbound, original = 100, overrides = {}) => ({
  code,
  name: code,
  base: '华东',
  channel: '常规',
  sourceDate: '2026-12-23',
  days: 23,
  records: 23,
  original,
  adjusted,
  inbound,
  ...overrides
})
const report = (...rows) => productionAttainment('2026-12-23', rows)

test('华东 12 月 23 日品项小计复算，保留火锅料无计划入库', () => {
  const { total, progress, top } = report(
    sample('汤圆', 217945, 144544, 334463),
    sample('面点', 55571, 41140, 64272),
    sample('休闲', 37370, 15365, 38063),
    sample('火锅料', 0, 11343, 0)
  )
  assert.equal(total.plan, 310886)
  assert.equal(total.inbound, 212392)
  assert.equal(total.unplanned, 11343)
  assert.equal((total.attainment * 100).toFixed(2), '68.32')
  assert.equal((progress * 100).toFixed(2), '74.19')
  assert.equal(total.points.toFixed(2), '-5.88')
  assert.equal(total.deficit.toFixed(2), '18265.35')
  assert.deepEqual(
    top.map(row => row.deficit.toFixed(2)),
    ['17157.13', '12361.13', '90.10']
  )
})

test('同 SKU 先逐渠道选版，再跨基地抵减，保留零、超产及负冲销', () => {
  const { total, top } = report(sample('A', 0, 4, 999), sample('A', null, 0, 310, { channel: '其他' }), sample('A', 31, -2, null, { base: '甲' }), sample('B', 31, 100))
  assert.equal(total.plan, 372)
  assert.equal(total.originalRows, 1)
  assert.equal(total.unplanned, 4)
  assert.equal(top.length, 1)
  assert.equal(top[0].deficit, 251)
  assert.equal(top[0].attainment, 2 / 341)
  assert.equal(report(sample('A', 0, 10)).total.attainment, null)
  assert.equal(report(sample('A', 0, 10)).top.length, 0)
  assert.equal(report(sample('A', 31, 0)).total.attainment, 0)
})

test('只排正进度欠量，整月剩余更高但当日已达标的 SKU 不进榜，按未舍入值和编码取 20 名', () => {
  const ties = Array.from({ length: 21 }, (_, i) => sample(String(30 - i), 31, 20))
  const { top } = report(sample('大计划', 3100, 2400), ...ties, sample('Z', 31, 19.999))
  assert.equal(top.length, 20)
  assert.equal(top[0].code, 'Z')
  assert.deepEqual(
    top.slice(1).map(row => row.code),
    Array.from({ length: 19 }, (_, i) => String(10 + i))
  )
})

test('双缺、负计划、无效纠偏、缺入库、缺日、重复与混日均停止完整榜单', () => {
  const row = sample('A', 1, 0)
  for (const changes of [
    { adjusted: null, original: null },
    { adjusted: -1 },
    { adjusted: NaN },
    { inbound: null },
    { days: 22, records: 22 },
    { records: 24 },
    { sourceDate: '2026-12-22' },
    { code: '' }
  ]) {
    assert.equal(report(sample('B', 31, 1), { ...row, ...changes }).kind, 'incomplete')
  }
  assert.equal(report(row, row).kind, 'incomplete')
  assert.equal(report().kind, 'empty')
})

test('闰月、月首及月末使用同日自然日进度', () => {
  for (const [sourceDate, days, progress] of [
    ['2024-02-01', 1, 1 / 29],
    ['2024-02-29', 29, 1],
    ['2027-01-01', 1, 1 / 31]
  ]) {
    assert.equal(productionAttainment(sourceDate, [sample('A', 100, 0, null, { days, records: days, sourceDate })]).progress, progress)
  }
  assert.throws(() => productionAttainment('2026-02-29', []))
})
