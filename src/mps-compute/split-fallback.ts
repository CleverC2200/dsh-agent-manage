import type { MpsQuantity, MpsWorkflowRow } from './workflow.ts'

export type MpsReportRatio =
  | { kind: 'group'; category: string; group: string; share: MpsQuantity }
  | { kind: 'sku'; category: string; group: string; code: string; share: MpsQuantity }
  | { kind: 'base'; category: string; group: string; code: string; base: string; share: MpsQuantity; quantity?: MpsQuantity; parentQuantity?: MpsQuantity }

const valid = (value: MpsQuantity): value is number => value !== null && Number.isFinite(value) && value >= 0
const ratioKey = (row: MpsReportRatio) => JSON.stringify([row.kind, row.category, row.group, 'code' in row ? row.code : '', 'base' in row ? row.base : ''])

const complete = (shares: MpsQuantity[]) =>
  shares.every(value => valid(value) && value <= 1 + 1e-8) && Math.abs(shares.reduce<number>((sum, value) => sum + (value ?? 0), 0) - 1) <= 1e-8

export function historyRatioLookup(ratios: MpsReportRatio[]) {
  const index = new Map<string, MpsQuantity>()
  const evidence = new Map<string, { quantity: number; total: number } | null>()
  for (const ratio of ratios) {
    const key = ratioKey(ratio)
    if (ratio.kind === 'base') {
      const { quantity, parentQuantity: total, share } = ratio
      evidence.set(
        key,
        !index.has(key) &&
          quantity != null &&
          total != null &&
          valid(quantity) &&
          valid(total) &&
          total > 0 &&
          valid(share) &&
          share <= 1 &&
          Math.abs(quantity / total - share) <= 1e-7 + 1e-12
          ? { quantity, total }
          : null
      )
    }
    index.set(key, !index.has(key) && valid(ratio.share) && ratio.share <= 1 ? ratio.share : null)
  }
  return ({ category, group, code, base }: MpsWorkflowRow) => {
    const read = (ratio: MpsReportRatio) => index.get(ratioKey(ratio)) ?? null
    const groupShare = read({ kind: 'group', category, group, share: null })
    const skuShare = read({ kind: 'sku', category, group, code, share: null })
    const baseKey = { kind: 'base' as const, category, group, code, base, share: null }
    const baseShare = read(baseKey)
    const baseEvidence = evidence.get(ratioKey(baseKey))
    const product = groupShare === null || skuShare === null || baseShare === null ? null : groupShare * skuShare * baseShare
    return { groupShare, skuShare, baseShare, product, ...(baseEvidence === undefined ? {} : { baseEvidence }) }
  }
}

function reconciledBaseShares(branches: MpsWorkflowRow[][]) {
  const amounts = branches.map(([row]) => row.historyLayers.baseEvidence)
  const total = amounts.find(value => value != null)?.total
  if (
    !total ||
    amounts.some(
      (value, index) => value === null || (value && (value.total !== total || branches[index][0].historyLayers.baseShare !== branches[index][0].rawHistoryLayers?.baseShare))
    )
  )
    return null
  const sum = amounts.reduce((value, row) => value + (row?.quantity ?? 0), 0)
  if (Math.abs(total - sum) > 1e-8) return null
  return amounts.map(value => (value?.quantity ?? 0) / total)
}

export function splitSourceFallback(rows: MpsWorkflowRow[], missingAsZero: (row: MpsWorkflowRow) => boolean) {
  const weights = new Map<MpsWorkflowRow, { share: number; groupShare: number; sources: string[] }>()
  type Layer = 'groupShare' | 'skuShare' | 'baseShare'
  const partition = (branches: MpsWorkflowRow[][], layer: Layer, reportParent: number, historyParent: number) => {
    const report = branches.map(([row]) => row.reportLayers[layer])
    const history = branches.map(([row]) => row.historyLayers[layer])
    if (branches[0]?.[0].rawHistoryLayers && history.every(valid)) {
      const residual = 1 - history.reduce((sum, value) => sum + value, 0)
      if (Math.abs(residual) > 1e-8 && Math.abs(residual) <= history.length * 5e-8 + 1e-12) {
        const largest = history.reduce((best, value, i) => (value > history[best] ? i : best), 0)
        history[largest] += residual
      }
    }
    const historyComplete = complete(history)
    const reportComplete = complete(report)
    const verifiedReport = report.map((value, index) => (value === null && branches[index].every(row => row.reportQuantity === 0 && missingAsZero(row)) ? 0 : value))
    const useKnownReport = !reportComplete && !historyComplete && complete(verifiedReport)
    const verifiedHistory = layer === 'baseShare' && !reportComplete && !historyComplete && !useKnownReport ? reconciledBaseShares(branches) : null
    const label = { groupShare: '物料组', skuShare: 'SKU', baseShare: '基地' }[layer]
    const source = verifiedHistory
      ? ['基地历史占比尾差按已对平的来源数量核对']
      : useKnownReport
        ? [label + '提报缺行，按已对平的有效提报拆分']
        : reportComplete && historyComplete
          ? []
          : [label + (reportComplete ? '仅用提报占比' : historyComplete ? '仅用历史占比' : '两侧占比均不可用，拆分为0')]
    const singleSource = reportComplete ? report : historyComplete ? history : useKnownReport ? verifiedReport : verifiedHistory
    return branches.map((branch, index) => ({
      branch,
      source,
      report: reportParent * ((reportComplete ? report : singleSource)?.[index] ?? 0),
      history: historyParent * ((historyComplete ? history : singleSource)?.[index] ?? 0)
    }))
  }
  const reportShares = rows.map(row => row.reportShare)
  const historyShares = rows.map(row => row.historyShare)
  if (complete(reportShares) && complete(historyShares)) return null
  const groups = [...Map.groupBy(rows, row => row.group).values()]
  for (const group of partition(groups, 'groupShare', 0.5, 0.5)) {
    const groupShare = group.report + group.history
    const skus = [...Map.groupBy(group.branch, row => row.code).values()]
    for (const sku of partition(skus, 'skuShare', group.report, group.history)) {
      const bases = sku.branch.map(row => [row])
      for (const base of partition(bases, 'baseShare', sku.report, sku.history)) {
        weights.set(base.branch[0], { share: base.report + base.history, groupShare, sources: [...group.source, ...sku.source, ...base.source] })
      }
    }
  }
  const fallback = complete(reportShares) ? reportShares : complete(historyShares) ? historyShares : null
  if (fallback && ![...weights.values()].some(row => row.share > 0)) {
    const byRow = new Map(rows.map((row, index) => [row, fallback[index] ?? 0]))
    for (const group of groups) {
      const groupShare = group.reduce((sum, row) => sum + (byRow.get(row) ?? 0), 0)
      for (const row of group) weights.set(row, { share: byRow.get(row) ?? 0, groupShare, sources: [fallback === reportShares ? '仅用提报占比' : '仅用历史占比'] })
    }
  }
  return weights
}

export function applyReportFallback(rows: MpsWorkflowRow[], ratios: MpsReportRatio[]) {
  if (!ratios.length || !rows.some(row => valid(row.historyQuantity) && row.historyQuantity > 0) || rows.every(row => row.reportQuantity !== null)) return
  const index = new Map<string, MpsReportRatio[]>()
  for (const ratio of ratios) {
    const key = ratioKey(ratio)
    index.set(key, [...(index.get(key) ?? []), ratio])
  }
  const read = (key: MpsReportRatio, fallback: MpsQuantity) => {
    if (fallback !== null) return { value: fallback, missing: false }
    const matches = index.get(ratioKey(key))
    if (!matches) return { value: fallback, missing: fallback === null }
    if (matches.length === 1 && matches[0].share === null) return { value: fallback, missing: fallback === null }
    const value = matches.length === 1 ? matches[0].share : null
    return { value: valid(value) && value <= 1 ? value : null, missing: false }
  }
  const groups = [...new Set(rows.map(row => row.group))]
  const historical = (entries: MpsWorkflowRow[]) => entries.reduce((sum, row) => sum + (row.historyQuantity ?? 0), 0)
  const ranked = <T extends string>(keys: T[], entries: (key: T) => MpsWorkflowRow[]) =>
    [...keys].sort((a, b) => historical(entries(b)) - historical(entries(a)) || a.localeCompare(b, 'en'))[0]
  const topGroup = ranked(groups, group => rows.filter(row => row.group === group))
  const category = rows[0].category
  const groupRatios = new Map(
    groups.map(group => [group, read({ kind: 'group', category, group, share: null }, rows.find(row => row.group === group)?.reportLayers.groupShare ?? null)])
  )
  const residual = (values: Map<string, { value: MpsQuantity; missing: boolean }>, top: string) => {
    const chosen = values.get(top)
    const others = [...values].filter(([key]) => key !== top).map(([, value]) => value.value)
    if (!chosen || (chosen.value === null && !chosen.missing) || !others.every(valid)) return false
    const amount = 1 - others.reduce((sum, value) => sum + value, 0)
    if (amount < -1e-12 || amount > 1 + 1e-12) return false
    const changed = chosen.value === null || Math.abs(chosen.value - amount) > 1e-12
    chosen.value = Math.max(0, Math.min(1, amount))
    return changed
  }
  const groupFallback = residual(groupRatios, topGroup)
  for (const group of groups) {
    const entries = rows.filter(row => row.group === group)
    const codes = [...new Set(entries.map(row => row.code))]
    const topCode = ranked(codes, code => entries.filter(row => row.code === code))
    const skuRatios = new Map(
      codes.map(code => [code, read({ kind: 'sku', category, group, code, share: null }, entries.find(row => row.code === code)?.reportLayers.skuShare ?? null)])
    )
    const skuFallback = residual(skuRatios, topCode)
    for (const row of entries) {
      const sku = entries.filter(entry => entry.code === row.code)
      const skuTotal = sku.every(entry => valid(entry.reportQuantity)) ? sku.reduce((sum, entry) => sum + (entry.reportQuantity ?? 0), 0) : null
      const baseDefault = skuTotal !== null && skuTotal > 0 && row.reportQuantity !== null ? row.reportQuantity / skuTotal : null
      const groupShare = groupRatios.get(group)?.value ?? null
      const skuShare = skuRatios.get(row.code)?.value ?? null
      const baseShare = read({ kind: 'base', category, group, code: row.code, base: row.base, share: null }, baseDefault).value
      const product = groupShare !== null && skuShare !== null && baseShare !== null ? groupShare * skuShare * baseShare : null
      const directZero = row.reportQuantity === 0 && (row.reportShare === 0 || groupShare === 0 || skuShare === 0 || baseShare === 0)
      row.reportLayers = { ...row.reportLayers, groupShare, skuShare, baseShare, product }
      row.reportShare = directZero ? 0 : product
      row.missing.reportShare = row.reportShare === null ? ['提报拆分系数缺失或冲突，Top1剩余占比不足以确定本行'] : []
      row.coefficientFallback = [
        ...(groupFallback && group === topGroup ? ['提报物料组Top1承接剩余占比'] : []),
        ...(skuFallback && row.code === topCode ? ['提报SKU Top1承接剩余占比'] : [])
      ]
      row.fallback = row.coefficientFallback.length > 0
    }
  }
  if (rows.every(row => row.reportShare !== null) && Math.abs(rows.reduce((sum, row) => sum + (row.reportShare ?? 0), 0) - 1) > 1e-6) {
    for (const row of rows) {
      row.reportShare = null
      row.reportLayers.product = null
      row.missing.reportShare = ['源拆分系数合计未对平，不能按完整大类需求分配']
    }
  }
}
