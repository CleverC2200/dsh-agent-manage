import type { MpsPlanInput } from './plan.ts'

export type OemSource = { code: string; kind: 'dual' | 'oem' } | { code: string; kind: 'pending'; reason: string }

export function supplySources(input: MpsPlanInput) {
  const odmCodes = new Set([...(input.odmProductCodes ?? []), ...(input.odmSupplies ?? []).map(row => row.code), ...(input.odmConflicts ?? []).map(row => row.code)])
  const oem = new Map<string, OemSource>()
  for (const source of input.oemSources ?? []) {
    const code = source.code
    if (odmCodes.delete(code) || oem.has(code)) oem.set(code, { code, kind: 'pending', reason: source.kind === 'pending' ? source.reason : 'OEM与其他供给标识冲突' })
    else oem.set(code, source)
  }
  return { odmCodes, oem }
}

type Equipment = ReturnType<typeof import('./equipment-demand.ts').allocateEquipmentDemand>[number]

export function splitEquipmentDemand<Row extends { demand: number | null; demandTons: number | null; oemReason: string }>(row: Row, equipment: Equipment, source?: OemSource) {
  const internal = { ...row, equipment, oemKind: source?.kind, oemDemand: null, oemDemandTons: null }
  if (!source || source.kind === 'pending' || row.oemReason) return internal
  const { demand, demandTons } = row
  if (source.kind === 'oem') return { ...internal, demand: 0, demandTons: 0, oemDemand: demand, oemDemandTons: demandTons }
  if (demand === 0) return { ...internal, oemDemand: 0, oemDemandTons: 0 }
  if (!equipment.length || !demand || !demandTons || equipment.some(item => item.share > 0 && (item.capacity === null || item.capacityPieces === null))) return internal
  const parts = equipment.map(item => Math.min(item.share, (item.capacity ?? 0) / demandTons, (item.capacityPieces ?? 0) / demand))
  const own = Math.min(
    1,
    parts.reduce((sum, n) => sum + n, 0)
  )
  const share = own > 1 - 1e-10 ? 1 : own
  return {
    ...internal,
    demand: demand * share,
    demandTons: demandTons * share,
    equipment: equipment.map((item, i) => ({ ...item, share: share ? parts[i] / share : 0 })),
    oemDemand: demand * (1 - share),
    oemDemandTons: demandTons * (1 - share)
  }
}
