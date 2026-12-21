import { allocateSeriesDays } from '../src/mps-compute/series-days.ts'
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

test('24天按三个源系列的实际需求分配，各自按标准日产件数计算，筛选不重分天数', () => {
  const input = sample()
  const plan = solveMpsPlan(input)
  const report = buildCapacityReport(input, plan)
  const details = report.tunnelSeries.filter(row => row.month === '2026-12')
  assert.deepEqual(
    details.map(row => [row.series, row.days, row.capacityPieces]),
    [
      ['源系列A', 10, 100],
      ['源系列B', 5, 100],
      ['源系列C', 3.5, 105]
    ]
  )
  assert.equal(selectCapacityScope(report, { month: '2026-12', category: '饺子' }).capacity, 10)
  assert.deepEqual(
    selectCapacityScope(report, { month: '2026-12', category: '饺子' }).tunnelSeries.map(row => [row.series, row.days]),
    [['源系列B', 5]]
  )
  assert.equal(report.totals.find(row => row.month === '2026-12' && row.base === '全国').capacity, 264)
  const category = report.rccp.find(row => row.month === '2026-12' && row.category === '点心')
  assert.equal(category.demandPieces.value, 300)
  assert.ok(Math.abs(category.unallocatedPieces.value - 140) < 1e-6)
  assert.equal(category.capacityPieces, 205)
  assert.equal(category.balancePieces, -95)
  assert.equal(category.demand.value, 20)
  assert.equal(category.capacity, 14)
  assert.equal(category.margin, -6)
  assert.ok(plan.resourceSchedules.every(row => row.scheduledTons <= row.capacity + 1e-8))
})

test('系列按隧道分配的需求计件，不用实际排产量替代需求', () => {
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
  const scope = selectCapacityScope(report, { month: '2026-12' })
  const details = scope.tunnelSeries
  const product = selectCapacityScope(report, { month: '2026-12' }, 'sku').products.find(row => row.code === 'A')
  assert.equal(product.demandPieces.value, 100)
  assert.equal(
    details.filter(row => row.series === '源系列A').reduce((total, row) => total + row.demandPieces, 0),
    100
  )
  for (const line of scope.lines) {
    const rows = details.filter(row => row.resourceId === line.resourceId)
    assert.equal(
      rows.reduce((total, row) => total + row.demandPieces, 0),
      line.demandPieces.value
    )
    assert.equal(
      rows.reduce((total, row) => total + row.balancePieces, 0),
      line.capacityPieces - line.demandPieces.value
    )
  }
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
      ['2026-12', 10, ['T']],
      ['2027-01', 244, ['T', 'OTHER']]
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

test('同一产品先均分需求，再由有余量的合格隧道承接缺口，筛选不重分', () => {
  const input = sample()
  input.resources = [200, 350, 600].map((dailyTons, i) => ({ ...input.resources[0], id: 'T' + i, tunnel: String(i), dailyTons }))
  input.productionDays[0].days = 1
  input.planCandidates = input.resources.map(line => ({ base: '甲', code: 'B', resourceId: line.id }))
  input.tunnelSeries = input.resources.map(line => ({ resourceId: line.id, series: 'B', codes: ['B'], dailyPieces: line.dailyTons }))
  input.categoryDemand[1].quantity = 1000
  input.unitWeights[1].tonsPerPiece = 1
  const report = buildCapacityReport(input, solveMpsPlan(input))
  const scope = selectCapacityScope(report, { month: '2026-12' })
  assert.deepEqual(
    scope.lines.map(row => Math.round(row.demandPieces.value)),
    [200, 350, 450]
  )
  assert.equal(scope.demand.value, 1000)
  assert.equal(scope.capacity, 1150)
  assert.equal(Math.round(selectCapacityScope(report, { month: '2026-12', resourceId: 'T2' }).demand.value), 450)
})

test('共享隧道把闲置的300吨分给缺口大类，大类产能合计等于物理产能', () => {
  const input = sample()
  input.resources[0].dailyTons = 1000
  input.productionDays[0].days = 1
  input.planCandidates = input.planCandidates.slice(0, 2)
  input.categoryDemand[0].quantity = 6000
  input.categoryDemand[1].quantity = 9000
  const report = buildCapacityReport(input, solveMpsPlan(input))
  const scope = selectCapacityScope(report, { month: '2026-12', resourceId: 'T' })
  assert.deepEqual(
    scope.products.map(row => [row.demand.value, row.capacity, row.capacity - row.demand.value]),
    [
      [200, 200, 0],
      [900, 800, -100]
    ]
  )
  assert.equal(
    scope.products.reduce((total, row) => total + row.capacity, 0),
    scope.capacity
  )
  assert.equal(selectCapacityScope(report, { month: '2026-12', category: '饺子' }).capacity, 800)
})

test('按第四步调拨方向归到供应隧道，自产和两个调入基地的需求只计一次', () => {
  const input = sample()
  const product = input.products[1]
  input.categoryDemand[1].quantity = 1000
  input.report[1].quantity = 600
  for (const [base, quantity] of [
    ['乙', 300],
    ['丙', 100]
  ]) {
    input.products.push({ ...product, base })
    input.report.push({ ...product, base, month: '2026-12', quantity })
    input.unitWeights.push({ base, code: 'B', tonsPerPiece: 0.1 })
  }
  input.history = globalThis.structuredClone(input.report)
  input.transferProducts = ['乙', '丙'].map(base => ({ base, code: 'B' }))
  input.transferRoutes = input.transferProducts.map(({ base }) => ({ from: '甲', to: base, code: 'B' }))
  const report = buildCapacityReport(input, solveMpsPlan(input))
  const scope = selectCapacityScope(report, { month: '2026-12', base: '甲', category: '饺子' })
  for (const row of [scope, scope.products[0], scope.lines[0]]) {
    assert.deepEqual([row.demandPieces.value, row.ownPieces.value, row.transferPieces.value], [1000, 600, 400])
    assert.deepEqual([row.demand.value, row.ownDemand.value, row.transferDemand.value], [100, 60, 40])
  }
})

test('25天先满足小系列，余量补缺，不足半天进入件数缺口，零需求不占天数', () => {
  const input = sample()
  const quantities = [62, 18, 115, 79, 2, 0]
  const month = '2027-01'
  input.products = quantities.map((quantity, index) => ({ ...input.products[0], code: String(index), series: String(index), quantity }))
  input.report = input.history = input.products.map(row => ({ ...row, month: input.context.month }))
  input.categoryDemand = [{ month, category: '点心', quantity: quantities.reduce((a, b) => a + b) }]
  input.planCandidates = input.products.map(row => ({ ...row, resourceId: 'T' }))
  input.tunnelSeries = input.products.map(row => ({ resourceId: 'T', series: row.series, codes: [row.code], dailyPieces: 10 }))
  input.productionDays[1].days = 25
  const report = buildCapacityReport(input, solveMpsPlan(input))
  const scope = selectCapacityScope(report, { month, resourceId: 'T' })
  assert.deepEqual(
    scope.tunnelSeries.map(row => row.days),
    [6.5, 2, 8.5, 8, 0, 0]
  )
  assert.equal(scope.tunnelSeries[4].balancePieces, -2)
  assert.deepEqual(
    scope.tunnelSeries.map(row => row.capacity),
    [6.5, 2, 8.5, 8, 0, 0]
  )
  assert.equal(scope.capacityPieces, 250)
})

test('半天步长覆盖需求，富余留空，不足按稳定顺序分尾数，缺值不作零', () => {
  const split = (days, values) =>
    allocateSeriesDays(
      days,
      values.map((demand, i) => ({ series: String(i), demand, dailyPieces: 10 }))
    )
  assert.deepEqual(split(25, [12, 0, 1, 5, 10]), [1.5, 0, 0.5, 0.5, 1])
  assert.deepEqual(split(25, [100, 100, 100, 100, 100, 100]), [4, 4, 4, 4, 4.5, 4.5])
  assert.deepEqual(split(2.25, [0, 4, 5, 40]), [0, 0, 0.5, 1.5])
  assert.deepEqual(split(0, [5, 12]), [0, 0])
  assert.deepEqual(split(25, [0, null, 20]), [0, null, null])
  assert.deepEqual(split(null, [0, 20]), [0, null])
})
