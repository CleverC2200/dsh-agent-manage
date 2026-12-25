import { resolveMpsRules, ruleSafetyDays, ruleProductionDays, ruleStopsResource, evaluateMpsRules } from './constraint-rules.ts'
import {
  inventoryTargetIndex,
  inventoryTurnoverIndex,
  type MpsTurnoverPolicy,
  type MpsInventoryTarget,
  type MpsInventoryTargetResult,
  type MpsInventoryVersion
} from './inventory-targets.ts'
import { applyHistoryZeroShares, historyClassification, type MpsHistoryAudit, type MpsHistoryPeriod } from './history.ts'
import { historicalPool, mpsPoolExceptions } from './pool-exceptions.ts'
import { adjustedQuantities, type MpsQuantityAdjustment } from './quantity-adjustments.ts'
import { applyReportFallback, historyRatioLookup, splitSourceFallback, type MpsReportRatio } from './split-fallback.ts'
export type { MpsQuantityAdjustment } from './quantity-adjustments.ts'
export type MpsQuantity = number | null
export const mpsCategories = ['饺子', '调理肉制品', '汤圆', '面点', '休闲', '馄饨', '饼类']
export interface MpsContext {
  id: string
  name: string
  month: string
}
export interface MpsProduct {
  historyCode?: string
  historyFactor?: MpsQuantity
  base: string
  code: string
  name: string
  category: string
  group: string
  series: string
}
export interface MpsQuantityRow {
  missingAsZero?: boolean
  month: string
  base: string
  code: string
  quantity: MpsQuantity
  category?: string
}
export interface MpsCategoryDemand {
  systemQuantity?: MpsQuantity
  month: string
  category: string
  quantity: MpsQuantity
}
export interface MpsCapacity {
  base: string
  code: string
  line: string
  dailyPieces: MpsQuantity
  dailyTons: MpsQuantity
  missing: string[]
}
export interface MpsConstraints {
  safetyDays: { base: string; days: MpsQuantity }[]
  turnoverDays?: { base: string; code: string; days: MpsQuantity }[]
  rules: Record<string, unknown>
}
export interface MpsDemandAdjustment {
  month: string
  category: string
  quantity: number
}
export interface MpsResource {
  workshop?: string
  productionLines?: string[]
  tunnel?: string
  id: string
  base: string
  kind: 'tunnel' | 'forming'
  name: string
  dailyTons: MpsQuantity
}
export interface MpsResourceAssignment {
  month: string
  base: string
  code: string
  resourceId: string
  share: number
}
export interface MpsResourceLoad extends MpsResource {
  resourceId: string
  month: string
  productionDays: MpsQuantity
  requiredTons: MpsQuantity
  requiredDays: MpsQuantity
  load: MpsQuantity
  overloadDays: MpsQuantity
  gapTons: MpsQuantity
  status: 'normal' | 'warning' | 'overload' | 'unknown'
  missing: string[]
}
export interface MpsWorkflowInput {
  inventoryMovements?: {
    month: string
    base: string
    code: string
    productionInbound: MpsQuantity
    inTransitInbound: MpsQuantity
    transferIn: MpsQuantity
    transferOut: MpsQuantity
  }[]
  delistedProducts?: { base: string; code: string; dailyShipment: MpsQuantity; dailyShipmentIssue?: string }[]
  inventoryTargets?: MpsInventoryTarget[]
  inventoryTurnoverMonth?: string
  inventoryTargetVersion?: MpsInventoryVersion
  inventoryTargetPriority?: Exclude<MpsInventoryVersion, 'auto'>[]
  requireSourceTurnoverDays?: boolean
  missingTurnoverDaysAsZero?: boolean
  inventoryTargetIssues?: string[]
  productMonths?: Pick<MpsQuantityRow, 'month' | 'base' | 'code'>[]
  scopeCoverage?: 'national' | 'in-scope'
  productionDays?: { base: string; month: string; days: MpsQuantity }[]
  unitWeights?: { base: string; code: string; tonsPerPiece: MpsQuantity }[]
  resources?: MpsResource[]
  resourceAssignments?: MpsResourceAssignment[]
  adjustments?: {
    categoryDemand?: MpsDemandAdjustment[]
    shares?: { rowId: string; share: number }[]
    quantities?: MpsQuantityAdjustment[]
  }
  context: MpsContext
  products: MpsProduct[]
  categoryDemand: MpsCategoryDemand[]
  report: MpsQuantityRow[]
  poolEvidence?: { history: MpsQuantityRow[]; report: MpsQuantityRow[] }
  historyRatios?: MpsReportRatio[]
  reportRatios?: MpsReportRatio[]
  history: MpsQuantityRow[]
  historyPeriods?: MpsHistoryPeriod[]
  historyAsOfMonth?: string
  historySourceIssues?: string[]
  historySourceStatus?: MpsHistoryPeriod['status']
  sourceIssues: { report: string[]; history: string[] }
  openingInventory: (Omit<MpsQuantityRow, 'month'> & { rawQuantity?: MpsQuantity })[]
  capacities: MpsCapacity[]
  constraints: MpsConstraints
}
export interface MpsShareLayers {
  baseEvidence?: { quantity: number; total: number } | null
  groupQuantity: MpsQuantity
  categoryQuantity: MpsQuantity
  skuQuantity: MpsQuantity
  baseQuantity: MpsQuantity
  groupShare: MpsQuantity
  skuShare: MpsQuantity
  baseShare: MpsQuantity
  product: MpsQuantity
}
export interface MpsInventoryIssue {
  metric: 'openingInventory' | 'projectedClosing'
  rawValue: number
  calculationValue: 0
  reason: string
}
export interface MpsWorkflowRow extends MpsProduct {
  existingProductionInbound: MpsQuantity
  existingInTransitInbound: MpsQuantity
  existingTransferIn: MpsQuantity
  existingTransferOut: MpsQuantity
  delisted: boolean
  automaticDemandStopped: boolean
  delistedDemandAdjustment: MpsQuantity
  shipmentReference: MpsQuantity
  expectedShipment: MpsQuantity
  dailyShipment: MpsQuantity
  dailyShipmentCalculation: number
  dailyShipmentIssue: string | null
  rawOpeningInventory: MpsQuantity
  rawProjectedClosing: MpsQuantity
  inventoryIssues: MpsInventoryIssue[]
  inventoryTarget: MpsInventoryTargetResult
  turnoverPolicy: MpsTurnoverPolicy
  safetyDaysSource: 'target-turnover-days' | 'manual-turnover-days' | 'missing-turnover-days-zero' | 'base-policy' | 'rule' | 'missing'
  evaluation: 'unconstrained'
  nextMonthDemand: MpsQuantity
  nextMonth: string
  nextMonthDays: number
  requiredProduction: MpsQuantity
  projectedClosing: MpsQuantity
  requiredProductionTons: MpsQuantity
  productionDays: MpsQuantity
  reportLayers: MpsShareLayers
  rawHistoryLayers?: Pick<MpsShareLayers, 'groupShare' | 'skuShare' | 'baseShare' | 'product'>
  historyLayers: MpsShareLayers
  layerMissing: string[]
  systemShare: MpsQuantity
  splitBasis: 'report-history-average' | 'history-only-zero-report' | 'scope-source-fallback'
  fallback: boolean
  coefficientFallback: string[]
  groupShare: MpsQuantity
  id: string
  month: string
  reportQuantity: MpsQuantity
  historyQuantity: MpsQuantity
  historyReferenceQuantity: MpsQuantity
  historyOwnQuantity: MpsQuantity
  historyOwnCalculationQuantity: MpsQuantity
  historyReferenceCalculationQuantity: MpsQuantity
  historyOwnRows: number
  historyReferenceRows: number
  historyAudit: MpsHistoryAudit
  reportShare: MpsQuantity
  historyShare: MpsQuantity
  share: MpsQuantity
  demand: MpsQuantity
  systemDemand: MpsQuantity
  quantityAdjusted: boolean
  openingInventory: MpsQuantity
  safetyDays: MpsQuantity
  baseSafetyDays: MpsQuantity
  targetInventory: MpsQuantity
  targetInventoryMissing: ('safety-days-missing' | 'next-month-demand-missing' | 'invalid-target-inventory')[]
  monthlyCapacity: MpsQuantity
  load: MpsQuantity
  mainPlan: MpsQuantity
  gap: MpsQuantity
  transfer: MpsQuantity
  capacities: MpsCapacity[]
  missing: Record<string, string[]>
}

const finite = (value: MpsQuantity): value is number => value !== null && Number.isFinite(value) && Math.abs(value) <= Number.MAX_SAFE_INTEGER
const quantity = (rows: { quantity: MpsQuantity }[], signed = false): MpsQuantity =>
  rows.length && rows.every(row => finite(row.quantity) && (signed || row.quantity >= 0)) ? safe(rows.reduce((sum, row) => sum + (row.quantity ?? 0), 0)) : null
const safe = (value: number): MpsQuantity => (Number.isFinite(value) && Math.abs(value) <= Number.MAX_SAFE_INTEGER ? value : null)
const key = (product: Pick<MpsProduct, 'base' | 'code'>) => JSON.stringify([product.base, product.code])
export function previousFiscalYear(month: string) {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw Error('评估月份无效')
  const startYear = Number(month.slice(0, 4)) - (Number(month.slice(5)) >= 7 ? 1 : 2)
  return { start: `${startYear}-07-01`, end: `${startYear + 1}-06-30` }
}
const monthOffset = (month: string, offset: number) => {
  const date = new Date(`${month}-01T00:00:00Z`)
  date.setUTCMonth(date.getUTCMonth() + offset)
  return date.toISOString().slice(0, 7)
}
const daysInMonth = (month: string) => {
  const date = new Date(`${month}-01T00:00:00Z`)
  date.setUTCMonth(date.getUTCMonth() + 1, 0)
  return date.getUTCDate()
}
const periodKey = (row: Pick<MpsQuantityRow, 'month' | 'base' | 'code'>) => JSON.stringify([row.month, row.base, row.code])
function groupBy<T>(rows: T[], keyOf: (row: T) => string) {
  const result = new Map<string, T[]>()
  for (const row of rows) {
    const id = keyOf(row)
    const group = result.get(id)
    if (group) group.push(row)
    else result.set(id, [row])
  }
  return result
}

const historyCodes = (product: Pick<MpsProduct, 'code' | 'historyCode'>) => [...new Set([product.code, product.historyCode || product.code])]

export function mpsAvailableInventory(
  row: Pick<MpsWorkflowRow, 'openingInventory' | 'existingProductionInbound' | 'existingInTransitInbound' | 'existingTransferIn' | 'existingTransferOut'>
): MpsQuantity {
  const values = [row.openingInventory, row.existingProductionInbound, row.existingInTransitInbound, row.existingTransferIn, row.existingTransferOut]
  return values.every(finite)
    ? safe(
        (row.openingInventory ?? 0) + (row.existingProductionInbound ?? 0) + (row.existingInTransitInbound ?? 0) + (row.existingTransferIn ?? 0) - (row.existingTransferOut ?? 0)
      )
    : null
}
export function mpsExpectedShipment(row: Pick<MpsWorkflowRow, 'automaticDemandStopped' | 'demand'>): MpsQuantity {
  return row.automaticDemandStopped ? 0 : row.demand
}

export function computeMpsWorkflow(input: MpsWorkflowInput) {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(input.context.month)) throw Error('评估月份无效')
  if (input.products.some(row => row.category.trim() === '粽子' || row.series?.trim() === '粽子')) {
    input = { ...input, products: input.products.filter(row => row.category.trim() !== '粽子' && row.series?.trim() !== '粽子') }
  }
  const adjustmentIssues: string[] = []
  const months = Array.from({ length: 4 }, (_, offset) => monthOffset(input.context.month, offset))
  const calendarDays = new Map(months.map(month => [month, daysInMonth(month)]))
  const resolvedRules = resolveMpsRules(input, months.slice(0, 3))
  const reportIndex = groupBy(input.report, periodKey)
  const historyRates = input.historyRatios && historyRatioLookup(input.historyRatios)
  const historyPool = historicalPool(input.products)
  const historyIndex = groupBy(input.history.filter(historyPool.includes), periodKey)
  const classifyHistory = historyClassification(input.context.month, input.historyPeriods ?? [], input.historyAsOfMonth, historyPool.includes)
  const coefficientKey = (row: Pick<MpsProduct, 'base' | 'code' | 'historyCode'>, source: 'report' | 'history' = 'report') =>
    periodKey({ base: row.base, code: source === 'history' ? row.historyCode || row.code : row.code, month: input.context.month })
  const missingReport = new Set(input.report.filter(row => row.missingAsZero).map(periodKey))
  const indexedWeights = groupBy(input.unitWeights ?? [], key)
  const openingIndex = groupBy(input.openingInventory, key)
  const movementIndex = groupBy(input.inventoryMovements ?? [], periodKey)
  const delistedIndex = new Map((input.delistedProducts ?? []).map(row => [key(row), row]))
  const capacityIndex = groupBy(input.capacities, key)
  const daysIndex = groupBy(input.constraints.safetyDays, row => row.base)
  const inventoryTarget = inventoryTargetIndex(input.inventoryTargets ?? [], input.inventoryTargetVersion, input.inventoryTargetIssues, input.inventoryTargetPriority)
  const turnoverPolicy = inventoryTurnoverIndex(
    input.inventoryTargets ?? [],
    [input.inventoryTurnoverMonth ?? input.context.month],
    input.inventoryTargetVersion,
    input.inventoryTargetIssues,
    input.inventoryTargetPriority
  )
  const manualTurnoverIndex = groupBy(input.constraints.turnoverDays ?? [], key)
  const productIndex = groupBy(input.products, key)
  const products = [...productIndex.values()].map(([product]) => product)
  const conflictingProducts = new Set(
    [...productIndex]
      .filter(
        ([, entries]) =>
          new Set(
            entries.map(product =>
              JSON.stringify([
                product.name,
                product.category,
                product.group,
                product.series,
                product.historyCode || '',
                product.historyFactor === undefined ? 1 : product.historyFactor
              ])
            )
          ).size > 1
      )
      .map(([id]) => id)
  )
  const productsByMonth = new Map(
    months.slice(0, 3).map(month => [
      month,
      input.productMonths === undefined
        ? products.filter(product => product.base && product.code)
        : [...groupBy(input.productMonths, row => periodKey(row)).values()]
            .map(([assignment]) => assignment)
            .filter(row => row.month === input.context.month)
            .flatMap(assignment => {
              const matches = assignment.base && assignment.code ? (productIndex.get(key(assignment)) ?? []) : []
              return matches.slice(0, 1).map(product => ({ ...product, base: assignment.base }))
            })
    ])
  )
  const monthlyProductIndexes = new Map([...productsByMonth].map(([month, products]) => [month, groupBy(products, key)]))
  const monthlyHistoryIndexes = new Map(
    [...productsByMonth].map(([month, products]) => [
      month,
      groupBy(
        products.flatMap(product => historyCodes(product).map(code => ({ ...product, code }))),
        key
      )
    ])
  )
  const catalogByCode = groupBy(input.products, row => row.code)
  const excludedSources: (MpsQuantityRow & { source: 'report' | 'history'; reason: string })[] = []
  const unmatchedReportCategories = new Set<string>()
  const month = input.context.month
  const productDomain = monthlyProductIndexes.get(month)
  const historyDomain = monthlyHistoryIndexes.get(month)
  for (const source of ['report', 'history'] as const) {
    for (const fact of input[source]) {
      if (fact.month !== month) continue
      const id = key(fact)
      if (source === 'history' ? historyPool.includes(fact) && historyDomain?.has(id) : productDomain?.has(id)) continue
      excludedSources.push({ ...fact, source, reason: !fact.base ? '源记录缺基地' : '物料编码未对应当前产品明细或指定基地' })
      if (source === 'history') continue
      const categories = new Set((catalogByCode.get(fact.code) ?? []).map(product => product.category).filter(Boolean))
      const category = categories.size === 1 ? [...categories][0] : categories.size === 0 ? (fact.category ?? '') : ''
      unmatchedReportCategories.add(category)
    }
  }
  const scopeIssues = [...unmatchedReportCategories].map(category => `${month} ${category || '分类未知'} 源明细不在当前产品明细范围，已单列且未参与占比`)
  const categories = [...new Set(input.products.map(row => row.category).filter(category => category.trim().length > 0))]
  const excludedCategoryDemand = input.categoryDemand
    .filter(row => !categories.includes(row.category))
    .map(row => ({ ...row, reason: '大类不在当前产品列表范围，已单列且未参与计算' }))
  scopeIssues.push(...excludedCategoryDemand.map(row => `${row.month} ${row.category || '分类未知'} ${row.reason}`))
  const categoryRows = months.flatMap(month =>
    categories.map(category => {
      const matches = input.categoryDemand.filter(row => row.month === month && row.category === category)
      const effectiveQuantity = matches.length === 1 ? quantity(matches) : null
      const baseline = matches.length === 1 ? matches[0].systemQuantity : undefined
      const systemQuantity = baseline === undefined ? effectiveQuantity : quantity([{ quantity: baseline }])
      const edits = (input.adjustments?.categoryDemand ?? []).filter(row => row.month === month && row.category === category)
      if (edits.length) adjustmentIssues.push(`${month} ${category} 历史上层修正冲突，未参与计算，请归档后按基地SKU修正`)
      const value = effectiveQuantity
      return {
        month,
        category,
        quantity: value,
        systemQuantity,
        unallocatedQuantity: null as MpsQuantity,
        adjusted: value !== systemQuantity,
        missing: value === null ? ['缺大类需求，本月有效值不可用'] : []
      }
    })
  )
  const applyQuantityEdits = (category: (typeof categoryRows)[number], group: MpsWorkflowRow[]) => {
    const edits = (input.adjustments?.quantities ?? []).filter(edit => edit.month === category.month && edit.category === category.category)
    if (edits.some(edit => edit.kind === 'group' || edit.kind === 'sku')) adjustmentIssues.push(`${category.month} ${category.category} 历史上层修正须归档`)
    if (!edits.some(edit => edit.kind !== 'group' && edit.kind !== 'sku')) return
    const quantities = adjustedQuantities(group, edits)
    if (!quantities) {
      adjustmentIssues.push(`${category.month} ${category.category} 数量调整拒绝：范围无有效SKU、拆分依据不完整、调整重复或数量无效`)
      return
    }
    let updated = false
    for (const row of group) {
      const adjusted = quantities.get(row.id)
      if (adjusted === undefined) continue
      if (row.delisted) {
        row.delistedDemandAdjustment = adjusted
        continue
      }
      row.demand = adjusted
      row.quantityAdjusted = true
      row.missing.demand = []
      updated = true
    }
    if (!updated) return
    category.quantity = quantity(group.map(row => ({ quantity: row.demand })))
    category.adjusted = true
    category.missing = category.quantity === null ? ['基地SKU需求存在缺项，完整合计未知'] : []
  }
  const rows: MpsWorkflowRow[] = months.slice(0, 3).flatMap((month, monthIndex) =>
    (productsByMonth.get(month) ?? []).map(product => {
      const historyClassification = classifyHistory(product)
      const coefficient = coefficientKey(product)
      const identity = key(product)
      const reportQuantity = quantity(reportIndex.get(coefficient) ?? [])
      const ownHistory = historyIndex.get(coefficient) ?? []
      const replacementHistory = product.historyCode && product.historyCode !== product.code ? (historyIndex.get(coefficientKey(product, 'history')) ?? []) : []
      const historyOwnQuantity = quantity(ownHistory)
      const historyReferenceQuantity = replacementHistory.length
        ? quantity(replacementHistory)
        : product.historyCode && product.historyCode !== product.code
          ? null
          : historyOwnQuantity
      const replacement = Boolean(product.historyCode && product.historyCode !== product.code && historyPool.includes({ ...product, code: product.historyCode }))
      const historyFactor = replacement ? (product.historyFactor === undefined ? 1 : product.historyFactor) : 1
      const validHistoryFactor = !replacement || (finite(historyFactor) && historyFactor >= 0)
      const historyMissing = [
        ...(!ownHistory.length ? ['缺上一财年自身发货数量，计算用值补0'] : []),
        ...(product.historyCode && product.historyCode !== product.code && !replacementHistory.length ? ['缺上一财年替换品发货数量，计算用值补0'] : []),
        ...(ownHistory.length && historyOwnQuantity === null ? ['自身历史发货数量缺失或无效'] : []),
        ...(replacementHistory.length && historyReferenceQuantity === null ? ['替换品历史发货数量缺失或无效'] : []),
        ...(!validHistoryFactor ? ['替换系数缺失、冲突或无效'] : [])
      ]
      const knownHistory = (entries: MpsQuantityRow[]) => safe(entries.reduce((sum, row) => sum + (finite(row.quantity) && row.quantity >= 0 ? row.quantity : 0), 0))
      const historyOwnCalculationQuantity = knownHistory(ownHistory)
      const historyReferenceCalculationQuantity = knownHistory(replacementHistory)
      const totalHistory =
        !validHistoryFactor || historyOwnCalculationQuantity === null || historyReferenceCalculationQuantity === null
          ? null
          : historyOwnCalculationQuantity + historyReferenceCalculationQuantity * (historyFactor ?? 0)
      const historyQuantity = finite(totalHistory) ? totalHistory : null
      if (!historyMissing.length && historyQuantity === null) historyMissing.push('自身与替换品历史合计超出可靠计算范围')
      const openingRows = openingIndex.get(identity) ?? []
      const openingInventory = month === input.context.month ? quantity(openingRows, true) : null
      const rawOpeningInventory =
        month === input.context.month
          ? quantity(
              openingRows.map(row => ({ quantity: row.rawQuantity === undefined ? row.quantity : row.rawQuantity })),
              true
            )
          : null
      const movements = movementIndex.get(periodKey({ base: product.base, code: product.code, month })) ?? []
      const movement = (field: 'productionInbound' | 'inTransitInbound' | 'transferIn' | 'transferOut') =>
        movements.length
          ? quantity(
              movements.map(row => ({ quantity: row[field] })),
              true
            )
          : null
      const days = daysIndex.get(product.base) ?? []
      const sourceTarget = inventoryTarget({ base: product.base, code: product.code, month })
      const baseSafetyDays = days.length === 1 && finite(days[0].days) && days[0].days >= 0 ? days[0].days : null
      const turnover = turnoverPolicy(product)
      const manual = manualTurnoverIndex.get(identity) ?? []
      const manualDays = manual.length === 1 && finite(manual[0].days) && manual[0].days >= 0 ? manual[0].days : null
      const maintainedDays = turnover.sourceDays ?? manualDays
      const defaultToZero =
        maintainedDays === null &&
        input.requireSourceTurnoverDays &&
        input.missingTurnoverDaysAsZero &&
        turnover.attempts.length > 0 &&
        turnover.attempts.every(({ status }) => status === 'missing-record' || status === 'missing-days')
      const policyDays = maintainedDays ?? (defaultToZero ? 0 : input.requireSourceTurnoverDays ? null : baseSafetyDays)
      const safetyDays = input.requireSourceTurnoverDays && policyDays === null ? null : ruleSafetyDays(policyDays, { ...product, month }, resolvedRules.rules)
      const safetyDaysSource =
        safetyDays !== policyDays
          ? 'rule'
          : turnover.sourceDays !== null
            ? 'target-turnover-days'
            : manualDays !== null
              ? 'manual-turnover-days'
              : defaultToZero
                ? 'missing-turnover-days-zero'
                : !input.requireSourceTurnoverDays && baseSafetyDays !== null
                  ? 'base-policy'
                  : 'missing'
      const delisted = delistedIndex.get(identity)
      const validDaily = delisted?.dailyShipment != null && finite(delisted.dailyShipment) && delisted.dailyShipment >= 0
      const capacities = (capacityIndex.get(identity) ?? []).map(row => ({ ...row, missing: [...row.missing] }))
      return {
        ...product,
        existingProductionInbound: movement('productionInbound'),
        existingInTransitInbound: movement('inTransitInbound'),
        existingTransferIn: movement('transferIn'),
        existingTransferOut: movement('transferOut'),
        delisted: delistedIndex.has(identity),
        automaticDemandStopped: false,
        delistedDemandAdjustment: null,
        shipmentReference: null,
        expectedShipment: null,
        dailyShipment: delisted?.dailyShipment ?? null,
        dailyShipmentCalculation: 0,
        dailyShipmentIssue: delisted ? (delisted.dailyShipmentIssue ?? (validDaily ? null : '截止日近30天日均发货缺失或无效')) : null,
        id: JSON.stringify([month, product.base, product.group, product.code]),
        month,
        reportQuantity,
        historyQuantity,
        historyReferenceQuantity,
        historyOwnQuantity,
        historyOwnCalculationQuantity,
        historyReferenceCalculationQuantity,
        historyOwnRows: ownHistory.length,
        historyReferenceRows: replacementHistory.length,
        historyAudit: {
          zeroFilled:
            !ownHistory.length ||
            ownHistory.some(row => !finite(row.quantity) || row.quantity < 0) ||
            Boolean(
              product.historyCode &&
              product.historyCode !== product.code &&
              (!replacementHistory.length || replacementHistory.some(row => !finite(row.quantity) || row.quantity < 0))
            ),
          reasons: [...(input.historySourceIssues ?? []), ...historyMissing],
          ...historyClassification,
          classification: (input.historySourceIssues ?? []).length ? '来源异常或其他历史异常' : historyClassification.classification,
          sourceStatus: input.historySourceStatus ?? 'unread'
        },
        evaluation: 'unconstrained',
        nextMonthDemand: null,
        nextMonth: months[monthIndex + 1],
        nextMonthDays: calendarDays.get(months[monthIndex + 1])!,
        requiredProduction: null,
        projectedClosing: null,
        requiredProductionTons: null,
        productionDays: null,
        layerMissing: [],
        systemShare: null,
        splitBasis: 'report-history-average',
        fallback: false,
        coefficientFallback: [],
        groupShare: null,
        reportLayers: { groupQuantity: null, categoryQuantity: null, skuQuantity: null, baseQuantity: null, groupShare: null, skuShare: null, baseShare: null, product: null },
        historyLayers: { groupQuantity: null, categoryQuantity: null, skuQuantity: null, baseQuantity: null, groupShare: null, skuShare: null, baseShare: null, product: null },
        reportShare: null,
        historyShare: null,
        share: null,
        demand: null,
        systemDemand: null,
        quantityAdjusted: false,
        openingInventory: openingInventory === null ? null : Math.max(0, openingInventory),
        rawOpeningInventory,
        rawProjectedClosing: null,
        inventoryIssues:
          rawOpeningInventory !== null && rawOpeningInventory < 0
            ? [{ metric: 'openingInventory', rawValue: rawOpeningInventory, calculationValue: 0, reason: '原始期初库存为负，原因待核；计算用值归0' }]
            : [],
        safetyDays,
        baseSafetyDays,
        inventoryTarget: sourceTarget,
        turnoverPolicy: turnover,
        safetyDaysSource,
        targetInventory: null,
        targetInventoryMissing: [],
        monthlyCapacity: null,
        load: null,
        mainPlan: null,
        gap: null,
        transfer: null,
        capacities,
        missing: {
          reportQuantity: reportQuantity === null ? ['缺本期销售提报数量'] : [],
          historyQuantity: historyMissing,
          reportShare: [],
          historyShare: [],
          share: [],
          demand: [],
          openingInventory: openingInventory === null ? [month === input.context.month ? '缺上月预计月末结存' : '依赖上月主计划与期末库存'] : [],
          safetyDays: safetyDays === null ? ['缺有效目标周转天数，请在待补表人工补充'] : [],
          targetInventory: ['安全库存公式与工作日口径待确认'],
          monthlyCapacity: [...(capacities.length ? [] : ['缺本基地单品源产能']), '工作日、产线归属及件吨换算待确认'],
          load: ['月产能与负荷规则待确认'],
          mainPlan: ['主计划计算规则待确认'],
          gap: ['依赖主计划及可用月产能'],
          transfer: ['调拨方向与分配规则待确认']
        }
      }
    })
  )
  const splitCategory = (category: (typeof categoryRows)[number], group: MpsWorkflowRow[], options: { reportRatios: MpsReportRatio[]; adjustmentIssues: string[] }) => {
    if (!group.length) return
    const materialGroups = groupBy(group, row => row.group)
    const skuGroups = new Map([...materialGroups].map(([name, entries]) => [name, groupBy(entries, row => row.code)]))
    const duplicate = group.some(row => conflictingProducts.has(key(row)) || conflictingProducts.has(key({ code: row.code, base: '' })))
    const identityMissing = group.some(row => !row.base || !row.code || !row.category || !row.group)
    const reported = new Set<MpsWorkflowRow>()
    const missingAsZero = new Set<MpsWorkflowRow>()
    for (const row of group) {
      const id = coefficientKey(row)
      if (reportIndex.has(id)) reported.add(row)
      if (missingReport.has(id)) missingAsZero.add(row)
    }
    const hasCoefficient = (row: MpsWorkflowRow, source: 'report' | 'history') => source === 'history' || reported.has(row)
    let zeroReportCategory = false
    for (const source of ['report', 'history'] as const) {
      const field = source === 'report' ? 'reportQuantity' : 'historyQuantity'
      const shareField = source === 'report' ? 'reportShare' : 'historyShare'
      const entries = group.filter(row => hasCoefficient(row, source))
      const total = quantity(entries.map(row => ({ quantity: row[field] })))
      const issues = [
        ...input.sourceIssues[source],
        ...(source === 'history' ? (input.historySourceIssues ?? []) : []),
        ...(source === 'history' && ['partial', 'failed', 'unread'].includes(input.historySourceStatus ?? '') ? ['历史来源未完整读取'] : []),
        ...(identityMissing ? ['缺基地、物料组或产品分类，拆分范围不完整'] : []),
        ...(duplicate ? ['同基地SKU产品分类、替换关系或系数冲突'] : []),
        ...(total === null ? ['同大类明细数量不完整'] : [])
      ]
      if (source === 'report' && total === 0 && !issues.length && group.every(row => row.reportQuantity === 0)) zeroReportCategory = true
      if (total === 0) issues.push('同大类合计为0，占比未定义')
      const groupTotals = new Map(
        [...materialGroups].map(([name, entries]) => [name, quantity(entries.filter(row => hasCoefficient(row, source)).map(row => ({ quantity: row[field] })))])
      )
      const skuTotals = new Map(
        [...skuGroups].map(([name, codes]) => [
          name,
          new Map([...codes].map(([code, entries]) => [code, quantity(entries.filter(row => hasCoefficient(row, source)).map(row => ({ quantity: row[field] })))]))
        ])
      )
      const largestGroup = [...groupTotals].filter((entry): entry is [string, number] => entry[1] !== null).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'en'))[0]?.[0]
      const largestShare =
        !issues.length && total !== null && total > 0
          ? 1 - [...groupTotals].filter(([name, value]) => name !== largestGroup && value !== null).reduce((sum, [, value]) => sum + (value ?? 0) / total, 0)
          : null
      for (const row of group) {
        row.missing[shareField] = [...issues, ...(row[field] === null ? ['本来源缺当前基地物料记录或数量'] : [])]
        row[shareField] = !row.missing[shareField].length && total !== null && row[field] !== null ? row[field] / total : null
        const groupTotal = groupTotals.get(row.group) ?? null
        const skuTotal = skuTotals.get(row.group)?.get(row.code) ?? null
        const groupShare = !issues.length && total !== null && total > 0 && groupTotal !== null ? (row.group === largestGroup ? largestShare : groupTotal / total) : null
        const skuShare = !issues.length && groupTotal !== null && groupTotal > 0 && skuTotal !== null ? skuTotal / groupTotal : null
        const baseShare = !issues.length && skuTotal !== null && skuTotal > 0 && row[field] !== null ? row[field] / skuTotal : null
        row[source === 'report' ? 'reportLayers' : 'historyLayers'] = {
          groupQuantity: issues.length ? null : groupTotal,
          categoryQuantity: issues.length ? null : total,
          skuQuantity: issues.length ? null : skuTotal,
          baseQuantity: row[field],
          groupShare,
          skuShare,
          baseShare,
          product: groupShare !== null && skuShare !== null && baseShare !== null ? groupShare * skuShare * baseShare : null
        }
      }
    }
    if (!duplicate && !identityMissing && !input.sourceIssues.report.length) applyReportFallback(group, options.reportRatios)
    if (historyRates) {
      for (const row of group) {
        const rates = historyRates(row)
        row.rawHistoryLayers = rates
        row.historyLayers = { ...row.historyLayers, ...rates }
        row.historyShare = rates.product
        row.missing.historyShare = rates.product === null ? ['财年占比表缺少有效层级或同一层级有冲突'] : []
      }
    }
    applyHistoryZeroShares(materialGroups.values(), !input.historySourceIssues?.length && (input.historySourceStatus === undefined || input.historySourceStatus === 'ready'))
    for (const source of ['report', 'history'] as const) {
      const share = source === 'report' ? 'reportShare' : 'historyShare'
      const layers = source === 'report' ? 'reportLayers' : 'historyLayers'
      const unavailable = (row: MpsWorkflowRow) =>
        source === 'report'
          ? missingAsZero.has(row) || (!reported.has(row) && row.reportShare === null)
          : !historyRates && !row.historyAudit.shareZeroed && row.historyOwnQuantity === null && row.historyReferenceQuantity === null
      for (const codes of skuGroups.values()) {
        const missingGroup = [...codes.values()].every(rows => rows.every(unavailable))
        for (const rows of codes.values()) {
          const missingSku = rows.every(unavailable)
          for (const row of rows.filter(unavailable)) {
            row[share] = null
            row[layers].product = null
            row[layers].baseShare = null
            if (missingSku) row[layers].skuShare = null
            if (missingGroup) row[layers].groupShare = null
            if (!row.missing[share].length) row.missing[share] = [source === 'history' ? '缺有效历史发货记录' : '缺有效提报记录']
          }
        }
      }
    }
    const canUseSourceFallback = !duplicate && !identityMissing && !(input.sourceIssues.report.length && input.sourceIssues.history.length)
    const sourceFallback =
      canUseSourceFallback && (!zeroReportCategory || group.some(row => row.historyShare === null)) ? splitSourceFallback(group, row => missingAsZero.has(row)) : null
    for (const row of group) {
      if (zeroReportCategory) {
        row.reportShare = 0
        row.missing.reportShare = []
      }
      row.splitBasis = zeroReportCategory ? 'history-only-zero-report' : 'report-history-average'
      row.missing.share = [...new Set([...row.missing.reportShare, ...row.missing.historyShare])]
      row.systemShare = row.missing.share.length
        ? null
        : zeroReportCategory
          ? row.historyShare
          : row.reportShare !== null && row.historyShare !== null
            ? (row.reportShare + row.historyShare) / 2
            : null
      row.share = row.systemShare
      row.groupShare = zeroReportCategory
        ? row.historyLayers.groupShare
        : row.reportLayers.groupShare !== null && row.historyLayers.groupShare !== null
          ? (row.reportLayers.groupShare + row.historyLayers.groupShare) / 2
          : null
      const fallback = sourceFallback?.get(row)
      if (fallback) {
        if (fallback.sources.length) row.splitBasis = 'scope-source-fallback'
        row.coefficientFallback = [...row.coefficientFallback, ...fallback.sources]
        row.systemShare = fallback.share
        row.share = fallback.share
        row.groupShare = fallback.groupShare
        if (fallback.share > 0) row.missing.share = []
      }
      if ((zeroReportCategory ? [row.historyLayers] : [row.reportLayers, row.historyLayers]).some(layer => layer.skuShare === null || layer.baseShare === null))
        row.layerMissing = ['中间分母为0或来源不完整，分层连乘未定义；完整大类中的真实零数量仍保留零占比']
    }
    for (const materialGroup of materialGroups.values()) {
      const codes = [...groupBy(materialGroup, row => row.code).entries()]
      const ranked = codes
        .map(([code, entries]) => ({
          code,
          value: quantity(entries.filter(row => !row.delisted && !row.historyAudit.shareZeroed).map(row => ({ quantity: row.historyQuantity })))
        }))
        .filter(row => row.value !== null && row.value > 0)
      const complete = ranked.every(row => row.value !== null) && materialGroup.every(row => row.historyShare !== null)
      const top = complete ? ranked.sort((a, b) => (b.value ?? 0) - (a.value ?? 0) || a.code.localeCompare(b.code, 'en'))[0] : undefined
      const fallback = materialGroup.filter(row => row.code === top?.code && !row.delisted && !row.historyAudit.shareZeroed)
      fallback.forEach(row => {
        row.fallback = true
      })
      const edits = (input.adjustments?.shares ?? []).filter(edit => materialGroup.some(row => row.id === edit.rowId))
      const edited = new Map<string, number>()
      let valid = true
      for (const edit of edits) {
        if (edited.has(edit.rowId) || !finite(edit.share) || edit.share < 0 || edit.share > 1) valid = false
        edited.set(edit.rowId, edit.share)
      }
      const groupShare = materialGroup[0]?.groupShare ?? null
      if (edits.length && (!complete || groupShare === null || materialGroup.some(row => row.systemShare === null))) valid = false
      const candidates = fallback.filter(row => !edited.has(row.id))
      const fixed = materialGroup.filter(row => !candidates.includes(row))
      const fixedTotal = fixed.length ? quantity(fixed.map(row => ({ quantity: edited.get(row.id) ?? row.systemShare }))) : 0
      const residual = groupShare !== null && fixedTotal !== null ? groupShare - fixedTotal : null
      if (residual === null || residual < -1e-12 || (!candidates.length && Math.abs(residual) > 1e-12)) valid = false
      const weights = candidates.map(row => row.systemShare)
      const weightTotal = weights.length ? quantity(weights.map(value => ({ quantity: value }))) : 0
      if (candidates.length && (weightTotal === null || (weightTotal === 0 && residual !== 0))) valid = false
      if ((!sourceFallback || edits.length) && valid && residual !== null && weightTotal !== null) {
        for (const row of fixed) row.share = edited.get(row.id) ?? row.systemShare
        candidates.forEach((row, index) => {
          row.share = weightTotal === 0 ? 0 : (Math.max(0, residual) * (weights[index] ?? 0)) / weightTotal
        })
      } else if (edits.length && !valid) options.adjustmentIssues.push(`${category.month} ${materialGroup[0]?.group} 占比调整拒绝：来源不完整、重复或会产生负托底`)
    }
    for (const row of group) {
      row.missing.demand = category.quantity === 0 ? [] : [...category.missing, ...row.missing.share]
      row.demand = category.quantity === 0 ? 0 : category.quantity !== null && row.share !== null ? safe(category.quantity * row.share) : null
      row.systemDemand = category.systemQuantity === 0 ? 0 : category.systemQuantity !== null && row.systemShare !== null ? safe(category.systemQuantity * row.systemShare) : null
      if (row.demand === null && !row.missing.demand.length) row.missing.demand.push('需求超出可靠计算范围')
    }
    const totalShare = quantity(group.map(row => ({ quantity: row.share })))
    if (category.quantity !== null && totalShare !== null && Math.abs(totalShare - 1) <= 1e-8 && group.every(row => row.demand !== null)) {
      const last = group.findLast(row => row.fallback && row.share !== 0) ?? group.findLast(row => row.share !== 0) ?? group[group.length - 1]
      last.demand = safe(category.quantity - group.filter(row => row !== last).reduce((sum, row) => sum + (row.demand ?? 0), 0))
    }
  }
  const rowsByMonth = new Map([...groupBy(rows, row => row.month)].map(([month, entries]) => [month, groupBy(entries, row => row.category)]))
  for (const category of categoryRows) {
    const members = rowsByMonth.get(category.month)?.get(category.category) ?? []
    if (!members.length) continue
    const delisted = members.filter(row => row.delisted)
    if (delisted.length && category.month === input.context.month) {
      const referenceRows = members.map(row => ({ ...row, missing: { ...row.missing } }))
      splitCategory(category, referenceRows, {
        reportRatios: input.reportRatios ?? [],
        adjustmentIssues: []
      })
      const references = new Map(referenceRows.map(row => [row.id, row.demand]))
      for (const row of delisted) row.shipmentReference = references.get(row.id) ?? null
    }
    splitCategory(
      category,
      members.filter(row => !row.delisted),
      {
        reportRatios: delisted.length ? [] : (input.reportRatios ?? []),
        adjustmentIssues
      }
    )
    for (const row of delisted) {
      if (historyRates) row.rawHistoryLayers = historyRates(row)
      row.reportShare = 0
      row.historyShare = 0
      row.systemShare = 0
      row.share = 0
      row.demand = 0
      row.systemDemand = 0
      row.missing.demand = []
    }
    applyQuantityEdits(category, members)
  }
  const referenceRows = rows
    .filter(row => row.month === months[2])
    .map(row => {
      const category = categoryRows.find(category => category.month === months[3] && category.category === row.category)
      const systemDemand =
        row.delisted || category?.systemQuantity === 0 ? 0 : category?.systemQuantity != null && row.systemShare !== null ? safe(category.systemQuantity * row.systemShare) : null
      const demand = row.delisted || category?.quantity === 0 ? 0 : category?.quantity != null && row.share !== null ? safe(category.quantity * row.share) : null
      return {
        ...row,
        id: JSON.stringify([months[3], row.base, row.code]),
        month: months[3],
        existingProductionInbound: null,
        existingInTransitInbound: null,
        existingTransferIn: null,
        existingTransferOut: null,
        demand,
        systemDemand,
        quantityAdjusted: false,
        missing: { ...row.missing, demand: demand === null ? ['第四月需求参考缺项'] : [] }
      }
    })
  const referencesByCategory = groupBy(referenceRows, row => row.category)
  for (const category of categoryRows.filter(category => category.month === months[3])) {
    const group = referencesByCategory.get(category.category) ?? []
    applyQuantityEdits(category, group)
  }
  for (const row of [...rows, ...referenceRows]) {
    if (!row.delisted || row.quantityAdjusted || row.month !== input.context.month) row.shipmentReference = row.demand
    if (!row.delisted) continue
    row.systemDemand = 0
    row.automaticDemandStopped = true
    row.demand = 0
    row.missing.demand = []
  }
  for (const category of categoryRows) {
    const members = category.month === months[3] ? (referencesByCategory.get(category.category) ?? []) : (rowsByMonth.get(category.month)?.get(category.category) ?? [])
    if (members.some(row => row.delisted) && (members.every(row => row.delisted) || members.some(row => row.quantityAdjusted))) {
      category.quantity = quantity(members.map(row => ({ quantity: row.demand })))
      category.systemQuantity = quantity(members.map(row => ({ quantity: row.systemDemand })))
      category.adjusted = true
      category.missing = category.quantity === null ? ['基地SKU需求存在缺项，完整合计未知'] : []
    }
    const allocated = members.reduce((sum, row) => sum + (row.demand ?? 0), 0)
    category.unallocatedQuantity = category.quantity === null ? null : Math.max(0, category.quantity - allocated)
    if (category.unallocatedQuantity !== null && category.unallocatedQuantity > 1e-8) category.missing.push(`尚有${category.unallocatedQuantity}件大类需求未分配`)
    if (!category.adjusted) continue
    const demandByGroup = new Map([...groupBy(members, row => row.group)].map(([name, entries]) => [name, quantity(entries.map(row => ({ quantity: row.demand })))]))
    for (const row of members) {
      row.share = row.automaticDemandStopped ? 0 : category.quantity === null || row.demand === null ? null : category.quantity === 0 ? 0 : row.demand / category.quantity
      const groupTotal = demandByGroup.get(row.group) ?? null
      row.groupShare = category.quantity === null || groupTotal === null ? null : category.quantity === 0 ? 0 : groupTotal / category.quantity
    }
  }
  const daysByBase = new Map<string, Map<string, MpsQuantity>>()
  const productionDays = (base: string, month: string) => {
    let byMonth = daysByBase.get(base)
    if (!byMonth) {
      byMonth = new Map()
      daysByBase.set(base, byMonth)
    }
    const known = byMonth.get(month)
    if (known !== undefined) return known
    const matches = (input.productionDays ?? []).filter(row => row.base === base && row.month === month)
    const value = matches[0]?.days ?? null
    const days = ruleProductionDays(
      matches.length === 1 && finite(value) && value >= 0 && value <= (calendarDays.get(month) ?? daysInMonth(month)) ? value : null,
      base,
      month,
      resolvedRules.rules
    )
    byMonth.set(month, days)
    return days
  }
  const rowIndex = groupBy([...rows, ...referenceRows], periodKey)
  for (const row of rows) {
    const nextMonth = row.nextMonth
    const nextRow = rowIndex.get(periodKey({ month: nextMonth, base: row.base, code: row.code }))?.[0]
    const nextCategory = categoryRows.find(candidate => candidate.month === nextMonth && candidate.category === row.category)
    row.nextMonthDemand = nextRow
      ? nextRow.demand
      : row.month === months[2] && nextCategory?.quantity === 0
        ? 0
        : row.month === months[2] && nextCategory?.quantity !== null && nextCategory?.quantity !== undefined && row.share !== null
          ? safe(nextCategory.quantity * row.share)
          : null
    row.targetInventory =
      row.safetyDays === 0 ? 0 : row.safetyDays !== null && row.nextMonthDemand !== null ? safe((row.safetyDays * row.nextMonthDemand) / row.nextMonthDays) : null
    row.targetInventoryMissing =
      row.targetInventory === null
        ? [...(row.safetyDays === null ? ['safety-days-missing' as const] : []), ...(row.nextMonthDemand === null ? ['next-month-demand-missing' as const] : [])]
        : []
    if (row.targetInventory === null && !row.targetInventoryMissing.length) row.targetInventoryMissing.push('invalid-target-inventory')
    row.missing.targetInventory = row.targetInventoryMissing.map(reason =>
      reason === 'safety-days-missing'
        ? `${row.base} ${row.code} 缺目标周转天数，请人工补充`
        : reason === 'next-month-demand-missing'
          ? `${nextMonth} 缺下月有效需求`
          : '推导目标库存超出有效范围'
    )
    if (row.month !== input.context.month) {
      const previous = rowIndex.get(periodKey({ month: months[months.indexOf(row.month) - 1], base: row.base, code: row.code }))?.[0]
      row.rawOpeningInventory = previous?.projectedClosing ?? null
      row.openingInventory = row.rawOpeningInventory === null ? null : Math.max(0, row.rawOpeningInventory)
    }
    row.missing.openingInventory = row.openingInventory === null ? ['缺上月结存或上月期末参考'] : []
    const available = mpsAvailableInventory(row)
    row.expectedShipment = mpsExpectedShipment(row)
    row.requiredProduction = row.automaticDemandStopped
      ? 0
      : row.demand !== null && row.targetInventory !== null && available !== null
        ? safe(Math.max(0, row.demand + row.targetInventory - available))
        : null
    row.rawProjectedClosing =
      row.requiredProduction !== null && available !== null && row.expectedShipment !== null ? safe(available + row.requiredProduction - row.expectedShipment) : null
    row.projectedClosing = row.rawProjectedClosing === null ? null : Math.max(0, row.rawProjectedClosing)
    if (row.rawProjectedClosing !== null && row.rawProjectedClosing < 0)
      row.inventoryIssues.push({
        metric: 'projectedClosing',
        rawValue: row.rawProjectedClosing,
        calculationValue: 0,
        reason: '库存收支预测为负，原因待核；计算用值归0，原始不足保留'
      })
    row.missing.requiredProduction = row.requiredProduction === null ? ['缺需求、安全库存或期初结存'] : []
    row.missing.projectedClosing =
      row.projectedClosing === null
        ? [
            ...(![row.existingProductionInbound, row.existingInTransitInbound, row.existingTransferIn, row.existingTransferOut].every(finite)
              ? ['既有生产入库、在途入库或调拨计划未确认']
              : []),
            '缺所需生产或库存数据'
          ]
        : []
    row.missing.mainPlan = ['所需生产由需求、库存和已采用规则推导，未生成可执行主计划']
    row.missing.transfer = ['调拨、外协需人工决策，未自动生成']
    row.productionDays = productionDays(row.base, row.month)
    const weights = indexedWeights.get(key(row)) ?? []
    const weight = weights[0]?.tonsPerPiece ?? null
    row.requiredProductionTons =
      row.requiredProduction === 0 ? 0 : weights.length === 1 && finite(weight) && weight > 0 && row.requiredProduction !== null ? safe(row.requiredProduction * weight) : null
    row.missing.requiredProductionTons = row.requiredProductionTons === null ? ['缺明确SKU件吨系数或所需生产，禁止由日产吨/日产件推断重量'] : []
    row.missing.productionDays = row.productionDays === null ? ['缺基地月份显式可用生产天数'] : row.productionDays === 0 ? ['可用生产天数为0，负荷比率未定义'] : []
    row.missing.resourceAssignments = []
    row.missing.monthlyCapacity = ['按唯一资源评估共享产能，不生成SKU可加总月产能']
    row.missing.load = ['负荷及缺口见已配置产能逐资源评估']
    row.missing.gap = ['缺口见已配置产能逐资源评估，SKU缺口未分配']
  }
  const resources = groupBy(input.resources ?? [], resource => resource.id)
  const allocations = input.resourceAssignments ?? []
  const resourcesByBase = groupBy([...resources.values()].flat(), resource => resource.base)
  const assignmentsByRow = groupBy(allocations, periodKey)
  const invalidAssignments = new Map<string, Set<MpsResource['kind'] | 'unknown'>>()
  for (const row of rows) {
    const invalidKinds = new Set<MpsResource['kind'] | 'unknown'>()
    invalidAssignments.set(row.id, invalidKinds)
    const rowAssignments = assignmentsByRow.get(periodKey(row)) ?? []
    const localResources = resourcesByBase.get(row.base) ?? []
    for (const kind of ['tunnel', 'forming'] as const) {
      const candidates = localResources.filter(resource => resource.kind === kind)
      if (kind === 'forming' && !candidates.length) continue
      const assigned = rowAssignments.filter(assignment => candidates.some(resource => resource.id === assignment.resourceId))
      const total = assigned.reduce((sum, assignment) => sum + assignment.share, 0)
      const valid =
        candidates.length > 0 &&
        assigned.length > 0 &&
        assigned.every(assignment => finite(assignment.share) && assignment.share >= 0 && assignment.share <= 1 && resources.get(assignment.resourceId)?.length === 1) &&
        new Set(assigned.map(assignment => assignment.resourceId)).size === assigned.length &&
        Math.abs(total - 1) <= 1e-12
      if (!valid) {
        invalidKinds.add(kind)
        row.missing.resourceAssignments.push(`${kind === 'tunnel' ? '隧道' : '成型机'}资源缺失、重复或未明确分配，不能认定全约束通过`)
      }
    }
    const unknown = rowAssignments.some(assignment => !localResources.some(resource => resource.id === assignment.resourceId))
    if (unknown) {
      invalidKinds.add('unknown')
      row.missing.resourceAssignments.push('资源分配指向未知资源或其他基地')
    }
  }
  const resourceLoads: MpsResourceLoad[] = []
  for (const entries of resources.values()) {
    const resource = entries[0]
    if (!resource) continue
    for (const month of months.slice(0, 3)) {
      const stopped = ruleStopsResource(resource, month, resolvedRules.rules)
      const dailyTons = stopped ? 0 : resource.dailyTons
      const applicable = rows.filter(row => row.base === resource.base && row.month === month)
      const missing: string[] = []
      if (!resource.id || !resource.base || entries.length !== 1) missing.push('资源唯一键缺失或重复')
      if (!stopped && (!finite(dailyTons) || dailyTons <= 0)) missing.push('缺有效资源日产吨数')
      const days = productionDays(resource.base, month)
      if (!stopped && (days === null || days === 0)) missing.push('缺有效基地月份生产天数或天数为0')
      if (!applicable.length) missing.push('资源基地没有本版产品范围')
      for (const row of applicable) {
        const kindLabel = resource.kind === 'tunnel' ? '隧道' : '成型机'
        if (invalidAssignments.get(row.id)?.has(resource.kind) || invalidAssignments.get(row.id)?.has('unknown')) missing.push(`${row.code} 缺有效${kindLabel}资源分配`)
        if (row.requiredProductionTons === null) missing.push(`${row.code} 所需生产吨数未知`)
      }
      const quantities = applicable.map(row => {
        const assigned = (assignmentsByRow.get(periodKey(row)) ?? []).filter(assignment => assignment.resourceId === resource.id)
        const assignedShare = assigned.reduce((sum, assignment) => sum + assignment.share, 0)
        return { quantity: row.requiredProductionTons !== null ? safe(row.requiredProductionTons * assignedShare) : null }
      })
      const allocationComplete =
        Boolean(resource.id && resource.base) &&
        entries.length === 1 &&
        applicable.length > 0 &&
        applicable.every(row => !invalidAssignments.get(row.id)?.has(resource.kind) && !invalidAssignments.get(row.id)?.has('unknown') && row.requiredProductionTons !== null)
      const requiredTons = allocationComplete ? quantity(quantities) : null
      const requiredDays = requiredTons !== null && finite(dailyTons) && dailyTons > 0 ? safe(requiredTons / dailyTons) : null
      const load = !missing.length && requiredDays !== null && days !== null && days > 0 ? safe(requiredDays / days) : null
      const overloadDays = requiredDays !== null && days !== null ? safe(Math.max(0, requiredDays - days)) : null
      const gapTons = stopped
        ? requiredTons
        : requiredTons !== null && days !== null && finite(dailyTons) && dailyTons >= 0
          ? safe(Math.max(0, requiredTons - dailyTons * days))
          : null
      resourceLoads.push({
        ...resource,
        resourceId: resource.id,
        dailyTons,
        month,
        productionDays: days,
        requiredTons,
        requiredDays,
        load,
        overloadDays,
        gapTons,
        status:
          stopped && !missing.length && requiredTons !== null
            ? requiredTons > 0
              ? 'overload'
              : 'normal'
            : load === null
              ? 'unknown'
              : load < 0.9
                ? 'normal'
                : load <= 1.05
                  ? 'warning'
                  : 'overload',
        missing: [...new Set(missing)]
      })
    }
  }
  for (const edit of input.adjustments?.shares ?? []) {
    if (!rows.some(row => row.id === edit.rowId)) adjustmentIssues.push('占比调整不属于本版月份或产品范围')
  }
  for (const edit of input.adjustments?.categoryDemand ?? []) {
    if (!categoryRows.some(row => row.month === edit.month && row.category === edit.category)) adjustmentIssues.push('大类需求调整不属于本版月份或分类范围')
  }
  for (const edit of input.adjustments?.quantities ?? []) {
    if (![...rows, ...referenceRows].some(row => row.month === edit.month && row.category === edit.category)) adjustmentIssues.push('数量调整不属于本版月份或产品范围')
  }
  const demandScope = categoryRows.filter(category => months.slice(0, 3).includes(category.month))
  const categoryScopeIssues = demandScope.flatMap(category => {
    if (rows.some(row => row.month === category.month && row.category === category.category))
      return (category.unallocatedQuantity ?? 0) > 1e-8 ? [`${category.month} ${category.category} 大类需求未全部分配`] : []
    if (category.quantity === null) return [`${category.month} ${category.category} 缺大类需求，完整生产吨数未知`]
    if (category.quantity > 0) return [`${category.month} ${category.category} 缺月度SKU域，大类需求未拆分`]
    return []
  })
  const ruleEvaluations = evaluateMpsRules(resolvedRules, rows, resourceLoads, months.slice(0, 3))
  const blockingRules = ruleEvaluations.filter(
    entry =>
      ['conflict', 'pending', 'draft'].includes(entry.status) &&
      (resolvedRules.rules.some(rule => rule.id === entry.ruleId && (rule.strength === '硬' || rule.accepted)) || entry.status === 'draft')
  )
  const summaryMissing = [...new Set(rows.flatMap(row => [...row.missing.requiredProductionTons, ...row.missing.productionDays, ...row.missing.resourceAssignments]))]
  const summary = {
    requiredProductionTons: categoryScopeIssues.length ? null : rows.length ? quantity(rows.map(row => ({ quantity: row.requiredProductionTons }))) : demandScope.length ? 0 : null,
    knownRequiredProductionTons: safe(rows.reduce((sum, row) => sum + (row.requiredProductionTons ?? 0), 0)),
    evaluatedRows: rows.filter(
      row =>
        !blockingRules.some(
          entry =>
            entry.month === row.month &&
            resolvedRules.rules.some(
              rule =>
                rule.id === entry.ruleId &&
                (!rule.base || rule.base === row.base) &&
                (!rule.code || rule.code === row.code) &&
                (!rule.productCategory || rule.productCategory === row.category)
            )
        ) &&
        row.requiredProductionTons !== null &&
        row.productionDays !== null &&
        row.productionDays > 0 &&
        !row.missing.resourceAssignments.length &&
        !resourceLoads.some(resource => resource.month === row.month && resource.base === row.base && resource.load === null)
    ).length,
    totalRows: rows.length,
    missing: [
      ...new Set([
        ...(rows.length || demandScope.length ? [] : ['缺本版产品范围']),
        ...scopeIssues,
        ...categoryScopeIssues,
        ...summaryMissing,
        ...blockingRules.map(entry => `${entry.month} 规则${entry.ruleId}：${entry.reason}`),
        ...resourceLoads.flatMap(resource => resource.missing)
      ])
    ]
  }
  return {
    ruleEvaluations,
    scopeCoverage: input.scopeCoverage ?? 'in-scope',
    excludedSources,
    poolExceptions: mpsPoolExceptions({ ...input, history: [], ...input.poolEvidence }),
    excludedCategoryDemand,
    adjustmentIssues,
    resourceLoads,
    summary,
    context: { ...input.context },
    months,
    shipmentMonth: monthOffset(input.context.month, -1),
    categoryRows,
    rows,
    referenceRows,
    constraints: {
      safetyDays: input.constraints.safetyDays.map(row => ({ ...row })),
      ...(input.constraints.turnoverDays ? { turnoverDays: input.constraints.turnoverDays.map(row => ({ ...row })) } : {}),
      rules: { ...input.constraints.rules }
    },
    missing: [
      ...new Set(scopeIssues),
      ...(input.scopeCoverage === 'national' ? [] : ['产品池全国覆盖尚未取得实际证明，仅报告范围内结果']),
      '库存下限、生产天数及停用资源按有效约束计算；可执行主计划、调拨及外协方案未生成',
      '正式约束表与保存接口尚未就绪'
    ]
  }
}
