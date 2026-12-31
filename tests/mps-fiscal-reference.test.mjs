import assert from 'node:assert/strict'
import test from 'node:test'
import { fiscalReference } from '../src/mps-compute/fiscal-reference.ts'

const months = Array.from({ length: 24 }, (_, i) => new Date(Date.UTC(2023, 6 + i, 1)).toISOString().slice(0, 7))
const pair = (month, quantity, base = '郑州') => [
  { month, base, quantity, kind: 'products' },
  { month, base, quantity, kind: 'category', category: '原生大类' }
]
const row = (rows, metric, base = '全国', year = 2024) => rows.find(r => r.metric === metric && r.base === base && r.year === year).values

test('先累计再求率，跨年环比和全国、基地分母独立，空基地只进全国', () => {
  const facts = months.flatMap((m, i) => [...pair(m, i + 1), ...pair(m, 1, '')])
  const { rows, audit } = fiscalReference(months, facts)
  assert.equal(rows.length, 48)
  assert.deepEqual(audit.at(-1), { month: '2025-06', national: 25, assigned: 24, unassigned: 1, baseTotals: [24, null, null, null, null], negative: [] })
  const sales = row(rows, '发货')
  assert.deepEqual(sales, [14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 234, 29, 45, 62, 80, 99, 119, 140, 162, 185, 209, 62, 78, 94])
  assert.equal(row(rows, '同比')[13], 24 / 5)
  assert.equal(row(rows, '同比')[12], 144 / 90)
  assert.equal(row(rows, '环比')[0], 14 / 13)
  assert.equal(row(rows, '环比')[6], 20 / 19)
  assert.deepEqual(row(rows, '环比').slice(12), Array(14).fill(null))
  assert.equal(row(rows, '单月占比')[0], 14 / 234)
  assert.equal(row(rows, '单月占比')[12], 1)
  assert.equal(row(rows, '基地占比', '郑州')[13], 27 / 29)
  assert.equal(row(rows, '基地占比', '郑州')[12], 222 / 234)
  assert.equal(row(rows, '发货', '西南')[12], null)
  assert.deepEqual(row(rows, '同比', '全国', 2023), Array(26).fill(null))
})

test('真零、缺月、负发货与异常倍率均不替换试算值', () => {
  const { rows } = fiscalReference(
    months,
    months.flatMap((m, i) => (i === 17 ? [] : pair(m, { 12: 0, 13: 1, 14: 123, 15: -1.5, 16: 3 }[i] ?? 1)))
  )
  assert.equal(row(rows, '同比')[0], -1)
  assert.equal(row(rows, '环比')[0], 0)
  assert.equal(row(rows, '环比')[1], '-')
  assert.equal(row(rows, '环比')[2], 123)
  assert.equal(row(rows, '环比')[4], -2)
  assert.equal(row(rows, '基地占比', '郑州')[0], '-')
  assert.equal(row(rows, '发货')[5], null)
  assert.equal(row(rows, '发货')[12], null)
  assert.equal(row(rows, '发货')[23], 122.5)
  assert.equal(row(rows, '发货')[24], null)
  assert.equal(row(rows, '发货')[25], 4)
  assert.equal(row(rows, '同比')[17], null)
  assert.equal(row(rows, '环比')[6], null)
  assert.deepEqual(row(rows, '单月占比'), Array(26).fill(null))
})

test('跨品类保留小数并逐基地对账，空集、重复和不平不生成报表', () => {
  const month = months[0]
  const [all, category] = pair(month, 0.3)
  const facts = [all, { ...category, quantity: 0.1 }, { ...category, category: '乙', quantity: 0.2 }]
  assert.equal(fiscalReference(months, facts).audit[0].national, 0.3)
  assert.throws(() => fiscalReference(months, []), /未读到/)
  assert.throws(() => fiscalReference(months, [...facts, all]), /重复/)
  assert.throws(() => fiscalReference(months, [...facts, category]), /重复/)
  assert.throws(() => fiscalReference(months, [all]), /未对平/)
  assert.throws(() => fiscalReference(months, [category]), /未对平/)
  assert.throws(() => fiscalReference(months, [all, { ...category, base: '华东' }]), /未对平/)
  assert.throws(() => fiscalReference(months, pair('2030-07', 1)), /超出/)
  assert.throws(() => fiscalReference(months, pair(month, 0.0000001)), /精度/)
})
