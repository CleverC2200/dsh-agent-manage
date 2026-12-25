import { confirmNoExistingInventoryMovements } from './helpers/confirmed-inventory.mjs'
import { inventoryTargetIndex, inventoryTurnoverIndex } from '../src/mps-compute/inventory-targets.ts'
import test from 'node:test'
import assert from 'node:assert/strict'
import { computeMpsWorkflow, mpsCategories } from '../src/mps-compute/workflow.ts'
import { fairAllocate } from '../src/mps-compute/fair-allocation.ts'
import { jointAllocate } from '../src/mps-compute/joint-allocation.ts'
import { solveMpsPlan } from '../src/mps-compute/plan.ts'
import { buildCapacityReport, capacityLoadBand, selectCapacityScope } from '../src/mps-compute/capacity-report.ts'

test('排产大类不包含粽子', () => {
  const sample = input()
  sample.products.push({ ...sample.products[0], code: 'Z', category: '粽子' })
  sample.categoryDemand.push({ category: '粽子', month: sample.context.month, quantity: 30 })
  assert.ok(computeMpsWorkflow(sample).rows.every(row => row.code !== 'Z'))
  assert.deepEqual(mpsCategories, ['饺子', '调理肉制品', '汤圆', '面点', '休闲', '馄饨', '饼类'])
})

test('自身及替换品按同基地同财年合计历史，原始发货不改且不递归替换', () => {
  const sample = input()
  sample.products[0].historyCode = 'OLD'
  sample.products[1].historyCode = 'A'
  sample.products.push(
    { ...sample.products[0], code: 'OLD', historyCode: undefined, category: '历史参考' },
    { ...sample.products[0], base: '乙', historyCode: undefined, category: '历史参考' }
  )
  sample.history.push({ month: '2026-12', base: '甲', code: 'OLD', quantity: 100 }, { month: '2026-12', base: '乙', code: 'OLD', quantity: 999 })
  sample.history.push({ month: '2026-12', base: '乙', code: 'A', quantity: 40 })
  const raw = globalThis.structuredClone(sample.history)
  const result = computeMpsWorkflow(sample)
  const row = result.rows.find(row => row.base === '甲' && row.code === 'A')
  assert.equal(row.historyQuantity, 160)
  assert.equal(row.historyLayers.categoryQuantity, 240)
  assert.equal(row.historyShare, 160 / 240)
  assert.equal(result.rows.find(row => row.code === 'B').historyQuantity, 80)
  assert.deepEqual(sample.history, raw)
  sample.history = sample.history.filter(row => row.code !== 'OLD' || row.base !== '甲')
  assert.equal(computeMpsWorkflow(sample).rows.find(row => row.base === '甲').historyQuantity, 60)
})

test('部分提报需求缺失时使用完整历史拆分并计算负荷', () => {
  const sample = planInput()
  sample.report = sample.report.filter(row => row.code !== 'B')
  const report = buildCapacityReport(sample, solveMpsPlan(sample))
  const row = report.rccp.find(row => row.month === '2026-12')
  assert.equal(row.load, 2)
  assert.equal(row.knownLoad, row.demand.known / row.capacity)
  assert.ok(row.knownLoad > 0)
  assert.ok(!report.demandIssues.some(issue => issue.month === '2026-12' && issue.code === 'B' && issue.kind === '缺拆分依据'))
})

test('两侧占比都缺失时保留大类未分配量并输出零SKU拆分', () => {
  const sample = planInput()
  sample.report = []
  sample.history = []
  const result = computeMpsWorkflow(sample)
  assert.ok(result.rows.every(row => row.demand === 0))
  assert.equal(result.categoryRows[0].unallocatedQuantity, result.categoryRows[0].quantity)
  assert.equal(result.summary.requiredProductionTons, null)
})

test('年度需求无值按零参与利用率，仍能区分需补件吨系数和读取失败', () => {
  const sample = planInput()
  sample.unitWeights = sample.unitWeights.filter(row => row.code !== 'B')
  sample.productionDays.push({ base: '甲', month: '2026-11', days: 1 })
  const plan = solveMpsPlan(sample)
  const report = buildCapacityReport(sample, plan, {
    referenceMonth: '2026-11',
    rows: [
      { month: '2026-11', base: '甲', code: 'A', quantity: 30 },
      { month: '2026-11', base: '甲', code: 'B', quantity: null },
      { month: '2026-11', base: '全国', code: 'A', quantity: 999 },
      { month: '2026-10', base: '甲', code: 'A', quantity: -1 },
      { month: '2026-12', base: '甲', code: 'B', quantity: 10 }
    ]
  })
  const annual = (month, base = '甲') => report.annualTotals.find(row => row.month === month && row.base === base)
  assert.deepEqual(annual('2026-11', '全国').demand, { value: 3, known: 3, missing: 0 })
  assert.equal(annual('2026-11').load, 0.6)
  assert.equal(annual('2026-10').demand.value, 0)
  assert.equal(annual('2026-09').demand.value, 0)
  assert.equal(annual('2026-12').demand.value, null)
  assert.equal(annual('2026-12').demand.missing, 1)
  assert.equal(report.productDetails.find(row => row.month === '2026-11' && row.code === 'B').demandTons, 0)
  assert.deepEqual(
    report.annualIssues.map(row => [row.code, row.months[0], row.defaultedDemand]),
    [
      ['B', '2026-11', true],
      ['A', '2026-10', true],
      ['B', '2026-12', false]
    ]
  )
  assert.equal(report.annualSource.aggregateRows, 1)
  const unread = buildCapacityReport(sample, plan, { rows: [], error: '读取失败' })
  assert.equal(unread.annualTotals.find(row => row.month === '2026-11' && row.base === '甲').demand.value, null)
  assert.equal(unread.annualSource.error, '读取失败')
})

test('零需求无需件吨系数即可计入零吨，未知需求仍不可计入', () => {
  const sample = planInput()
  sample.categoryDemand = sample.categoryDemand.map(row => ({ ...row, quantity: 0 }))
  sample.unitWeights = []
  const plan = solveMpsPlan(sample)
  assert.ok(plan.rows.every(row => row.demand === 0 && row.demandTons === 0))
  const report = buildCapacityReport(sample, plan)
  assert.equal(report.demandIssues.length, 0)
  assert.equal(report.rccp.find(row => row.month === '2026-12').load, 0)
})

test('确认零需求不依赖缺失占比，缺库存只隔离该SKU，负库存归0保留异常', () => {
  const sample = planInput()
  sample.categoryDemand = sample.categoryDemand.map(row => ({ ...row, quantity: 0 }))
  sample.categoryDemand.push({ month: '2027-03', category: '点心', quantity: 0 })
  sample.constraints.safetyDays = [{ base: '甲', days: 10 }]
  sample.report = []
  sample.history = []
  sample.unitWeights = []
  sample.resources = []
  sample.planCandidates = []
  sample.openingInventory = sample.openingInventory.filter(row => row.code === 'A')
  assert.ok(
    computeMpsWorkflow(sample)
      .rows.filter(row => row.code === 'A')
      .every(row => row.requiredProductionTons === 0)
  )
  const plan = solveMpsPlan(sample)
  const known = plan.rows.filter(row => row.code === 'A')
  const pending = plan.rows.filter(row => row.code === 'B')
  assert.ok(
    known.every(row => row.demand === 0 && row.nextMonthDemand === 0 && row.targetInventory === 0 && row.mainPlan === 0 && row.closingInventory === 0 && !row.planMissing.length)
  )
  assert.ok(known.every(row => row.historyShare === null && row.missing.share.length > 0 && !row.missing.demand.length))
  assert.ok(pending.every(row => row.demand === 0 && row.mainPlan === null && row.planMissing.includes('缺前月实际结存')))
  assert.equal(plan.summary.evaluatedRows, 3)
  sample.openingInventory[0].quantity = -20
  const shortage = solveMpsPlan(sample).rows.find(row => row.code === 'A' && row.month === '2026-12')
  assert.equal(shortage.requiredProduction, 0)
  assert.equal(shortage.rawOpeningInventory, -20)
  assert.equal(shortage.inventoryIssues[0].rawValue, -20)
  assert.deepEqual(shortage.planMissing, [])
  sample.categoryDemand[0].quantity = null
  assert.equal(solveMpsPlan(sample).rows.find(row => row.code === 'A' && row.month === '2026-12').demand, null)
})

test('零需求及缺库存异常不阻断其他大类的正常生产和逐月结存', () => {
  const sample = planInput()
  sample.categoryDemand = sample.categoryDemand.flatMap(row => [
    { ...row, quantity: 0 },
    { ...row, category: '完整类', quantity: 10 }
  ])
  sample.products.push({ ...sample.products[0], code: 'C', category: '完整类' })
  sample.report = sample.categoryDemand.filter(row => row.category === '完整类').map(row => ({ month: row.month, base: '甲', code: 'C', quantity: 10 }))
  sample.history = globalThis.structuredClone(sample.report)
  sample.openingInventory = [
    { base: '甲', code: 'A', quantity: 0 },
    { base: '甲', code: 'C', quantity: 0 }
  ]
  sample.unitWeights = [{ base: '甲', code: 'C', tonsPerPiece: 0.1 }]
  sample.planCandidates = [{ base: '甲', code: 'C', resourceId: 'R' }]
  sample.resourceAssignments.push(
    ...sample.categoryDemand.filter(row => row.category === '完整类').map(({ month }) => ({ month, base: '甲', code: 'C', resourceId: 'F', share: 1 }))
  )
  confirmNoExistingInventoryMovements(sample)
  const plan = solveMpsPlan(sample)
  assert.equal(plan.summary.evaluatedRows, 6)
  for (const row of plan.rows.filter(row => row.code === 'C')) {
    assert.ok(Math.abs(row.mainPlan - 10) < 1e-8)
    assert.ok(Math.abs(row.closingInventory) < 1e-8)
    assert.deepEqual(row.planMissing, [])
  }
  assert.ok(plan.rows.filter(row => row.code === 'B').every(row => row.mainPlan === null && row.planMissing.includes('缺前月实际结存')))
  assert.ok(plan.allocations.every(row => row.code === 'C'))
})

test('已满足补库的求解尾差不制造下月零需求的假补产', () => {
  const sample = planInput()
  sample.categoryDemand = sample.categoryDemand.map(row => ({ ...row, quantity: 0 }))
  sample.report = []
  sample.history = []
  sample.openingInventory[0].quantity = -5
  sample.planCandidates = sample.planCandidates.map(row => ({ ...row, month: '2026-12' }))
  const rows = solveMpsPlan(sample).rows.filter(row => row.code === 'A')
  assert.equal(rows[0].mainPlan, 0)
  assert.equal(rows[0].rawOpeningInventory, -5)
  assert.ok(rows.every(row => row.closingInventory === 0 && !row.planMissing.length))
  assert.ok(rows.slice(1).every(row => row.requiredProduction === 0 && row.mainPlan === 0))
})

test('大需求与极小剩余产能共存时，各轮精度一致，公平分配继续且不超产能', () => {
  const tiny = ['a', 'b', 'c', 'd']
  const demands = [
    { id: 'A', quantity: 1.833288616513295e-5, resources: tiny },
    { id: 'B', quantity: 4.999878045036259e-5, resources: tiny },
    { id: 'C', quantity: 4.999878045036258e-5, resources: tiny },
    { id: 'large', quantity: 27402, resources: ['large'] }
  ]
  const capacities = [
    { id: 'a', quantity: 1.999978849198669e-9 },
    { id: 'b', quantity: 2.376559677941259e-7 },
    { id: 'c', quantity: 2.362412487855181e-9 },
    { id: 'd', quantity: 1.4999841368990019e-9 },
    { id: 'large', quantity: 2382 }
  ]
  const result = fairAllocate(demands, capacities)
  assert.ok(result.resources.every(row => row.allocated <= row.capacity))
  assert.ok(Math.abs(result.demands.find(row => row.id === 'large').allocated - 2382) < 1e-5)
  assert.ok(result.demands.every(row => row.allocated >= 0 && row.unfulfilled >= 0))
})

test('RCCP无归属需求单列，系列配额对平，物理产能不随SKU重复累计', () => {
  const sample = planInput()
  sample.products.push({ base: '甲', code: 'C', name: '无归属产品', category: '点心', group: '无归属组', series: '无归属系列' })
  sample.report.push({ month: '2026-12', base: '甲', code: 'C', quantity: 100 })
  sample.history = globalThis.structuredClone(sample.report)
  sample.categoryDemand = sample.categoryDemand.map(row => ({ ...row, quantity: 200 }))
  sample.unitWeights.push({ base: '甲', code: 'C', tonsPerPiece: 0.1 })
  sample.openingInventory.push({ base: '甲', code: 'C', quantity: 0 })
  const report = buildCapacityReport(sample, solveMpsPlan(sample))
  const row = report.rccp.find(row => row.month === '2026-12')
  assert.ok(Math.abs(row.demand.value - 10) < 1e-8)
  assert.ok(Math.abs(row.unassigned.value - 10) < 1e-8)
  assert.equal(row.capacity, 5)
  assert.ok(Math.abs(row.load - 2) < 1e-8)
  assert.ok(Math.abs(row.margin + 5) < 1e-8)
  assert.ok(Math.abs(row.gap - 5) < 1e-8)
  assert.equal(
    row.series.reduce((total, row) => total + row.quota, 0),
    5
  )
  assert.ok(Math.abs(row.series.reduce((total, row) => total + row.excess, 0) - 5) < 1e-8)
  assert.equal(report.totals.find(row => row.month === '2026-12' && row.base === '全国').capacity, 5)
  assert.equal(report.fiscalMonths.length, 12)
  assert.equal(report.totals.find(row => row.month === '2026-07' && row.base === '甲').demand.value, null)
  const annual = buildCapacityReport(sample, solveMpsPlan(sample), { rows: [{ month: '2026-12', base: '甲', code: 'A', quantity: 30 }] })
  const annualMonth = annual.annualTotals.find(row => row.month === '2026-12' && row.base === '甲')
  assert.equal(annualMonth.demand.value, 3)
  assert.equal(annualMonth.load, 0.6)
  assert.equal(annual.annualSource.records, 1)
  sample.productionDays.push({ base: '甲', month: '2026-11', days: 1 })
  const reference = buildCapacityReport(sample, solveMpsPlan(sample), { referenceMonth: '2026-11', rows: [{ month: '2026-11', base: '甲', code: 'A', quantity: 30 }] })
  assert.equal(reference.referenceMonth, '2026-11')
  assert.equal(reference.totals.find(row => row.month === '2026-11' && row.base === '甲').demand.value, 3)
  assert.equal(reference.rccp.find(row => row.month === '2026-11' && row.base === '甲').demand.value, 3)
  const unresolved = buildCapacityReport(sample, solveMpsPlan(sample), {
    rows: [{ month: '2026-12', base: '甲', code: 'A', quantity: 30 }],
    unmapped: [{ month: '2026-12', code: 'X', reason: 'belong_base为空' }]
  })
  const incomplete = unresolved.annualTotals.find(row => row.month === '2026-12' && row.base === '甲')
  assert.equal(incomplete.demand.value, null)
  assert.equal(incomplete.demand.known, 3)
  assert.equal(incomplete.load, null)
  assert.deepEqual([0.899, 0.9, 1.05, 1.051, null].map(capacityLoadBand), ['normal', 'warning', 'warning', 'overload', 'unknown'])
})

test('确认后的库存版本按期间选择，不因单品缺失或字段为空切到另一版本', () => {
  const common = { month: '2026-11', base: '遂平', code: 'A', finalTarget: 100, dailyDemand: 10, sourceRows: 1 }
  const source = [
    { ...common, version: '月初', finalTurnoverDays: null, conflictFields: ['finalTurnoverDays'] },
    { ...common, version: '滚动', finalTurnoverDays: 15.551567 },
    { ...common, code: 'B', version: '滚动', finalTurnoverDays: 12 }
  ]
  assert.equal(inventoryTurnoverIndex(source, ['2026-11'], 'auto', [], ['纠偏', '月初'])(common).sourceDays, null)
  assert.equal(inventoryTurnoverIndex(source, ['2026-11'], '滚动')(common).sourceDays, 15.551567)
  const selected = inventoryTargetIndex(source, 'auto', [], ['纠偏', '月初'])({ ...common, code: 'B' })
  assert.equal(selected.version, '月初')
  assert.ok(selected.missingCodes.includes('missing-selected-version'))
  source[0] = { ...common, version: '月初', finalTurnoverDays: null }
  assert.equal(inventoryTurnoverIndex(source, ['2026-11'], 'auto', [], ['纠偏', '月初'])(common).sourceDays, null)
})

test('周转天数待补原因可定位到缺记录、缺字段、版本、冲突和读取失败', () => {
  const product = { base: '甲', code: 'A' }
  const source = {
    ...product,
    month: '2026-12',
    version: '月初',
    finalTarget: 100,
    dailyDemand: 10,
    sourceRows: 1
  }
  assert.match(inventoryTurnoverIndex([], ['2026-12'], '月初')(product).missing.join('；'), /2026-12.*月初.*缺目标记录/)
  assert.match(inventoryTurnoverIndex([{ ...source, finalTurnoverDays: null }], ['2026-12'])(product).missing.join('；'), /最终目标周转天数字段为空/)
  assert.match(inventoryTurnoverIndex([{ ...source, finalTurnoverDays: 10 }], ['2026-12'], '纠偏')(product).missing.join('；'), /缺选定版本纠偏/)
  assert.match(inventoryTurnoverIndex([{ ...source, finalTurnoverDays: null, conflictFields: ['finalTurnoverDays'] }], ['2026-12'])(product).missing.join('；'), /冲突/)
  assert.match(inventoryTurnoverIndex([], ['2026-12'], 'auto', ['目标接口超时'])(product).missing.join('；'), /来源读取失败.*目标接口超时/)
})

test('有效零周转的目标库存为零，预测结存继续承接余额', () => {
  const sample = input()
  sample.products = [sample.products[0]]
  sample.report = [sample.report[0]]
  sample.history = [sample.history[0]]
  sample.categoryDemand = ['2026-12', '2027-01', '2027-02', '2027-03'].map(month => ({
    month,
    category: '点心',
    quantity: 10
  }))
  sample.requireSourceTurnoverDays = true
  sample.inventoryTargets = [
    {
      month: '2026-12',
      base: '甲',
      code: 'A',
      version: '月初',
      finalTarget: 0,
      dailyDemand: 10,
      finalTurnoverDays: 0,
      sourceRows: 1
    }
  ]
  sample.openingInventory = [{ base: '甲', code: 'A', quantity: 100 }]
  const rows = computeMpsWorkflow(sample).rows
  assert.ok(rows.every(row => row.safetyDays === 0 && row.targetInventory === 0 && row.safetyDaysSource === 'target-turnover-days'))
  assert.deepEqual(
    rows.map(row => row.projectedClosing),
    [90, 80, 70]
  )
  assert.deepEqual(
    solveMpsPlan(sample).rows.map(row => row.closingInventory),
    [90, 80, 70]
  )
})

test('缺周转天数保留待补，人工补充和有效源值参与重新计算', () => {
  const sample = input()
  sample.requireSourceTurnoverDays = true
  sample.categoryDemand = ['2026-12', '2027-01', '2027-02', '2027-03'].map(month => ({ month, category: '点心', quantity: 120 }))
  const result = computeMpsWorkflow(sample)
  assert.ok(result.rows.every(row => row.safetyDays === null && row.targetInventory === null && row.safetyDaysSource === 'missing'))
  assert.ok(result.rows.every(row => row.turnoverPolicy.sourceDays === null && row.turnoverPolicy.missing.length > 0))
  sample.constraints.turnoverDays = [{ base: '甲', code: 'A', days: 15 }]
  assert.ok(
    computeMpsWorkflow(sample)
      .rows.filter(row => row.base === '甲')
      .every(row => row.safetyDays === 15 && row.safetyDaysSource === 'manual-turnover-days')
  )
  sample.inventoryTargets = [{ month: '2026-12', base: '甲', code: 'A', version: '月初', finalTarget: 0, dailyDemand: 0, finalTurnoverDays: 22, sourceRows: 1 }]
  assert.ok(
    computeMpsWorkflow(sample)
      .rows.filter(row => row.base === '甲')
      .every(row => row.safetyDays === 22 && row.safetyDaysSource === 'target-turnover-days')
  )
})

test('周转天数缺值默认按零计算，保留源缺项并让人工天数覆盖默认值', () => {
  const sample = input()
  sample.requireSourceTurnoverDays = true
  sample.missingTurnoverDaysAsZero = true
  sample.inventoryTargets = [{ month: '2026-12', base: '甲', code: 'A', version: '月初', finalTarget: 100, dailyDemand: 10, finalTurnoverDays: null, sourceRows: 1 }]
  for (const result of [computeMpsWorkflow(sample), solveMpsPlan(sample)]) {
    assert.ok(result.rows.length > 0)
    for (const row of result.rows) {
      assert.equal(row.turnoverPolicy.sourceDays, null)
      assert.ok(row.turnoverPolicy.missing.length > 0)
      assert.equal(row.safetyDays, 0)
      assert.equal(row.safetyDaysSource, 'missing-turnover-days-zero')
      assert.equal(row.targetInventory, 0)
    }
  }
  sample.constraints.turnoverDays = [{ base: '甲', code: 'A', days: 15 }]
  const manual = computeMpsWorkflow(sample).rows.find(row => row.base === '甲' && row.code === 'A')
  assert.equal(manual.safetyDays, 15)
  assert.equal(manual.safetyDaysSource, 'manual-turnover-days')
  sample.inventoryTargets[0].finalTurnoverDays = 0
  const source = computeMpsWorkflow(sample).rows.find(row => row.base === '甲' && row.code === 'A')
  assert.equal(source.safetyDays, 0)
  assert.equal(source.safetyDaysSource, 'target-turnover-days')
})

test('周转缺值默认值不用于无效源值、冲突或读取失败', () => {
  const sample = input()
  sample.requireSourceTurnoverDays = true
  sample.missingTurnoverDaysAsZero = true
  const source = { month: '2026-12', base: '甲', code: 'A', version: '月初', finalTarget: 100, dailyDemand: 10, sourceRows: 1 }
  for (const [row, issues, expected] of [
    [{ ...source, finalTurnoverDays: -1 }, [], /无效/],
    [{ ...source, finalTurnoverDays: null, conflictFields: ['finalTurnoverDays'] }, [], /冲突/],
    [{ ...source, finalTurnoverDays: null }, ['接口超时'], /读取失败/]
  ]) {
    const result = computeMpsWorkflow({ ...sample, inventoryTargets: [row], inventoryTargetIssues: issues })
    const pending = result.rows.find(row => row.base === '甲' && row.code === 'A')
    assert.equal(pending.safetyDays, null)
    assert.equal(pending.targetInventory, null)
    assert.match(pending.turnoverPolicy.missing.join('；'), expected)
  }
})

test('要求源周转天数时缺项不套基地天数，人工补充后重新纳入计算', () => {
  const sample = input()
  sample.constraints.safetyDays = [
    { base: '甲', days: 25 },
    { base: '乙', days: 25 }
  ]
  sample.categoryDemand = ['2026-12', '2027-01', '2027-02', '2027-03'].map(month => ({ month, category: '点心', quantity: 120 }))
  sample.requireSourceTurnoverDays = true
  let result = computeMpsWorkflow(sample)
  assert.ok(result.rows.every(row => row.safetyDays === null && row.targetInventory === null))
  sample.constraints.turnoverDays = [{ base: '甲', code: 'A', days: 15 }]
  result = computeMpsWorkflow(sample)
  assert.ok(result.rows.filter(row => row.base === '甲' && row.code === 'A').every(row => row.safetyDays === 15 && row.targetInventory !== null))
  assert.ok(result.rows.filter(row => row.base === '乙').every(row => row.safetyDays === null))
})

const planInput = () => {
  const sample = input()
  sample.products[1].base = '甲'
  sample.categoryDemand = ['2026-12', '2027-01', '2027-02'].map(month => ({
    month,
    category: '点心',
    quantity: 100
  }))
  sample.report = sample.categoryDemand.flatMap(({ month }) => [
    { month, base: '甲', code: 'A', quantity: 80 },
    { month, base: '甲', code: 'B', quantity: 20 }
  ])
  sample.history = globalThis.structuredClone(sample.report)
  sample.openingInventory = [
    { base: '甲', code: 'A', quantity: 0 },
    { base: '甲', code: 'B', quantity: 0 }
  ]
  sample.constraints.safetyDays = [{ base: '甲', days: 0 }]
  sample.unitWeights = sample.products.map(row => ({
    base: row.base,
    code: row.code,
    tonsPerPiece: 0.1
  }))
  sample.productionDays = sample.categoryDemand.map(({ month }) => ({
    base: '甲',
    month,
    days: 1
  }))
  sample.resources = [{ id: 'R', base: '甲', name: '共享隧道', kind: 'tunnel', dailyTons: 5 }]
  sample.resourceAssignments = []
  sample.planCandidates = sample.products.map(row => ({
    base: row.base,
    code: row.code,
    resourceId: 'R'
  }))
  return confirmNoExistingInventoryMovements(sample)
}

const approveForming = (sample, base, codes = sample.products.map(row => row.code)) => {
  const resourceId = `forming:${base}`
  sample.resources.push({ id: resourceId, base, kind: 'forming', name: '已批准成型机', dailyTons: 100 })
  sample.resourceAssignments.push(...sample.categoryDemand.flatMap(({ month }) => codes.map(code => ({ month, base, code, resourceId, share: 1 }))))
}

const odmInput = () => {
  const sample = planInput()
  sample.products = [sample.products[0]]
  sample.categoryDemand.push({ month: '2027-03', category: '点心', quantity: 100 })
  sample.report = sample.categoryDemand.map(({ month }) => ({ month, base: '甲', code: 'A', quantity: 100 }))
  sample.history = globalThis.structuredClone(sample.report)
  sample.openingInventory = [{ base: '甲', code: 'A', quantity: 30 }]
  sample.constraints.safetyDays = [{ base: '甲', days: 6.2 }]
  sample.odmSupplies = [{ supplierId: 'ODM', base: '甲', code: 'A' }]
  sample.resources = []
  sample.planCandidates = []
  return confirmNoExistingInventoryMovements(sample)
}

test('ODM按件生成默认计划到货，100需求加20目标减30期初得到90到货且内部排产为0', () => {
  const sample = odmInput()
  const result = solveMpsPlan(sample)
  const row = result.rows[0]
  assert.equal(row.demand, 100)
  assert.equal(row.targetInventory, 20)
  assert.equal(row.odmArrival, 90)
  assert.equal(row.mainPlan, 0)
  assert.equal(row.closingInventory, 20)
  assert.equal(row.supplyMode, 'odm')
  assert.deepEqual(row.planMissing, [])
  assert.equal(result.resourceSchedules.length, 0)
  assert.equal(result.summary.scheduledTons, 0)
  assert.equal(result.odmSchedules[0].basis, 'default-estimated')
  assert.equal(result.rows[1].openingInventory, row.closingInventory)
  assert.equal(result.rows[1].odmArrival, result.rows[1].requiredProduction)
})

test('ODM多基地经中转逐段守恒，外部到货按供应方SKU月汇总且只在收货点记一次', () => {
  const sample = odmInput()
  sample.constraints.safetyDays = [
    { base: '甲', days: 0 },
    { base: '乙', days: 0 }
  ]
  sample.products.push({ ...sample.products[0], base: '乙' })
  sample.report = sample.categoryDemand.flatMap(({ month }) => ['甲', '乙'].map(base => ({ month, base, code: 'A', quantity: 50 })))
  sample.history = globalThis.structuredClone(sample.report)
  sample.openingInventory = ['甲', '乙'].map(base => ({ base, code: 'A', quantity: 0 }))
  sample.unitWeights = ['甲', '乙', '收货', '中转'].map(base => ({ base, code: 'A', tonsPerPiece: 0.1 }))
  sample.odmSupplies[0].base = '收货'
  sample.transferRoutes = [{ from: '收货', to: '中转', code: 'A' }, ...['甲', '乙'].map(to => ({ from: '中转', to, code: 'A' }))]
  confirmNoExistingInventoryMovements(sample)
  const result = solveMpsPlan(sample)
  const month = result.rows.filter(row => row.month === sample.context.month)
  assert.ok(month.every(row => row.mainPlan === 0))
  assert.equal(
    month.reduce((sum, row) => sum + (row.odmArrival ?? 0), 0),
    100
  )
  assert.equal(month.find(row => row.base === '收货').odmArrival, 100)
  const transit = month.find(row => row.base === '中转')
  assert.equal(transit.transferIn, 100)
  assert.equal(transit.transferOut, 100)
  assert.equal(transit.closingInventory, null)
  assert.equal(result.odmSchedules.find(row => row.month === sample.context.month).quantity, 100)
  assert.equal(
    result.transfers.filter(row => row.month === sample.context.month && row.from === '收货').reduce((sum, row) => sum + row.quantity, 0),
    100
  )
})

test('ODM缺件吨系数时件数计划仍成立，吨报表保留缺项；硬调拨吨数上限仍需系数', () => {
  const sample = odmInput()
  sample.unitWeights = []
  const local = solveMpsPlan(sample)
  assert.equal(local.rows[0].odmArrival, 90)
  assert.equal(local.rows[0].odmArrivalTons, null)
  assert.deepEqual(local.rows[0].planMissing, [])
  assert.ok(buildCapacityReport(sample, local).demandIssues.length > 0)
  sample.odmSupplies[0].base = '收货'
  sample.transferRoutes = [{ from: '收货', to: '甲', code: 'A' }]
  sample.constraints.rules.local = [{ id: 'limit', description: '调拨上限', strength: '硬', effect: { kind: 'transfer-limit', value: 5 } }]
  assert.ok(solveMpsPlan(sample).rows[0].planMissing.includes('缺唯一有效件吨系数'))
  sample.unitWeights = ['甲', '收货'].map(base => ({ base, code: 'A', tonsPerPiece: 0.1 }))
  const limited = solveMpsPlan(sample)
  assert.ok(limited.odmArrivals[0].quantity <= 50)
  assert.ok(limited.rows[0].unfulfilled >= 40)
})

test('ODM未知需求与库存保持待补，零需求和充足库存可输出零到货', () => {
  const sample = odmInput()
  sample.categoryDemand = sample.categoryDemand.map(row => ({ ...row, quantity: 0 }))
  const zero = solveMpsPlan(sample)
  assert.ok(zero.rows.every(row => row.odmArrival === 0 && row.mainPlan === 0 && row.closingInventory === 30))
  sample.categoryDemand[0].quantity = null
  const unknown = solveMpsPlan(sample)
  assert.equal(unknown.rows[0].odmArrival, null)
  assert.equal(unknown.rows[0].mainPlan, 0)
  assert.ok(unknown.rows[0].planMissing.includes('缺有效需求'))
  sample.openingInventory = []
  assert.equal(solveMpsPlan(sample).rows[0].closingInventory, null)
})

test('ODM独立供给遵守自产硬规则、沿线路径和来源冲突', () => {
  const sample = odmInput()
  sample.constraints.rules.local = [{ id: 'self', description: '必须自产', strength: '硬', effect: { kind: 'self-only' } }]
  let result = solveMpsPlan(sample)
  assert.equal(result.allocations.length, 0)
  assert.ok(result.rows[0].planMissing.some(reason => reason.includes('必须自产')))
  sample.constraints.rules.local = []
  sample.odmConflicts = [{ code: 'A', reason: '产能来源为ODM，调拨标签为自产品' }]
  result = solveMpsPlan(sample)
  assert.equal(result.odmArrivals.length, 0)
  assert.equal(result.rows[0].odmArrival, null)
  assert.ok(result.rows[0].planMissing.some(reason => reason.includes('来源冲突')))
  sample.odmConflicts = []
  sample.odmSupplies[0].base = '收货'
  result = solveMpsPlan(sample)
  assert.ok(result.rows[0].planMissing.includes('无有效ODM收货或调拨路径'))
})

test('混合供给依次使用本地、可调拨常规产能和无月度上限的ODM', () => {
  const sample = odmInput()
  sample.constraints.safetyDays[0].days = 0
  sample.openingInventory[0].quantity = 0
  sample.resources = [
    { id: 'local', base: '甲', name: '本地线', kind: 'tunnel', dailyTons: 6 },
    { id: 'remote', base: '乙', name: '调拨线', kind: 'tunnel', dailyTons: 2 }
  ]
  sample.planCandidates = sample.resources.map(row => ({ base: row.base, code: 'A', resourceId: row.id }))
  sample.unitWeights = ['甲', '乙'].map(base => ({ base, code: 'A', tonsPerPiece: 0.1 }))
  sample.productionDays = ['甲', '乙'].map(base => ({ month: sample.context.month, base, days: 1 }))
  sample.transferRoutes = [{ from: '乙', to: '甲', code: 'A' }]
  const result = solveMpsPlan(sample)
  const row = result.rows[0]
  assert.equal(row.requiredProduction, 100)
  assert.ok(Math.abs(row.mainPlan - 60) < 1e-6)
  assert.ok(Math.abs(row.transferIn - 20) < 1e-6)
  assert.ok(Math.abs(row.odmArrival - 20) < 1e-6)
  assert.equal(row.unfulfilled, 0)
  sample.odmSupplies = []
  sample.odmProductCodes = ['A']
  const withoutOdm = solveMpsPlan(sample).rows[0]
  assert.ok(Math.abs(withoutOdm.unfulfilled - 20) < 1e-6)
  assert.equal(withoutOdm.odmArrival, 0)
})

test('可承接的常规线先均分，产能不足时剩余量转给其他合格线', () => {
  const demand = [{ id: 'sku', quantity: 100, resources: ['a', 'b'] }]
  const split = capacity =>
    fairAllocate(demand, [
      { id: 'a', quantity: capacity },
      { id: 'b', quantity: 100 }
    ]).allocations.map(row => Math.round(row.quantity))
  assert.deepEqual(split(100), [50, 50])
  assert.deepEqual(split(30), [30, 70])
})

test('ODM中转沿线的成本和提前期硬规则缺依据或冲突时不生成到货', () => {
  const sample = odmInput()
  sample.odmSupplies[0].base = '收货'
  sample.transferRoutes = [
    { from: '收货', to: '中转', code: 'A' },
    { from: '中转', to: '甲', code: 'A' }
  ]
  sample.unitWeights = ['甲', '收货', '中转'].map(base => ({ base, code: 'A', tonsPerPiece: 0.1 }))
  for (const kind of ['cost-limit', 'lead-days']) {
    const rule = { id: kind, base: '中转', description: '沿线硬规则', strength: '硬', effect: { kind, value: 10 } }
    sample.constraints.rules.local = [rule]
    let result = solveMpsPlan(sample)
    assert.equal(result.odmArrivals.length, 0)
    assert.ok(result.rows[0].planMissing.some(reason => reason.includes('缺本月')))
    rule.observations = [{ month: sample.context.month, value: kind === 'cost-limit' ? 5 : 20, source: '已确认方案' }]
    result = solveMpsPlan(sample)
    assert.equal(result.rows[0].unfulfilled, 0)
    assert.ok(result.odmArrivals.some(row => row.month === sample.context.month && row.quantity === 90))
    rule.observations[0].value = kind === 'cost-limit' ? 20 : 5
    result = solveMpsPlan(sample)
    assert.equal(result.odmArrivals.length, 0)
    assert.ok(result.rows[0].planMissing.some(reason => reason.includes('不满足本条规则')))
  }
})

test('中等SKU域的件吨读取有界，重复系数保留未知且不同基地不能混用', () => {
  const sample = planInput()
  sample.products = Array.from({ length: 200 }, (_, i) => ({ ...sample.products[0], code: `SKU-${i}` }))
  sample.categoryDemand = sample.categoryDemand.map(row => ({ ...row, quantity: 200 }))
  sample.report = sample.products.map(row => ({ month: sample.context.month, base: row.base, code: row.code, quantity: 1 }))
  sample.history = globalThis.structuredClone(sample.report)
  sample.openingInventory = sample.products.map(row => ({ base: row.base, code: row.code, quantity: 0 }))
  let weightCodeReads = 0
  sample.unitWeights = [...sample.products, sample.products[0], ...sample.products.map(row => ({ ...row, base: '乙' }))].map(row => ({
    base: row.base,
    get code() {
      weightCodeReads++
      return row.code
    },
    tonsPerPiece: row.base === '甲' ? 0.1 : 2
  }))
  confirmNoExistingInventoryMovements(sample)
  const result = computeMpsWorkflow(sample)
  assert.equal(result.rows.length, 600)
  assert.ok(result.rows.filter(row => row.code === 'SKU-0').every(row => row.requiredProductionTons === null && row.missing.requiredProductionTons.length > 0))
  assert.ok(result.rows.filter(row => row.code !== 'SKU-0').every(row => Math.abs(row.requiredProductionTons - 0.1) < 1e-8))
  assert.equal(result.summary.requiredProductionTons, null)
  assert.ok(weightCodeReads <= sample.unitWeights.length * 4, `件吨编码读取${weightCodeReads}次，不应随计划行数反复读取整表`)
})

test('仅使用隧道的三月计划按共同满足率不超产，未满足量与原需求分开', () => {
  const result = solveMpsPlan(planInput())
  const first = result.rows.filter(row => row.month === '2026-12')
  assert.ok(Math.abs(first[0].mainPlan - 40) < 1e-6)
  assert.ok(Math.abs(first[1].mainPlan - 10) < 1e-6)
  assert.equal(first[0].demand, 80)
  assert.ok(Math.abs(first[0].unfulfilled - 40) < 1e-6)
  assert.ok(first.every(row => row.closingInventory === 0))
  assert.ok(result.resourceSchedules.every(row => row.scheduledTons <= row.capacity && row.load <= 1))
  assert.ok(result.rows.every(row => !row.planMissing.some(reason => /成型机/.test(reason))))
})

test('后月承接实际库存，不假定前月达到目标；未知输入不改为零排产', () => {
  const sample = planInput()
  sample.constraints.safetyDays = [{ base: '甲', days: 5 }]
  const result = solveMpsPlan(sample)
  const first = result.rows.find(row => row.month === '2026-12' && row.code === 'A')
  const next = result.rows.find(row => row.month === '2027-01' && row.code === 'A')
  assert.ok(first.targetInventory > 0)
  assert.equal(first.closingInventory, 0)
  assert.equal(next.openingInventory, 0)
  sample.unitWeights.pop()
  const partial = solveMpsPlan(sample)
  assert.equal(partial.rows.find(row => row.code === 'B').mainPlan, null)
  assert.equal(partial.status, 'partial')
  assert.ok(partial.resourceSchedules.every(row => row.scheduledTons <= row.capacity))
})

test('合法调拨只使用发出基地剩余能力，无方向资格不生成调拨', () => {
  const sample = planInput()
  sample.unitWeights.push({ base: '乙', code: 'A', tonsPerPiece: 0.1 }, { base: '乙', code: 'B', tonsPerPiece: 0.1 })
  sample.resources.push({ id: 'S', base: '乙', name: '承接隧道', kind: 'tunnel', dailyTons: 3 })
  approveForming(sample, '乙')
  sample.productionDays.push(...sample.categoryDemand.map(({ month }) => ({ base: '乙', month, days: 1 })))
  sample.planCandidates.push({ base: '乙', code: 'A', resourceId: 'S' }, { base: '乙', code: 'B', resourceId: 'S' })
  assert.equal(solveMpsPlan(sample).transfers.length, 0)
  sample.transferRoutes = [
    { from: '乙', to: '甲', code: 'A' },
    { from: '乙', to: '甲', code: 'B' }
  ]
  const result = solveMpsPlan(sample)
  const shipments = result.transfers.filter(row => row.month === '2026-12')
  assert.ok(Math.abs(shipments.reduce((sum, row) => sum + row.tons, 0) - 3) < 1e-7)
  assert.ok(result.rows.filter(row => row.month === '2026-12' && row.base === '甲').every(row => Math.abs(row.fulfillment - 0.8) < 1e-7))
  assert.ok(result.resourceSchedules.every(row => row.scheduledTons <= row.capacity))
})

test('没有本地需求域的供给基地仍记录已知生产和调出，不伪造需求或库存', () => {
  const sample = planInput()
  sample.resources = [{ id: 'S', base: '乙', name: '供给隧道', kind: 'tunnel', dailyTons: 5 }]
  approveForming(sample, '乙')
  sample.planCandidates = sample.products.map(row => ({ base: '乙', code: row.code, resourceId: 'S' }))
  sample.unitWeights.push(...sample.products.map(row => ({ base: '乙', code: row.code, tonsPerPiece: 0.1 })))
  sample.productionDays.push(...sample.categoryDemand.map(({ month }) => ({ base: '乙', month, days: 1 })))
  sample.transferRoutes = sample.products.map(row => ({ from: '乙', to: '甲', code: row.code, month: sample.context.month }))
  const result = solveMpsPlan(sample)
  const production = result.rows.filter(row => row.month === sample.context.month && row.base === '乙')
  assert.equal(production.length, 2)
  assert.ok(Math.abs(production.reduce((sum, row) => sum + row.mainPlan, 0) - 50) < 1e-6)
  assert.ok(Math.abs(production.reduce((sum, row) => sum + row.transferOut, 0) - 50) < 1e-6)
  assert.ok(production.every(row => row.demand === null && row.closingInventory === null && row.fulfillment === null && row.planMissing.length))
  assert.equal(result.rows.filter(row => row.base === '乙' && row.month !== sample.context.month).length, 0)
  assert.ok(result.resourceSchedules.every(row => row.scheduledTons <= row.capacity))
})

test('完整调拨路径逐段守恒，中转不产生生产量，断链或别月方向不能补齐路径', () => {
  const sample = planInput()
  sample.resources = [{ id: 'S', base: '丙', name: '实际生产隧道', kind: 'tunnel', dailyTons: 5 }]
  approveForming(sample, '丙')
  sample.planCandidates = sample.products.map(row => ({ base: '丙', code: row.code, resourceId: 'S' }))
  for (const base of ['乙', '丙']) sample.unitWeights.push(...sample.products.map(row => ({ base, code: row.code, tonsPerPiece: 0.1 })))
  sample.productionDays.push(...sample.categoryDemand.map(({ month }) => ({ base: '丙', month, days: 1 })))
  sample.transferRoutes = sample.products.flatMap(row => [
    { from: '丙', to: '乙', code: row.code },
    { from: '乙', to: '甲', code: row.code },
    { from: '甲', to: '乙', code: row.code }
  ])
  const result = solveMpsPlan(sample)
  for (const month of result.months) {
    const legs = result.transfers.filter(row => row.month === month)
    assert.ok(Math.abs(legs.filter(row => row.from === '丙' && row.to === '乙').reduce((sum, row) => sum + row.quantity, 0) - 50) < 1e-6)
    assert.ok(Math.abs(legs.filter(row => row.from === '乙' && row.to === '甲').reduce((sum, row) => sum + row.quantity, 0) - 50) < 1e-6)
    assert.ok(legs.every(row => row.from !== '甲'))
    const transit = result.rows.filter(row => row.month === month && row.base === '乙')
    assert.equal(transit.length, 2)
    assert.ok(transit.every(row => row.mainPlan === 0 && row.transferIn === row.transferOut && row.closingInventory === null))
    assert.ok(result.rows.filter(row => row.month === month && row.base === '甲').every(row => Math.abs(row.fulfillment - 0.5) < 1e-7))
  }
  assert.ok(result.resourceSchedules.every(row => row.scheduledTons <= row.capacity))
  sample.transferRoutes = sample.transferRoutes.map(row => ({ ...row, from: row.from === '乙' ? 'B' : row.from, to: row.to === '乙' ? 'B' : row.to }))
  sample.transferRoutes.push(
    ...sample.products.flatMap(row => [
      { from: '丙', to: 'C', code: row.code },
      { from: 'C', to: '甲', code: row.code }
    ])
  )
  sample.unitWeights = sample.unitWeights.filter(row => row.base !== '乙')
  sample.unitWeights.push(...sample.products.map(row => ({ base: 'C', code: row.code, tonsPerPiece: 0.1 })))
  const alternate = solveMpsPlan(sample)
  assert.ok(alternate.transfers.some(row => row.from === '丙' && row.to === 'C' && row.quantity > 0))
  assert.ok(alternate.transfers.every(row => row.from !== 'B' && row.to !== 'B'))
  const closedBranch = globalThis.structuredClone(sample)
  closedBranch.unitWeights.push(...sample.products.map(row => ({ base: 'B', code: row.code, tonsPerPiece: 0.1 })))
  closedBranch.constraints.rules = { local: [{ id: 'zero-transfer', description: '中转B禁止调入', strength: '硬', base: 'B', effect: { kind: 'transfer-limit', value: 0 } }] }
  const diverted = solveMpsPlan(closedBranch)
  assert.ok(diverted.transfers.some(row => row.from === '丙' && row.to === 'C' && row.quantity > 0))
  assert.ok(diverted.transfers.every(row => row.from !== 'B' && row.to !== 'B'))
  for (const kind of ['cost-limit', 'lead-days']) {
    const constrained = globalThis.structuredClone(sample)
    constrained.constraints.rules = { local: [{ id: kind, description: '中转沿线硬约束', strength: '硬', base: 'C', effect: { kind, value: 10 } }] }
    const pending = solveMpsPlan(constrained)
    assert.equal(pending.transfers.length, 0)
    assert.ok(pending.issues.some(reason => /成本|提前/.test(reason)))
  }
  sample.transferRoutes = sample.transferRoutes.map(row => (row.from === '丙' ? { ...row, month: '2026-11' } : row))
  assert.equal(solveMpsPlan(sample).transfers.length, 0)
})

test('无关SKU调拨边增加时逐段调拨结果不变，来源遍历保持有界', () => {
  const sample = planInput()
  sample.resources = [{ id: 'S', base: '丙', name: '实际生产隧道', kind: 'tunnel', dailyTons: 5 }]
  approveForming(sample, '丙')
  sample.planCandidates = sample.products.map(row => ({ base: '丙', code: row.code, resourceId: 'S' }))
  for (const base of ['乙', '丙']) sample.unitWeights.push(...sample.products.map(row => ({ base, code: row.code, tonsPerPiece: 0.1 })))
  sample.productionDays.push(...sample.categoryDemand.map(({ month }) => ({ base: '丙', month, days: 1 })))
  sample.transferRoutes = sample.products.flatMap(row => [
    { from: '丙', to: '乙', code: row.code },
    { from: '乙', to: '甲', code: row.code }
  ])
  const expected = solveMpsPlan(sample)
  assert.equal(expected.transfers.length, 12)
  assert.ok(expected.transfers.every(row => row.quantity > 0))
  let routeReads = 0
  sample.transferRoutes.push(...Array.from({ length: 400 }, (_, i) => ({ from: '丙', to: '甲', code: `OTHER-${i}` })))
  sample.transferRoutes = sample.transferRoutes.map(route => ({
    ...route,
    get from() {
      routeReads++
      return route.from
    }
  }))
  assert.deepEqual(solveMpsPlan(sample), expected)
  assert.ok(routeReads <= sample.transferRoutes.length * 2, `调拨来源读取${routeReads}次，不应随无关SKU边和计划行数相乘`)
})

test('实际求解执行停线、月历上限及已采用库存规则，月份外保持原规则', () => {
  const sample = planInput()
  sample.constraints.rules.local = [
    {
      id: 'days',
      description: '首月半天',
      strength: '硬',
      base: '甲',
      from: '2026-12',
      until: '2026-12',
      effect: { kind: 'production-days', value: 0.5 }
    },
    {
      id: 'stop',
      description: '次月停线',
      strength: '硬',
      base: '甲',
      from: '2027-01',
      until: '2027-01',
      effect: { kind: 'resource-unavailable', resourceId: 'R' }
    },
    {
      id: 'stock',
      description: '库存下限',
      strength: '软',
      accepted: true,
      base: '甲',
      code: 'A',
      from: '2026-12',
      until: '2026-12',
      effect: { kind: 'inventory-days', value: 5 }
    }
  ]
  const result = solveMpsPlan(sample)
  assert.deepEqual(
    result.resourceSchedules.filter(row => row.kind === 'tunnel').map(row => row.capacity),
    [2.5, 0, 5]
  )
  assert.ok(result.resourceSchedules.every(row => row.scheduledTons <= row.capacity))
  assert.ok(result.rows.find(row => row.code === 'A').targetInventory > 0)
  assert.equal(result.rows.find(row => row.code === 'B').targetInventory, 0)
  assert.ok(result.rows.filter(row => row.month === '2027-01').every(row => row.mainPlan === 0))
  sample.planCandidates = sample.planCandidates.map(row => ({ ...row, month: '2026-12' }))
  assert.ok(
    solveMpsPlan(sample)
      .rows.filter(row => row.month === '2027-02')
      .every(row => row.mainPlan === null)
  )
})

test('共享资源按相同满足率分配，逐资源实际占用严格不超上限', () => {
  const result = fairAllocate(
    [
      { id: 'A', quantity: 80, resources: ['R'] },
      { id: 'B', quantity: 20, resources: ['R'] }
    ],
    [{ id: 'R', quantity: 50 }]
  )
  assert.ok(Math.abs(result.demands[0].allocated - 40) < 1e-7)
  assert.ok(Math.abs(result.demands[1].allocated - 10) < 1e-7)
  assert.ok(Math.abs(result.demands[0].rate - result.demands[1].rate) < 1e-9)
  assert.ok(result.allocations.reduce((sum, row) => sum + row.quantity, 0) <= 50)
})

test('替代资源可重分配，不让柔性SKU挤占只有唯一资源的SKU', () => {
  const result = fairAllocate(
    [
      { id: 'A', quantity: 100, resources: ['X', 'Y'] },
      { id: 'B', quantity: 100, resources: ['X'] }
    ],
    [
      { id: 'X', quantity: 100 },
      { id: 'Y', quantity: 100 }
    ]
  )
  assert.ok(result.demands.every(row => Math.abs(row.allocated - 100) < 1e-7))
  assert.ok(result.allocations.filter(row => row.demandId === 'A' && row.resourceId === 'Y').length)
  result.resources.forEach(row => assert.ok(row.allocated <= row.capacity))
})

test('受限SKU冻结满足率，其他资源余量继续分配且不突破任何资源', () => {
  const result = fairAllocate(
    [
      { id: 'A', quantity: 100, resources: ['X'] },
      { id: 'B', quantity: 100, resources: ['Y'] },
      { id: 'C', quantity: 0, resources: [] }
    ],
    [
      { id: 'X', quantity: 20 },
      { id: 'Y', quantity: 100 }
    ]
  )
  assert.ok(Math.abs(result.demands[0].rate - 0.2) < 1e-7)
  assert.ok(Math.abs(result.demands[1].rate - 1) < 1e-7)
  assert.equal(result.demands[2].allocated, 0)
  assert.equal(result.demands[2].rate, 1)
})

test('多资源共同约束公平率，输入次序不改变满足率，零产能不生成产量', () => {
  const demands = [
    { id: 'A', quantity: 80, resources: ['X'] },
    { id: 'B', quantity: 80, resources: ['X', 'Y'] },
    { id: 'C', quantity: 80, resources: ['Y'] }
  ]
  const capacities = [
    { id: 'X', quantity: 100 },
    { id: 'Y', quantity: 100 }
  ]
  const result = fairAllocate(demands, capacities)
  result.demands.forEach(row => assert.ok(Math.abs(row.rate - 200 / 240) < 1e-7))
  const reversed = fairAllocate([...demands].reverse(), [...capacities].reverse())
  result.demands.forEach(row => assert.equal(row.rate, reversed.demands.find(item => item.id === row.id).rate))
  const empty = fairAllocate(
    demands,
    capacities.map(row => ({ ...row, quantity: 0 }))
  )
  assert.ok(empty.demands.every(row => row.allocated === 0))
})

const input = () =>
  confirmNoExistingInventoryMovements({
    context: { id: 'v1', name: '试算', month: '2026-12' },
    products: [
      { base: '甲', code: 'A', name: '甲产品', category: '点心', group: '包点', series: '系列一' },
      { base: '乙', code: 'B', name: '乙产品', category: '点心', group: '包点', series: '系列一' }
    ],
    categoryDemand: [{ month: '2026-12', category: '点心', quantity: 120 }],
    report: [
      { month: '2026-12', base: '甲', code: 'A', quantity: 30 },
      { month: '2026-12', base: '乙', code: 'B', quantity: 70 }
    ],
    history: [
      { month: '2026-12', base: '甲', code: 'A', quantity: 60 },
      { month: '2026-12', base: '乙', code: 'B', quantity: 40 }
    ],
    sourceIssues: { report: [], history: [] },
    openingInventory: [{ base: '甲', code: 'A', quantity: 0 }],
    capacities: [],
    constraints: { safetyDays: [], rules: {} }
  })

test('后月库存缺源诊断不按单品重复遍历整张来源', () => {
  let sourceMonthReads = 0
  const source = Array.from({ length: 400 }, (_, i) => ({
    get month() {
      sourceMonthReads++
      return '2026-11'
    },
    base: '甲',
    code: String(i),
    version: '月初',
    finalTarget: 100,
    dailyDemand: 10,
    sourceRows: 1
  }))
  const resolve = inventoryTargetIndex(source)
  for (let i = 0; i < 400; i++) {
    const result = resolve({ month: '2026-12', base: '甲', code: String(i) })
    assert.equal(result.status, 'missing')
    assert.deepEqual(result.missingCodes, ['missing-record'])
  }
  assert.ok(sourceMonthReads <= source.length * 10, `来源月份被读取${sourceMonthReads}次，缺行诊断应复用已建索引`)
})

test('基地安全天数策略用于三个月，SKU月表只作对照且不能替代缺失策略', () => {
  const sample = input()
  sample.products = [sample.products[0]]
  sample.report = [sample.report[0]]
  sample.history = [sample.history[0]]
  sample.categoryDemand = ['2026-12', '2027-01', '2027-02', '2027-03'].map((month, index) => ({ month, category: '点心', quantity: [100, 200, 300, 400][index] }))
  sample.inventoryTargets = [{ month: '2026-12', base: '甲', code: 'A', version: '月初', finalTarget: 120, dailyDemand: 10, sourceRows: 1 }]
  let result = computeMpsWorkflow(sample)
  assert.equal(result.rows[0].inventoryTarget.days, 12)
  assert.ok(result.rows.every(row => row.safetyDays === null && row.targetInventory === null))
  sample.constraints.safetyDays = [{ base: '甲', days: 10 }]
  result = computeMpsWorkflow(sample)
  assert.deepEqual(
    result.rows.map(row => row.nextMonthDays),
    [31, 28, 31]
  )
  assert.deepEqual(
    result.rows.map(row => row.baseSafetyDays),
    [10, 10, 10]
  )
  assert.ok(result.rows.every(row => row.safetyDaysSource === 'base-policy'))
  result.rows.forEach((row, index) => assert.ok(Math.abs(row.targetInventory - [2000 / 31, 3000 / 28, 4000 / 31][index]) < 1e-10))
  assert.equal(result.rows[1].inventoryTarget.status, 'missing')
  sample.constraints.safetyDays.push({ base: '甲', days: 20 })
  assert.ok(computeMpsWorkflow(sample).rows.every(row => row.safetyDays === null))
})

test('评估月的一套系数拆分三个月，后月提报不改变本版系数', () => {
  const sample = input()
  sample.categoryDemand.push({ month: '2027-01', category: '点心', quantity: 200 }, { month: '2027-02', category: '点心', quantity: 300 })
  sample.report.push({ month: '2027-01', base: '甲', code: 'A', quantity: 999 })
  const result = computeMpsWorkflow(sample)
  result.rows.filter(row => row.code === 'A').forEach((row, index) => assert.ok(Math.abs(row.demand - [54, 90, 135][index]) < 1e-10))
  assert.ok(result.rows.every(row => row.reportQuantity !== null && row.historyQuantity !== null))
})

test('提报缺Top1系数时物料组和SKU各承接剩余占比，基地份额保持源值', () => {
  const sample = input()
  sample.products.push({ ...sample.products[0], code: 'C', group: '另一组' })
  sample.history = sample.products.map((row, i) => ({ month: sample.context.month, base: row.base, code: row.code, quantity: [60, 20, 20][i] }))
  sample.report = sample.products.map((row, i) => ({ month: sample.context.month, base: row.base, code: row.code, quantity: [null, 20, 30][i] }))
  sample.reportRatios = [
    { kind: 'group', category: '点心', group: '另一组', share: 0.3 },
    { kind: 'sku', category: '点心', group: '包点', code: 'B', share: 0.25 },
    { kind: 'sku', category: '点心', group: '另一组', code: 'C', share: 1 },
    ...sample.products.map(row => ({ kind: 'base', category: row.category, group: row.group, code: row.code, base: row.base, share: 1 }))
  ]
  const result = computeMpsWorkflow(sample)
  const a = result.rows[0]
  assert.equal(a.reportLayers.groupShare, 0.7)
  assert.equal(a.reportLayers.skuShare, 0.75)
  assert.equal(a.reportLayers.baseShare, 1)
  assert.ok(Math.abs(a.reportShare - 0.525) < 1e-12)
  assert.ok(Math.abs(a.share - 0.5625) < 1e-12)
  assert.equal(a.reportQuantity, null)
  assert.ok(result.rows.slice(0, 3).every(row => row.demand !== null))
  assert.ok(Math.abs(result.rows.slice(0, 3).reduce((sum, row) => sum + row.demand, 0) - 120) < 1e-10)
  assert.deepEqual(a.coefficientFallback, ['提报物料组Top1承接剩余占比', '提报SKU Top1承接剩余占比'])
  const zero = globalThis.structuredClone(sample)
  zero.products.push({ ...zero.products[0], code: 'D' })
  zero.report.push({ month: sample.context.month, base: '甲', code: 'D', quantity: 0 })
  zero.history.push({ month: sample.context.month, base: '甲', code: 'D', quantity: 0 })
  zero.reportRatios.push(
    { kind: 'sku', category: '点心', group: '包点', code: 'D', share: 0 },
    { kind: 'base', category: '点心', group: '包点', code: 'D', base: '甲', share: null }
  )
  const zeroRow = computeMpsWorkflow(zero).rows.find(row => row.code === 'D')
  assert.equal(zeroRow.reportShare, 0)
  assert.equal(zeroRow.demand, 0)
  assert.equal(zeroRow.reportLayers.baseShare, null)
  sample.reportRatios.push({ kind: 'sku', category: '点心', group: '包点', code: 'A', share: null })
  assert.equal(computeMpsWorkflow(sample).rows[0].reportLayers.skuShare, 0.75)
  const withoutBase = globalThis.structuredClone(sample)
  withoutBase.reportRatios = withoutBase.reportRatios.filter(row => !(row.kind === 'base' && row.code === 'A'))
  assert.equal(computeMpsWorkflow(withoutBase).rows[0].demand, 67.5)
  const duplicate = globalThis.structuredClone(sample)
  duplicate.reportRatios.push({ kind: 'sku', category: '点心', group: '包点', code: 'A', share: 0.9 })
  assert.ok(computeMpsWorkflow(duplicate).rows[0].demand > 0)
  sample.reportRatios.find(row => row.kind === 'group').share = 1.1
  assert.ok(computeMpsWorkflow(sample).rows[0].demand > 0)
})

test('销售缺行保留为空，历史缺行补0且不阻断另一来源', () => {
  const sample = input()
  sample.products.push({ base: '丙', code: 'C', name: '丙产品', category: '点心', group: '包点', series: '同名系列不作键' })
  sample.history = [
    { month: '2026-12', base: '甲', code: 'A', quantity: 60 },
    { month: '2026-12', base: '丙', code: 'C', quantity: 40 }
  ]
  const result = computeMpsWorkflow(sample)
  const a = result.rows.find(row => row.month === '2026-12' && row.code === 'A')
  const b = result.rows.find(row => row.month === '2026-12' && row.code === 'B')
  const c = result.rows.find(row => row.month === '2026-12' && row.code === 'C')
  assert.equal(a.reportShare, 0.3)
  assert.equal(a.historyShare, 0.6)
  assert.equal(b.historyShare, null)
  assert.equal(b.historyAudit.zeroFilled, true)
  assert.equal(c.reportShare, null)
  assert.equal(b.reportShare, 0.7)
  assert.equal(c.historyShare, 0.4)
})

test('当前物料组重算占比优先，旧源系数不能放大部分已知需求', () => {
  const sample = input()
  sample.products.push({ ...sample.products[0], code: 'C' })
  sample.history.push({ month: sample.context.month, base: '甲', code: 'C', quantity: 20 })
  sample.reportRatios = [
    { kind: 'group', category: '点心', group: '包点', share: 1 },
    { kind: 'sku', category: '点心', group: '包点', code: 'A', share: 0.8 },
    { kind: 'sku', category: '点心', group: '包点', code: 'B', share: 0.8 },
    ...sample.products.map(row => ({ kind: 'base', category: row.category, group: row.group, code: row.code, base: row.base, share: 1 }))
  ]
  const rows = computeMpsWorkflow(sample).rows.filter(row => row.month === sample.context.month)
  assert.ok(Math.abs(rows[0].reportShare - 0.3) < 1e-12)
  assert.ok(Math.abs(rows[1].reportShare - 0.7) < 1e-12)
  assert.equal(rows[2].reportShare, null)
  assert.ok(rows.reduce((sum, row) => sum + (row.demand ?? 0), 0) <= 120)
})

test('评估月基地SKU范围限定三个月分母与Top1，不把后月事实或产能扩为本版需求域', () => {
  const sample = input()
  sample.productMonths = [
    { month: '2026-12', base: '甲', code: 'A' },
    { month: '2027-01', base: '乙', code: 'B' }
  ]
  sample.report = [sample.report[0], { month: '2027-01', base: '乙', code: 'B', quantity: 80 }]
  sample.history = [sample.history[0], { month: '2027-01', base: '乙', code: 'B', quantity: 40 }]
  sample.categoryDemand.push({ month: '2027-01', category: '点心', quantity: 200 })
  sample.capacities = [{ base: '丙', code: 'A', line: '一线', dailyPieces: 100, dailyTons: 10, missing: [] }]
  const result = computeMpsWorkflow(sample)
  assert.deepEqual(
    result.rows.map(row => [row.month, row.base, row.code]),
    [
      ['2026-12', '甲', 'A'],
      ['2027-01', '甲', 'A'],
      ['2027-02', '甲', 'A']
    ]
  )
  assert.equal(result.rows[0].reportLayers.categoryQuantity, 30)
  assert.equal(result.rows[0].historyLayers.categoryQuantity, 60)
  assert.equal(result.rows[0].share, 1)
  assert.equal(result.rows[0].fallback, true)
  assert.equal(result.rows[0].demand, 120)
  assert.equal(result.rows[0].nextMonthDemand, 200)
})

test('池外事实按当前产品范围单列，源分类未知也不混入范围内分母', () => {
  const sample = input()
  sample.products[1].category = '汤圆'
  sample.products[1].group = '汤圆组'
  sample.productMonths = [{ month: '2026-12', base: '甲', code: 'A' }]
  sample.report.push({ month: '2026-12', base: '丙', code: 'C', category: '汤圆', quantity: 500 })
  const classified = computeMpsWorkflow(sample)
  assert.equal(classified.rows[0].reportShare, 1)
  assert.equal(classified.rows[0].historyShare, 1)
  assert.equal(classified.rows[0].demand, 120)
  assert.match(classified.missing.join(''), /2026-12.*汤圆.*未参与占比/)
  sample.report.push({ month: '2026-12', base: '丁', code: 'X', quantity: 1 })
  const unknown = computeMpsWorkflow(sample)
  assert.equal(unknown.rows[0].reportShare, 1)
  assert.equal(unknown.rows[0].historyShare, 1)
  assert.equal(unknown.rows[0].demand, 120)
  assert.ok(unknown.excludedSources.some(row => row.code === 'X'))
})

test('月度正式归属范围内销售缺行仍待补、历史NULL补0，未证明全国仅报告范围内结果', () => {
  const sample = input()
  sample.productMonths = sample.products.map(({ base, code }) => ({ month: '2026-12', base, code }))
  sample.report.pop()
  sample.history[1].quantity = null
  const result = computeMpsWorkflow(sample)
  assert.equal(result.rows.length, 6)
  assert.equal(result.rows[1].reportQuantity, null)
  assert.equal(result.rows[1].historyQuantity, 0)
  assert.equal(result.rows[1].historyAudit.zeroFilled, true)
  assert.equal(result.rows[0].share, 0)
  assert.equal(result.rows[1].share, 0)
  assert.equal(result.categoryRows[0].unallocatedQuantity, result.categoryRows[0].quantity)
  assert.equal(result.scopeCoverage, 'in-scope')
  assert.match(result.missing.join(''), /全国覆盖.*实际证明.*范围内/)
  sample.scopeCoverage = 'national'
  assert.equal(computeMpsWorkflow(sample).scopeCoverage, 'national')
})

test('M+4只供大类库存参考，该月事实不扩充或污染前三月SKU范围', () => {
  const sample = input()
  sample.productMonths = sample.products.map(({ base, code }) => ({ month: '2026-12', base, code }))
  sample.report.push({ month: '2027-03', base: '丙', code: 'C', quantity: 500 })
  const result = computeMpsWorkflow(sample)
  assert.equal(result.rows.length, 6)
  assert.equal(
    result.missing.some(reason => reason.includes('2027-03') && reason.includes('池外')),
    false
  )
})

test('两套占比平均拆分使用同月大类需求并保留四月大类', () => {
  const result = computeMpsWorkflow(input())
  assert.deepEqual(result.months, ['2026-12', '2027-01', '2027-02', '2027-03'])
  assert.equal(result.shipmentMonth, '2026-11')
  const rows = result.rows.filter(row => row.month === '2026-12')
  assert.ok(Math.abs(rows[0].demand - 54) < 1e-12)
  assert.ok(Math.abs(rows[1].demand - 66) < 1e-12)
  assert.equal(
    rows.reduce((sum, row) => sum + row.demand, 0),
    120
  )
  assert.ok(Math.abs(rows[0].share - 0.45) < 1e-12)
  assert.ok(Math.abs(rows[1].share - 0.55) < 1e-12)
  assert.equal(
    result.rows.some(row => row.month === '2027-03'),
    false
  )
  assert.equal(result.categoryRows.find(row => row.month === '2027-03').quantity, null)
  assert.equal(rows[0].openingInventory, 0)
})

test('缺产品时显式需求保留在池外诊断，缺大数不抹去有效拆分系数', () => {
  const withoutProducts = input()
  withoutProducts.products = []
  const outside = computeMpsWorkflow(withoutProducts)
  assert.deepEqual(outside.categoryRows, [])
  assert.equal(outside.excludedCategoryDemand.find(row => row.category === '点心').quantity, 120)
  const withoutDemand = input()
  withoutDemand.categoryDemand = []
  const row = computeMpsWorkflow(withoutDemand).rows[0]
  assert.equal(row.demand, null)
  assert.ok(Math.abs(row.share - 0.45) < 1e-12)
  assert.match(row.missing.demand.join(''), /缺大类需求/)
})

test('真实0保留、历史缺行按用途补0，零分母待补且独立源产能保留', () => {
  const zero = input()
  zero.categoryDemand[0].quantity = 0
  zero.report[0].quantity = 0
  zero.history[0].quantity = 0
  const rows = computeMpsWorkflow(zero).rows
  assert.equal(rows[0].reportQuantity, 0)
  assert.equal(rows[0].historyQuantity, 0)
  assert.equal(rows[0].share, 0)
  assert.equal(rows[0].demand, 0)
  assert.equal(rows[1].demand, 0)
  const absent = input()
  absent.history.pop()
  absent.capacities = [{ base: '甲', code: 'A', line: '一线', dailyPieces: 0, dailyTons: 10, missing: [] }]
  const limited = computeMpsWorkflow(absent).rows[1]
  assert.equal(limited.historyShare, null)
  assert.equal(limited.historyQuantity, 0)
  assert.equal(limited.demand, 84)
  assert.equal(limited.reportShare, 0.7)
  assert.equal(computeMpsWorkflow(absent).rows[0].capacities[0].dailyPieces, 0)
  assert.equal(limited.monthlyCapacity, null)
  const denominator = input()
  denominator.history.forEach(row => {
    row.quantity = 0
  })
  assert.match(computeMpsWorkflow(denominator).rows[0].missing.historyShare.join(''), /合计为0/)
})

test('当前产品范围外的源记录单列，相同产品键仅计算一次', () => {
  const unmatched = input()
  unmatched.report.push({ month: '2026-12', base: '丙', code: 'C', quantity: 100 })
  assert.equal(computeMpsWorkflow(unmatched).rows[0].reportShare, 0.3)
  const duplicate = input()
  duplicate.products.push({ ...duplicate.products[0] })
  const deduplicated = computeMpsWorkflow(duplicate)
  assert.equal(deduplicated.rows.filter(row => row.month === '2026-12').length, 2)
  assert.equal(deduplicated.rows[0].demand, 54)
})

test('负期初库存归0留存原值，局部草稿不误报可执行主计划', () => {
  const sample = input()
  sample.openingInventory[0].quantity = -5
  sample.constraints.safetyDays = [{ base: '甲', days: 0 }]
  sample.constraints.rules = { local: [{ description: '只作核对', strength: '硬' }] }
  const result = computeMpsWorkflow(sample)
  assert.equal(result.rows[0].openingInventory, 0)
  assert.equal(result.rows[0].rawOpeningInventory, -5)
  assert.equal(result.rows[0].safetyDays, 0)
  for (const field of ['mainPlan', 'gap', 'load', 'transfer']) assert.equal(result.rows[0][field], null)
  assert.deepEqual(result.constraints.rules, sample.constraints.rules)
})

test('空产品不生成固定大类范围，也不把空范围当作零需求', () => {
  const sample = input()
  sample.products = []
  sample.categoryDemand = []
  const result = computeMpsWorkflow(sample)
  assert.deepEqual(result.categoryRows, [])
  assert.equal(result.summary.requiredProductionTons, null)
  assert.match(result.summary.missing.join('、'), /缺本版产品范围/)
})

test('浮点尾差对平不把真实零权重变成非零需求', () => {
  const sample = input()
  sample.categoryDemand[0].quantity = 100
  sample.products = ['A', 'B', 'C', 'D'].map(code => ({ base: '甲', code, name: code, category: '点心', group: '包点', series: '系列' }))
  sample.report = sample.products.map((row, index) => ({ month: '2026-12', base: row.base, code: row.code, quantity: index === 3 ? 0 : 1 }))
  sample.history = sample.report.map(row => ({ ...row, month: '2026-12' }))
  const rows = computeMpsWorkflow(sample).rows.filter(row => row.month === '2026-12')
  assert.equal(rows[3].demand, 0)
  assert.equal(
    rows.reduce((sum, row) => sum + row.demand, 0),
    100
  )
})

test('两路分层占比展示物料组、大类、全国SKU与基地，零中间分母保持未知', () => {
  const sample = input()
  sample.products = [
    { ...sample.products[0], code: 'A', group: '一组' },
    { ...sample.products[0], base: '乙', code: 'A', group: '一组' },
    { ...sample.products[0], code: 'B', group: '一组' },
    { ...sample.products[0], code: 'C', group: '二组' }
  ]
  sample.report = sample.products.map((row, i) => ({ month: '2026-12', base: row.base, code: row.code, quantity: [20, 30, 30, 20][i] }))
  sample.history = sample.report.map(row => ({ ...row, month: '2026-12' }))
  const result = computeMpsWorkflow(sample)
  assert.deepEqual(result.rows[0].reportLayers, {
    groupQuantity: 80,
    categoryQuantity: 100,
    skuQuantity: 50,
    baseQuantity: 20,
    groupShare: 0.8,
    skuShare: 0.625,
    baseShare: 0.4,
    product: 0.2
  })
  assert.equal(result.rows[0].share, 0.2)
  sample.report[3].quantity = 0
  sample.history[3].quantity = 0
  const zero = computeMpsWorkflow(sample).rows[3]
  assert.equal(zero.reportLayers.groupShare, 0)
  assert.equal(zero.reportLayers.skuShare, null)
  assert.equal(zero.reportLayers.baseShare, null)
  assert.equal(zero.share, 0)
})

test('全国物料组Top1托底承接有效占比，基地按两路占比并拒绝负托底', () => {
  const sample = input()
  sample.products = [
    { ...sample.products[0], code: 'A' },
    { ...sample.products[0], base: '乙', code: 'A' },
    { ...sample.products[0], code: 'B' }
  ]
  sample.report = sample.products.map((row, i) => ({ month: '2026-12', base: row.base, code: row.code, quantity: [20, 20, 60][i] }))
  sample.history = sample.report.map((row, i) => ({ ...row, month: '2026-12', quantity: [40, 40, 20][i] }))
  const first = computeMpsWorkflow(sample)
  assert.deepEqual(
    first.rows.slice(0, 3).map(row => row.fallback),
    [true, true, false]
  )
  sample.adjustments = { shares: [{ rowId: first.rows[2].id, share: 0.2 }], categoryDemand: [{ month: '2026-12', category: '点心', quantity: 200 }] }
  const adjusted = computeMpsWorkflow(sample)
  assert.deepEqual(
    adjusted.rows.slice(0, 3).map(row => row.share),
    [0.4, 0.4, 0.2]
  )
  assert.deepEqual(
    adjusted.rows.slice(0, 3).map(row => row.demand),
    [48, 48, 24]
  )
  assert.equal(adjusted.rows[2].systemShare, 0.4)
  assert.equal(adjusted.categoryRows.find(row => row.category === '点心').systemQuantity, 120)
  sample.adjustments.shares[0].share = 1.1
  const rejected = computeMpsWorkflow(sample)
  assert.match(rejected.adjustmentIssues.join(''), /托底|占比/)
  assert.equal(rejected.rows[2].share, 0.4)
})

test('全国Top1同量按编码稳定选择，历史缺失时整组采用提报占比', () => {
  const sample = input()
  sample.history.forEach(row => {
    row.quantity = 50
  })
  assert.equal(computeMpsWorkflow(sample).rows[0].fallback, true)
  sample.history.pop()
  const result = computeMpsWorkflow(sample)
  assert.equal(result.rows[0].fallback, false)
  assert.equal(result.rows[1].share, 0.7)
  assert.match(result.rows[1].coefficientFallback.join(''), /仅用提报占比/)
})

test('安全库存使用下月自然月，负期初归0滚动所需生产，M+4只作库存参考', () => {
  const sample = input()
  sample.products = [sample.products[0]]
  sample.report = ['2026-12', '2027-01', '2027-02'].map(month => ({ month, base: '甲', code: 'A', quantity: 1 }))
  sample.history = sample.report.map((row, i) => ({ ...row, month: ['2026-12', '2027-01', '2027-02'][i] }))
  sample.categoryDemand = ['2026-12', '2027-01', '2027-02', '2027-03'].map((month, i) => ({ month, category: '点心', quantity: [100, 310, 280, 620][i] }))
  sample.openingInventory = [{ base: '甲', code: 'A', quantity: -5 }]
  sample.constraints.safetyDays = [{ base: '甲', days: 2 }]
  const result = computeMpsWorkflow(sample)
  assert.deepEqual(
    result.rows.map(row => row.targetInventory),
    [20, 20, 40]
  )
  assert.deepEqual(
    result.rows.map(row => row.openingInventory),
    [0, 20, 20]
  )
  assert.deepEqual(
    result.rows.map(row => row.requiredProduction),
    [120, 310, 300]
  )
  assert.deepEqual(
    result.rows.map(row => row.projectedClosing),
    [20, 20, 40]
  )
  assert.equal(result.rows[2].nextMonthDemand, 620)
  assert.equal(result.rows.length, 3)
  assert.equal(result.rows[0].evaluation, 'unconstrained')
  assert.equal(result.rows[0].mainPlan, null)
})

test('零安全天数不要求未知下月需求，缺失天数仍为未知', () => {
  const sample = input()
  sample.constraints.safetyDays = [{ base: '甲', days: 0 }]
  const row = computeMpsWorkflow(sample).rows[0]
  assert.equal(row.targetInventory, 0)
  assert.ok(Math.abs(row.requiredProduction - 54) < 1e-12)
  assert.equal(row.projectedClosing, 0)
  sample.constraints.safetyDays = []
  assert.equal(computeMpsWorkflow(sample).rows[0].targetInventory, null)
})

test('评估月SKU范围贯穿三个月，不再要求后月源表重复提供SKU域', () => {
  const sample = input()
  sample.products = [sample.products[0]]
  sample.productMonths = [{ month: '2026-12', base: '甲', code: 'A' }]
  sample.categoryDemand = ['2026-12', '2027-01', '2027-02'].map(month => ({ month, category: '点心', quantity: 100 }))
  sample.report = [{ month: '2026-12', base: '甲', code: 'A', quantity: 100 }]
  sample.history = [{ month: '2026-12', base: '甲', code: 'A', quantity: 100 }]
  sample.constraints.safetyDays = [{ base: '甲', days: 0 }]
  sample.unitWeights = [{ base: '甲', code: 'A', tonsPerPiece: 1 }]
  const result = computeMpsWorkflow(sample)
  assert.equal(result.summary.requiredProductionTons, 300)
  assert.equal(result.summary.knownRequiredProductionTons, 300)
  assert.equal(result.summary.totalRows, 3)
  assert.deepEqual(
    result.rows.map(row => [row.month, row.requiredProduction]),
    [
      ['2026-12', 100],
      ['2027-01', 100],
      ['2027-02', 100]
    ]
  )
})

test('产品大类缺月度域且需求为NULL时阻断完整性，真实0不阻断', () => {
  const sample = input()
  sample.products = [sample.products[0], { ...sample.products[0], code: 'C', category: '汤圆' }]
  sample.productMonths = [{ month: '2026-12', base: '甲', code: 'A' }]
  sample.categoryDemand = [
    { month: '2026-12', category: '点心', quantity: 100 },
    { month: '2027-01', category: '点心', quantity: 0 },
    { month: '2027-02', category: '点心', quantity: 0 },
    { month: '2026-12', category: '汤圆', quantity: null },
    { month: '2027-01', category: '汤圆', quantity: 0 },
    { month: '2027-02', category: '汤圆', quantity: 0 }
  ]
  sample.report = [{ month: '2026-12', base: '甲', code: 'A', quantity: 100 }]
  sample.history = [{ month: '2026-12', base: '甲', code: 'A', quantity: 100 }]
  sample.constraints.safetyDays = [{ base: '甲', days: 0 }]
  sample.unitWeights = [{ base: '甲', code: 'A', tonsPerPiece: 1 }]
  const unknown = computeMpsWorkflow(sample)
  assert.equal(unknown.summary.requiredProductionTons, null)
  assert.equal(unknown.summary.knownRequiredProductionTons, 100)
  assert.match(unknown.summary.missing.join('、'), /2026-12 汤圆.*缺大类需求/)
  sample.categoryDemand[3].quantity = 0
  const zero = computeMpsWorkflow(sample)
  assert.equal(zero.summary.requiredProductionTons, 100)
  assert.equal(zero.summary.totalRows, 3)
  assert.equal(
    zero.summary.missing.some(reason => /汤圆|饺子|2027-01|2027-02/.test(reason)),
    false
  )
  sample.categoryDemand[3].quantity = 20
  assert.match(computeMpsWorkflow(sample).summary.missing.join('、'), /2026-12 汤圆.*缺.*SKU.*未拆分/)
})

test('显式零需求范围可汇总为0，空输入和范围内缺月需求仍未知，M+4不计入完整性', () => {
  const sample = input()
  sample.products = [{ ...sample.products[0], category: '汤圆' }]
  sample.productMonths = []
  sample.report = []
  sample.history = []
  sample.categoryDemand = ['2026-12', '2027-01', '2027-02'].map(month => ({ month, category: '汤圆', quantity: 0 }))
  sample.categoryDemand.push({ month: '2027-03', category: '汤圆', quantity: 100 })
  const zero = computeMpsWorkflow(sample)
  assert.equal(zero.summary.requiredProductionTons, 0)
  assert.equal(zero.summary.knownRequiredProductionTons, 0)
  assert.equal(zero.summary.totalRows, 0)
  assert.deepEqual(zero.summary.missing, [])
  sample.categoryDemand = []
  assert.equal(computeMpsWorkflow(sample).summary.requiredProductionTons, null)
  sample.categoryDemand = [{ month: '2026-12', category: '汤圆', quantity: 0 }]
  assert.equal(computeMpsWorkflow(sample).summary.requiredProductionTons, null)
  sample.products = [input().products[0]]
  sample.categoryDemand = [{ month: '2026-12', category: '点心', quantity: 0 }]
  const absent = computeMpsWorkflow(sample)
  assert.equal(absent.summary.requiredProductionTons, null)
  assert.match(absent.summary.missing.join('、'), /2027-01 点心.*缺大类需求/)
  assert.match(absent.summary.missing.join('、'), /2027-02 点心.*缺大类需求/)
})

test('拒绝负数或重复大类调整不污染系统汇总范围，有效产品大类调整仍需月度域', () => {
  const sample = input()
  sample.products = [{ ...sample.products[0], category: '汤圆' }]
  sample.productMonths = []
  sample.report = []
  sample.history = []
  sample.categoryDemand = ['2026-12', '2027-01', '2027-02'].map(month => ({ month, category: '汤圆', quantity: 0 }))
  assert.equal(computeMpsWorkflow(sample).summary.requiredProductionTons, 0)
  for (const quantities of [[-1], [10, 20]]) {
    sample.adjustments = { categoryDemand: quantities.map(quantity => ({ month: '2026-12', category: '汤圆', quantity })) }
    const result = computeMpsWorkflow(sample)
    assert.match(result.adjustmentIssues.join('、'), /2026-12 汤圆.*历史上层修正冲突/)
    assert.equal(result.summary.requiredProductionTons, 0)
    assert.equal(result.summary.knownRequiredProductionTons, 0)
    assert.equal(result.summary.totalRows, 0)
    assert.deepEqual(result.summary.missing, [])
  }
  sample.adjustments = { categoryDemand: [{ month: '2026-12', category: '汤圆', quantity: 10 }] }
  const rejected = computeMpsWorkflow(sample)
  assert.match(rejected.adjustmentIssues.join(''), /历史上层修正冲突/)
  assert.equal(rejected.summary.requiredProductionTons, 0)
  assert.equal(rejected.categoryRows[0].quantity, 0)
})

const resourceInput = () => {
  const sample = input()
  sample.products = ['A', 'B'].map(code => ({ ...sample.products[0], code }))
  sample.report = sample.products.map(row => ({ month: '2026-12', base: '甲', code: row.code, quantity: 50 }))
  sample.history = sample.report.map(row => ({ ...row, month: '2026-12' }))
  sample.categoryDemand[0].quantity = 100
  sample.openingInventory = sample.products.map(row => ({ base: '甲', code: row.code, quantity: 0 }))
  sample.constraints.safetyDays = [{ base: '甲', days: 0 }]
  sample.unitWeights = sample.products.map(row => ({ base: '甲', code: row.code, tonsPerPiece: 0.1 }))
  sample.productionDays = [{ base: '甲', month: '2026-12', days: 10 }]
  sample.resources = [
    { id: 't1', base: '甲', kind: 'tunnel', name: '共享隧道', dailyTons: 1 },
    { id: 'f1', base: '甲', kind: 'forming', name: '共享成型机', dailyTons: 2 }
  ]
  sample.resourceAssignments = sample.products.flatMap(row =>
    sample.resources.map(resource => ({ month: '2026-12', base: '甲', code: row.code, resourceId: resource.id, share: 1 }))
  )
  return confirmNoExistingInventoryMovements(sample)
}

test('共享资源按唯一ID汇总吨数评估，资源缺口及边界阈值来自同一结果', () => {
  const sample = resourceInput()
  const result = computeMpsWorkflow(sample)
  const tunnel = result.resourceLoads.find(row => row.month === '2026-12' && row.resourceId === 't1')
  assert.equal(tunnel.requiredTons, 10)
  assert.equal(tunnel.requiredDays, 10)
  assert.equal(tunnel.load, 1)
  assert.equal(tunnel.status, 'warning')
  assert.equal(tunnel.gapTons, 0)
  sample.productionDays[0].days = 8
  const overload = computeMpsWorkflow(sample).resourceLoads.find(row => row.month === '2026-12' && row.resourceId === 't1')
  assert.equal(overload.load, 1.25)
  assert.equal(overload.status, 'overload')
  assert.equal(overload.overloadDays, 2)
  assert.equal(overload.gapTons, 2)
  assert.equal(result.rows[0].requiredProductionTons, 5)
  assert.equal(result.rows[0].mainPlan, null)
})

test('缺重量、重复资源、未分配多产线不虚报正常或将日产吨件比作重量', () => {
  const sample = resourceInput()
  sample.unitWeights = []
  sample.capacities = sample.products.map(row => ({ ...row, line: '旧线', dailyPieces: 10, dailyTons: 1, missing: [] }))
  let result = computeMpsWorkflow(sample)
  assert.equal(result.rows[0].requiredProductionTons, null)
  assert.equal(result.resourceLoads[0].status, 'unknown')
  assert.equal(result.summary.requiredProductionTons, null)
  assert.equal(result.summary.knownRequiredProductionTons, 0)
  const candidates = resourceInput()
  candidates.resources.push({ ...candidates.resources[0], id: 't2' })
  candidates.resourceAssignments = candidates.resourceAssignments.filter(row => row.resourceId !== 't1')
  result = computeMpsWorkflow(candidates)
  assert.equal(result.resourceLoads.find(row => row.resourceId === 't2').load, null)
  assert.match(result.summary.missing.join(''), /分配/)
  const duplicate = resourceInput()
  duplicate.resources.push({ ...duplicate.resources[0] })
  assert.equal(computeMpsWorkflow(duplicate).resourceLoads[0].load, null)
})

test('完整输入无调整时保持直接两路占比，托底单基地也允许平衡调整', () => {
  const sample = input()
  sample.products = [
    { ...sample.products[0], code: 'A' },
    { ...sample.products[0], base: '乙', code: 'A' },
    { ...sample.products[0], code: 'B' }
  ]
  sample.report = sample.products.map((row, i) => ({ month: '2026-12', base: row.base, code: row.code, quantity: [30, 10, 60][i] }))
  sample.history = sample.report.map((row, i) => ({ ...row, month: '2026-12', quantity: [20, 60, 20][i] }))
  const result = computeMpsWorkflow(sample)
  assert.equal(result.rows[0].share, 0.25)
  assert.equal(result.rows[1].share, 0.35)
  sample.adjustments = { shares: [{ rowId: result.rows[2].id, share: 0.2 }] }
  const residual = computeMpsWorkflow(sample)
  assert.ok(Math.abs(residual.rows[0].share - 0.3333333333333333) < 1e-12)
  assert.ok(Math.abs(residual.rows[1].share - 0.4666666666666667) < 1e-12)
  const single = input()
  const before = computeMpsWorkflow(single)
  single.adjustments = {
    shares: [
      { rowId: before.rows[0].id, share: 0.6 },
      { rowId: before.rows[1].id, share: 0.4 }
    ]
  }
  const after = computeMpsWorkflow(single)
  assert.deepEqual(
    after.rows.slice(0, 2).map(row => row.share),
    [0.6, 0.4]
  )
  assert.deepEqual(after.adjustmentIssues, [])
})

test('产能与生产天数显式0保留可计算缺口，生产天数不得超出自然月', () => {
  const sample = resourceInput()
  sample.resources[0].dailyTons = 0
  let result = computeMpsWorkflow(sample)
  let tunnel = result.resourceLoads.find(row => row.resourceId === 't1' && row.month === '2026-12')
  assert.equal(tunnel.load, null)
  assert.equal(tunnel.gapTons, 10)
  sample.resources[0].dailyTons = 1
  sample.productionDays[0].days = 0
  result = computeMpsWorkflow(sample)
  tunnel = result.resourceLoads.find(row => row.resourceId === 't1' && row.month === '2026-12')
  assert.equal(tunnel.productionDays, 0)
  assert.equal(tunnel.gapTons, 10)
  sample.productionDays[0].days = 32
  assert.equal(computeMpsWorkflow(sample).rows[0].productionDays, null)
})

test('闰年二月自然天数和90%/105%产能阈值边界使用明确口径', () => {
  const leap = input()
  leap.context.month = '2028-01'
  leap.products = [leap.products[0]]
  leap.categoryDemand = [
    { month: '2028-01', category: '点心', quantity: 10 },
    { month: '2028-02', category: '点心', quantity: 290 }
  ]
  leap.report = ['2028-01', '2028-02'].map(month => ({ month, base: '甲', code: 'A', quantity: 1 }))
  leap.history = ['2028-01', '2028-02'].map(month => ({ month, base: '甲', code: 'A', quantity: 1 }))
  leap.constraints.safetyDays = [{ base: '甲', days: 1 }]
  assert.equal(computeMpsWorkflow(leap).rows[0].targetInventory, 10)
  for (const [quantity, status] of [
    [89, 'normal'],
    [90, 'warning'],
    [105, 'warning'],
    [106, 'overload']
  ]) {
    const sample = resourceInput()
    sample.categoryDemand[0].quantity = quantity
    assert.equal(computeMpsWorkflow(sample).resourceLoads.find(row => row.resourceId === 't1' && row.month === '2026-12').status, status)
  }
})

test('缺基地历史仅进入异常清单，正常需求不受影响', () => {
  const sample = input()
  const baseline = computeMpsWorkflow(sample)
  sample.history.push({ month: '2026-12', base: '', code: 'A', quantity: 5 })
  sample.poolEvidence = { history: sample.history, report: sample.report }
  const result = computeMpsWorkflow(sample)
  assert.deepEqual(result.rows, baseline.rows)
  assert.deepEqual(result.summary, baseline.summary)
  assert.deepEqual(result.missing, baseline.missing)
  assert.equal(result.poolExceptions.other.find(row => row.code === 'A' && !row.base)?.quantity, 5)
  sample.history.at(-1).quantity = 0
  assert.equal(computeMpsWorkflow(sample).rows[0].historyShare, 0.6)
  assert.ok(computeMpsWorkflow(sample).excludedSources.some(row => row.reason === '源记录缺基地'))
})

test('池外老品无论引用数量都退出拆分，保留多SKU引用异常', () => {
  const sample = input()
  const month = sample.context.month
  sample.products[0].historyCode = 'OLD'
  const peer = { ...sample.products[0], code: 'C', name: 'C' }
  sample.history.push({ month, base: peer.base, code: 'OLD', quantity: 20 })
  sample.poolEvidence = { history: sample.history, report: sample.report }
  assert.equal(computeMpsWorkflow(sample).rows[0].historyReferenceCalculationQuantity, 0)
  sample.products.push(peer)
  sample.history.push({ month, base: peer.base, code: 'C', quantity: 10 })
  sample.report.push({ month, base: peer.base, code: 'C', quantity: 10 })
  const result = computeMpsWorkflow(sample)
  assert.equal(result.rows[0].historyReferenceCalculationQuantity, 0)
  assert.ok(result.rows.every(row => row.month !== month || row.demand !== null))
  assert.match(result.poolExceptions.history.find(row => row.code === 'OLD').reason, /多个当前SKU/)
  assert.ok(!result.summary.missing.some(reason => reason.includes('源明细不在当前产品明细范围')))
})

test('缺基地来源单列，当前产品已匹配的同大类SKU继续拆分', () => {
  for (const source of ['report', 'history']) {
    const sample = input()
    sample.products.push({ base: '甲', code: 'C', name: '独立产品', category: '面点', group: '面点组', series: '系列二' })
    sample.categoryDemand.push({ month: '2026-12', category: '面点', quantity: 90 })
    sample.report.push({ month: '2026-12', base: '甲', code: 'C', quantity: 10 })
    sample.history.push({ month: '2026-12', base: '甲', code: 'C', quantity: 20 })
    sample[source].push({ month: '2026-12', base: '', code: 'A', category: '旧分类', quantity: 5 })
    const result = computeMpsWorkflow(sample)
    const affected = result.rows.find(row => row.code === 'A')
    const unaffected = result.rows.find(row => row.code === 'C')
    assert.equal(affected[source + 'Share'], source === 'report' ? 0.3 : 0.6)
    assert.ok(Math.abs(affected.demand - 54) < 1e-9)
    assert.equal(unaffected[source + 'Share'], 1)
    assert.equal(unaffected.demand, 90)
    assert.ok(result.excludedSources.some(row => row.code === 'A' && row.category === '旧分类' && row.reason === '源记录缺基地'))
  }
})

{
  const months = ['2026-12', '2027-01', '2027-02']
  const sample = () =>
    confirmNoExistingInventoryMovements({
      context: { id: 'rules', name: '规则验收', month: months[0] },
      products: [{ base: '甲', code: 'A', name: '产品A', category: '汤圆', group: '组', series: '系列' }],
      categoryDemand: [...months, '2027-03'].map(month => ({ month, category: '汤圆', quantity: 310 })),
      report: months.map(month => ({ month, base: '甲', code: 'A', quantity: 100 })),
      history: months.map(month => ({ month, base: '甲', code: 'A', quantity: 100 })),
      sourceIssues: { report: [], history: [] },
      openingInventory: [{ base: '甲', code: 'A', quantity: 0 }],
      capacities: [],
      constraints: { safetyDays: [{ base: '甲', days: 0 }], rules: { local: [] } },
      productionDays: months.map(month => ({ month, base: '甲', days: 25 })),
      unitWeights: [{ base: '甲', code: 'A', tonsPerPiece: 1 }],
      resources: [
        { id: 'T', base: '甲', kind: 'tunnel', name: '隧道', dailyTons: 20 },
        { id: 'F', base: '甲', kind: 'forming', name: '成型机', dailyTons: 20 }
      ],
      resourceAssignments: months.flatMap(month => ['T', 'F'].map(resourceId => ({ month, base: '甲', code: 'A', resourceId, share: 1 })))
    })
  const rule = (effect, extra = {}) => ({ id: 'R', description: '规则验证', strength: '硬', base: '甲', from: '2027-01', until: '2027-01', effect, ...extra })

  test('inventory rules affect only their month and SKU, recompute production and carry closing stock; soft rules need adoption', () => {
    const input = sample()
    const original = globalThis.structuredClone(input)
    input.constraints.rules.local = [rule({ kind: 'inventory-days', value: 12 }, { code: 'A' })]
    const result = computeMpsWorkflow(input)
    assert.equal(result.rows[0].requiredProduction, 310)
    assert.equal(result.rows[1].safetyDays, 12)
    assert.ok(Math.abs(result.rows[1].targetInventory - (310 * 12) / 28) < 1e-9)
    assert.equal(result.rows[2].openingInventory, result.rows[1].projectedClosing)
    assert.equal(result.rows[2].safetyDays, 0)
    assert.equal(result.ruleEvaluations.length, 1)
    assert.equal(result.ruleEvaluations[0].affected, 1)
    assert.equal(result.ruleEvaluations[0].status, 'applied')
    input.constraints.rules.local[0].strength = '软'
    assert.equal(computeMpsWorkflow(input).rows[1].safetyDays, 0)
    assert.equal(computeMpsWorkflow(input).ruleEvaluations[0].status, 'warning')
    input.constraints.rules.local[0].accepted = true
    assert.equal(computeMpsWorkflow(input).rows[1].safetyDays, 12)
    input.constraints.rules.local[0].enabled = false
    assert.equal(computeMpsWorkflow(input).rows[1].safetyDays, 0)
    assert.deepEqual(input.constraints.safetyDays, original.constraints.safetyDays)
  })

  test('a stopped resource has zero capacity and a real gap only in its effective month, without removing demand or another resource', () => {
    const input = sample()
    input.constraints.rules.local = [rule({ kind: 'resource-unavailable', resourceId: 'T' })]
    const result = computeMpsWorkflow(input)
    const stopped = result.resourceLoads.find(row => row.resourceId === 'T' && row.month === '2027-01')
    assert.equal(stopped.dailyTons, 0)
    assert.equal(stopped.gapTons, 310)
    assert.equal(stopped.status, 'overload')
    assert.equal(result.resourceLoads.find(row => row.resourceId === 'T' && row.month === '2026-12').gapTons, 0)
    assert.equal(result.resourceLoads.find(row => row.resourceId === 'F' && row.month === '2027-01').dailyTons, 20)
    assert.equal(result.rows[1].demand, 310)
    assert.equal(result.ruleEvaluations[0].status, 'conflict')
    assert.equal(result.summary.evaluatedRows, 2)
  })

  test('production-day limits constrain known calendars, preserve unknown calendars and retain resulting capacity gaps', () => {
    const input = sample()
    input.constraints.rules.local = [rule({ kind: 'production-days', value: 5 })]
    const result = computeMpsWorkflow(input)
    assert.equal(result.rows[0].productionDays, 25)
    assert.equal(result.rows[1].productionDays, 5)
    assert.equal(result.resourceLoads.find(row => row.month === '2027-01').gapTons, 210)
    assert.equal(result.ruleEvaluations[0].status, 'conflict')
    input.productionDays[1].days = null
    assert.equal(computeMpsWorkflow(input).rows[1].productionDays, null)
    assert.equal(computeMpsWorkflow(input).ruleEvaluations[0].status, 'pending')
  })

  test('self-only policy detects insufficient self capacity; missing transfer, cost and delivery evidence blocks a false pass', () => {
    const input = sample()
    input.productionDays[1].days = 1
    input.constraints.rules.local = [rule({ kind: 'self-only' })]
    assert.equal(computeMpsWorkflow(input).ruleEvaluations[0].status, 'conflict')
    for (const kind of ['transfer-limit', 'cost-limit', 'lead-days']) {
      input.constraints.rules.local = [rule({ kind, value: 10 })]
      const result = computeMpsWorkflow(input)
      assert.equal(result.ruleEvaluations[0].status, 'pending')
      assert.equal(result.summary.evaluatedRows, 2)
      assert.match(result.rows[1].missing.mainPlan.join(''), /规则验证/)
    }
  })

  test('disabled, expired, duplicate and unstructured rules never silently affect computation', () => {
    const input = sample()
    input.constraints.rules.local = [rule({ kind: 'inventory-days', value: 30 }), rule({ kind: 'inventory-days', value: 5 })]
    const duplicate = computeMpsWorkflow(input)
    assert.equal(duplicate.rows[1].safetyDays, 0)
    assert.ok(duplicate.ruleEvaluations.every(row => row.status === 'draft'))
    input.constraints.rules.local = [rule({ kind: 'inventory-days', value: 30 }, { from: '2025-01', until: '2025-03' })]
    assert.equal(computeMpsWorkflow(input).ruleEvaluations[0].status, 'expired')
    input.constraints.rules.local = [{ description: '自由文字停线', strength: '硬' }]
    assert.equal(computeMpsWorkflow(input).ruleEvaluations[0].status, 'draft')
  })

  test('recorded monthly plan evidence is compared to transfer, cost and lead-time thresholds without reusing another month or missing sources', () => {
    for (const [kind, value, bad, good] of [
      ['transfer-limit', 400, 450, 380],
      ['cost-limit', 8, 9, 7],
      ['lead-days', 15, 10, 20]
    ]) {
      const input = sample()
      const current = rule({ kind, value })
      current.observations = [{ month: '2027-01', value: bad, source: '当前月方案核对' }]
      input.constraints.rules.local = [current]
      const failed = computeMpsWorkflow(input)
      assert.equal(failed.ruleEvaluations[0].status, 'conflict')
      current.observations[0].value = good
      assert.equal(computeMpsWorkflow(input).ruleEvaluations[0].status, 'met')
      current.observations[0].month = '2026-12'
      assert.equal(computeMpsWorkflow(input).ruleEvaluations[0].status, 'pending')
      current.observations[0].month = '2027-01'
      current.observations[0].source = ''
      assert.equal(computeMpsWorkflow(input).ruleEvaluations[0].status, 'pending')
    }
  })
}

{
  const fact = (code, month, version, finalTarget, dailyDemand, extra = {}) => ({ base: '甲', code, month, version, finalTarget, dailyDemand, sourceRows: 1, ...extra })
  const at = (code, month = '2026-11', base = '甲') => ({ code, month, base })

  test('monthly inventory targets select one version per period and preserve explicit version isolation', () => {
    const source = [
      fact('A', '2026-11', '月初', 900, 10),
      fact('B', '2026-11', '月初', 300, 10),
      fact('A', '2026-11', '纠偏', 120, 10),
      fact('A', '2026-12', '滚动', 200, 10),
      fact('A', '2026-11', '月初', 80, 10, { base: '乙' })
    ]
    const resolve = inventoryTargetIndex(source)
    assert.equal(resolve(at('A')).days, 12)
    assert.equal(resolve(at('B')).days, null)
    assert.equal(resolve(at('B')).version, '纠偏')
    assert.equal(resolve(at('A', '2026-12')).days, 20)
    assert.equal(resolve(at('A', '2027-01')).days, null)
    assert.equal(resolve(at('A', '2026-11', '乙')).days, null)
    assert.equal(inventoryTargetIndex(source, '月初')(at('B')).days, 30)
    assert.equal(inventoryTargetIndex(source, '滚动')(at('A')).days, null)
  })

  test('missing, zero denominators, duplicate records and failed reads never become valid source days', () => {
    const source = [
      fact('A', '2026-11', '纠偏', 0, 10),
      fact('B', '2026-11', '纠偏', 50, 0),
      fact('C', '2026-11', '纠偏', null, 10),
      fact('D', '2026-11', '纠偏', null, 10, { sourceRows: 2 }),
      fact('E', '2026-11', '纠偏', 30, 10),
      fact('E', '2026-11', '纠偏', 30, 10)
    ]
    const resolve = inventoryTargetIndex(source)
    assert.equal(resolve(at('A')).days, 0)
    assert.equal(inventoryTargetIndex([fact('same', '2026-11', '纠偏', 80, 10, { sourceRows: 12 })])(at('same')).days, 8)
    for (const code of ['B', 'C', 'D', 'E', 'missing']) assert.equal(resolve(at(code)).days, null)
    const failed = inventoryTargetIndex(source, 'auto', ['来源读取失败'])(at('A'))
    assert.equal(failed.days, null)
    assert.equal(failed.finalTarget, null)
    assert.deepEqual(failed.missing, ['来源读取失败'])
  })

  test('source SKU days remain diagnostic while base policies and monthly minimum rules drive inventory', () => {
    const months = ['2026-11', '2026-12', '2027-01']
    const input = {
      context: { id: 'v', name: 'v', month: months[0] },
      products: [{ base: '甲', code: 'A', name: 'A', category: '汤圆', series: '系列', group: '组' }],
      categoryDemand: [...months, '2027-02'].map(month => ({ month, category: '汤圆', quantity: 310 })),
      report: months.map(month => ({ ...at('A', month), quantity: 310 })),
      history: months.map(month => ({ ...at('A', month), quantity: 310 })),
      sourceIssues: { report: [], history: [] },
      capacities: [],
      openingInventory: [{ base: '甲', code: 'A', quantity: 0 }],
      constraints: { safetyDays: [], rules: { local: [] } },
      inventoryTargets: months.map((month, i) => fact('A', month, i === 0 ? '纠偏' : '滚动', 100 + i * 100, 10))
    }
    let result = computeMpsWorkflow(input)
    assert.deepEqual(
      result.rows.map(row => row.safetyDays),
      [null, null, null]
    )
    assert.deepEqual(
      result.rows.map(row => row.inventoryTarget.days),
      [10, 20, 30]
    )
    confirmNoExistingInventoryMovements(input)
    input.constraints.safetyDays = [{ base: '甲', days: 10 }]
    result = computeMpsWorkflow(input)
    assert.equal(result.rows[0].safetyDaysSource, 'base-policy')
    assert.equal(result.rows[0].targetInventory, 100)
    assert.equal(result.rows[0].requiredProduction, 410)
    assert.equal(result.rows[1].openingInventory, 100)
    input.constraints.safetyDays = [{ base: '甲', days: 0 }]
    result = computeMpsWorkflow(input)
    assert.equal(result.rows[0].targetInventory, 0)
    assert.equal(result.rows[0].safetyDaysSource, 'base-policy')
    input.constraints.safetyDays = []
    input.constraints.rules.local = [{ id: 'min', description: '月库存下限', strength: '硬', from: '2026-11', until: '2026-11', effect: { kind: 'inventory-days', value: 15 } }]
    result = computeMpsWorkflow(input)
    assert.equal(result.rows[0].safetyDays, 15)
    assert.equal(result.rows[0].inventoryTarget.days, 10)
    assert.equal(result.rows[0].safetyDaysSource, 'rule')
    assert.equal(result.rows[1].safetyDays, null)
  })
}

test('旧上层数量不参与计算并报告冲突，基地SKU单独生效且撤销恢复系统值', () => {
  const sample = input()
  const before = computeMpsWorkflow(sample)
  const row = before.rows[0]
  const leaf = { kind: 'base-sku', month: row.month, category: row.category, group: row.group, base: row.base, code: row.code, quantity: 15 }
  sample.adjustments = { quantities: [{ ...leaf, kind: 'group' }] }
  const legacy = computeMpsWorkflow(sample)
  assert.match(legacy.adjustmentIssues.join(''), /历史上层修正/)
  assert.deepEqual(
    legacy.rows.map(row => row.demand),
    before.rows.map(row => row.demand)
  )
  sample.adjustments.quantities = [leaf]
  const after = computeMpsWorkflow(sample)
  assert.equal(after.rows[0].demand, 15)
  assert.equal(after.rows[1].demand, before.rows[1].demand)
  assert.equal(after.rows[0].systemDemand, before.rows[0].systemDemand)
  assert.equal(after.categoryRows[0].quantity, 15 + before.rows[1].demand)
  assert.equal(after.rows[0].share, 15 / (15 + before.rows[1].demand))
  sample.adjustments.quantities = []
  assert.deepEqual(
    computeMpsWorkflow(sample).rows.map(row => row.demand),
    before.rows.map(row => row.demand)
  )
})
test('大类拆到物料组和SKU，物料组调整回算大类，SKU调整回算两层', () => {
  const sample = input()
  const month = sample.context.month
  const category = sample.products[0].category
  const group = sample.products[0].group
  const newGroup = { ...sample.products[1], code: 'C', group: '另一组' }
  sample.products.push(newGroup)
  sample.report.push({ month, base: newGroup.base, code: newGroup.code, quantity: 100 })
  sample.history.push({ month, base: newGroup.base, code: newGroup.code, quantity: 100 })
  const read = () => {
    const result = computeMpsWorkflow(sample)
    assert.deepEqual(result.adjustmentIssues, [])
    return [
      result.categoryRows.find(row => row.month === month && row.category === category).quantity,
      result.rows.filter(row => row.month === month).map(row => Math.round(row.demand * 1000) / 1000)
    ]
  }
  const parent = { kind: 'category-total', month, category, quantity: 200 }
  const material = { kind: 'group-total', month, category, group, quantity: 120 }
  const leaf = { kind: 'base-sku', month, category, group, base: sample.products[0].base, code: 'A', quantity: 60 }
  sample.adjustments = { quantities: [parent] }
  assert.deepEqual(read(), [200, [45, 55, 100]])
  sample.adjustments.quantities.push(material)
  assert.deepEqual(read(), [220, [54, 66, 100]])
  sample.adjustments.quantities.push(leaf)
  assert.deepEqual(read(), [226, [60, 66, 100]])
  sample.adjustments.quantities = [material, leaf, parent]
  assert.deepEqual(read(), [200, [45, 55, 100]])
})

test('基地SKU数量拒绝无效、重复和范围错误，缺权重可人工补值且不补其他缺项', () => {
  const sample = input()
  const edit = { kind: 'base-sku', base: '甲', month: '2026-12', category: '点心', group: '包点', code: 'A', quantity: 30 }
  for (const edits of [[{ ...edit, quantity: -1 }], [edit, edit], [{ ...edit, code: '未知' }], [{ ...edit, month: '2027-04' }]]) {
    sample.adjustments = { quantities: edits }
    assert.ok(computeMpsWorkflow(sample).adjustmentIssues.length)
  }
  sample.adjustments = { quantities: [{ ...edit, quantity: 200 }] }
  assert.equal(computeMpsWorkflow(sample).rows[0].demand, 200)
  sample.sourceIssues.report = ['读取失败']
  const partial = computeMpsWorkflow(sample)
  assert.equal(partial.rows[0].demand, 200)
  assert.equal(partial.rows[0].systemDemand, 72)
  assert.equal(partial.rows[1].demand, 48)
  assert.equal(partial.categoryRows[0].quantity, 248)
  sample.adjustments.quantities = [{ ...edit, month: '2027-02', quantity: 0 }]
  const later = computeMpsWorkflow(sample)
  assert.equal(later.rows.find(row => row.month === '2027-02' && row.code === 'A').demand, 0)
  assert.equal(later.rows[0].demand, 72)
})

test('源库存缺项不撤销基地策略，推导缺下月需求与源日均为零分别定位', () => {
  const sample = input()
  sample.constraints.safetyDays = [{ base: '甲', days: 10 }]
  sample.inventoryTargets = [
    { month: '2026-12', base: '甲', code: 'A', version: '纠偏', finalTarget: 100, dailyDemand: 10, sourceRows: 1 },
    { month: '2027-01', base: '甲', code: 'A', version: '月初', finalTarget: 200, dailyDemand: 0, sourceRows: 1 }
  ]
  const result = computeMpsWorkflow(sample)
  const first = result.rows.find(row => row.month === '2026-12' && row.code === 'A')
  assert.equal(first.inventoryTarget.status, 'valid')
  assert.equal(first.inventoryTarget.finalTarget, 100)
  assert.equal(first.inventoryTarget.days, 10)
  assert.equal(first.targetInventory, null)
  assert.deepEqual(first.targetInventoryMissing, ['next-month-demand-missing'])
  const next = result.rows.find(row => row.month === '2027-01' && row.code === 'A')
  assert.equal(next.inventoryTarget.status, 'invalid')
  assert.equal(next.inventoryTarget.finalTarget, 200)
  assert.deepEqual(next.inventoryTarget.missingCodes, ['zero-daily-demand'])
  assert.equal(next.safetyDays, 10)
  assert.ok(!next.targetInventoryMissing.includes('safety-days-missing'))
  assert.ok(next.targetInventoryMissing.includes('next-month-demand-missing'))
  const last = result.rows.find(row => row.month === '2027-02' && row.code === 'A')
  assert.equal(last.inventoryTarget.status, 'missing')
  assert.deepEqual(last.inventoryTarget.missingCodes, ['missing-record'])
  sample.inventoryTargetIssues = ['读取失败']
  const failed = computeMpsWorkflow(sample).rows[0]
  assert.equal(failed.inventoryTarget.status, 'read-failed')
  assert.equal(failed.safetyDays, 10)
})

test('M+2数量编辑进入同一求解结果，首月与后月的原需求及产能上限保持独立', () => {
  const sample = planInput()
  sample.adjustments = { quantities: [{ kind: 'base-sku', base: '甲', month: '2027-01', category: '点心', group: '包点', code: 'A', quantity: 30 }] }
  const result = solveMpsPlan(sample)
  assert.deepEqual(result.issues, [])
  assert.deepEqual(
    result.rows.filter(row => row.code === 'A').map(row => row.demand),
    [80, 30, 80]
  )
  assert.deepEqual(
    result.rows.filter(row => row.code === 'B').map(row => row.demand),
    [20, 20, 20]
  )
  const next = result.rows.filter(row => row.month === '2027-01')
  assert.ok(next.every(row => row.mainPlan !== null))
  assert.ok(result.resourceSchedules.every(row => row.scheduledTons <= row.capacity))
})

test('全部下级固定时接受浮点表示尾差，保留每个固定数量', () => {
  const sample = input()
  sample.categoryDemand[0].quantity = 0.3
  sample.adjustments = {
    quantities: [
      { kind: 'base-sku', base: '甲', month: '2026-12', category: '点心', group: '包点', code: 'A', quantity: 0.1 },
      { kind: 'base-sku', base: '乙', month: '2026-12', category: '点心', group: '包点', code: 'B', quantity: 0.2 }
    ]
  }
  const result = computeMpsWorkflow(sample)
  assert.deepEqual(result.adjustmentIssues, [])
  assert.deepEqual(
    result.rows.slice(0, 2).map(row => row.demand),
    [0.1, 0.2]
  )
})

test('源值冲突依明确元数据判断，单字段冲突仍保留另一已知源值', () => {
  const source = { month: '2026-12', base: '甲', code: 'A', version: '月初', finalTarget: null, dailyDemand: 10, sourceRows: 2, conflictFields: ['finalTarget'] }
  const result = inventoryTargetIndex([source])(source)
  assert.equal(result.status, 'conflict')
  assert.deepEqual(result.missingCodes, ['conflicting-target'])
  assert.equal(result.dailyDemand, 10)
  assert.equal(result.days, null)
  source.conflictFields = []
  assert.equal(inventoryTargetIndex([source])(source).status, 'invalid')
})

test('产品大类新增和删除同步计算范围，缺需求不隐藏且孤儿需求保留诊断', () => {
  const sample = input()
  sample.products.push({ ...sample.products[0], code: 'C', category: '新品类' })
  sample.categoryDemand.push({ month: '2026-12', category: '已删类', quantity: 500 })
  let result = computeMpsWorkflow(sample)
  assert.deepEqual(
    result.categoryRows.filter(row => row.month === '2026-12').map(row => row.category),
    ['点心', '新品类']
  )
  assert.equal(result.categoryRows.find(row => row.month === '2026-12' && row.category === '新品类').quantity, null)
  assert.deepEqual(
    result.excludedCategoryDemand.map(row => [row.category, row.quantity]),
    [['已删类', 500]]
  )
  assert.match(result.excludedCategoryDemand[0].reason, /产品列表/)
  sample.products = sample.products.filter(row => row.category !== '点心')
  result = computeMpsWorkflow(sample)
  assert.deepEqual([...new Set(result.categoryRows.map(row => row.category))], ['新品类'])
  assert.deepEqual(
    result.excludedCategoryDemand.map(row => row.category),
    ['点心', '已删类']
  )
  sample.adjustments = { categoryDemand: [{ month: '2026-12', category: '点心', quantity: 200 }] }
  assert.match(computeMpsWorkflow(sample).adjustmentIssues.join('、'), /不属于本版月份或分类范围/)
  sample.products = []
  assert.deepEqual(computeMpsWorkflow(sample).categoryRows, [])
})

test('最终目标周转天数读取源字段，独立于库存除日均的诊断值并保留零', () => {
  const source = { month: '2026-12', base: '甲', code: 'A', version: '月初', finalTarget: 120, dailyDemand: 10, finalTurnoverDays: 27, sourceRows: 1 }
  const read = inventoryTargetIndex([source])(source)
  assert.equal(read.days, 12)
  assert.equal(read.finalTurnoverDays, 27)
  assert.equal(inventoryTargetIndex([{ ...source, finalTurnoverDays: 0, dailyDemand: 0 }])(source).finalTurnoverDays, 0)
  assert.equal(inventoryTargetIndex([{ ...source, finalTurnoverDays: 27, conflictFields: ['finalTurnoverDays'] }])(source).finalTurnoverDays, null)
  assert.equal(inventoryTargetIndex([source], 'auto', ['读取失败'])(source).finalTurnoverDays, null)
})

test('选定来源月供三评估月共用，版本按基地SKU回退且其他月份不冲突', () => {
  const sample = input()
  sample.constraints.safetyDays = []
  sample.inventoryTurnoverMonth = '2026-11'
  const source = { month: '2026-11', base: '甲', code: 'A', version: '纠偏', finalTarget: 100, dailyDemand: 10, finalTurnoverDays: 10, sourceRows: 1 }
  sample.inventoryTargets = [
    source,
    { ...source, month: '2026-12', finalTurnoverDays: 20 },
    { ...source, month: '2027-01', finalTurnoverDays: 30 },
    { ...source, base: '乙', code: 'B', version: '月初', finalTurnoverDays: 40 }
  ]
  let result = computeMpsWorkflow(sample)
  assert.ok(result.rows.filter(row => row.code === 'A').every(row => row.safetyDays === 10 && row.turnoverPolicy.sourceVersion === '纠偏'))
  assert.ok(result.rows.filter(row => row.code === 'A').every(row => JSON.stringify(row.turnoverPolicy.sourceMonths) === '["2026-11"]'))
  assert.ok(result.rows.filter(row => row.code === 'B').every(row => row.safetyDays === 40 && row.turnoverPolicy.sourceVersion === '月初'))
  sample.inventoryTargets.push({ ...source, finalTurnoverDays: 11 })
  result = computeMpsWorkflow(sample)
  assert.ok(result.rows.filter(row => row.code === 'A').every(row => row.safetyDays === null && row.turnoverPolicy.missing[0].includes('冲突')))
})

test('同基地SKU共用选定源月最终目标周转天数，全缺和同键冲突转人工补充，不从库存比值填天数', () => {
  const sample = input()
  sample.constraints.safetyDays = []
  sample.categoryDemand = ['2026-12', '2027-01', '2027-02', '2027-03'].map((month, index) => ({ month, category: '点心', quantity: 120 * (index + 1) }))
  sample.inventoryTurnoverMonth = '2027-01'
  sample.inventoryTargets = [{ month: '2027-01', base: '甲', code: 'A', version: '滚动', finalTarget: 120, dailyDemand: 10, finalTurnoverDays: 27, sourceRows: 1 }]
  let result = computeMpsWorkflow(sample)
  const rows = result.rows.filter(row => row.base === '甲' && row.code === 'A')
  assert.equal(rows.length, 3)
  for (const row of rows) {
    assert.equal(row.safetyDays, 27)
    assert.equal(row.safetyDaysSource, 'target-turnover-days')
    assert.deepEqual(row.turnoverPolicy.sourceMonths, ['2027-01'])
    assert.equal(row.targetInventory, (27 * row.nextMonthDemand) / row.nextMonthDays)
  }
  assert.ok(result.rows.filter(row => row.base === '乙').every(row => row.safetyDays === null))
  sample.inventoryTargets.push({ ...sample.inventoryTargets[0], finalTurnoverDays: 28 })
  result = computeMpsWorkflow(sample)
  assert.ok(result.rows.filter(row => row.base === '甲').every(row => row.safetyDays === null && row.turnoverPolicy.missing[0].includes('冲突')))
  sample.constraints.turnoverDays = [
    { base: '甲', code: 'A', days: 25 },
    { base: '乙', code: 'B', days: 0 }
  ]
  result = computeMpsWorkflow(sample)
  assert.ok(result.rows.filter(row => row.base === '甲').every(row => row.safetyDays === 25 && row.safetyDaysSource === 'manual-turnover-days'))
  assert.ok(result.rows.filter(row => row.base === '乙').every(row => row.safetyDays === 0 && row.targetInventory === 0))
  sample.inventoryTargets[1].month = '2027-02'
  sample.inventoryTargets[1].finalTurnoverDays = 28
  assert.ok(
    computeMpsWorkflow(sample)
      .rows.filter(row => row.base === '甲')
      .every(row => row.safetyDays === 27)
  )
})

test('库存数量版本在期间内一致，周转天数对缺源单品及空值采用逐键回退', () => {
  const source = [
    { month: '2026-11', base: '郑州', code: 'A', version: '月初', finalTarget: 100, dailyDemand: 10, finalTurnoverDays: 10, sourceRows: 1 },
    { month: '2026-11', base: '郑州', code: 'B', version: '滚动', finalTarget: 200, dailyDemand: 10, finalTurnoverDays: 19.333333, sourceRows: 1 },
    { month: '2026-11', base: '华东', code: 'C', version: '月初', finalTarget: 0, dailyDemand: 0, finalTurnoverDays: null, sourceRows: 1 },
    { month: '2026-11', base: '华东', code: 'C', version: '滚动', finalTarget: 110, dailyDemand: 10, finalTurnoverDays: 11, sourceRows: 1 }
  ]
  const resolve = inventoryTargetIndex(source)
  assert.equal(resolve({ month: '2026-11', base: '郑州', code: 'B' }).version, '月初')
  const days = inventoryTurnoverIndex(source, ['2026-11', '2026-12', '2027-01'])
  assert.equal(days({ base: '郑州', code: 'B' }).sourceDays, 19.333333)
  assert.equal(days({ base: '华东', code: 'C' }).sourceDays, 11)
  assert.equal(inventoryTurnoverIndex(source, ['2026-11'], '滚动')({ base: '华东', code: 'C' }).sourceDays, 11)
  assert.equal(inventoryTurnoverIndex(source, ['2026-11'], '月初')({ base: '郑州', code: 'B' }).sourceDays, null)
  assert.equal(inventoryTurnoverIndex(source, ['2026-11'], '月初')({ base: '华东', code: 'C' }).sourceDays, null)
  source[2].conflictFields = ['finalTurnoverDays']
  const conflict = inventoryTurnoverIndex(source, ['2026-11'])({ base: '华东', code: 'C' })
  assert.equal(conflict.sourceDays, null)
  assert.ok(conflict.missing[0].includes('冲突'))
})

test('自身历史加替换品按系数参与各层占比，零系数不抹掉自身历史', () => {
  const sample = input()
  sample.products.push({ ...sample.products[0], code: 'OLD', category: '历史参考' })
  sample.products[0].historyCode = 'OLD'
  sample.products[0].historyFactor = 2
  sample.history.push({ month: sample.context.month, base: '甲', code: 'OLD', quantity: 100 })
  const raw = globalThis.structuredClone(sample.history)
  const result = computeMpsWorkflow(sample)
  const row = result.rows.find(row => row.base === '甲')
  assert.equal(row.historyReferenceQuantity, 100)
  assert.equal(row.historyQuantity, 260)
  assert.equal(row.historyLayers.categoryQuantity, 300)
  assert.equal(row.historyShare, 260 / 300)
  assert.deepEqual(sample.history, raw)
  sample.products[0].historyFactor = 0
  assert.equal(computeMpsWorkflow(sample).rows.find(row => row.base === '甲').historyQuantity, 60)
  for (const factor of [null, -1, Infinity, Number.MAX_SAFE_INTEGER]) {
    sample.products[0].historyFactor = factor
    assert.equal(computeMpsWorkflow(sample).rows.find(row => row.base === '甲').historyQuantity, null)
  }
})

test('缺基地事实只影响本轮参与SKU的实际关联分类', () => {
  for (const source of ['report', 'history']) {
    const sample = input()
    sample.productMonths = [{ month: sample.context.month, base: '甲', code: 'A' }]
    sample[source].push({ month: sample.context.month, base: '', code: 'B', quantity: 5 })
    const result = computeMpsWorkflow(sample)
    assert.ok(result.rows.filter(row => row.month === sample.context.month).every(row => row[source + 'Share'] !== null))
    assert.ok(result.excludedSources.some(row => row.code === 'B' && !row.base))
  }
  const sample = input()
  sample.products[0].historyCode = 'OLD'
  sample.products[1].historyCode = 'OLD'
  sample.products[1].category = '面点'
  sample.products.push({ base: '甲', code: 'C', name: 'C', category: '汤圆', group: 'C', series: 'C' })
  sample.categoryDemand.push({ month: sample.context.month, category: '汤圆', quantity: 90 })
  sample.report.push({ month: sample.context.month, base: '甲', code: 'C', quantity: 10 })
  sample.history.push({ month: sample.context.month, base: '甲', code: 'C', quantity: 20 }, { month: sample.context.month, base: '', code: 'OLD', quantity: 5 })
  const other = computeMpsWorkflow(sample).rows.find(row => row.code === 'C' && row.month === sample.context.month)
  assert.equal(other.demand, 90)
})

test('实际求解同时占用隧道和批准成型机份额，成型机瓶颈不能增加产量', () => {
  const sample = planInput()
  sample.resources.push({ id: 'F1', base: '甲', kind: 'forming', name: '成型机一', dailyTons: 1 }, { id: 'F2', base: '甲', kind: 'forming', name: '成型机二', dailyTons: 100 })
  sample.resourceAssignments = sample.categoryDemand.flatMap(({ month }) =>
    sample.products.flatMap(({ base, code }) => [
      { month, base, code, resourceId: 'F1', share: 0.5 },
      { month, base, code, resourceId: 'F2', share: 0.5 }
    ])
  )
  const result = solveMpsPlan(sample)
  const first = result.rows.filter(row => row.month === sample.context.month)
  assert.ok(Math.abs(first.reduce((sum, row) => sum + row.scheduledTons, 0) - 2) < 1e-6)
  assert.ok(Math.abs(first[0].fulfillment - first[1].fulfillment) < 1e-6)
  assert.ok(result.resourceSchedules.some(row => row.resourceId === 'F1' && row.scheduledTons > 0.99))
  assert.ok(result.resourceSchedules.every(row => row.scheduledTons <= row.capacity + 1e-8))
})

test('显式配置成型机后分配无效只隔离相关SKU，零补产和ODM无需内部设备', () => {
  const sample = planInput()
  approveForming(sample, '甲')
  sample.resourceAssignments = sample.resourceAssignments.filter(row => row.code !== 'B')
  let result = solveMpsPlan(sample)
  assert.ok(result.rows.filter(row => row.code === 'B').every(row => row.mainPlan === null && row.planMissing.some(reason => /成型机/.test(reason))))
  assert.ok(result.rows.filter(row => row.code === 'A').every(row => row.mainPlan > 0 && !row.planMissing.length))
  sample.resourceAssignments.push(...sample.resourceAssignments)
  result = solveMpsPlan(sample)
  assert.ok(result.rows.every(row => row.mainPlan === null))
  const zero = planInput()
  zero.categoryDemand = [...zero.categoryDemand, { month: '2027-03', category: '点心', quantity: 0 }].map(row => ({ ...row, quantity: 0 }))
  zero.resources = []
  zero.resourceAssignments = []
  assert.ok(solveMpsPlan(zero).rows.every(row => row.mainPlan === 0 && !row.planMissing.length))
})

test('共享成型机瓶颈释放后，独立成型机上的SKU继续提高满足率', () => {
  const sample = planInput()
  approveForming(sample, '甲')
  sample.resources[0].dailyTons = 100
  sample.resources.push({ id: 'FB', base: '甲', kind: 'forming', name: 'B成型机', dailyTons: 100 })
  sample.resources.find(row => row.id === 'forming:甲').dailyTons = 1
  sample.resourceAssignments = sample.resourceAssignments.map(row => (row.code === 'B' ? { ...row, resourceId: 'FB' } : row))
  const result = solveMpsPlan(sample)
  const first = result.rows.filter(row => row.month === sample.context.month)
  assert.ok(Math.abs(first.find(row => row.code === 'A').mainPlan - 10) < 1e-5)
  assert.ok(Math.abs(first.find(row => row.code === 'B').mainPlan - 20) < 1e-5)
  assert.ok(
    result.allocations.every(
      row => row.resourceUsage.some(item => item.resourceId === 'R') && row.resourceUsage.some(item => item.resourceId === (row.code === 'A' ? 'forming:甲' : 'FB'))
    )
  )
})

test('异地生产占用供给基地成型机且逐段转运守恒，停机月不挪用需求基地机器', () => {
  const sample = planInput()
  sample.resources = [{ id: 'S', base: '乙', kind: 'tunnel', name: '供给隧道', dailyTons: 100 }]
  approveForming(sample, '乙')
  sample.resources.find(row => row.kind === 'forming').dailyTons = 2
  sample.planCandidates = sample.products.map(row => ({ base: '乙', code: row.code, resourceId: 'S' }))
  sample.productionDays.push(...sample.categoryDemand.map(({ month }) => ({ base: '乙', month, days: 1 })))
  sample.unitWeights.push(...sample.products.map(row => ({ base: '乙', code: row.code, tonsPerPiece: 0.1 })))
  sample.transferRoutes = sample.products.map(row => ({ from: '乙', to: '甲', code: row.code }))
  sample.constraints.rules.local = [
    {
      id: 'stop-forming',
      description: '成型机停机',
      strength: '硬',
      base: '乙',
      from: '2027-01',
      until: '2027-01',
      effect: { kind: 'resource-unavailable', resourceId: 'forming:乙' }
    }
  ]
  const result = solveMpsPlan(sample)
  assert.ok(Math.abs(result.transfers.filter(row => row.month === '2026-12').reduce((sum, row) => sum + row.tons, 0) - 2) < 1e-6)
  assert.ok(result.rows.filter(row => row.month === '2027-01' && row.base === '甲').every(row => row.mainPlan === 0 && row.unfulfilled > 0))
  assert.ok(result.resourceSchedules.every(row => row.scheduledTons <= row.capacity))
})

test('不均匀共享设备需求不因公共满足率输出舍入而误判不可行', () => {
  for (const size of [17, 67, 199]) {
    const demands = Array.from({ length: size }, (_, index) => ({
      id: String(index),
      quantity: (Math.PI * (index + 1)) / 100,
      options: [
        {
          resourceId: 'T',
          usage: [
            { resourceId: 'T', share: 1 },
            { resourceId: 'F', share: 1 }
          ]
        }
      ]
    }))
    const capacity = 2.9371
    const result = jointAllocate(demands, [
      { id: 'T', quantity: capacity },
      { id: 'F', quantity: 10000 }
    ])
    const expected = capacity / demands.reduce((sum, row) => sum + row.quantity, 0)
    assert.ok(result.demands.every(row => Math.abs(row.allocated / demands.find(demand => demand.id === row.id).quantity - expected) < 1e-7))
    assert.ok(Math.abs(result.allocations.reduce((sum, row) => sum + row.quantity, 0) - capacity) < 1e-7)
  }
})

test('未使用成型机的实际业务按隧道产能求解，不生成成型机补数要求', () => {
  const sample = planInput()
  sample.resources = sample.resources.filter(row => row.kind === 'tunnel')
  sample.resourceAssignments = []
  assert.ok(computeMpsWorkflow(sample).rows.every(row => !row.missing.resourceAssignments.some(reason => /成型机/.test(reason))))
  const result = solveMpsPlan(sample)
  const first = result.rows.filter(row => row.month === sample.context.month)
  assert.ok(Math.abs(first.find(row => row.code === 'A').mainPlan - 40) < 1e-6)
  assert.ok(Math.abs(first.find(row => row.code === 'B').mainPlan - 10) < 1e-6)
  assert.ok(result.rows.every(row => !row.planMissing.some(reason => /成型机/.test(reason))))
  assert.ok(result.resourceSchedules.every(row => row.kind === 'tunnel' && row.scheduledTons <= row.capacity))
})

test('当前SKU与替换品同基地历史共同构成历史，不覆盖自身、不跨基地或递归', () => {
  const sample = input()
  sample.products.push({ ...sample.products[0], code: 'REPLACEMENT', category: '历史参考' })
  sample.products[0].historyCode = 'REPLACEMENT'
  sample.products[0].historyFactor = 2
  sample.history.push({ month: sample.context.month, base: '甲', code: 'REPLACEMENT', quantity: 100 })
  sample.history.push({ month: sample.context.month, base: '乙', code: 'REPLACEMENT', quantity: 999 })
  const raw = globalThis.structuredClone(sample.history)
  let row = computeMpsWorkflow(sample).rows.find(row => row.base === '甲' && row.month === sample.context.month)
  assert.equal(row.historyQuantity, 260)
  assert.equal(row.historyOwnQuantity, 60)
  assert.equal(row.historyReferenceQuantity, 100)
  assert.equal(row.historyLayers.categoryQuantity, 300)
  sample.history = sample.history.filter(row => row.code !== 'REPLACEMENT' || row.base !== '甲')
  row = computeMpsWorkflow(sample).rows.find(row => row.base === '甲' && row.month === sample.context.month)
  assert.equal(row.historyQuantity, 60)
  sample.products[0].historyCode = 'A'
  assert.equal(computeMpsWorkflow(sample).rows.find(row => row.base === '甲').historyQuantity, 60)
  sample.history = globalThis.structuredClone(raw)
  sample.history.find(row => row.base === '甲' && row.code === 'A').quantity = null
  sample.products[0].historyCode = 'REPLACEMENT'
  assert.equal(computeMpsWorkflow(sample).rows.find(row => row.base === '甲').historyQuantity, 200)
})

test('基地SKU修正独立改变上层总量，缺项及第四月参考不挤占其他基地', () => {
  const sample = input()
  sample.products.push({ ...sample.products[0], base: '乙' })
  sample.report.push({ month: '2026-12', base: '乙', code: 'A', quantity: 40 })
  sample.history.push({ month: '2026-12', base: '乙', code: 'A', quantity: 40 })
  sample.categoryDemand.push({ month: '2027-03', category: '点心', quantity: 120 })
  const before = computeMpsWorkflow(sample)
  const first = before.rows.find(row => row.month === '2026-12' && row.base === '甲' && row.code === 'A')
  const other = before.rows.find(row => row.month === '2026-12' && row.base === '乙' && row.code === 'A')
  sample.adjustments = { quantities: [{ kind: 'base-sku', month: first.month, category: first.category, group: first.group, base: first.base, code: first.code, quantity: 10 }] }
  const after = computeMpsWorkflow(sample)
  assert.equal(after.rows.find(row => row.id === first.id).demand, 10)
  assert.equal(after.rows.find(row => row.id === first.id).systemDemand, first.systemDemand)
  assert.equal(after.rows.find(row => row.id === other.id).demand, other.demand)
  assert.equal(after.categoryRows[0].quantity, 120 - first.demand + 10)
  sample.adjustments.quantities = [{ ...sample.adjustments.quantities[0], month: '2027-03', quantity: 7 }]
  const reference = computeMpsWorkflow(sample)
  assert.equal(reference.referenceRows.find(row => row.base === '甲' && row.code === 'A').demand, 7)
  assert.deepEqual(
    reference.rows.map(row => row.demand),
    before.rows.map(row => row.demand)
  )
  assert.ok(reference.rows.every(row => row.month !== '2027-03'))
  assert.equal(reference.rows.find(row => row.month === '2027-02' && row.base === '甲' && row.code === 'A').nextMonthDemand, 7)
  sample.adjustments.quantities = []
  assert.deepEqual(
    computeMpsWorkflow(sample).rows.map(row => row.demand),
    before.rows.map(row => row.demand)
  )
})

test('产品清单中被引用的替换SKU仍参与计算，重复清单不扩量且来源冲突保留问题', () => {
  const sample = input()
  sample.products[0].historyCode = 'B'
  sample.products[1].base = '甲'
  sample.report[1].base = '甲'
  sample.history[1].base = '甲'
  sample.products.push({ ...sample.products[1] })
  sample.productMonths = [
    { month: '2026-12', base: '甲', code: 'A' },
    { month: '2026-12', base: '甲', code: 'B' },
    { month: '2026-12', base: '甲', code: 'B' }
  ]
  const result = computeMpsWorkflow(sample)
  const rows = result.rows.filter(row => row.month === '2026-12')
  assert.deepEqual(
    rows.map(row => row.code),
    ['A', 'B']
  )
  assert.equal(rows[0].historyQuantity, 100)
  assert.equal(rows[1].historyQuantity, 40)
  assert.equal(rows[1].demand, (120 * (0.7 + 40 / 140)) / 2)
  sample.products[2].historyFactor = 2
  const conflict = computeMpsWorkflow(sample)
  assert.equal(conflict.rows.filter(row => row.month === '2026-12').length, 2)
  assert.match(conflict.rows[0].missing.demand.join(''), /冲突/)
})

test('池外三类保留来源及池外替换SKU，总清单按基地SKU去重且不阻断正常需求', () => {
  const sample = input()
  sample.products[0].historyCode = 'OLD'
  sample.history.push(
    { month: '2026-12', base: '甲', code: 'OLD', quantity: 20 },
    { month: '2026-12', base: '甲', code: 'OUT', quantity: 5 },
    { month: '2026-12', base: '乙', code: 'OLD', quantity: 7 },
    { month: '2026-12', base: '甲', code: 'ZERO', quantity: 0 }
  )
  sample.report.push({ month: '2026-12', base: '甲', code: 'OLD', quantity: 10 }, { month: '2026-12', base: '甲', code: 'OUT', quantity: 8 })
  sample.openingInventory.push({ base: '甲', code: 'STOCK', quantity: 9 })
  sample.poolEvidence = { history: sample.history, report: sample.report }
  const result = computeMpsWorkflow(sample)
  assert.deepEqual(
    result.poolExceptions.history.map(row => [row.base, row.code]),
    [
      ['甲', 'OLD'],
      ['甲', 'OUT'],
      ['乙', 'OLD']
    ]
  )
  assert.deepEqual(
    result.poolExceptions.report.map(row => row.code),
    ['OLD', 'OUT']
  )
  assert.deepEqual(
    result.poolExceptions.other.map(row => row.code),
    []
  )
  assert.ok(result.poolExceptions.other.every(row => row.reason))
  assert.equal(result.poolExceptions.total.length, 3)
  assert.equal(
    result.excludedSources.some(row => row.base === '甲' && row.code === 'OLD'),
    true
  )
  const outside = result.poolExceptions.total.find(row => row.base === '甲' && row.code === 'OUT')
  assert.deepEqual(outside.sources, ['history', 'report'])
  assert.deepEqual(
    outside.records.map(row => row.quantity),
    [5, 8]
  )
  assert.ok(Math.abs(result.rows.find(row => row.code === 'A').demand - 54) < 1e-10)
  assert.equal(
    result.rows.some(row => ['OUT', 'STOCK', 'OLD'].includes(row.code)),
    false
  )
})

test('公开计算入口不以月份候选为缺基地产品扩张范围', () => {
  const sample = input()
  sample.products = [{ ...sample.products[0], base: '' }]
  sample.productMonths = [{ month: sample.context.month, base: '甲', code: 'A' }]
  const result = computeMpsWorkflow(sample)
  assert.equal(result.rows.length, 0)
  assert.equal(result.poolExceptions.other.length, 0)
  assert.ok(result.poolExceptions.report.some(row => row.base === '甲' && row.code === 'A'))
})

test('设备范围按物理资源汇总，候选SKU只计一次，产品占用与设备占用对平', () => {
  const sample = planInput()
  sample.resources[0] = { ...sample.resources[0], workshop: '一车间', productionLines: ['一产线', '共用产线'], tunnel: 'T1' }
  sample.resources.push({ id: 'R2', base: '甲', name: '备用隧道', kind: 'tunnel', workshop: '一车间', productionLines: ['二产线', '共用产线'], tunnel: 'T2', dailyTons: 5 })
  sample.planCandidates.push(...sample.planCandidates.map(row => ({ ...row, resourceId: 'R2' })))
  const plan = solveMpsPlan(sample)
  const report = buildCapacityReport(sample, plan)
  for (const scope of [{}, { base: '甲' }, { base: '甲', workshop: '一车间' }]) {
    const selected = selectCapacityScope(report, { month: '2026-12', ...scope }, 'sku')
    assert.equal(selected.capacity, 10)
    assert.equal(selected.demand.value, 10)
    assert.ok(Math.abs(selected.scheduledTons - 10) < 1e-7)
    assert.ok(Math.abs(selected.products.reduce((total, row) => total + row.scheduledTons, 0) - 10) < 1e-7)
    assert.equal(
      selected.products.reduce((total, row) => total + row.demand.value, 0),
      10
    )
    assert.equal(selected.products.length, 2)
  }
  const tunnel = selectCapacityScope(report, { month: '2026-12', resourceId: 'R' }, 'category')
  assert.equal(tunnel.capacity, 5)
  assert.equal(tunnel.demand.value, 5)
  assert.equal(tunnel.products.length, 1)
  assert.equal(tunnel.products[0].scheduledTons, tunnel.scheduledTons)
  assert.equal(selectCapacityScope(report, { month: '2026-12', base: '甲', line: '二产线' }, 'group').capacity, 5)
  assert.equal(selectCapacityScope(report, { month: '2026-12', base: '甲', line: '共用产线' }, 'group').capacity, 10)
})

test('产能产品分类按基地SKU隔离，无设备需求与ODM不伪造归属', () => {
  const sample = planInput()
  sample.products.push({ ...sample.products[0], base: '乙', category: '饼类', group: '饼', name: '乙基地A' })
  sample.categoryDemand.push(...sample.categoryDemand.map(row => ({ ...row, category: '饼类', quantity: 20 })))
  sample.report.push(...sample.report.filter(row => row.code === 'A').map(row => ({ ...row, base: '乙', quantity: 20 })))
  sample.history = globalThis.structuredClone(sample.report)
  sample.constraints.turnoverDays = [
    { base: '甲', code: 'A', days: 0 },
    { base: '甲', code: 'B', days: 0 },
    { base: '乙', code: 'A', days: 0 }
  ]
  sample.resources.push({ id: 'OTHER', base: '乙', kind: 'tunnel', name: '乙隧道', dailyTons: 5 })
  sample.productionDays.push({ base: '乙', month: '2026-12', days: 1 })
  sample.planCandidates.push({ base: '乙', code: 'A', resourceId: 'OTHER' })
  sample.unitWeights.push({ base: '乙', code: 'A', tonsPerPiece: 0.1 })
  sample.openingInventory.push({ base: '乙', code: 'A', quantity: 0 })
  let report = buildCapacityReport(sample, solveMpsPlan(sample))
  assert.equal(report.rccp.find(row => row.month === '2026-12' && row.base === '甲').capacity, 5)
  assert.equal(report.rccp.find(row => row.month === '2026-12' && row.base === '乙').capacity, 5)
  assert.equal(selectCapacityScope(report, { month: '2026-12', base: '乙' }, 'sku').products[0].category, '饼类')
  sample.planCandidates = sample.planCandidates.filter(row => row.code !== 'B')
  sample.odmProductCodes = ['A']
  report = buildCapacityReport(sample, solveMpsPlan(sample))
  const selected = selectCapacityScope(report, { month: '2026-12' }, 'sku')
  assert.equal(selected.demand.value, 0)
  assert.equal(selected.unassigned.length, 1)
  assert.equal(selected.unassigned[0].code, 'B')
  assert.ok(
    report.demandIssues.some(row => row.month === '2026-12' && row.code === 'B' && row.kind === '无有效设备关联' && row.sourceTable.includes('production_line_sku_capacity'))
  )
  assert.ok(report.hierarchyIssues.some(row => row.reason.includes('来源未提供独立产线')))
})

test('设备范围的非求解月份不伪造零需求或零占用', () => {
  const sample = planInput()
  const report = buildCapacityReport(sample, solveMpsPlan(sample))
  const selected = selectCapacityScope(report, { month: '2026-07' }, 'sku')
  assert.equal(selected.capacity, null)
  assert.equal(selected.demand.value, null)
  assert.equal(selected.load, null)
  assert.equal(selected.scheduledTons, null)
})

test('池外报告使用独立源记录，并按基地SKU识别替换关系和缺键记录', () => {
  const sample = input()
  sample.products[0].historyCode = 'OLD'
  sample.poolEvidence = {
    history: [
      { month: '2026-12', base: '甲', code: 'OLD', quantity: 20 },
      { month: '2026-12', base: '乙', code: 'OLD', quantity: 7 },
      { month: '2026-12', base: '甲', code: 'OUT', quantity: 5 }
    ],
    report: [
      { month: '2026-12', base: '甲', code: 'OUT', quantity: 8 },
      { month: '2026-12', base: '', code: 'NOBASE', quantity: null }
    ]
  }
  const { poolExceptions, rows } = computeMpsWorkflow(sample)
  assert.deepEqual(
    poolExceptions.history.map(({ base, code }) => [base, code]),
    [
      ['甲', 'OLD'],
      ['乙', 'OLD'],
      ['甲', 'OUT']
    ]
  )
  assert.deepEqual(
    poolExceptions.report.map(({ code }) => code),
    ['OUT']
  )
  const out = poolExceptions.total.find(({ base, code }) => base === '甲' && code === 'OUT')
  assert.deepEqual(out.sources, ['history', 'report'])
  assert.equal(poolExceptions.total.length, 3)
  assert.equal(poolExceptions.other.length, 0)
  assert.equal(rows.find(({ code }) => code === 'A').historyQuantity, 60)
})

test('V5只使用入池基地SKU的历史，池外替换品不进入需求或排产', () => {
  const sample = input()
  sample.products[0].historyCode = 'OLD'
  sample.history.push({ month: '2026-12', base: '甲', code: 'OLD', quantity: 100 }, { month: '2026-12', base: '乙', code: 'A', quantity: 999 })
  const result = computeMpsWorkflow(sample)
  const row = result.rows.find(row => row.base === '甲' && row.code === 'A')
  assert.equal(row.historyQuantity, 60)
  assert.ok(result.rows.every(row => (row.base === '甲' && row.code === 'A') || (row.base === '乙' && row.code === 'B')))
})

test('V5池外替换品的无效系数不污染入池SKU历史和需求，原始关系与异常仍可核对', () => {
  const sample = input()
  for (const source of ['products', 'report', 'history']) sample[source] = sample[source].map(row => ({ ...row, base: '甲' }))
  sample.categoryDemand[0].quantity = 100
  sample.report = sample.report.map(row => ({ ...row, quantity: 50 }))
  sample.products[0].historyCode = 'OUT'
  sample.history.push({ month: sample.context.month, base: '甲', code: 'OUT', quantity: 9000 })
  const raw = globalThis.structuredClone(sample.history)
  for (const factor of [1, null, -1, Infinity]) {
    sample.products[0].historyFactor = factor
    const result = computeMpsWorkflow(sample)
    const rows = result.rows.filter(row => row.month === sample.context.month)
    assert.deepEqual(
      rows.map(row => [row.code, row.historyQuantity, row.demand, row.historyReferenceRows]),
      [
        ['A', 60, 55, 0],
        ['B', 40, 45, 0]
      ]
    )
    assert.equal(rows[0].historyCode, 'OUT')
    assert.equal(rows[0].historyFactor, factor)
    assert.equal(rows[0].historyReferenceQuantity, null)
    assert.ok(rows[0].historyAudit.reasons.some(reason => reason.includes('缺上一财年替换品发货数量')))
    assert.deepEqual(
      result.poolExceptions.history.map(({ code, quantity }) => [code, quantity]),
      []
    )
    assert.deepEqual(sample.history, raw)
  }
})

test('V5产能和业务报告年度量只汇总入池基地SKU，池外同物料不扩入', () => {
  const sample = planInput()
  const report = buildCapacityReport(sample, solveMpsPlan(sample), {
    rows: [
      { month: '2026-12', base: '甲', code: 'A', quantity: 30 },
      { month: '2026-12', base: '乙', code: 'A', quantity: 999 },
      { month: '2026-12', base: '甲', code: 'OUT', quantity: 888 }
    ]
  })
  assert.equal(report.annualTotals.find(row => row.month === '2026-12' && row.base === '全国').demand.value, 3)
  assert.ok(report.productDetails.every(row => row.base === '甲' && ['A', 'B'].includes(row.code)))
})

test('全国SKU按有效占比分配，基地SKU修改回算全国，再次全国修改重新分配各基地', () => {
  const sample = input()
  sample.products[1].code = 'A'
  sample.report[1].code = 'A'
  sample.history[1].code = 'A'
  sample.products.push({ ...sample.products[0], code: 'B' })
  sample.report.push({ month: '2026-12', base: '甲', code: 'B', quantity: 100 })
  sample.history.push({ month: '2026-12', base: '甲', code: 'B', quantity: 100 })
  const national = { kind: 'national-sku', month: '2026-12', category: '点心', group: '包点', code: 'A', quantity: 100 }
  const base = { ...national, kind: 'base-sku', base: '甲', quantity: 60 }
  const read = () => {
    const result = computeMpsWorkflow(sample)
    assert.deepEqual(result.adjustmentIssues, [])
    return result.rows.filter(row => row.month === '2026-12' && row.code === 'A').map(row => Math.round(row.demand))
  }
  sample.adjustments = { quantities: [national] }
  assert.deepEqual(read(), [45, 55])
  sample.adjustments.quantities.push(base)
  assert.deepEqual(read(), [60, 55])
  sample.adjustments.quantities = [base, { ...national, quantity: 200 }]
  assert.deepEqual(read(), [90, 110])
})

test('仅一个SKU缺历史基地占比时切换该SKU的基地拆分，上层和其他SKU保留双侧权重', () => {
  const sample = input()
  sample.products.push({ ...sample.products[0], base: '丙' })
  sample.report.push({ ...sample.report[0], base: '丙', quantity: 30 })
  sample.report[1].quantity = 40
  const rows = computeMpsWorkflow(sample).rows.filter(row => row.month === sample.context.month)
  assert.deepEqual(
    rows.map(row => row.share),
    [0.3, 0.4, 0.3]
  )
  assert.ok(rows.filter(row => row.code === 'A').every(row => row.coefficientFallback.includes('基地仅用提报占比')))
  assert.equal(rows[1].splitBasis, 'report-history-average')
  sample.history.push({ ...sample.history[0], base: '丙', quantity: 0 })
  assert.equal(computeMpsWorkflow(sample).rows[2].share, 0.15)
})

test('财年表三层占比优先于历史数量，缺层只用提报，真实零不补回', () => {
  const sample = planInput()
  const group = { category: '点心', group: '包点' }
  sample.historyRatios = [
    { ...group, kind: 'group', share: 1 },
    ...['A', 'B'].flatMap((code, i) => [
      { ...group, kind: 'sku', code, share: i ? 0.75 : 0.25 },
      { ...group, kind: 'base', code, base: '甲', share: 1 }
    ])
  ]
  const run = () => computeMpsWorkflow(sample).rows[0]
  assert.equal(run().rawHistoryLayers.product, 0.25)
  assert.equal(run().systemDemand, 52.5)
  sample.historyRatios[1].share = 0.0319571
  sample.historyRatios[3].share = 0.9680428
  assert.equal(run().rawHistoryLayers.product, 0.0319571)
  assert.ok(Math.abs(run().systemShare - 0.41597855) < 1e-10)
  sample.historyRatios[1].share = 0
  sample.historyRatios[3].share = 1
  assert.equal(run().historyShare, 0)
  assert.equal(run().systemDemand, 40)
  sample.historyRatios = []
  assert.equal(run().historyShare, null)
  assert.equal(run().systemDemand, 80)
})
test('仅有财年数量、产能、库存、零量及空量的池外产品均不报异常', () => {
  const sample = planInput()
  sample.history.push({ base: '甲', code: 'OLD', month: '2026-12', quantity: 8 })
  sample.capacities.push({ base: '甲', code: 'OTHER', dailyPieces: 100, missing: [] })
  sample.poolEvidence = { history: [], report: [null, 0, 4].map((quantity, i) => ({ month: '2026-12', base: '甲', code: 'OUT' + i, quantity })) }
  assert.deepEqual(
    computeMpsWorkflow(sample).poolExceptions.total.map(row => row.code),
    ['OUT2']
  )
})

test('完整提报中缺行只影响本支，物料组、商品、基地三层的已核实占比均可继续拆分', () => {
  for (const level of ['物料组', 'SKU', '基地']) {
    const sample = planInput()
    sample.historyRatios = []
    const missing = { ...sample.products[0], base: '乙', code: level === '基地' ? 'A' : 'C', group: level === '物料组' ? '无提报组' : '包点' }
    sample.products.push(missing)
    sample.report.push({ month: sample.context.month, base: missing.base, code: missing.code, quantity: 0, missingAsZero: true })
    const result = computeMpsWorkflow(sample)
    const rows = result.rows.filter(row => row.month === sample.context.month)
    assert.deepEqual(
      rows.map(row => Math.round(row.demand)),
      [80, 20, 0]
    )
    assert.equal(rows[2].reportShare, null)
    assert.ok(rows[2].coefficientFallback.includes(level + '提报缺行，按已对平的有效提报拆分'))
    assert.equal(result.categoryRows.find(row => row.category === '点心' && row.month === sample.context.month).unallocatedQuantity, 0)
    assert.ok(result.rows.filter(row => row.code === 'A' && row.base === '甲').every(row => row.demand === 80))
  }
})

test('完整历史优先于缺行提报，真实零可均分，空值和全缺仍不可当作已对平', () => {
  const sample = planInput()
  const run = () => computeMpsWorkflow(sample).rows.filter(row => row.month === sample.context.month)
  const b = sample.report[1]
  b.quantity = 0
  b.missingAsZero = true
  assert.deepEqual(
    run().map(r => Math.round(r.demand)),
    [80, 20]
  )
  b.missingAsZero = false
  assert.deepEqual(
    run().map(r => Math.round(r.demand)),
    [90, 10]
  )
  sample.historyRatios = []
  b.quantity = null
  assert.deepEqual(
    run().map(r => r.demand),
    [0, 0]
  )
  b.quantity = 0
  b.missingAsZero = true
  sample.report[0].quantity = 0
  sample.report[0].missingAsZero = true
  assert.deepEqual(
    run().map(r => r.demand),
    [0, 0]
  )
})

test('基地历史占比截尾仅在同一源分母与数量完整对平时恢复，缺项和重复不强行摊满', () => {
  const sample = input()
  sample.report = []
  sample.products = Array.from({ length: 4 }, (_, i) => ({ ...sample.products[0], base: String(i) }))
  const scope = { category: '点心', group: '包点', code: 'A' }
  sample.historyRatios = [
    { kind: 'group', category: '点心', group: '包点', share: 1 },
    { ...scope, kind: 'sku', share: 1 },
    ...[1, 1, 4].map((quantity, i) => ({ ...scope, base: String(i), kind: 'base', quantity, parentQuantity: 6, share: Math.trunc((quantity / 6) * 1e7) / 1e7 }))
  ]
  const run = () => computeMpsWorkflow(sample).rows.filter(r => r.month === sample.context.month)
  assert.deepEqual(
    run().map(r => Math.round(r.demand)),
    [20, 20, 80, 0]
  )
  assert.equal(run()[0].rawHistoryLayers.baseShare, 0.1666666)
  sample.historyRatios[2].parentQuantity = 7
  assert.ok(run().every(r => r.demand === 0))
  sample.historyRatios[2].parentQuantity = 6
  sample.historyRatios.push({ ...sample.historyRatios[2] })
  assert.ok(run().every(r => r.demand === 0))
})

test('不同满足率分轮固定时，试算残余流量不影响最终分配', () => {
  const demands = [
    { id: 'A', quantity: 40, resources: ['X', 'X'] },
    { id: 'B', quantity: 100, resources: ['Y', 'Z'] },
    { id: 'C', quantity: 20, resources: ['Y'] },
    { id: 'D', quantity: 10, resources: ['未配置'] },
    { id: 'E', quantity: 0, resources: ['X'] }
  ]
  const capacities = [
    { id: 'X', quantity: 10 },
    { id: 'Y', quantity: 30 },
    { id: 'Z', quantity: 60 }
  ]
  const result = fairAllocate(demands, capacities)
  const rates = [0.25, 0.75, 0.75, 0, 1]
  result.demands.forEach((row, index) => assert.ok(Math.abs(row.rate - rates[index]) < 1e-8))
  assert.ok(result.resources.every(row => row.allocated <= row.capacity))
  assert.deepEqual(fairAllocate(demands, capacities), result)
  assert.deepEqual(fairAllocate([], capacities).allocations, [])
})

test('均分后沿反向路径腾出独占资源，独立瓶颈保留原精度和分配顺序', () => {
  const result = fairAllocate(
    [
      { id: 'A', quantity: 80, resources: ['x', 'y'] },
      { id: 'B', quantity: 35, resources: ['x'] },
      { id: 'C', quantity: 100, resources: ['z'] }
    ],
    [
      { id: 'x', quantity: 45 },
      { id: 'y', quantity: 70 },
      { id: 'z', quantity: 30 }
    ]
  )
  assert.deepEqual(result.allocations, [
    { demandId: 'A', resourceId: 'x', quantity: 9.99999999999 },
    { demandId: 'A', resourceId: 'y', quantity: 69.99999999993 },
    { demandId: 'B', resourceId: 'x', quantity: 34.999999999965 },
    { demandId: 'C', resourceId: 'z', quantity: 29.99999999017009 }
  ])
})
