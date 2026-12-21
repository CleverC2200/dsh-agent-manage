type SeriesDemand = { series: string; dailyPieces: number | null; demand: number | null }

export function allocateSeriesDays(days: number | null, series: SeriesDemand[]) {
  const unconfirmed = () => series.map(row => (row.demand === 0 ? 0 : null))
  if (days === null) return unconfirmed()
  const allocated = series.map(() => 0)
  let remaining = Math.floor(days * 2)
  if (!remaining) return allocated
  const needs = []
  for (const [index, { series: name, dailyPieces, demand }] of series.entries()) {
    if (demand === 0) continue
    if (demand === null || dailyPieces === null || dailyPieces <= 0) return unconfirmed()
    const exact = (2 * demand) / dailyPieces
    const units = Math.max(1, Math.ceil(exact - Number.EPSILON * 8 * exact))
    needs.push({ index, name, exact, units })
  }
  const shortage = needs.reduce((sum, row) => sum + row.units, 0) > remaining
  const eligible = needs.filter(row => !shortage || row.exact >= 1 - Number.EPSILON * 8).sort((a, b) => a.exact - b.exact || a.name.localeCompare(b.name))
  for (const [i, row] of eligible.entries()) {
    const share = Math.min(row.units, Math.floor(remaining / (eligible.length - i)))
    allocated[row.index] = share / 2
    remaining -= share
  }
  return allocated
}
