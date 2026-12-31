import { allocatePrioritizedDays } from './series-days.ts'
import { transferSupplyPaths, type MpsPlanInput } from './plan.ts'

type Quantity = number | null
type Product = {
  base: string
  category: string
  code: string
  demand: Quantity
  demandTons: Quantity
  series: string
  resourceIds: string[]
  odm: boolean
  dual?: boolean
}
type Line = { resourceId: string; base: string; days: Quantity; dailyTons: Quantity; capacity: Quantity }
type Series = { resourceId: string; series: string; dailyPieces: Quantity; days: Quantity; products: { code: string }[]; capacityPieces: Quantity }

function divideCapacity(capacity: Quantity, demands: Quantity[]) {
  if (capacity === null || !demands.length) return demands.map(() => null)
  const equal = capacity / demands.length
  const shares = demands.map(() => equal)
  if (demands.some(value => value === null)) return shares
  const needs = demands.map(value => (value ?? 0) - equal)
  const move = Math.min(
    needs.reduce((total, n) => total + Math.max(0, n), 0),
    needs.reduce((total, n) => total + Math.max(0, -n), 0)
  )
  for (const sign of [-1, 1]) {
    const pending = needs
      .map((n, index) => ({ index, limit: n * sign }))
      .filter(row => row.limit > 0)
      .sort((a, b) => a.limit - b.limit)
    let remaining = move
    pending.forEach(({ index, limit }, i) => {
      const amount = Math.min(limit, remaining / (pending.length - i))
      shares[index] += amount * sign
      remaining -= amount
    })
  }
  return shares
}

export function allocateEquipmentDemand(month: string, products: Product[], lines: Line[], series: Series[], input: MpsPlanInput) {
  const routes = Map.groupBy(input.transferRoutes ?? [], row => row.code)
  const transferProducts = new Set(input.transferProducts?.map(row => JSON.stringify([row.base, row.code])))
  const byBase = new Map(products.map(row => [JSON.stringify([row.base, row.code]), row.resourceIds]))
  const loads = new Map(lines.map(line => [line.resourceId, { line, tons: 0 }]))
  const assignments = products.flatMap(row => {
    if (row.odm) return []
    const transfer = transferProducts.has(JSON.stringify([row.base, row.code]))
    let ids = row.resourceIds
    if (transfer || !ids.length) {
      const origins = transferSupplyPaths(routes.get(row.code) ?? [], month, row.code, row.base)
      ids = [...new Set([...origins.keys()].flatMap(base => byBase.get(JSON.stringify([base, row.code])) ?? []))]
    }
    return ids.map(resourceId => {
      const load = loads.get(resourceId)!
      const share = 1 / ids.length
      load.tons += (row.demandTons ?? 0) * share
      return { row, resourceId, load, share, capacity: null as Quantity, seriesTons: null as Quantity, capacityPieces: null as Quantity }
    })
  })
  const byProduct = Map.groupBy(assignments, a => a.row)
  const byLine = Map.groupBy(assignments, a => a.resourceId)
  for (const [id, entries] of byLine) {
    const load = loads.get(id)!
    if (load.line.capacity === null || load.tons <= load.line.capacity) continue
    for (const entry of entries) {
      const tons = entry.row.demandTons
      if (!tons || tons <= 0) continue
      const alternatives = byProduct.get(entry.row)!.filter(a => a.load.line.capacity !== null && a.load.tons < a.load.line.capacity)
      for (const target of alternatives) {
        const move = Math.min(load.tons - load.line.capacity, entry.share * tons, target.load.line.capacity! - target.load.tons)
        entry.share -= move / tons
        target.share += move / tons
        load.tons -= move
        target.load.tons += move
        if (load.tons <= load.line.capacity) break
      }
      if (load.tons <= load.line.capacity) break
    }
  }
  type Assignment = (typeof assignments)[number]
  function distribute(entries: Assignment[], capacity: Quantity, metric: 'demand' | 'demandTons', output: 'capacity' | 'capacityPieces' | 'seriesTons') {
    if (
      capacity !== null &&
      entries.some(a => a.row.dual) &&
      entries.reduce((total, a) => total + (a.row[metric] ?? Infinity) * a.share, 0) > capacity &&
      entries.some(a => !a.row.dual)
    ) {
      const first = entries.filter(a => !a.row.dual)
      const required = first.reduce<Quantity>((sum, a) => (sum === null || a.row[metric] === null ? null : sum + a.row[metric] * a.share), 0)
      const reserved = Math.min(capacity, required ?? capacity)
      distribute(first, reserved, metric, output)
      distribute(
        entries.filter(a => a.row.dual),
        required === null ? null : capacity - reserved,
        metric,
        output
      )
      return
    }
    const groups = [...Map.groupBy(entries, a => a.row.category).values()]
    const needs = groups.map(group => group.map(a => (a.row[metric] === null ? null : a.row[metric] * a.share)))
    const capacities = divideCapacity(
      capacity,
      needs.map(values => values.reduce<Quantity>((total, v) => (total === null || v === null ? null : total + v), 0))
    )
    groups.forEach((group, i) => {
      const amounts = divideCapacity(capacities[i], needs[i])
      group.forEach((entry, j) => {
        entry[output] = amounts[j]
      })
    })
  }
  const seriesByLine = Map.groupBy(series, row => row.resourceId)
  for (const [id, entries] of byLine) {
    const line = loads.get(id)!.line
    const sources = seriesByLine.get(id) ?? []
    const byCode = Map.groupBy(
      sources.flatMap(source => source.products.map(product => ({ code: product.code, source }))),
      item => item.code
    )
    const bySource = Map.groupBy(entries, ({ row }) => {
      const matches = byCode.get(row.code) ?? []
      return matches.length === 1 ? matches[0].source : matches.find(item => item.source.series === row.series)?.source
    })
    const demands = sources.map(source => {
      const members = bySource.get(source) ?? []
      const demand = members.reduce<Quantity>((sum, { row, share }) => (sum === null || row.demand === null ? null : sum + row.demand * share), 0)
      const protectedDemand = members.filter(a => !a.row.dual).reduce<Quantity>((sum, { row, share }) => (sum === null || row.demand === null ? null : sum + row.demand * share), 0)
      return { ...source, demand, protectedDemand, members }
    })
    const days = allocatePrioritizedDays(line.dailyTons === 0 ? 0 : line.days, demands)
    sources.forEach((source, index) => {
      source.days = days[index]
      source.capacityPieces = source.days !== null && source.dailyPieces !== null ? source.days * source.dailyPieces : null
      const members = demands[index].members
      const tons = source.days !== null && line.dailyTons !== null ? source.days * line.dailyTons : null
      distribute(members, tons, 'demandTons', 'seriesTons')
      distribute(members, source.capacityPieces, 'demand', 'capacityPieces')
    })
    distribute(entries, line.capacity, 'demandTons', 'capacity')
  }
  return products.map(row =>
    (byProduct.get(row) ?? []).map(({ resourceId, share, capacity, capacityPieces, seriesTons, load }) => ({
      resourceId,
      share,
      capacity,
      capacityPieces,
      seriesTons,
      transfer: load.line.base !== row.base
    }))
  )
}
