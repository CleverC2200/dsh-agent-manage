import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { URL } from 'node:url'
import queries from '../business-resources/inventory-apsplan/skills/plan-operations-weekly-report/scripts/query-exceptions.cjs'
import weekly from '../business-resources/inventory-apsplan/skills/plan-operations-weekly-report/scripts/weekly-report.cjs'

const { AbortController } = globalThis
const period = { start: '2026-11-30', end: '2026-12-06' }
const rule = { healthyOp: '>', healthyValue: 95, severeOp: '<', severeValue: 90 }
const template = readFileSync(
  new URL('../business-resources/inventory-apsplan/skills/plan-operations-weekly-report/assets/weekly-report-html-template.html', import.meta.url),
  'utf8'
)

function inspect(model, materialGroup = true) {
  const keys = ['stat_time', 'base_name', 'director_name', 'category_name']
  if (materialGroup) keys.push('material_group_name')
  const field = key => ({ name: model + '.' + key, aliasMember: key })
  return {
    semanticModel: [
      {
        name: model,
        dimensions: keys.map(field),
        measures: ['value_final', 'numerator_final', 'denominator_final'].map(field)
      }
    ]
  }
}

test('周跨月、跨年及不存在的月同比日', () => {
  const ranges = weekly.windows(period.start, period.end)
  assert.deepEqual(ranges.month, ['2026-12-01', '2026-12-06'])
  assert.deepEqual(ranges.prevWeek, ['2026-11-23', '2026-11-29'])
  assert.deepEqual(weekly.windows('2026-12-28', '2027-01-03').prevMonth, ['2026-12-01', '2026-12-03'])
  assert.equal(weekly.windows('2024-02-26', '2024-02-29').yearMonth, null)
  assert.equal(weekly.windows('2026-03-25', '2026-03-31').prevMonth, null)
})

test('应责总监按基地隔离，按品类筛选，分页后仍排除达标项', async () => {
  const call = async (method, args) => {
    if (method === 'inspect_cube_model') return inspect(args.model)
    const { name, query } = args.queries[0]
    assert.deepEqual(
      query.dimensions.map(k => k.split('.')[1]),
      ['base_name', 'director_name', 'category_name']
    )
    const rows = (query.offset === 0 ? [96, 95] : [89]).map((value, i) => ({
      base_name: query.offset === 0 ? '甲' : '乙',
      director_name: '同名',
      category_name: i ? 'A' : 'B',
      value_final: value
    }))
    return { datasets: [{ name, offset: query.offset, dataStatus: 'ok', hasMorePages: query.offset === 0, rows }] }
  }
  const result = await queries.queryExceptions({ ...period, metric: '订单满足率', scope: '应责总监', rules: { '*': rule } }, call, new AbortController().signal)
  assert.equal(result.examined, 3)
  assert.deepEqual(
    result.exceptions.map(e => [e.base, e.child, e.status]),
    [
      ['乙', 'B', 'severe'],
      ['甲', 'A', 'warning']
    ]
  )
})

test('整份周报每个模型只检查一次，单项失败不中断其余指标，按实际维度下钻', async () => {
  let inspections = 0
  const call = async (method, args) => {
    if (method === 'inspect_cube_model') {
      inspections++
      return inspect(args.model)
    }
    const model = args.queries[0].query.measures[0].split('.')[0]
    if (model === queries.models.get('改单率')) throw Error('CUBE_QUERY_REJECTED')
    return {
      datasets: args.queries.map(({ name, query }) => {
        const row = { value_final: 90, numerator_final: 90, denominator_final: model === queries.models.get('可发货天数') ? 1 : 100 }
        for (const dim of query.dimensions || []) row[dim.split('.')[1]] = '甲<乙'
        return { name, offset: 0, dataStatus: 'ok', hasMorePages: false, rows: [row] }
      })
    }
  }
  const files = new Map()
  const result = await weekly.runWeekly(
    { ...period, rules: { 订单满足率: { child: rule, 全国: rule } } },
    call,
    (file, body) => files.set(file, body),
    new AbortController().signal,
    template
  )
  assert.equal(inspections, 6)
  assert.equal(files.size, 10)
  assert.ok(JSON.parse(files.get('current-drill.json')).records.some(r => r.drill?.some(d => d.exceptions)))
  assert.match(files.get('当期下钻-' + result.filename), /当期快照（未含比较期）/)
  assert.doesNotMatch(files.get(result.filename), /当期快照（未含比较期）/)
  assert.equal(JSON.parse(files.get('current.json')).records.length, 6)
  const html = files.get(result.filename)
  assert.equal(html.match(/<template class="child-exceptions">/g)?.length, 6)
  assert.match(html, /CUBE_QUERY_REJECTED/)
  assert.match(html, /<th>物料组<\/th>/)
  assert.match(html, /甲&lt;乙/)
  assert.doesNotMatch(html, /DEMO-V1|页面演示|NaN/)
})

test('比较期过慢时先保存已验收的当期下钻，保留已查询的比较期并按时生成周报', async () => {
  const files = new Map()
  let time = 0,
    history = 0
  const call = async (method, args) => {
    if (method === 'inspect_cube_model') return inspect(args.model)
    if (args.queries.some(job => /^(prev|year)/.test(job.name))) {
      history++
      time += 17 * 60 * 1000
    }
    return {
      datasets: args.queries.map(({ name, query }) => {
        const row = { value_final: 80, numerator_final: 80, denominator_final: 100 }
        for (const dim of query.dimensions || []) row[dim.split('.')[1]] = '甲'
        return { name, offset: 0, dataStatus: 'ok', rows: [row] }
      })
    }
  }
  const result = await weekly.runWeekly(
    { ...period, rules: { 订单满足率: { child: rule } } },
    call,
    (file, body) => files.set(file, body),
    new AbortController().signal,
    template,
    () => time
  )
  assert.equal(history, 1)
  assert.equal(result.stopped, '已预留报告生成时间')
  const first = JSON.parse(files.get('current-drill.json')).records[0]
  assert.equal(first.values.全国.prevMonth, undefined)
  assert.equal(JSON.parse(files.get(queries.models.get(first.metric) + '.json')).record.values.全国.prevMonth['[]'], 80)
  for (const file of [result.filename, '当期下钻-' + result.filename]) assert.match(files.get(file), /class="child-exceptions"/)
  assert.match(files.get(result.filename), /比较期 · 已预留报告生成时间，剩余查询未执行/)
})

test('未发布物料组时报告缺口，不发起无效查询或构造异常', async () => {
  const result = await queries.queryExceptions(
    { ...period, metric: '订单满足率', scope: '品类', rules: { '*': rule } },
    async (name, args) => {
      assert.equal(name, 'inspect_cube_model')
      return inspect(args.model, false)
    },
    new AbortController().signal
  )
  assert.equal(result.status, 'incomplete')
  assert.deepEqual(result.exceptions, [])
  assert.match(result.gaps[0], /material_group_name/)
})

test('全国当期无记录也独立筛查下级并保留局部异常', async () => {
  const calls = []
  const missing = queries.models.get('订单满足率')
  const call = async (method, args) => {
    if (method === 'inspect_cube_model') {
      const result = inspect(args.model)
      result.semanticModel[0].dimensions.push({ name: args.model + '.metric_result', aliasMember: 'metric_result' })
      return result
    }
    const model = args.queries[0].query.measures[0].split('.')[0]
    calls.push({ model, names: args.queries.map(job => job.name) })
    if (model !== missing) return { datasets: args.queries.map(job => ({ name: job.name, dataStatus: 'empty' })) }
    return {
      datasets: args.queries.map(({ name }) => ({
        name,
        offset: 0,
        dataStatus: 'partial',
        rows:
          name === 'exceptions'
            ? [{ base_name: '甲', director_name: '总监甲', category_name: '食品', material_group_name: '组甲', value_final: 80 }]
            : [{ value_final: null, metric_result: JSON.stringify({ missingReason: '所选范围查询结果无记录' }) }]
      }))
    }
  }
  const files = new Map()
  const report = await weekly.runWeekly(
    { ...period, rules: { 订单满足率: { child: rule, 全国: rule } } },
    call,
    (file, body) => files.set(file, body),
    new AbortController().signal,
    template
  )
  assert.deepEqual(
    calls.slice(0, 12),
    [...queries.models.values()].flatMap(model => ['month', 'week'].map(name => ({ model, names: [name] })))
  )
  assert.equal(calls.filter(job => job.model === missing && job.names.includes('exceptions')).length, 6)
  assert.equal(report.metrics.find(item => item.metric === '订单满足率').drill.filter(d => d.exceptions === 1).length, 6)
  assert.equal(report.metrics.find(item => item.metric === '订单满足率').week, null)
  assert.match(files.get(report.filename), /所选范围查询结果无记录/)
  assert.ok(calls.every(job => job.names.length === 1))
})

test('网关停止后不再发送请求，保留原始失败码', async () => {
  let count = 0
  const call = async (method, args) => {
    if (method === 'inspect_cube_model') return inspect(args.model)
    count++
    throw Error('CUBE_UNAVAILABLE')
  }
  const result = await weekly.runWeekly({ ...period, rules: {} }, call, () => {}, new AbortController().signal, template)
  assert.equal(count, 1)
  assert.equal(result.metrics.length, 6)
  assert.ok(result.metrics.every(item => item.firstGap.includes('CUBE_UNAVAILABLE')))
})

const days = { healthyOp: '<', healthyValue: 11, severeOp: '>=', severeValue: 11 }
const daysPolicy = { 基地: days, 郑州: { healthyOp: '<=', healthyValue: 12.5, severeOp: '>', severeValue: 12.5 } }

test('可发货天数按基地目标筛查，保留部分响应中的有效行及对应基地，排除空值和达标项', async () => {
  const call = async (method, args) => {
    if (method === 'inspect_cube_model') return inspect(args.model)
    const rows = [
      ['郑州', 12.5],
      ['西南', 12.5],
      ['遂平', 10.99],
      ['华南', null],
      ['华东', 11]
    ].map(([base_name, value_final]) => ({ base_name, value_final, director_name: '同名', category_name: '甲' }))
    return { datasets: [{ name: 'exceptions', dataStatus: 'partial', offset: 0, rows }] }
  }
  for (const scope of ['基地', '应责总监']) {
    const result = await queries.queryExceptions({ metric: '可发货天数', scope, ...period, rules: { policy: daysPolicy } }, call)
    assert.equal(result.status, 'incomplete')
    assert.equal(result.examined, 4)
    assert.deepEqual(
      result.exceptions.map(e => [e.base || e.parent, e.value, e.reference]),
      [
        ['西南', 12.5, scope === '基地' ? '基地目标' : '对应基地目标'],
        ['华东', 11, scope === '基地' ? '基地目标' : '对应基地目标']
      ]
    )
    assert.ok(result.exceptions.every(e => e.status === 'severe' && e.target === '< 11天'))
  }
  const explicit = await queries.queryExceptions({ metric: '可发货天数', scope: '基地', ...period, policy: { ...daysPolicy, child: days } }, call)
  assert.equal(explicit.exceptions.length, 3)
  assert.ok(explicit.exceptions.every(e => !e.reference))
})

test('品类目标可供物料组筛查，全国目标不直接下传', async () => {
  const input = { ...period, metric: '订单满足率', scope: '品类' }
  const call = async (method, args) =>
    method === 'inspect_cube_model'
      ? inspect(args.model)
      : { datasets: [{ name: 'exceptions', offset: 0, dataStatus: 'ok', rows: [{ category_name: '甲', material_group_name: '乙', value_final: 93 }] }] }
  const result = await queries.queryExceptions({ ...input, policy: { 品类: rule } }, call)
  assert.equal(result.exceptions[0].reference, '品类目标')
  assert.equal(result.exceptions[0].child, '乙')
  const missing = await queries.queryExceptions({ ...input, policy: { 全国: rule } }, async () => assert.fail('不应查询'))
  assert.equal(missing.examined, 0)
  assert.equal(missing.status, 'incomplete')
})

test('整份周报在无 child 时仍生成带筛查依据的月度及周度入口', async () => {
  const call = async (method, args) => {
    if (method === 'inspect_cube_model') return inspect(args.model, false)
    return {
      datasets: args.queries.map(({ name, query }) => {
        const isDays = query.measures[0].startsWith(queries.models.get('可发货天数') + '.')
        const rows = isDays ? [{ base_name: '西南', director_name: '甲', category_name: '面点', value_final: 13.81, numerator_final: 13.81, denominator_final: 1 }] : []
        return { name, offset: 0, dataStatus: rows.length ? 'ok' : 'empty', rows }
      })
    }
  }
  const files = new Map()
  const report = await weekly.runWeekly({ ...period, rules: { 可发货天数: daysPolicy } }, call, (k, v) => files.set(k, v), new AbortController().signal, template)
  const html = files.get(report.filename)
  assert.equal(html.match(/<template class="child-exceptions">/g)?.length, 4)
  assert.match(html, /参考基地目标/)
  assert.match(html, /参考对应基地目标/)
  const drill = report.metrics.find(m => m.metric === '可发货天数').drill
  assert.deepEqual(drill.find(d => d.scope === '基地').referenceSources, ['基地目标'])
  assert.deepEqual(drill.find(d => d.scope === '应责总监').referenceSources, ['对应基地目标'])
  assert.match(html, /物料组维度未发布/)
  assert.doesNotMatch(html, /子级阈值待确认/)
})

test('物料组按基础量重算，冲突映射与零分母单独排除，严重优先且同级按偏差降序', async () => {
  const { mapping, screen } = await import('../business-resources/inventory-apsplan/skills/plan-operations-weekly-report/scripts/material-groups.cjs')
  const idx = mapping([
    ['01', '甲', 'A', '一'],
    ['02', '甲', 'A', '一'],
    ['03', '甲', 'B', '二'],
    ['04', '甲', 'C', '三'],
    ['05', '甲', 'D', '四'],
    ['05', '甲', 'E', '五'],
    ['06', '甲', 'F', '六'],
    ['07', '甲', 'G', '七']
  ])
  const gaps = []
  const policy = { 品类: { healthyOp: '<', healthyValue: 11, severeOp: '>', severeValue: 15 } }
  const b = screen(
    [
      ['西南', '甲', '01', 40, 0],
      ['西南', '甲', '02', 20, 5],
      ['西南', '甲', '03', 40, 2],
      ['西南', '甲', '04', 90, 3],
      ['西南', '甲', '05', 120, 1],
      ['西南', '甲', '06', 900, 0],
      ['西南', '甲', '07', 10, 5]
    ],
    idx,
    '可发货天数',
    policy,
    false,
    g => gaps.push(g)
  )
  assert.equal(b.examined, 4)
  assert.deepEqual(
    b.exceptions.map(i => [i.code, i.value, i.status]),
    [
      ['C', 30, 'severe'],
      ['B', 20, 'severe'],
      ['A', 12, 'warning']
    ]
  )
  assert.ok(gaps.some(v => v.includes('唯一映射')))
  assert.ok(gaps.some(v => v.includes('分母为零')))
})

test('低于目标和超过目标均按相对偏差排序，保留同名总监的基地边界', async () => {
  const { mapping, screen } = await import('../business-resources/inventory-apsplan/skills/plan-operations-weekly-report/scripts/material-groups.cjs')
  const idx = mapping([['001', '甲', 'A', '名称']])
  const rows = [
    ['郑州', '同名', '001', 13, 1],
    ['西南', '同名', '001', 12, 1],
    ['西南', '归属待补全', '001', 60, 1]
  ]
  const batch = screen(rows, idx, '可发货天数', daysPolicy, true, () => {})
  assert.deepEqual(
    batch.exceptions.map(e => [e.owner, e.base, e.threshold]),
    [
      ['同名', '西南', 11],
      ['同名', '郑州', 12.5]
    ]
  )
  assert.deepEqual(
    [
      { value: 85, threshold: 95, status: 'severe' },
      { value: 80, threshold: 95, status: 'severe' }
    ]
      .sort(queries.bySeverity)
      .map(e => e.value),
    [80, 85]
  )
})

test('周报在同一库存快照下复用两条独立的物料组取数路径，月周均可继续展开', async () => {
  const stock = queries.models.get('可发货天数')
  const mapping = 'agents_scm_material_in_out_summary_d'
  let skuCalls = 0
  const call = async (method, args) => {
    if (method === 'inspect_cube_model') {
      const data = inspect(args.model, false)
      const names = args.model === mapping ? ['material_code', 'product_categ_name', 'material_group', 'material_group_name'] : ['sku_code', 'metric_result']
      data.semanticModel[0].dimensions.push(...names.map(key => ({ name: args.model + '.' + key, aliasMember: key })))
      return data
    }
    return {
      datasets: args.queries.map(({ name, query }) => {
        const model = (query.measures?.[0] || query.dimensions[0]).split('.')[0]
        const rows = []
        if (model === mapping) rows.push({ material_code: '001', product_categ_name: '休闲', material_group: 'G1', material_group_name: '油条' })
        if (model === stock) {
          if (query.dimensions?.includes(stock + '.sku_code')) skuCalls++
          rows.push({
            base_name: '西南',
            category_name: '休闲',
            director_name: '甲',
            sku_code: '001',
            numerator_final: 45,
            denominator_final: 3,
            value_final: 15,
            metric_result: JSON.stringify({ dataset_generation: 'g1', snapshotDate: '2026-12-05' })
          })
        }
        return { name, dataStatus: rows.length ? 'ok' : 'empty', offset: 0, rows, hasMorePages: false }
      })
    }
  }
  const files = new Map()
  const report = await weekly.runWeekly({ ...period, rules: { 可发货天数: daysPolicy } }, call, (k, v) => files.set(k, v), new AbortController().signal, template)
  assert.equal(skuCalls, 2)
  const record = JSON.parse(files.get(stock + '.json')).record
  assert.equal(record.details.filter(d => d.scope === '品类' && d.directorGroups.exceptions.length === 1).length, 2)
  const summary = report.metrics.find(m => m.metric === '可发货天数')
  assert.deepEqual(summary.drill, record.drill)
  assert.equal(Object.hasOwn(summary, 'exceptions'), false)
  for (const name of ['month', 'week']) {
    const d = summary.drill.find(item => item.period === name && item.scope === '品类')
    assert.equal(d.distinctCodes, 1)
    assert.equal(d.linkedCategories, 1)
    assert.equal(d.directorGroups.linkedCategories, 1)
    assert.equal(d.directorGroups.exceptions, 1)
  }
  const html = files.get(report.filename)
  assert.equal(html.match(/class="material-code">G1/g)?.length, 6)
  assert.ok(record.details.every(d => d.exceptions[0].inventory === 45))
  assert.match(html, /现存 45 件/)
  assert.ok(!record.gaps.some(message => message.includes('物料组维度未发布')))
})

test('物料组验收按期间去重，拦截异常重复、达标行和严重程度倒序，标明回算差异', () => {
  const a = { base: '西南', parent: '甲', child: '一', code: 'G1', value: 18, threshold: 11, status: 'severe', parentValue: 16 }
  const b = { ...a, base: '华南', value: 12, status: 'warning' }
  const make = exceptions => ({
    metric: '可发货天数',
    gaps: [],
    details: [
      { name: 'week', scope: '基地', examined: 1, exceptions: [{ parent: '西南', child: '甲', value: 14, status: 'severe' }] },
      { name: 'week', scope: '品类', source: 'mapping', examined: 2, exceptions }
    ]
  })
  const record = make([a, b])
  const summary = weekly.drillSummary(record)[1]
  assert.deepEqual([summary.exceptions, summary.distinctCodes, summary.severe, summary.warning, summary.linkedCategories], [2, 1, 1, 1, 2])
  assert.equal(summary.descendantOnly, 1)
  assert.match(record.gaps[0], /回算/)
  for (const list of [[a, a], [b, a], [{ ...a, status: 'healthy' }]]) assert.throws(() => weekly.drillSummary(make(list)), /异常明细/)
})

test('汇总与品类全部达标时仍按最严重的物料组展开，路径不计作异常且不串总监、期间和基地', async () => {
  const { categoryPaths, renderReport } = await import('../business-resources/inventory-apsplan/skills/plan-operations-weekly-report/scripts/weekly-html.cjs')
  const group = { base: '西南', parent: '甲', code: 'G1', child: '小组一', value: 18, threshold: 11, status: 'severe', parentValue: 8 }
  const other = { ...group, parent: '乙', code: 'G2', value: 15 }
  const details = [
    { name: 'week', scope: '基地', examined: 3, exceptions: [], categoryValues: { '["西南","甲"]': 8, '["西南","乙"]': 8, '["西南","丙"]': 5 } },
    { name: 'week', scope: '应责总监', examined: 2, exceptions: [] },
    {
      name: 'week',
      scope: '品类',
      source: 'mapping',
      examined: 3,
      exceptions: [group, other],
      directorGroups: {
        examined: 3,
        exceptions: [
          { ...group, owner: '同名' },
          { ...other, owner: '同名', base: '华南' }
        ]
      }
    }
  ]
  const records = [...queries.models.keys()].map(metric => ({
    metric,
    gaps: [],
    values: { 全国: { month: { '[]': 8 }, week: { '[]': 8 } } },
    details: metric === '可发货天数' ? details : []
  }))
  const stock = records.at(-1)
  const stats = weekly.drillSummary(stock)
  assert.equal(stats[0].exceptions, 0)
  assert.equal(stats[2].linkedGroups, 2)
  assert.equal(stats[2].descendantOnly, 2)
  assert.equal(stats[2].directorGroups.descendantOnly, 2)
  assert.equal(categoryPaths(stock, '应责总监', 'month').length, 0)
  assert.deepEqual(
    categoryPaths(stock, '应责总监', 'week').map(p => [p.base, p.groups.map(g => g.code)]),
    [
      ['西南', ['G1']],
      ['华南', ['G2']]
    ]
  )
  const html = renderReport({ ranges: weekly.windows(period.start, period.end), records, template, rules: { 可发货天数: { 全国: daysPolicy.基地 } } })
  assert.match(html, /href="#category-week">本周局部异常/)
  assert.doesNotMatch(html, /href="#category-month"|<td>丙/)
  assert.equal(html.match(/data-status="context"/g).length, 4)
  assert.equal(html.match(/class="material-code"/g).length, 6)
  assert.ok(html.indexOf('小组一') < html.indexOf('G2'))
})

test('货龄使用超龄库存和现库存原值，2%和4%计预警，库存为零和超龄大于库存不判级', async () => {
  const metric = '60天以上货龄占比'
  const values = [19999, 20000, 40000, 40001, 0, 1000001]
  const call = async (method, args) => {
    if (method === 'inspect_cube_model') return inspect(args.model)
    assert.equal(args.queries[0].query.measures.length, 3)
    const rows = values.map((n, i) => ({
      base_name: '甲',
      category_name: '类' + i,
      value_final: Number((n / 10000).toFixed(2)),
      numerator_final: n,
      denominator_final: i === 4 ? 0 : 1000000
    }))
    return { datasets: [{ name: 'exceptions', dataStatus: 'ok', rows, offset: 0 }] }
  }
  const result = await queries.queryExceptions({ metric, scope: '基地', ...period }, call)
  assert.deepEqual(
    result.exceptions.map(e => [e.agedInventory, e.status]),
    [
      [40001, 'severe'],
      [40000, 'warning'],
      [20000, 'warning']
    ]
  )
  assert.ok(result.exceptions.every(e => e.inventory === 1000000))
  assert.equal(result.status, 'incomplete')
})

test('作废和改单按全国分档作参考，准交率不按SKU直接累加', async () => {
  const policy = { 全国: { healthyOp: '<', healthyValue: 2, severeOp: '>', severeValue: 5 } }
  const binding = { meta: { reconciliation: { contract: { grouping: { additive: true } } } } }
  for (const metric of ['作废率', '改单率']) {
    assert.ok(queries.canMapGroups(metric, '品类', policy, binding))
    const result = await queries.queryExceptions({ metric, scope: '应责总监', policy, ...period }, async (method, args) =>
      method === 'inspect_cube_model'
        ? inspect(args.model)
        : {
            datasets: [
              { name: 'exceptions', offset: 0, dataStatus: 'ok', rows: [1, 2, 6].map(v => ({ base_name: '郑州', category_name: '类' + v, director_name: '甲', value_final: v })) }
            ]
          }
    )
    assert.deepEqual(
      result.exceptions.map(e => [e.value, e.reference]),
      [
        [6, '全国分档'],
        [2, '全国分档']
      ]
    )
  }
  assert.ok(!queries.canMapGroups('准交率', '品类', { child: rule }, binding))
})

test('货龄物料组先加件数再计算，保留现存和超龄数量', async () => {
  const { mapping, screen } = await import('../business-resources/inventory-apsplan/skills/plan-operations-weekly-report/scripts/material-groups.cjs')
  const idx = mapping([
    ['1', '食品', 'G', '甲'],
    ['2', '食品', 'G', '甲']
  ])
  const metric = '60天以上货龄占比'
  const batch = screen(
    [
      ['郑州', '食品', '1', 30, 200],
      ['郑州', '食品', '2', 10, 800]
    ],
    idx,
    metric,
    queries.screeningPolicy(metric),
    false,
    assert.fail
  )
  assert.deepEqual(
    batch.exceptions.map(e => [e.inventory, e.agedInventory, e.value, e.status]),
    [[1000, 40, 4, 'warning']]
  )
})

test('订单物料组查询中断时，六项品类筛查与库存件数均已保存', async () => {
  const files = new Map()
  const mapping = 'agents_scm_material_in_out_summary_d'
  const cancel = queries.models.get('作废率')
  const turnover = queries.models.get('可发货天数')
  const call = async (method, args) => {
    if (method === 'inspect_cube_model') {
      const result = inspect(args.model, false)
      const binding = result.semanticModel[0]
      const fields = args.model === mapping ? ['material_code', 'product_categ_name', 'material_group', 'material_group_name'] : ['sku_code']
      binding.dimensions.push(...fields.map(key => ({ name: args.model + '.' + key, aliasMember: key })))
      binding.meta = { reconciliation: { contract: { grouping: { additive: args.model === cancel } } } }
      return result
    }
    return {
      datasets: args.queries.map(({ name, query }) => {
        const model = (query.measures || query.dimensions)[0].split('.')[0]
        if (query.dimensions?.includes(cancel + '.sku_code')) throw Error('CUBE_UNAVAILABLE')
        const row =
          model === mapping
            ? { material_code: '01', product_categ_name: '饺子', material_group: 'G', material_group_name: '甲' }
            : {
                base_name: '西南',
                director_name: '甲',
                category_name: '饺子',
                sku_code: '01',
                numerator_final: 20,
                denominator_final: model === turnover ? 1 : 100,
                value_final: 20
              }
        return { name, dataStatus: 'ok', offset: 0, rows: [row] }
      })
    }
  }
  const low = { healthyOp: '<', healthyValue: 2, severeOp: '>', severeValue: 5 }
  const rules = { 作废率: { 全国: low }, 改单率: { 全国: low }, 订单满足率: { child: rule }, 准交率: { child: rule }, 可发货天数: daysPolicy }
  const report = await weekly.runWeekly({ ...period, rules }, call, (k, v) => files.set(k, v), new AbortController().signal, template)
  assert.equal(report.stopped, 'CUBE_UNAVAILABLE')
  const snapshot = JSON.parse(files.get('current-drill.json'))
  assert.equal(snapshot.records.filter(r => r.details.some(d => d.scope === '基地' && d.exceptions.length)).length, 6)
  assert.match(files.get(report.filename), /超龄 20 件/)
  assert.match(files.get(report.filename), /现存 100 件/)
  assert.match(files.get(report.filename), /现存 20 件/)
  assert.match(files.get(report.filename), /CUBE_UNAVAILABLE/)
})

test('月累计只缺总监归属时明确说明，混合缺口保留数据不全提示，每次只执行一个窗口', async () => {
  for (const mixed of [false, true]) {
    const files = new Map()
    let pending = 0,
      peak = 0,
      largest = 0
    const call = async (method, args) => {
      if (method === 'inspect_cube_model') return inspect(args.model, false)
      largest = Math.max(largest, args.queries.length)
      peak = Math.max(peak, ++pending)
      await Promise.resolve()
      pending--
      const { name, query } = args.queries[0]
      const row = { base_name: '甲', director_name: '总监甲', category_name: '食品', value_final: 100, numerator_final: 1, denominator_final: 1 }
      const rows = [row]
      if (name === 'exceptions' && query.dimensions.length === 3 && query.timeDimensions[0].dateRange[0] === '2026-12-01') {
        rows.push({ ...row, director_name: '归属待补全' })
        if (mixed) rows.push({ ...row, value_final: null })
      }
      return { datasets: [{ name, dataStatus: 'ok', offset: 0, rows }] }
    }
    const report = await weekly.runWeekly({ ...period, rules: { 准交率: { child: rule } } }, call, (k, v) => files.set(k, v), new AbortController().signal, template)
    assert.equal(peak, 1)
    assert.equal(largest, 1)
    const m = report.metrics.find(x => x.metric === '准交率').drill.find(d => d.period === 'month' && d.scope === '应责总监')
    assert.equal(m.status, 'incomplete')
    assert.equal(m.examined, 1)
    assert.equal(m.coverageNote, mixed ? undefined : '部分总监归属待补全')
    const html = files.get(report.filename)
    assert.ok(html.includes(mixed ? '月累计数据不全' : '月累计已核分组未见异常（部分总监归属待补全）'))
    assert.match(html, /本周未见异常/)
  }
})
