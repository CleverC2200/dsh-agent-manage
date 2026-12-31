export type ProductionSnapshot = {
  base: string
  code: string
  name: string
  channel: string
  sourceDate: string
  days: number
  records: number
  inbound: number | null
  adjusted: number | null
  original: number | null
}

function totals() {
  return { plan: 0, inbound: 0, unplanned: 0, adjustedRows: 0, originalRows: 0 }
}

function metrics(values: ReturnType<typeof totals>, elapsed: number, days: number) {
  const { plan, inbound } = values
  const attainment = plan > 0 ? inbound / plan : null
  const delta = plan * elapsed - inbound * days
  return {
    ...values,
    attainment,
    points: plan > 0 ? (-delta * 100) / (plan * days) : null,
    deficit: plan > 0 ? Math.max(0, delta) / days : null
  }
}

export function productionAttainment(cutoff: string, rows: readonly ProductionSnapshot[]) {
  const [year, month, elapsed] = cutoff.split('-').map(Number)
  const days = new Date(Date.UTC(year, month, 0)).getUTCDate()
  if (!/^\d{4}-(0[1-9]|1[0-2])-\d{2}$/.test(cutoff) || elapsed < 1 || elapsed > days) throw Error('进度截止日无效')
  if (!rows.length) return { kind: 'empty' } as const
  const seen = new Set<string>()
  const issues: string[] = []
  const total = totals()
  const products = new Map<string, ReturnType<typeof totals> & { code: string; name: string }>()
  for (const row of rows) {
    const { code, base, channel, inbound, adjusted, original } = row
    const key = JSON.stringify([base, code, channel])
    const plan = adjusted ?? original
    const label = [base, code, channel].filter(Boolean).join(' / ')
    if (!base || !code) issues.push(label + ' 缺基地或编码')
    else if (seen.has(key) || row.records !== row.days) issues.push(label + ' 日报重复或记录数异常')
    else if (row.sourceDate !== cutoff || row.days !== elapsed) issues.push(label + ' 缺日或截止日不一致')
    else if (plan === null || !Number.isFinite(plan) || plan < 0) issues.push(label + ' 生产计划缺失或无效')
    else if (inbound === null || !Number.isFinite(inbound)) issues.push(label + ' 生产入库缺失或无效')
    else {
      const sku = products.get(code) ?? { code, name: row.name, ...totals() }
      for (const group of [sku, total]) {
        group.plan += plan
        group.inbound += inbound
        if (plan === 0) group.unplanned += inbound
        if (adjusted === null) group.originalRows++
        else group.adjustedRows++
      }
      products.set(code, sku)
    }
    seen.add(key)
  }
  if (issues.length) return { kind: 'incomplete', issues } as const
  const top = Array.from(products.values(), sku => ({ code: sku.code, name: sku.name, ...metrics(sku, elapsed, days) }))
    .filter(row => row.deficit !== null && row.deficit > 0)
    .sort((a, b) => (b.deficit ?? 0) - (a.deficit ?? 0) || (a.code < b.code ? -1 : a.code > b.code ? 1 : 0))
    .slice(0, 20)
  return { kind: 'ready', cutoff, progress: elapsed / days, total: metrics(total, elapsed, days), top } as const
}
