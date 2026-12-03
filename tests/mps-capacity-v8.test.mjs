import test from 'node:test'
import assert from 'node:assert/strict'
import { solveMpsPlan } from '../src/mps-compute/plan.ts'
import { buildCapacityReport, selectCapacityScope } from '../src/mps-compute/capacity-report.ts'
import { confirmNoExistingInventoryMovements } from './helpers/confirmed-inventory.mjs'

const sample = () => {
  const products = ['A', 'B', 'C', 'U'].map((code, index) => ({
    base: '甲',
    code,
    name: `产品${code}`,
    category: index === 1 ? '饺子' : '点心',
    group: code,
    series: `系列${code}`
  }))
  const months = ['2026-12', '2027-01', '2027-02']
  return confirmNoExistingInventoryMovements({
    context: { id: 'v8', name: '产能验收', month: months[0] },
    products,
    categoryDemand: months.flatMap(month => [
      { month, category: '点心', quantity: 300 },
      { month, category: '饺子', quantity: 100 }
    ]),
    report: products.map(product => ({ ...product, month: months[0], quantity: 100 })),
    history: products.map(product => ({ ...product, month: months[0], quantity: 100 })),
    sourceIssues: { report: [], history: [] },
    openingInventory: products.map(product => ({ ...product, quantity: 0 })),
    capacities: [],
    constraints: { safetyDays: [{ base: '甲', days: 0 }], rules: {} },
    unitWeights: products.map(product => ({ ...product, tonsPerPiece: 0.1 })),
    resources: [
      { id: 'T', base: '甲', name: '共享隧道', kind: 'tunnel', workshop: '一车间', tunnel: '1', dailyTons: 1 },
      { id: 'OTHER', base: '甲', name: '未关联隧道', kind: 'tunnel', workshop: '二车间', tunnel: '2', dailyTons: 10 }
    ],
    productionDays: months.map(month => ({ month, base: '甲', days: 24 })),
    planCandidates: products.filter(product => product.code !== 'U').map(product => ({ ...product, resourceId: 'T' })),
    tunnelSeries: ['A', 'B', 'C'].map((code, index) => ({ resourceId: 'T', series: `源系列${code}`, codes: [code], dailyPieces: [10, 20, 30][index] }))
  })
}

test('24天在三个源系列间均分，各自按标准日产件数计算，筛选不重分天数', () => {
  const input = sample()
  const plan = solveMpsPlan(input)
  const report = buildCapacityReport(input, plan)
  const details = report.tunnelSeries.filter(row => row.month === '2026-12')
  assert.deepEqual(
    details.map(row => [row.series, row.days, row.capacityPieces]),
    [
      ['源系列A', 8, 80],
      ['源系列B', 8, 160],
      ['源系列C', 8, 240]
    ]
  )
  assert.equal(selectCapacityScope(report, { month: '2026-12', category: '饺子' }).capacity, 24)
  assert.deepEqual(
    selectCapacityScope(report, { month: '2026-12', category: '饺子' }).tunnelSeries.map(row => [row.series, row.days]),
    [['源系列B', 8]]
  )
  assert.equal(report.totals.find(row => row.month === '2026-12' && row.base === '全国').capacity, 264)
  const category = report.rccp.find(row => row.month === '2026-12' && row.category === '点心')
  assert.equal(category.demandPieces.value, 300)
  assert.ok(Math.abs(category.unallocatedPieces.value - 140) < 1e-6)
  assert.equal(category.capacityPieces, 320)
  assert.equal(category.balancePieces, 20)
  assert.equal(category.demand.value, 20)
  assert.equal(category.margin, 4)
  assert.ok(plan.resourceSchedules.every(row => row.scheduledTons <= row.capacity + 1e-8))
})

test('共享隧道按resourceUsage的小数份额计需求一次，未排产部分留在大类总需求', () => {
  const input = sample()
  input.planCandidates.push({ base: '甲', code: 'A', resourceId: 'OTHER' })
  input.tunnelSeries.push({ resourceId: 'OTHER', series: '源系列A', codes: ['A'], dailyPieces: 5 })
  const plan = solveMpsPlan(input)
  plan.allocations = [
    {
      month: '2026-12',
      base: '甲',
      demandBase: '甲',
      code: 'A',
      rowId: plan.rows[0].id,
      resourceId: 'T',
      quantity: 80,
      tons: 8,
      resourceUsage: [
        { resourceId: 'T', share: 0.25 },
        { resourceId: 'OTHER', share: 0.75 }
      ],
      path: []
    }
  ]
  const report = buildCapacityReport(input, plan)
  const details = report.tunnelSeries.filter(row => row.month === '2026-12')
  assert.equal(details.find(row => row.resourceId === 'T' && row.series === '源系列A').demandPieces, 20)
  assert.equal(details.find(row => row.resourceId === 'OTHER').demandPieces, 60)
  assert.equal(
    details.reduce((total, row) => total + row.demandPieces, 0),
    80
  )
  const category = report.rccp.find(row => row.month === '2026-12' && row.category === '点心')
  assert.equal(category.demandPieces.value, 300)
  assert.equal(category.unallocatedPieces.value, 220)
})

test('单大类产能只计所选月份可用的隧道', () => {
  const input = sample()
  input.planCandidates.push({ base: '甲', code: 'B', resourceId: 'OTHER', month: '2027-01' })
  const report = buildCapacityReport(input, solveMpsPlan(input))
  assert.deepEqual(
    ['2026-12', '2027-01'].map(month => {
      const scope = selectCapacityScope(report, { month, category: '饺子' })
      return [month, scope.capacity, scope.lines.map(row => row.resourceId)]
    }),
    [
      ['2026-12', 24, ['T']],
      ['2027-01', 264, ['T', 'OTHER']]
    ]
  )
})

test('同物理隧道按基地车间编号去重，负结余保留且ODM需求不混入内部件数', () => {
  const input = sample()
  input.resources.push({ ...input.resources[0], id: 'ALIAS' })
  input.planCandidates.push({ base: '甲', code: 'A', resourceId: 'ALIAS' })
  input.tunnelSeries = input.tunnelSeries.map(row => ({ ...row, dailyPieces: 1 }))
  input.odmProductCodes = ['U']
  input.odmSupplies = [{ supplierId: 'ODM', base: '甲', code: 'U' }]
  const report = buildCapacityReport(input, solveMpsPlan(input))
  assert.equal(report.lines.filter(row => row.month === '2026-12').length, 2)
  assert.equal(report.totals.find(row => row.month === '2026-12' && row.base === '全国').capacity, 264)
  const category = report.rccp.find(row => row.month === '2026-12' && row.category === '点心')
  assert.equal(category.demandPieces.value, 200)
  assert.equal(category.capacityPieces, 16)
  assert.equal(category.balancePieces, -184)
  assert.equal(category.odmDemand.value, 10)
})
