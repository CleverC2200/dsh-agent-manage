export const fiscalBases = ['郑州', '西南', '华东', '华南', '遂平']
const scale = 1_000_000
type Amount = number | null
type Value = Amount | '-'
type Shipment = {
  month: string
  base: string
  quantity: number
} & ({ kind: 'products' } | { kind: 'category'; category: string })

type ReferenceRow = {
  base: string
  category: string
  year: number
  metric: '发货' | '同比' | '环比' | '单月占比' | '基地占比'
  values: Value[]
}

function add(a: number, b: number) {
  const sum = a + b
  if (!Number.isSafeInteger(sum)) throw Error('发货量超出可靠精度')
  return sum
}

function series(months: Amount[]) {
  function sum(start: number, end: number): Amount {
    let total = 0
    for (const value of months.slice(start, end)) {
      if (value === null) return null
      total = add(total, value)
    }
    return total
  }
  return [...months, sum(0, 12), ...Array.from({ length: 10 }, (_, i) => sum(0, i + 2)), sum(0, 4), sum(4, 8), sum(8, 12)]
}

function ratio(current: Amount, previous: Amount, growth = false): Value {
  if (current === null || previous === null) return null
  if (previous === 0) return '-'
  return growth ? (current - previous) / previous : current / previous
}

function reconcile(month: string, rows: Shipment[]) {
  const groups = new Map<string, Map<string, number>>()
  const products = new Map<string, number>()
  const totals = new Map<string, number>()
  for (const row of rows) {
    const value = Math.round(row.quantity * scale)
    if (!Number.isSafeInteger(value) || value / scale !== row.quantity) throw Error(month + ' 发货精度异常')
    if (row.kind === 'products') {
      if (products.has(row.base)) throw Error(month + ' 产品合计重复')
      products.set(row.base, value)
      continue
    }
    const group = groups.get(row.category) ?? new Map<string, number>()
    if (group.has(row.base)) throw Error(month + ' 大类发货重复')
    group.set(row.base, value)
    groups.set(row.category, group)
    totals.set(row.base, add(totals.get(row.base) ?? 0, value))
  }
  let national = 0
  let unassigned = 0
  for (const base of new Set([...products.keys(), ...totals.keys()])) {
    const quantity = products.get(base)
    if (quantity === undefined || quantity !== totals.get(base)) throw Error(month + ' ' + (base || '未归属') + ' 产品和大类发货未对平')
    national = add(national, quantity)
    if (!fiscalBases.includes(base)) unassigned = add(unassigned, quantity)
  }
  return {
    groups,
    audit: {
      month,
      national: rows.length ? national / scale : null,
      assigned: rows.length ? (national - unassigned) / scale : null,
      unassigned: rows.length ? unassigned / scale : null,
      baseTotals: fiscalBases.map(base => {
        const qty = products.get(base)
        return qty === undefined ? null : qty / scale
      }),
      negative: rows.flatMap(row => (row.kind === 'category' && row.quantity < 0 ? [(row.base || '未归属') + '·' + row.category + ' ' + row.quantity] : []))
    }
  }
}

export function fiscalReference(months: string[], shipments: Shipment[]) {
  if (!shipments.length) throw Error('未读到可对账的月度发货数据')
  const byMonth = Map.groupBy(shipments, row => row.month)
  const data = new Map(months.map(month => [month, reconcile(month, byMonth.get(month) ?? [])]))
  if ([...byMonth.keys()].some(month => !data.has(month))) throw Error('发货月份超出查询范围')
  const categories = new Set([...data.values()].flatMap(entry => [...entry.groups.keys()]))
  const years = [...new Set(months.map(month => Number(month.slice(0, 4)) - Number(month.slice(5) < '07')))]
  const rows: ReferenceRow[] = []
  for (const category of categories) {
    const national = new Map<number, Amount[]>()
    for (const base of ['全国', ...fiscalBases]) {
      const history = new Map<number, Amount[]>()
      for (const year of years) {
        const values = series(
          Array.from({ length: 12 }, (_, index) => {
            const month = year + Number(index >= 6) + '-' + String(((index + 6) % 12) + 1).padStart(2, '0')
            const group = data.get(month)?.groups.get(category)
            if (!group) return null
            if (base === '全国') return [...group.values()].reduce(add, 0)
            return group.get(base) ?? null
          })
        )
        history.set(year, values)
        if (base === '全国') national.set(year, values)
      }
      const metrics: ReferenceRow['metric'][] = ['发货', '同比', '环比', base === '全国' ? '单月占比' : '基地占比']
      for (const metric of metrics) {
        for (const [year, current] of history) {
          const prior = history.get(year - 1)
          const total = national.get(year)
          const values = current.map((value, i) => {
            switch (metric) {
              case '发货':
                return value === null ? null : value / scale
              case '同比':
                return ratio(value, prior?.[i] ?? null, true)
              case '环比':
                return i >= 12 ? null : ratio(value, i ? current[i - 1] : (prior?.[11] ?? null))
              case '单月占比':
                return ratio(value, current[12])
              case '基地占比':
                return ratio(value, total?.[i] ?? null)
            }
          })
          rows.push({ category, base, year, metric, values })
        }
      }
    }
  }
  return { rows, audit: [...data.values()].map(entry => entry.audit) }
}
