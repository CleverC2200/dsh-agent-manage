import { transferSupplyPaths, type MpsPlanInput } from './plan.ts'

type Quantity = number | null
type Product = {
  base: string
  category: string
  code: string
  demand: Quantity
  demandTons: Quantity
  resourceIds: string[]
  odm: boolean
}
type Line = { resourceId: string; base: string; capacity: Quantity }
type Series = { resourceId: string; products: { code: string }[]; capacityPieces: Quantity }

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
      return { row, resourceId, load, share, capacity: null as Quantity, capacityPieces: null as Quantity }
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
  function distribute(entries: Assignment[], capacity: Quantity, metric: 'demand' | 'demandTons', output: 'capacity' | 'capacityPieces') {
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
    distribute(entries, loads.get(id)!.line.capacity, 'demandTons', 'capacity')
    const sources = seriesByLine.get(id) ?? []
    const covered = new Set<Assignment>()
    for (const source of sources) {
      const codes = new Set(source.products.map(row => row.code))
      const members = entries.filter(a => codes.has(a.row.code))
      const previous = members.map(a => a.capacityPieces)
      distribute(members, source.capacityPieces, 'demand', 'capacityPieces')
      members.forEach((a, i) => {
        if (covered.has(a)) a.capacityPieces = a.capacityPieces === null || previous[i] === null ? null : a.capacityPieces + previous[i]
        covered.add(a)
      })
    }
  }
  return products.map(row =>
    (byProduct.get(row) ?? []).map(({ resourceId, share, capacity, capacityPieces, load }) => ({
      resourceId,
      share,
      capacity,
      capacityPieces,
      transfer: load.line.base !== row.base
    }))
  )
}
