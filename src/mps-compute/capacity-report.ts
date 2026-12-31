import { supplySources, splitEquipmentDemand } from './oem.ts'
import { allocateEquipmentDemand } from './equipment-demand.ts'
import type { MpsPlanInput, solveMpsPlan } from './plan.ts'
import type { MpsQuantityRow } from './workflow.ts'
import { resolveMpsRules, ruleProductionDays, ruleStopsResource } from './constraint-rules.ts'

export interface MpsDemandIssue {
  month: string
  base: string
  code: string
  name: string
  category: string
  group: string
  kind: string
  reason: string
  referenceCode: string
  sourceTable: string
  fields: string
}

const offset = (month: string, count: number) => {
  const date = new Date(`${month}-01T00:00:00Z`)
  date.setUTCMonth(date.getUTCMonth() + count)
  return date.toISOString().slice(0, 7)
}
const sum = (values: (number | null)[]) => {
  const known = values.filter((value): value is number => value !== null && Number.isFinite(value))
  return {
    value: values.length && known.length === values.length ? known.reduce((a, b) => a + b, 0) : null,
    known: known.reduce((a, b) => a + b, 0),
    missing: values.length - known.length
  }
}
export const capacityLoadBand = (load: number | null) => (load === null ? 'unknown' : load > 1.05 ? 'overload' : load >= 0.9 ? 'warning' : 'normal')

export function capacityFiscalMonths(month: string) {
  const start = `${Number(month.slice(0, 4)) - (Number(month.slice(5)) < 7 ? 1 : 0)}-07`
  return Array.from({ length: 12 }, (_, index) => offset(start, index))
}
interface AnnualCapacityInput {
  rows: (MpsQuantityRow & Partial<Pick<MpsPlanInput['products'][number], 'group' | 'series'>>)[]
  referenceMonth?: string
  error?: string
  weightError?: string
  excludedRows?: number
  unmapped?: { month: string | null; code: string; reason: string }[]
  unitWeightGaps?: { base: string; code: string; reason: string; sourceTable: string }[]
}

export function buildCapacityReport(input: MpsPlanInput, plan: ReturnType<typeof solveMpsPlan>, annual?: AnnualCapacityInput) {
  const { odmCodes, oem } = supplySources(input)
  const zero = { value: 0, known: 0, missing: 0 }
  const referenceMonth = annual?.referenceMonth ?? input.context.month
  const productPairs = new Set(input.products.map(row => JSON.stringify([row.base, row.code])))
  const annualRows = (annual?.rows ?? []).filter(row => productPairs.has(JSON.stringify([row.base, row.code])))
  const fiscalMonths = capacityFiscalMonths(referenceMonth)
  const months = [...new Set([...fiscalMonths, referenceMonth, ...Array.from({ length: 4 }, (_, index) => offset(input.context.month, index))])].sort()
  const weightIndex = new Map<string, NonNullable<MpsPlanInput['unitWeights']>>()
  for (const row of input.unitWeights ?? []) {
    const key = JSON.stringify([row.base, row.code])
    weightIndex.set(key, [...(weightIndex.get(key) ?? []), row])
  }
  const annualQuantity = (row: MpsQuantityRow) => (row.quantity !== null && Number.isFinite(row.quantity) && row.quantity >= 0 ? row.quantity : null)
  const annualTons = (row: MpsQuantityRow) => {
    const quantity = annualQuantity(row) ?? 0
    if (quantity === 0) return 0
    const weight = weightIndex.get(JSON.stringify([row.base, row.code])) ?? []
    return weight.length === 1 && weight[0].tonsPerPiece !== null && weight[0].tonsPerPiece > 0 ? quantity * weight[0].tonsPerPiece : null
  }
  const physicalResources = new Map<string, NonNullable<MpsPlanInput['resources']>[number]>()
  const resourceAliases = new Map<string, string>()
  for (const resource of input.resources ?? []) {
    if (resource.kind !== 'tunnel' || !plan.resourceSchedules.some(schedule => schedule.resourceId === resource.id)) continue
    const key = resource.workshop && resource.tunnel ? JSON.stringify([resource.base, resource.workshop, resource.tunnel]) : resource.id
    const physical = physicalResources.get(key) ?? resource
    physicalResources.set(key, physical)
    resourceAliases.set(resource.id, physical.id)
  }
  const resources = [...physicalResources.values()]
  const allocations = plan.allocations.map(row => ({
    ...row,
    resourceId: resourceAliases.get(row.resourceId) ?? row.resourceId,
    resourceUsage: row.resourceUsage.map(usage => ({ ...usage, resourceId: resourceAliases.get(usage.resourceId) ?? usage.resourceId }))
  }))
  const rules = resolveMpsRules(input, months).rules
  const schedules = new Map(plan.resourceSchedules.map(row => [JSON.stringify([row.month, row.resourceId]), row]))
  const lines = months.flatMap(month =>
    resources.map(resource => {
      const existing = schedules.get(JSON.stringify([month, resource.id]))
      const calendar = (input.productionDays ?? []).filter(row => row.base === resource.base && row.month === month)
      const days = existing?.days ?? ruleProductionDays(calendar.length === 1 ? calendar[0].days : null, resource.base, month, rules)
      const dailyTons = existing?.dailyTons ?? (ruleStopsResource(resource, month, rules) ? 0 : resource.dailyTons)
      return {
        month,
        base: resource.base,
        resourceId: resource.id,
        name: resource.name,
        workshop: resource.workshop ?? '',
        productionLines: resource.productionLines ?? [],
        tunnel: resource.tunnel ?? '',
        scheduledTons: existing?.scheduledTons ?? null,
        days,
        dailyTons,
        capacity: existing?.capacity ?? (days !== null && dailyTons !== null ? days * dailyTons : null)
      }
    })
  )
  const candidates = (input.planCandidates ?? (input.resourceAssignments ?? []).filter(row => row.share > 0)).map(row => ({
    ...row,
    resourceId: resourceAliases.get(row.resourceId) ?? row.resourceId
  }))
  const candidateIndex = Map.groupBy(candidates, row => JSON.stringify([row.base, row.code]))
  const demandIssues: MpsDemandIssue[] = plan.rows
    .filter(row => row.demandTons === null)
    .map(row => {
      const categoryMissing = row.missing.demand.some(reason => reason.includes('大类需求'))
      const historyMissing = row.demand === null && row.historyQuantity === null
      return {
        month: row.month,
        base: row.base,
        code: row.code,
        name: row.name,
        category: row.category,
        group: row.group,
        kind: categoryMissing ? '缺大类需求' : historyMissing ? '缺历史拆分依据' : row.demand === null ? '缺拆分依据' : '缺件吨系数',
        reason: row.demand === null ? row.missing.demand.join('；') : '无法取得唯一有效吨/件，需求不能折吨',
        referenceCode: row.historyCode || row.code,
        sourceTable: categoryMissing
          ? '大类需求测算与年度环比'
          : historyMissing
            ? 'ai_db.agents_scm_cust_deliv_daily_di'
            : row.demand === null
              ? '计划提报与历史拆分系数'
              : 'ai_db.agents_dim_material_prod_sales_info_d',
        fields: historyMissing
          ? 'belong_base / material_code / shipment_date / act_dl_qty_total'
          : row.demand === null
            ? '有效需求 / 拆分系数'
            : 'material_code / channel_name / ton_per_piece'
      }
    })
  type ReportRow = Pick<(typeof plan.rows)[number], 'month' | 'base' | 'code' | 'category' | 'group' | 'series' | 'demandTons' | 'demand' | 'name'>
  const reportRows: (ReportRow & Partial<Pick<(typeof plan.rows)[number], 'oemReason' | 'oemRequest'>>)[] = [...plan.rows]
  const productsByPair = new Map(input.products.map(row => [JSON.stringify([row.base, row.code]), row]))
  if (!plan.months.includes(referenceMonth))
    for (const row of annualRows) {
      if (row.month !== referenceMonth) continue
      const product = productsByPair.get(JSON.stringify([row.base, row.code]))
      const demandTons = annualTons(row)
      reportRows.push({
        month: row.month,
        base: row.base,
        code: row.code,
        category: product?.category ?? row.category ?? '分类待核对',
        group: product?.group ?? row.group ?? '物料组待核对',
        series: product?.series ?? row.series ?? row.group ?? '系列待核对',
        demandTons,
        demand: annualQuantity(row),
        name: product?.name ?? row.code
      })
      if (demandTons === null)
        demandIssues.push({
          month: row.month,
          base: row.base,
          code: row.code,
          name: product?.name ?? row.code,
          category: product?.category ?? row.category ?? '分类待核对',
          group: product?.group ?? row.group ?? '',
          kind: '缺件吨系数',
          reason: '年度需求未取得有效吨/件',
          referenceCode: row.code,
          sourceTable: 'ai_db.agents_dim_material_prod_sales_info_d',
          fields: 'material_code / channel_name / ton_per_piece'
        })
    }
  const groups = new Map<string, ReportRow[]>()
  const localProducts = reportRows.map(row => {
    const resourceIds = [
      ...new Set(
        (candidateIndex.get(JSON.stringify([row.base, row.code])) ?? [])
          .filter(
            candidate => (!candidate.month || candidate.month === row.month) && resources.some(resource => resource.id === candidate.resourceId && resource.base === row.base)
          )
          .map(candidate => candidate.resourceId)
      )
    ]
    const source = plan.months.includes(row.month) ? oem.get(row.code) : undefined
    const oemReason = row.oemReason ?? ''
    const dual = source?.kind === 'dual' && !oemReason
    return { ...row, dual, oemReason, name: productsByPair.get(JSON.stringify([row.base, row.code]))?.name ?? row.name, odm: odmCodes.has(row.code), resourceIds }
  })
  const allocationsByDemand = Map.groupBy(allocations, row => JSON.stringify([row.month, row.demandBase, row.code]))
  const sourceSeries = (input.tunnelSeries ?? []).map(row => ({ ...row, resourceId: resourceAliases.get(row.resourceId) ?? row.resourceId }))
  const capacityByProduct = Map.groupBy(input.capacities, row => JSON.stringify([row.base, row.code]))
  const productsByMonth = Map.groupBy(
    localProducts.filter(row => !row.odm),
    row => row.month
  )
  const tunnelSeries = lines.flatMap(line => {
    const eligible = (productsByMonth.get(line.month) ?? []).filter(row => row.resourceIds.includes(line.resourceId))
    const defined = sourceSeries.filter(row => row.resourceId === line.resourceId && eligible.some(product => row.codes.includes(product.code)))
    const series = defined.length
      ? [...new Set(defined.map(row => row.series))].map(name => {
          const sources = defined.filter(row => row.series === name)
          const values = [...new Set(sources.map(row => row.dailyPieces))]
          return { name, codes: [...new Set(sources.flatMap(row => row.codes))], dailyPieces: values.length === 1 ? values[0] : null }
        })
      : [...new Set(eligible.map(row => row.series))].map(name => {
          const products = eligible.filter(row => row.series === name)
          const values = [
            ...new Set(
              products.flatMap(product =>
                (capacityByProduct.get(JSON.stringify([line.base, product.code])) ?? [])
                  .filter(capacity => capacity.line === [line.workshop, line.tunnel].filter(Boolean).join(' / '))
                  .map(capacity => capacity.dailyPieces)
              )
            )
          ]
          return { name, codes: products.map(row => row.code), dailyPieces: values.length === 1 ? values[0] : null }
        })
    return series.map(source => {
      const products = eligible.filter(row => source.codes.includes(row.code))
      const dailyPieces = line.dailyTons === 0 ? 0 : source.dailyPieces
      return {
        month: line.month,
        base: line.base,
        resourceId: line.resourceId,
        workshop: line.workshop,
        tunnel: line.tunnel,
        series: source.name,
        categories: [...new Set(products.map(row => row.category))],
        products: products.map(row => ({ base: row.base, code: row.code, name: row.name, category: row.category })),
        days: null as number | null,
        dailyPieces,
        capacityPieces: null as number | null
      }
    })
  })
  const productDetails = [...Map.groupBy(localProducts, row => row.month)].flatMap(([month, rows]) => {
    const shares = allocateEquipmentDemand(
      month,
      rows,
      lines.filter(line => line.month === month),
      tunnelSeries.filter(row => row.month === month),
      input
    )
    return rows.map((row, index) => splitEquipmentDemand(row, shares[index], plan.months.includes(month) ? oem.get(row.code) : undefined))
  })
  for (const row of productDetails) {
    const key = JSON.stringify([row.month, row.base, row.category])
    groups.set(key, [...(groups.get(key) ?? []), row])
  }
  const allocatedDemand = productDetails.map(row => {
    const assigned = allocationsByDemand.get(JSON.stringify([row.month, row.base, row.code])) ?? []
    const quantity = assigned.reduce((total, allocation) => total + allocation.quantity, 0)
    return { row, unallocated: row.demand === null ? null : Math.max(0, row.demand - quantity) }
  })
  const productionBase = new Map(resources.map(row => [row.id, row.base]))
  const capacityByCategory = Map.groupBy(
    productDetails.flatMap(row =>
      row.equipment.map(item => ({
        ...item,
        month: row.month,
        base: productionBase.get(item.resourceId),
        category: row.category
      }))
    ),
    row => JSON.stringify([row.month, row.base, row.category])
  )
  const rccp = [...groups.values()]
    .map(rows => {
      const first = rows[0]
      const portions = capacityByCategory.get(JSON.stringify([first.month, first.base, first.category])) ?? []
      const ids = new Set(portions.map(item => item.resourceId))
      const physical = lines.filter(row => row.month === first.month && row.base === first.base && ids.has(row.resourceId))
      const assigned = (row: typeof first) =>
        (candidateIndex.get(JSON.stringify([row.base, row.code])) ?? []).some(
          candidate => (!candidate.month || candidate.month === row.month) && resources.some(resource => resource.id === candidate.resourceId && resource.base === row.base)
        )
      const ownRows = rows.filter(row => !odmCodes.has(row.code) && assigned(row))
      const unassigned = rows.filter(row => !odmCodes.has(row.code) && !assigned(row))
      const demand = ownRows.length ? sum(ownRows.map(row => row.demandTons)) : zero
      const orphanDemand = unassigned.length ? sum(unassigned.map(row => row.demandTons)) : { value: 0, known: 0, missing: 0 }
      const capacity = sum(portions.map(row => row.capacity)).value
      const dailyTons = capacity !== null && physical[0]?.days ? capacity / physical[0].days : sum(physical.map(row => row.dailyTons)).value
      const load = demand.value !== null && capacity !== null && capacity > 0 ? demand.value / capacity : null
      const seriesGroups = new Map<string, typeof rows>()
      for (const row of rows) seriesGroups.set(row.group, [...(seriesGroups.get(row.group) ?? []), row])
      const series = [...seriesGroups].map(([group, items]) => {
        const eligible = items.filter(row => !odmCodes.has(row.code) && assigned(row))
        const quantity = eligible.length ? sum(eligible.map(row => row.demandTons)) : { value: 0, known: 0, missing: 0 }
        const orphan = items.filter(row => !odmCodes.has(row.code) && !assigned(row))
        const share = quantity.value !== null && demand.value !== null && demand.value > 0 ? quantity.value / demand.value : null
        const quota = share !== null && capacity !== null ? capacity * share : null
        return {
          group,
          name: items[0].series || group,
          demand: quantity,
          unassigned: orphan.length ? sum(orphan.map(row => row.demandTons)) : { value: 0, known: 0, missing: 0 },
          share,
          quota,
          excess: quantity.value !== null && quota !== null ? quantity.value - quota : null
        }
      })
      const demandPieces = sum(rows.filter(row => !odmCodes.has(row.code)).map(row => row.demand))
      const capacityPieces = sum(portions.map(row => row.capacityPieces)).value
      return {
        month: first.month,
        base: first.base,
        category: first.category,
        demand,
        demandPieces,
        unallocatedPieces: sum(
          allocatedDemand.filter(({ row }) => row.month === first.month && row.base === first.base && row.category === first.category && !row.odm).map(row => row.unallocated)
        ),
        capacityPieces,
        balancePieces: capacityPieces === null || demandPieces.value === null ? null : capacityPieces - demandPieces.value,
        unassigned: orphanDemand,
        odmDemand: rows.some(row => odmCodes.has(row.code)) ? sum(rows.filter(row => odmCodes.has(row.code)).map(row => row.demandTons)) : zero,
        dailyTons,
        capacity,
        load,
        knownLoad: capacity !== null && capacity > 0 && (demand.value !== null || ownRows.length > demand.missing) ? demand.known / capacity : null,
        band: capacityLoadBand(load),
        margin: demand.value !== null && capacity !== null ? capacity - demand.value : null,
        gap: demand.value !== null && capacity !== null ? Math.max(0, demand.value - capacity) : null,
        series
      }
    })
    .sort((a, b) => (b.load ?? -1) - (a.load ?? -1))
  const bases = [...new Set([...resources.map(row => row.base), ...plan.rows.map(row => row.base)])].sort()
  const totals = months.flatMap(month =>
    [...bases, '全国'].map(base => {
      const selected = lines.filter(row => row.month === month && (base === '全国' || row.base === base))
      const rows = productDetails.filter(row => plan.months.includes(month) && row.month === month && (base === '全国' || row.base === base))
      const internal = rows.filter(row => !odmCodes.has(row.code))
      const external = rows.filter(row => odmCodes.has(row.code))
      const demand = internal.length ? sum(internal.map(row => row.demandTons)) : external.length ? zero : sum([])
      const capacity = sum(selected.map(row => row.capacity)).value
      const dailyTons = sum(selected.map(row => row.dailyTons)).value
      const days = [...new Set(selected.map(row => row.days))]
      const load = demand.value !== null && capacity !== null && capacity > 0 ? demand.value / capacity : null
      return {
        month,
        base,
        lines: selected.length,
        demand,
        odmDemand: external.length ? sum(external.map(row => row.demandTons)) : zero,
        dailyTons,
        days: days.length === 1 ? days[0] : null,
        capacity,
        load,
        knownLoad: capacity !== null && capacity > 0 && internal.length > demand.missing ? demand.known / capacity : null,
        band: capacityLoadBand(load),
        margin: demand.value !== null && capacity !== null ? capacity - demand.value : null
      }
    })
  )
  const annualTotals = months.flatMap(month =>
    [...bases, '全国'].map(base => {
      const rows = annualRows.filter(row => row.month === month && (base === '全国' || row.base === base))
      const unknown = (annual?.unmapped ?? []).filter(row => !row.month || row.month === month).map(() => null)
      const internal = rows.filter(row => !odmCodes.has(row.code))
      const external = rows.filter(row => odmCodes.has(row.code))
      const quantities = [...internal.map(annualTons), ...unknown]
      const demand = !quantities.length && annual && !annual.error ? zero : sum(quantities)
      const capacity = totals.find(row => row.month === month && row.base === base)?.capacity ?? null
      const load = demand.value !== null && capacity !== null && capacity > 0 ? demand.value / capacity : null
      return {
        month,
        base,
        demand,
        odmDemand: external.length ? sum(external.map(annualTons)) : zero,
        capacity,
        load,
        knownLoad: capacity !== null && capacity > 0 && internal.some(row => annualTons(row) !== null) ? demand.known / capacity : null,
        band: capacityLoadBand(load)
      }
    })
  )
  if (!plan.months.includes(referenceMonth))
    for (const total of totals.filter(row => row.month === referenceMonth)) {
      const row = annualTotals.find(row => row.month === referenceMonth && row.base === total.base)
      if (!row) continue
      total.odmDemand = row.odmDemand
      total.demand = row.demand
      total.load = row.load
      total.knownLoad = row.knownLoad
      total.band = row.band
      total.margin = row.demand.value !== null && total.capacity !== null ? total.capacity - row.demand.value : null
    }
  const annualIssues = new Map<string, { base: string; code: string; months: string[]; defaultedDemand: boolean; reason: string; sourceTable: string; fields: string }>()
  const weightGaps = new Map((annual?.unitWeightGaps ?? []).map(row => [JSON.stringify([row.base, row.code]), row]))
  for (const row of annualRows) {
    const defaultedDemand = annualQuantity(row) === null
    if (!defaultedDemand && annualTons(row) !== null) continue
    const key = JSON.stringify([row.base, row.code, defaultedDemand])
    const gap = weightGaps.get(JSON.stringify([row.base, row.code]))
    const current = annualIssues.get(key) ?? {
      base: row.base,
      code: row.code,
      months: [],
      defaultedDemand,
      reason: defaultedDemand ? '年度需求为空、冲突或无效，按 0 计算' : gap?.reason || '缺唯一有效件吨系数',
      sourceTable: defaultedDemand ? 'ai_db.agents_dim_demand_annual_mi' : gap?.sourceTable || 'ai_db.agents_dim_material_prod_sales_info_d',
      fields: defaultedDemand ? 'stat_month / belong_base / material_code / demand_qty' : 'material_code / channel_name / ton_per_piece'
    }
    current.months.push(row.month)
    annualIssues.set(key, current)
  }
  const hierarchyIssues = resources.flatMap(resource =>
    [
      ...(!resource.workshop ? ['车间归属待补'] : []),
      ...(!resource.productionLines?.length ? ['产线归属待补：来源未提供独立产线'] : []),
      ...(!resource.tunnel ? ['隧道号待补'] : [])
    ].map(reason => ({
      base: resource.base,
      resourceId: resource.id,
      name: resource.name,
      reason,
      sourceTable: resource.id.startsWith('source:') ? 'ai_db.agents_dim_tunnel_capacity_mi' : '人工资源配置'
    }))
  )
  for (const row of productDetails.filter(row => !row.odm && !row.equipment.length && row.oemKind !== 'oem'))
    demandIssues.push({
      month: row.month,
      base: row.base,
      code: row.code,
      name: row.name,
      category: row.category,
      group: row.group,
      kind: '无有效设备关联',
      reason: '未取得有效自产或调拨隧道关联，需求未归属设备',
      referenceCode: row.code,
      sourceTable: 'ai_db.agents_dim_production_line_sku_capacity_mi / 人工资源配置',
      fields: 'belong_base / material_code / workshop / tunnel_no / resourceId'
    })
  return {
    productDetails,
    allocations,
    tunnelSeries,
    seriesDayStep: 0.5,
    hierarchyIssues,
    referenceMonth,
    fiscalMonths,
    months,
    bases,
    totals,
    rccp,
    lines,
    demandIssues,
    annualTotals,
    annualIssues: [...annualIssues.values()],
    annualSource: {
      table: 'ai_db.agents_dim_demand_annual_mi',
      records: annual?.rows.length ?? 0,
      aggregateRows: (annual?.rows ?? []).filter(row => row.base === '全国').length,
      excludedRows: (annual?.excludedRows ?? 0) + (annual?.rows ?? []).filter(row => row.base !== '全国' && !productPairs.has(JSON.stringify([row.base, row.code]))).length,
      unmappedCount: annual?.unmapped?.length ?? 0,
      unmappedPreview: annual?.unmapped?.slice(0, 25) ?? [],
      error: [annual?.error, annual?.weightError].filter(Boolean).join('；') || (annual ? '' : '全年年度SKU需求尚未读取')
    },
    gaps: rccp.filter(row => row.gap !== null && row.gap > 0)
  }
}

export function selectCapacityScope(
  report: ReturnType<typeof buildCapacityReport>,
  scope: { month: string; base?: string; workshop?: string; line?: string; resourceId?: string; category?: string },
  level: 'category' | 'group' | 'sku' = 'category'
) {
  const monthly = report.productDetails.filter(row => row.month === scope.month)
  const internal = monthly.filter(row => !row.odm && (!scope.category || row.category === scope.category))
  const categoryIds = new Set(internal.flatMap(row => row.equipment.map(item => item.resourceId)))
  const selectedLines = report.lines.filter(
    row =>
      row.month === scope.month &&
      (!scope.category || categoryIds.has(row.resourceId)) &&
      (!scope.base || row.base === scope.base) &&
      (scope.workshop === undefined || row.workshop === scope.workshop) &&
      (scope.line === undefined || (scope.line === '' ? !row.productionLines.length : row.productionLines.includes(scope.line))) &&
      (!scope.resourceId || row.resourceId === scope.resourceId)
  )
  const ids = new Set(selectedLines.map(row => row.resourceId))
  const entries = internal.flatMap(row => row.equipment.filter(item => ids.has(item.resourceId)).map(item => ({ row, ...item })))
  const knownMonth = monthly.some(row => !scope.base || row.base === scope.base) || entries.length > 0
  const sourceSeries = report.tunnelSeries.filter(row => row.month === scope.month && ids.has(row.resourceId) && (!scope.category || row.categories.includes(scope.category)))
  const byLine = Map.groupBy(entries, item => item.resourceId)
  const seriesByLine = Map.groupBy(sourceSeries, row => row.resourceId)

  const metrics = (items: typeof entries, physical?: { capacity: number | null; capacityPieces: number | null }) => {
    const measure = (key: 'demand' | 'demandTons', transfer?: boolean) => {
      const rows = transfer === undefined ? items : items.filter(item => item.transfer === transfer)
      if (!rows.length && knownMonth) return { value: 0, known: 0, missing: 0 }
      const total = sum(
        [...Map.groupBy(rows, item => item.row)].map(([row, parts]) => (row[key] === null ? null : row[key] * parts.reduce((total, part) => total + part.share, 0)))
      )
      const nearest = Math.round(total.known)
      if (Math.abs(total.known - nearest) <= Number.EPSILON * 4 * Math.abs(total.known)) return { ...total, known: nearest, value: total.value === null ? null : nearest }
      return total
    }
    const demand = measure('demandTons')
    const demandPieces = measure('demand')
    const capacity = physical ? physical.capacity : sum(items.map(a => a.capacity)).value
    const capacityPieces = physical ? physical.capacityPieces : sum(items.map(a => a.capacityPieces)).value
    const load = demand.value !== null && capacity !== null && capacity > 0 ? demand.value / capacity : null
    return {
      demand,
      demandPieces,
      ownDemand: measure('demandTons', false),
      transferDemand: measure('demandTons', true),
      ownPieces: measure('demand', false),
      transferPieces: measure('demand', true),
      capacity,
      capacityPieces,
      load
    }
  }
  const tunnelSeries = [...seriesByLine].flatMap(([resourceId, series]) => {
    const matches = new Map<string, typeof series>()
    for (const source of series)
      for (const product of source.products) {
        const sources = matches.get(product.code) ?? []
        sources.push(source)
        matches.set(product.code, sources)
      }
    let pending: (typeof series)[number] | undefined
    const bySeries = new Map(series.map(source => [source, [] as typeof entries]))
    for (const item of byLine.get(resourceId) ?? []) {
      const sources = matches.get(item.row.code) ?? []
      const target = sources.length === 1 ? sources[0] : sources.find(source => source.series === item.row.series)
      if (target) bySeries.get(target)!.push(item)
      else {
        if (!pending) {
          pending = { ...series[0], series: '系列待核对', products: [], dailyPieces: null, capacityPieces: null, days: null }
          bySeries.set(pending, [])
        }
        bySeries.get(pending)!.push(item)
      }
    }
    return [...bySeries].map(([source, items]) => {
      const values = metrics(items, {
        capacity: sum(items.map(item => item.seriesTons)).value,
        capacityPieces: scope.category ? sum(items.map(item => item.capacityPieces)).value : source.capacityPieces
      })
      const capacityPieces = values.capacityPieces
      const demandPieces = values.demandPieces.value
      return {
        ...source,
        ...values,
        capacityPieces,
        demandPieces,
        demandTons: values.demand.value,
        balancePieces: capacityPieces === null || demandPieces === null ? null : capacityPieces - demandPieces
      }
    })
  })
  const allocations = report.allocations.filter(row => row.month === scope.month && ids.has(row.resourceId))
  const lines = selectedLines.map(line => {
    const items = byLine.get(line.resourceId) ?? []
    const physical = scope.category ? undefined : { capacity: line.capacity, capacityPieces: sum((seriesByLine.get(line.resourceId) ?? []).map(row => row.capacityPieces)).value }
    const values = metrics(items, physical)
    const dailyTons = scope.category && values.capacity !== null && line.days ? values.capacity / line.days : line.dailyTons
    return { ...line, ...values, dailyTons }
  })
  const totals = metrics(entries, { capacity: sum(lines.map(row => row.capacity)).value, capacityPieces: sum(lines.map(row => row.capacityPieces)).value })
  const scheduledTons = lines.length && lines.every(row => row.scheduledTons !== null) ? allocations.reduce((total, row) => total + row.tons, 0) : null
  const grouped = Map.groupBy(entries, ({ row }) => JSON.stringify([row.category, ...(level === 'category' ? [] : [row.group]), ...(level === 'sku' ? [row.base, row.code] : [])]))
  const products = [...grouped.values()].map(items => {
    const first = items[0].row
    const occupied = allocations
      .filter(allocation => items.some(({ row }) => row.base === allocation.demandBase && row.code === allocation.code))
      .reduce((total, row) => total + row.tons, 0)
    return {
      category: first.category,
      group: level === 'category' ? '' : first.group,
      base: level === 'sku' ? first.base : '',
      code: level === 'sku' ? first.code : '',
      name: level === 'sku' ? first.name : level === 'group' ? first.group : first.category,
      ...metrics(items),
      scheduledTons: scheduledTons === null ? null : occupied,
      occupancy: scheduledTons !== null && totals.capacity !== null && totals.capacity > 0 ? occupied / totals.capacity : null
    }
  })
  const unassigned = internal.filter(row => (!scope.base || row.base === scope.base) && !row.equipment.length)
  const { capacity, demand, load } = totals
  return {
    lines,
    tunnelSeries,
    products,
    unassigned,
    scheduledTons,
    ...totals,
    dailyTons: sum(lines.map(row => row.dailyTons)).value,
    knownLoad: capacity !== null && capacity > 0 && internal.length > demand.missing ? demand.known / capacity : null,
    band: capacityLoadBand(load)
  }
}
