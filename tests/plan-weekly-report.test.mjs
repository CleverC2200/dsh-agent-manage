import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { URL } from 'node:url'
import queries from '../business-resources/inventory-apsplan/skills/plan-operations-weekly-report/scripts/query-exceptions.cjs'
import flow from '../business-resources/inventory-apsplan/skills/plan-operations-weekly-report/scripts/weekly-flow.cjs'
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

test('整份周报每个模型只检查一次，单项失败不中断其余指标，单层明细纳入报告', async () => {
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
  assert.equal(files.size, 8)
  assert.ok(!files.has('current-drill.json'))
  assert.equal(JSON.parse(files.get('current.json')).records.length, 6)
  const html = files.get(result.filename)
  assert.match(html, /metric-focus/)
  assert.match(html, /CUBE_QUERY_REJECTED/)
  assert.doesNotMatch(html, /物料组/)
  assert.match(html, /甲&lt;乙/)
  assert.doesNotMatch(html, /DEMO-V1|页面演示|NaN/)
})

test('比较期过慢时保留已查询的比较期，当期异常优先于比较期', async () => {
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
  const first = JSON.parse(files.get('current.json')).records[0]
  assert.equal(first.values.全国.prevMonth, undefined)
  assert.equal(JSON.parse(files.get(queries.models.get(first.metric) + '.json')).record.values.全国.prevMonth['[]'], 80)
  assert.match(files.get(result.filename), /<template class="child-exceptions"/)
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

test('全国当期无记录仍取分维度主表', async () => {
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
      datasets: args.queries.map(({ name, query }) => ({
        name,
        offset: 0,
        dataStatus: 'partial',
        rows: query.dimensions?.some(k => k.endsWith('.base_name'))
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
  assert.ok(calls.some(job => job.names.includes('exceptions')))
  assert.match(files.get(report.filename), /总监甲/)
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

test('保留可发货天数主表风险和库存数量，不出现物料组', async () => {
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
  assert.match(html, /13.81天/)
  assert.match(html, /data-status-row="severe"/)
  assert.doesNotMatch(html, /物料组维度未发布|子级阈值待确认/)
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

test('库存快照取主表及单层明细，不再查询商品或物料字典', async () => {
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
  assert.equal(skuCalls, 0)
  const record = JSON.parse(files.get(stock + '.json')).record
  assert.deepEqual(record.details.map(x => x.scope).sort(), ['基地', '应责总监', '品类', '基地', '应责总监', '品类'].sort())
  const html = files.get(report.filename)
  assert.doesNotMatch(html, /material-code|G1/)
  assert.match(html, /当前库存量 45 件/)
  assert.ok(!record.gaps.some(message => message.includes('物料组维度未发布')))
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

test('订单物料组接口不可用不影响主表及库存数量交付', async () => {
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
  assert.equal(report.stopped, undefined)
  assert.ok(!files.has('current-drill.json'))
  assert.match(files.get(report.filename), /60天以上库存量 20 件/)
  assert.match(files.get(report.filename), /当前库存量 100 件/)
  assert.match(files.get(report.filename), /当前库存量 20 件/)
  assert.doesNotMatch(files.get(report.filename), /CUBE_UNAVAILABLE/)
})

test('每次只执行一个窗口，缺失的总监主表不影响其他维度', async () => {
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
      if (mixed && query.dimensions?.some(k => k.endsWith('.director_name')) && name === 'month') rows.length = 0
      return { datasets: [{ name, dataStatus: 'ok', offset: 0, rows }] }
    }
    const report = await weekly.runWeekly({ ...period, rules: { 准交率: { child: rule } } }, call, (k, v) => files.set(k, v), new AbortController().signal, template)
    assert.equal(peak, 1)
    assert.equal(largest, 1)
    const html = files.get(report.filename)
    assert.match(html, /月累计数据不全/)
    assert.match(html, /总监甲/)
    assert.equal(JSON.parse(files.get(queries.models.get('准交率') + '.json')).record.gaps.includes('应责总监 month · 无记录'), mixed)
  }
})

const regionScope = '大区省区'
const changeRule = { healthyOp: '<', healthyValue: 2, severeOp: '>', severeValue: 5 }

function regionalModel(model, extra = []) {
  const info = inspect(model, false)
  const view = info.semanticModel[0]
  view.meta = { reconciliation: { contract: { grouping: { additive: model !== queries.models.get('准交率') } } } }
  for (const field of ['region_name', 'province_name', 'customer_code', 'sku_code', ...extra]) view.dimensions.push({ name: model + '.' + field, aliasMember: field })
  return info
}

const regionReply = (name, rows) => ({ datasets: [{ name, rows, offset: 0, total: rows.length, dataStatus: 'ok', hasMorePages: false }] })
test('作废和改单按大区、省区、客户唯一归属到销售组，仅保留异常，冲突映射不计入', async () => {
  const cache = {}
  let lookups = 0
  const call = async (method, args) => {
    if (method === 'inspect_cube_model') {
      if (args.model !== 'dealer_data_qa') return regionalModel(args.model)
      return {
        semanticModel: [
          {
            name: args.model,
            dimensions: ['cust_code', 'region_name', 'province_region_name', 'sales_group_code', 'sales_group_name'].map(k => ({
              name: args.model + '.' + k,
              aliasMember: 'agents_dim_dealer_data_d.' + k
            }))
          }
        ]
      }
    }
    const { name } = args.queries[0]
    if (name === 'sales_lookup') {
      lookups++
      return regionReply(
        name,
        [
          ['A', '甲', '01'],
          ['B', '甲', '01'],
          ['C', '乙', '02'],
          ['D', '甲', '03'],
          ['D', '甲', '04']
        ].map(([cust, area, group]) => ({
          'agents_dim_dealer_data_d.cust_code': cust,
          'agents_dim_dealer_data_d.region_name': area,
          'agents_dim_dealer_data_d.province_region_name': '同名省',
          'agents_dim_dealer_data_d.sales_group_code': group,
          'agents_dim_dealer_data_d.sales_group_name': '销售' + group
        }))
      )
    }
    return regionReply(
      name,
      [
        ['A', '甲', 1, 1],
        ['B', '甲', 2, 99],
        ['C', '乙', 0, 10],
        ['D', '甲', 1, 10]
      ].map(([customer_code, region_name, numerator_final, denominator_final]) => ({ customer_code, region_name, province_name: '同名省', numerator_final, denominator_final }))
    )
  }
  for (const metric of ['作废率', '改单率']) {
    const out = await queries.queryExceptions({ ...period, scope: regionScope, metric, cache, rules: { policy: { 全国: changeRule } } }, call)
    assert.equal(out.examined, 2)
    assert.equal(out.status, 'incomplete')
    assert.deepEqual(
      out.exceptions.map(e => [e.region, e.leaf, e.code, e.value, e.status]),
      [['甲', '销售组', '01', 3, 'warning']]
    )
  }
  assert.equal(lookups, 1)
})
test('区域订单满足率按物料组汇总，准交率交由服务端按物料组去重，禁止库存走区域查询', async () => {
  const mapping = new Map(['A', 'B'].map(sku => [sku, { category: '测试', code: '101', name: '同组' }]))
  const filtered = []
  const call = async (method, args) => {
    if (method === 'inspect_cube_model') return regionalModel(args.model)
    const { name, query } = args.queries[0]
    if (query.filters) {
      filtered.push(query.filters[0].values)
      return regionReply(name, [{ region_name: '东', province_name: '甲', value_final: 93 }])
    }
    return regionReply(
      name,
      [
        ['A', 1, 2],
        ['B', 8, 8]
      ].map(([sku_code, numerator_final, denominator_final]) => ({ sku_code, numerator_final, denominator_final, base_name: '厂', province_name: '甲' }))
    )
  }
  for (const metric of ['订单满足率', '准交率']) {
    const input = { ...period, metric, scope: regionScope, cache: { mapping }, provinces: { '["东","甲"]': 99 }, policy: { child: rule } }
    const out = await queries.queryExceptions(input, call)
    assert.equal(out.status, 'complete')
    assert.deepEqual(
      out.exceptions.map(e => [e.leaf, e.child, e.value]),
      [['物料组', '同组', metric === '准交率' ? 93 : 90]]
    )
    const dup = await queries.queryExceptions({ ...input, provinces: { ...input.provinces, '["西","甲"]': 99 } }, call)
    assert.equal(dup.status, 'incomplete')
    assert.equal(dup.exceptions.length, 0)
  }
  assert.deepEqual(filtered, [['A', 'B']])
  for (const metric of ['60天以上货龄占比', '可发货天数'])
    await assert.rejects(queries.queryExceptions({ ...period, metric, scope: regionScope, policy: { 全国: rule } }, call), /区域指标/)
})

test('区域两期独立列出四项指标，大区和省区均直接展示销售组', async () => {
  const files = new Map()
  const call = async (method, args) => {
    if (method === 'inspect_cube_model') return regionalModel(args.model, ['sales_group_name', 'material_group_name'])
    const { name, query } = args.queries[0]
    const model = query.measures[0].split('.')[0]
    const isSales = ['作废率', '改单率'].some(metric => queries.models.get(metric) === model)
    const dims = query.dimensions || []
    const region = dims.some(k => k.endsWith('.region_name'))
    if (region && model.includes('stock')) throw Error('禁止库存区域取数')
    const detail = name === 'regional_groups'
    const value = detail ? (isSales ? 9 : 78) : isSales ? 0 : 100
    const row = {
      value_final: value,
      numerator_final: value,
      denominator_final: 100,
      region_name: '甲区',
      province_name: '一省',
      sales_group_name: '组A',
      material_group_name: '组B'
    }
    if (dims.length && !region) return regionReply(name, [])
    return regionReply(name, [row])
  }
  const rules = { 作废率: { 全国: changeRule }, 改单率: { 全国: changeRule }, 订单满足率: { child: rule }, 准交率: { child: rule } }
  const report = await weekly.runWeekly({ ...period, rules }, call, (k, v) => files.set(k, v), new AbortController().signal, template)
  const html = files.get(report.filename)
  const area = html.split('<section class="section" id="region">')[1].split('</section>')[0]
  assert.doesNotMatch(area, /货龄|可发货|基地|品类/)
  assert.doesNotMatch(area, /组B|物料组|见省区|>尚未核全</)
  assert.equal(area.match(/组A/g)?.length, 16)
  assert.equal(area.match(/<td>甲区<\/td><td>一省<\/td>/g)?.length, 2)
  assert.match(area, /大区合计/)
  assert.match(html, /href="#region-week"/)
})

test('区域查询按页前进并绑定批次，跨页不能重复计算，服务中断时不展示半组数值', async () => {
  const seen = []
  const source = regionalModel(queries.models.get('订单满足率'), ['expected_generation']).semanticModel[0]
  const args = {
    ...period,
    scope: regionScope,
    metric: '订单满足率',
    policy: { child: rule },
    generation: '批次甲',
    binding: source,
    cache: {
      mapping: new Map([
        ['01', { code: 'A', name: '甲组' }],
        ['02', { code: 'A', name: '甲组' }]
      ])
    },
    provinces: { '["大区甲","省区甲"]': 99 }
  }
  const call = async (method, { queries: jobs }) => {
    const { query, name } = jobs[0]
    seen.push([jobs.length, query.offset, query.filters[0].values])
    const row = {
      base_name: '基地甲',
      province_name: '省区甲',
      sku_code: query.offset ? '02' : '01',
      numerator_final: query.offset ? 90 : 1,
      denominator_final: query.offset ? 99 : 1
    }
    return { datasets: [{ name, rows: [row], offset: query.offset, total: 2, dataStatus: 'ok', hasMorePages: !query.offset }] }
  }
  const result = await queries.queryExceptions(args, call)
  assert.deepEqual(seen, [
    [1, 0, ['批次甲']],
    [1, 1, ['批次甲']]
  ])
  assert.equal(result.exceptions[0].value, 91)
  const interrupted = await queries.queryExceptions(args, async (method, params) => {
    if (params.queries[0].query.offset) throw Error('CUBE_UNAVAILABLE')
    return call(method, params)
  })
  assert.equal(interrupted.status, 'incomplete')
  assert.match(interrupted.gaps[0], /CUBE_UNAVAILABLE/)
  assert.equal(interrupted.exceptions.length, 0)
})

test('区域分组使用层级目标优先于统一规则，截止后停止下钻并说明缺口', async () => {
  const input = { ...period, metric: '作废率', scope: regionScope, policy: { 销售组: { ...changeRule, healthyValue: 4 }, 全国: changeRule } }
  const call = async (method, args) =>
    method === 'inspect_cube_model'
      ? regionalModel(args.model, ['sales_group_name'])
      : regionReply(args.queries[0].name, [{ region_name: '甲区', province_name: '乙省', sales_group_name: '销售甲组', value_final: 3 }])
  const out = await queries.queryExceptions(input, call)
  assert.equal(out.status, 'complete')
  assert.equal(out.examined, 1)
  assert.equal(out.exceptions.length, 0)
  const expired = await queries.queryExceptions({ ...input, cache: { expired: () => true } }, async () => assert.fail('已到截止时间'))
  assert.equal(expired.status, 'incomplete')
  assert.match(expired.gaps[0], /预留报告生成时间/)
})

test('主表和完整同比一次交付，成功查询不重复', async () => {
  const run = weekly.createBatchRunner()
  const seen = new Set(),
    files = new Map(),
    controller = new AbortController()
  const identity = controller.signal
  let duplicates = 0
  const call = async (method, args) => {
    const fingerprint = JSON.stringify([method, args])
    if (seen.has(fingerprint)) duplicates++
    seen.add(fingerprint)
    if (method === 'inspect_cube_model') return regionalModel(args.model, ['sales_group_name', 'material_group_name', 'category_name', 'base_name', 'director_name'])
    const { name, query } = args.queries[0]
    if (query.measures[0].startsWith('workbench_amendment_qa.') && name === 'prevWeek' && !query.dimensions)
      return { datasets: [{ name, offset: 0, dataStatus: 'empty', rows: [] }] }
    const row = { value_final: 97, numerator_final: 97, denominator_final: 100 }
    for (const d of query.dimensions || []) row[d.split('.')[1]] = '甲'
    return regionReply(name, [row])
  }
  const options = { identity, session: 'one', call, save: (f, s) => files.set(f, s), signal: identity, template }
  const rules = { 作废率: { 全国: changeRule }, 改单率: { 全国: changeRule }, 订单满足率: { child: rule }, 准交率: { child: rule }, 可发货天数: daysPolicy }
  const base = await run({ ...options, input: { action: 'report', ...period, rules } })
  assert.equal(base.next, undefined)
  assert.ok(base.metrics.every(m => !Object.hasOwn(m, 'drill')))
  assert.equal(
    base.metrics.every(r => r.comparison.品类.required >= 3 && !r.comparison.品类.missing.length),
    true
  )
  assert.match(files.get(base.directory + '/' + base.filename), /无业务数据/)
  assert.equal(
    [...seen].some(k => k.includes('regional_groups') || k.includes('exceptions')),
    true
  )
  assert.equal(duplicates, 0)
  assert.doesNotMatch(files.get(base.directory + '/' + base.filename), /等待续查|阶段报告|见省区/)
})

test('主表超时按查询续跑，保存未完成状态，不混用已有结果与其他周次', async () => {
  const controller = new AbortController(),
    run = weekly.createBatchRunner()
  const files = new Map(),
    times = new Map()
  let now = 0
  const options = {
    identity: controller.signal,
    session: 'test',
    signal: controller.signal,
    template,
    now: () => now,
    save: (f, s) => files.set(f, s),
    call: async (method, args) => {
      if (method === 'inspect_cube_model') return inspect(args.model)
      const { name, query } = args.queries[0]
      const k = JSON.stringify(query)
      times.set(k, (times.get(k) || 0) + 1)
      if (!now && name === 'prevMonth') now = 17 * 60000
      const row = { value_final: 99, numerator_final: 99, denominator_final: query.measures[0].startsWith(queries.models.get('可发货天数') + '.') ? 1 : 100 }
      for (const d of query.dimensions || []) row[d.split('.')[1]] = '甲'
      return regionReply(name, [row])
    }
  }
  const first = await run({ ...options, input: { ...period, action: 'report', rules: { 订单满足率: { child: rule } } } })
  assert.equal(first.remaining, '主表及比较期')
  assert.match(files.get(first.directory + '/' + first.filename), /未查询完成/)
  await assert.rejects(run({ ...options, session: 'two', input: first.next }), /断点/)
  await assert.rejects(run({ ...options, identity: new AbortController().signal, input: first.next }), /断点/)
  await assert.rejects(run({ ...options, input: { ...first.next, end: '2026-12-05' } }), /断点/)
  const second = await run({ ...options, input: first.next })
  assert.equal(second.next, undefined)
  assert.equal(
    [...times.values()].every(count => count === 1),
    true
  )
  assert.equal(
    second.metrics.every(m => m.comparison.全国.missing.length === 0),
    true
  )
  controller.abort()
  await assert.rejects(run({ ...options, input: first.next }), { name: 'AbortError' })
})

test('网络超时停止当轮，不自动重试，下一轮仅续查未成功的请求', async () => {
  const run = weekly.createBatchRunner(),
    controller = new AbortController()
  const state = { interrupted: false, ensuing: 0 },
    seen = new Map(),
    files = new Map()
  const options = {
    identity: controller.signal,
    session: 'recovery',
    signal: controller.signal,
    template,
    save: (f, s) => files.set(f, s),
    call: async (method, args) => {
      if (method === 'inspect_cube_model') return inspect(args.model)
      const { name, query } = args.queries[0],
        k = JSON.stringify(args)
      if (state.interrupted) state.ensuing++
      seen.set(k, (seen.get(k) || 0) + 1)
      if (!state.interrupted && name === 'week' && query.dimensions?.[0].endsWith('.base_name')) {
        state.interrupted = true
        throw Error('GEA_NETWORK_TIMEOUT')
      }
      const row = { value_final: 99, numerator_final: 99, denominator_final: query.measures[0].includes('turnover') ? 1 : 100 }
      for (const d of query.dimensions || []) row[d.split('.')[1]] = '甲'
      if (name === 'yearMonth' && !query.dimensions)
        return { datasets: [{ name, offset: 0, dataStatus: 'partial', rows: [{ metric_result: JSON.stringify({ missingReason: '所选范围查询结果无记录' }) }] }] }
      return regionReply(name, [row])
    }
  }
  const first = await run({ ...options, input: { action: 'report', ...period, rules: { 订单满足率: { child: rule } } } })
  assert.equal(first.stopped, 'GEA_NETWORK_TIMEOUT')
  assert.equal(first.next, undefined)
  assert.equal(first.resumeAfterTurn.action, 'resume')
  assert.equal(state.ensuing, 0)
  const resumed = await run({ ...options, input: first.resumeAfterTurn })
  assert.equal(resumed.next, undefined)
  assert.equal(resumed.stopped, undefined)
  assert.equal([...seen.values()].filter(n => n > 1).length, 1)
  assert.ok([...seen.values()].every(n => n <= 2))
  const html = files.get(resumed.directory + '/' + resumed.filename)
  assert.match(html, /无业务数据/)
  assert.doesNotMatch(html, /GEA_NETWORK_TIMEOUT/)
  controller.abort()
})

test('长周报跨多次时间预算仍能完成两期主表，锁定生产批次且不重复成功的分页', async () => {
  const controller = new AbortController()
  const run = weekly.createBatchRunner()
  const seen = new Set(),
    files = new Map(),
    tried = []
  let now = 0,
    duplicates = 0
  const call = async (method, args) => {
    const fingerprint = JSON.stringify([method, args])
    if (seen.has(fingerprint)) duplicates++
    seen.add(fingerprint)
    if (method === 'inspect_cube_model')
      return regionalModel(args.model, ['material_group_name', 'sales_group_name', 'metric_result', 'expected_generation', 'base_name', 'category_name', 'director_name'])
    assert.equal(args.queries.length, 1)
    const { name, query } = args.queries[0]
    const model = query.measures[0].split('.')[0]
    const sales = ['作废率', '改单率'].some(m => queries.models.get(m) === model)
    const days = model === queries.models.get('可发货天数')
    const value = days ? 16 : sales ? 12 : 81
    const row = { value_final: value, numerator_final: value, denominator_final: days ? 1 : 100 }
    for (const d of query.dimensions || []) row[d.split('.')[1]] = d.endsWith('metric_result') ? JSON.stringify({ dataset_generation: '同一批次' }) : '甲'
    if (name !== 'month' || !row.metric_result) tried.push(query.filters?.find(f => f.member === model + '.expected_generation')?.values?.[0])
    now += 36000
    return regionReply(name, [row])
  }
  const rules = { 作废率: { 全国: changeRule }, 改单率: { 全国: changeRule }, 订单满足率: { child: rule }, 准交率: { child: rule }, 可发货天数: daysPolicy }
  const options = { identity: controller.signal, session: 'long', call, save: (f, s) => files.set(f, s), signal: controller.signal, template, now: () => now }
  let result = await run({ ...options, input: { action: 'report', ...period, rules } }),
    steps = 1
  while (result.next && steps < 15) {
    result = await run({ ...options, input: result.next })
    steps++
  }
  assert.ok(steps > 3 && steps < 15)
  assert.equal(result.next, undefined)
  assert.equal(result.stopped, undefined)
  assert.equal(duplicates, 0)
  assert.ok(tried.length > 100 && tried.every(v => v === '同一批次'))
  assert.ok(result.metrics.every(m => Object.values(m.comparison).every(c => !c.missing.length)))
  assert.ok(result.metrics.every(m => !Object.hasOwn(m, 'drill')))
  assert.doesNotMatch(files.get(result.directory + '/' + result.filename), /阶段报告|>未查询完成<|剩余查询未执行/)
})

test('正式周报保留模板摘要、表下分析、重点问题与建议卡，原因和执行情况不使用示例', async () => {
  const { renderReport } = await import('../business-resources/inventory-apsplan/skills/plan-operations-weekly-report/scripts/weekly-html.cjs')
  const label = '乙<城> & 新'
  const key = JSON.stringify([label])
  const records = [...queries.models.keys()].map(metric => ({
    metric,
    details: [],
    gaps: [],
    values: { 全国: {}, 基地: {} }
  }))
  const fulfillment = records.find(r => r.metric === '订单满足率')
  fulfillment.values.全国 = { month: { '[]': 98 }, week: { '[]': 92 }, prevWeek: { '[]': 96 } }
  fulfillment.values.基地 = { month: { [key]: 89 }, week: { [key]: 88 }, prevWeek: { [key]: 86 } }
  const opt = { ranges: weekly.windows(period.start, period.end), records, template, rules: { 订单满足率: { 全国: rule, 基地: rule } } }
  const html = renderReport(opt)
  const overview = html.split('id="overview">')[1].split('</section>')[0]
  assert.equal(overview.match(/class="summary-card /g).length, 3)
  assert.match(overview, /正向表现[\s\S]*主要风险[\s\S]*周度节奏/)
  assert.match(overview, /下降 4.00 个百分点/)
  const section = html.split('id="base">')[1].split('</section>')[0]
  assert.equal(section.match(/<strong>改善建议<\/strong>/g).length, 2)
  assert.match(section, /class="issue-grid"[\s\S]*乙&lt;城&gt; &amp; 新基地[\s\S]*88.00%[\s\S]*class="evidence"/)
  assert.match(html, /建议协同角色[\s\S]*待核实[\s\S]*长期规划[\s\S]*class="next-week"/)
  assert.doesNotMatch(html, /乙<城>|西南基地|10月15日|正在执行/)
  fulfillment.values.基地 = {}
  const empty = renderReport(opt)
  assert.doesNotMatch(empty, /<article class="issue"|class="next-item"/)
})

test('排版只调整指标展示顺序，保留查询顺序、区域口径和每列对应值', async () => {
  const { renderReport } = await import('../business-resources/inventory-apsplan/skills/plan-operations-weekly-report/scripts/weekly-html.cjs')
  const order = ['订单满足率', '准交率', '60天以上货龄占比', '可发货天数', '作废率', '改单率']
  const original = [...queries.models.keys()]
  const records = original.map((metric, i) => {
    const series = key => ({ week: { [key]: i + 1 }, month: { [key]: i + 1 }, prevWeek: { [key]: 0 }, prevMonth: { [key]: 0 } })
    const values = { 全国: series('[]'), 基地: series('["甲"]'), 应责总监: series('["甲","乙"]'), 品类: series('["丙"]') }
    if (!queries.isStock(metric)) {
      values.大区 = series('["甲区"]')
      values.大区省区 = series('["甲区","乙省"]')
    }
    return { metric, values, details: [], gaps: [] }
  })
  const html = renderReport({ ranges: weekly.windows(period.start, period.end), records, template, rules: {} })
  assert.deepEqual(
    records.map(r => r.metric),
    original
  )
  for (const page of [template, html]) {
    assert.deepEqual(
      Array.from(page.matchAll(/<span class="kpi-name">([^<]+)<\/span>/g), m => m[1].replace('60天+', '60天以上')),
      order
    )
  }
  for (const id of ['base', 'director', 'category', 'region']) {
    const section = html.split('id="' + id + '">')[1].split('</section>')[0]
    const tables = [...section.matchAll(/<thead>(.*?)<\/thead><tbody><tr[^>]*>(.*?)<\/tr>/g)]
    assert.equal(tables.length, 2)
    for (const [, head, body] of tables) {
      const headers = Array.from(head.matchAll(/<th[^>]*>(.*?)<\/th>/g), m => m[1])
      const cells = Array.from(body.matchAll(/<td[^>]*>(.*?)<\/td>/g), m => m[1])
      const sequence = order.filter(metric => id !== 'region' || !queries.isStock(metric))
      assert.deepEqual(
        headers.filter(h => order.includes(h)),
        sequence
      )
      for (const metric of sequence) assert.equal(parseFloat(cells[headers.indexOf(metric)]), original.indexOf(metric) + 1)
    }
  }
})

const recommendation = {
  id: 'E1',
  judgment: '应先核对订单缺口是否集中在特定批次',
  action: '匹配缺货订单和可用库存',
  verify: '复核到货和补发记录',
  mechanism: '每周追踪未满足订单'
}

function managedOptions() {
  const identity = new AbortController().signal
  const writes = [],
    presentations = [],
    requests = []
  const call = async (method, args) => {
    requests.push([method, args])
    if (method === 'inspect_cube_model') return regionalModel(args.model, ['sales_group_name', 'material_group_name', 'metric_result', 'expected_generation'])
    assert.equal(args.queries.length, 1)
    const { name, query } = args.queries[0]
    const row = { value_final: 80, numerator_final: 80, denominator_final: query.measures[0].includes('stock_turnover') ? 1 : 100 }
    for (const d of query.dimensions || [])
      row[d.split('.')[1]] = d.endsWith('.metric_result') ? JSON.stringify({ dataset_generation: 'batch-A', snapshotDate: query.timeDimensions[0].dateRange[1] }) : '甲'
    return regionReply(name, [row])
  }
  const options = { identity, signal: identity, session: 'test', template, call, save: (path, html) => writes.push({ path, html }), present: path => presentations.push(path) }
  return { options, requests, writes, presentations }
}

test('上海日期与上上周由程序锁定，独立覆盖阈值且不污染默认策略', () => {
  const now = Date.parse('2026-12-13T16:00:00Z')
  assert.equal(flow.request({}, now - 1).start, '2026-11-30')
  assert.equal(flow.request({}, now).start, '2026-12-07')
  assert.equal(flow.request({ weeksAgo: 2 }, now).end, '2026-12-06')
  assert.equal(flow.request({ rulesJson: JSON.stringify({ 订单满足率: { 基地: { ...rule, healthyValue: 96 } } }) }, now).rules.订单满足率.基地.healthyValue, 96)
  assert.equal(flow.request({}, now).rules.订单满足率.基地.healthyValue, 95)
  assert.throws(() => flow.request({ start: '2026-12-01' }), /起止日/)
  assert.throws(() => flow.request({ weeksAgo: 1, ...period }), /同时/)
  assert.throws(() => flow.request({ rulesJson: JSON.stringify({ 作废率: { 全国: rule } }) }), /方向/)
})

test('程序连续完成六项取数和校验，AI 仅交判断，交付失败重试不重查或重复写文件', async () => {
  const run = flow.createWorkflow()
  const { options, writes, presentations, requests } = managedOptions()
  const brief = await run({ ...options, input: { action: 'report', ...period } })
  assert.equal(brief.status, 'analysis')
  assert.equal(brief.coverage.length, 6)
  assert.deepEqual(Object.keys(brief.stats), ['模型与全国当期', '全国比较期', '当期维度', '维度比较期', '品类交叉明细', '销售组明细'])
  assert.ok(brief.coverage.every(c => c.incomplete.length === 0 && c.exceptions.品类 === c.exceptions.基地))
  assert.ok(brief.facts.some(f => f.scope === '应责总监下钻'))
  assert.equal(writes.length, 0)
  const n = requests.length
  const input = { action: 'deliver', resumeId: brief.resumeId, analysisJson: JSON.stringify([recommendation]) }
  await assert.rejects(run({ ...options, session: 'other', input }), /断点/)
  await assert.rejects(run({ ...options, identity: new AbortController().signal, input }), /断点/)
  await assert.rejects(run({ ...options, input: { ...input, analysisJson: JSON.stringify([{ ...recommendation, id: 'E999' }]) } }), /证据/)
  assert.equal(writes.length, 0)
  await assert.rejects(
    run({
      ...options,
      input,
      present: () => {
        throw Error('展示失败')
      }
    }),
    /展示失败/
  )
  assert.equal(writes.length, 1)
  const receipt = await run({ ...options, input })
  assert.equal(receipt.status, 'delivered')
  assert.ok(receipt.counts.current.valid > 0)
  assert.deepEqual(presentations, [writes[0].path])
  assert.match(writes[0].html, /本周重点判断与改善建议[\s\S]*匹配缺货订单和可用库存/)
  assert.match(writes[0].html, /主表覆盖情况/)
  assert.equal(writes.length, 1)
  assert.equal(n, requests.length)
  await assert.rejects(run({ ...options, input }), /断点/)
})

test('中断时不输出半成品，原会话可无日期和规则续查，已完成请求不再发往网关', async () => {
  const run = flow.createWorkflow()
  const { options, writes, requests } = managedOptions()
  let count = 0
  const result = await run({
    ...options,
    input: { action: 'report', ...period },
    call: (m, a) => {
      if (++count === 3) throw Error('GEA_NETWORK_TIMEOUT')
      return options.call(m, a)
    }
  })
  assert.equal(count, 3)
  assert.deepEqual(Object.keys(result.resumeAfterTurn), ['action', 'resumeId'])
  assert.equal(writes.length, 0)
  const brief = await run({ ...options, input: result.resumeAfterTurn })
  assert.equal(brief.status, 'analysis')
  assert.equal(brief.stats['模型与全国当期'].reused, 2)
  assert.equal(requests.filter(([, a]) => a.model === queries.models.get('作废率')).length, 1)
  assert.equal(writes.length, 0)
})

test('断网或网关响应异常不作为业务缺数，保留断点，下一轮复用成功请求', async () => {
  for (const [failure, expected] of [
    [
      () => {
        throw Error('GEA_NETWORK_FAILED: getaddrinfo ENOTFOUND')
      },
      'GEA_NETWORK_FAILED'
    ],
    [
      () => {
        throw Error('fetch failed')
      },
      'GEA_NETWORK_FAILED'
    ],
    [() => JSON.stringify({ code: 'GEA_NETWORK_FAILED' }), 'GEA_NETWORK_FAILED'],
    [() => ({}), 'GEA_MCP_RESULT_INVALID']
  ]) {
    const run = flow.createWorkflow()
    const { options, writes, presentations } = managedOptions()
    let count = 0
    const first = await run({ ...options, turn: 1, input: { action: 'report', ...period }, call: (m, a) => (++count === 21 ? failure() : options.call(m, a)) })
    assert.equal(first.status, 'paused')
    assert.equal(first.reason, expected)
    assert.equal(first.failedQuery.stage, '全国比较期')
    assert.ok(count <= 22)
    assert.deepEqual(await run({ ...options, turn: 1, input: first.resumeAfterTurn }), first)
    const brief = await run({ ...options, turn: 2, input: first.resumeAfterTurn })
    assert.equal(brief.status, 'analysis')
    assert.equal(brief.stats['模型与全国当期'].reused, 18)
    assert.equal(writes.length + presentations.length, 0)
  }
})

test('分析不允许伪造数值、执行状态、额外字段、标记和重复证据', () => {
  for (const edit of [{ action: '已完成整改' }, { verify: '目标95%' }, { value: 0 }, { action: '<img>' }, { mechanism: '' }]) {
    assert.throws(() => flow.validateAnalysis(JSON.stringify([{ ...recommendation, ...edit }]), [recommendation]))
  }
  assert.throws(() => flow.validateAnalysis(JSON.stringify([recommendation, recommendation]), [recommendation]))
})

test('拒绝混批、空报告和超时后的阶段交付', async () => {
  const run = flow.createWorkflow()
  const { options, writes } = managedOptions()
  const input = { action: 'report', ...period }
  const result = await run({
    ...options,
    input,
    call: async (m, a) => {
      const response = await options.call(m, a)
      if (a.queries?.[0].query.measures[0].startsWith('workbench_amendment_qa.')) return JSON.parse(JSON.stringify(response).replaceAll('batch-A', 'batch-B'))
      return response
    }
  })
  assert.equal(result.reason, 'GEA_WEEKLY_GENERATION_CHANGED')
  assert.equal(result.status, 'stopped')
  await assert.rejects(run({ ...options, input, call: async () => ({ semanticModel: [] }) }), /空报告/)
  let time = 0
  const pending = await run({
    ...options,
    input,
    now: () => time,
    call: async (m, a) => {
      time += 3600001
      return options.call(m, a)
    }
  })
  assert.equal(pending.next.action, 'resume')
  await assert.rejects(run({ ...options, input: { ...pending.next, action: 'deliver' } }), /尚未/)
  assert.equal(writes.length, 0)
})

test('同批次同快照的库存主表复用有效周值，快照不同或返回部分记录则补查月值', async () => {
  for (const mode of ['same', 'different', 'partial']) {
    const run = flow.createWorkflow()
    const { options, requests } = managedOptions()
    const baseJob = job => job?.query.measures[0].startsWith('workbench_stock_age_qa.') && job.query.dimensions?.length === 1 && job.query.dimensions[0].endsWith('.base_name')
    const brief = await run({
      ...options,
      input: { action: 'report', ...period },
      call: async (m, a) => {
        const result = await options.call(m, a)
        const job = a.queries?.[0]
        const data = result.datasets?.[0]
        if (mode === 'partial' && job?.name === 'week' && baseJob(job)) data.dataStatus = 'partial'
        if (mode === 'different' && job?.name === 'month' && data.rows[0].metric_result)
          data.rows[0].metric_result = JSON.stringify({ dataset_generation: 'batch-A', snapshotDate: '2026-12-05' })
        return result
      }
    })
    const jobs = requests.map(([, a]) => a.queries?.[0]).filter(baseJob)
    assert.equal(brief.status, 'analysis')
    assert.equal(jobs.filter(j => j.name === 'month').length, mode === 'same' ? 0 : 1)
    assert.equal(jobs.filter(j => j.name === 'week').length, 1)
    assert.ok(jobs.every(j => j.query.filters[0].values[0] === 'batch-A'))
  }
})

test('当期维度服务中断后，续查只重试失败请求，跨自然周仍保持原报告区间与全部指标结果', async () => {
  const run = flow.createWorkflow()
  const { options, requests, writes, presentations } = managedOptions()
  let attempted = 0
  let failed
  const now = () => Date.parse('2026-12-15T06:27:00Z')
  const input = { action: 'report' }
  const paused = await run({
    ...options,
    now,
    input,
    call: (method, args) => {
      if (++attempted === 44) {
        failed = [method, args]
        throw Error('CUBE_UNAVAILABLE')
      }
      return options.call(method, args)
    }
  })
  assert.equal(attempted, 44)
  assert.equal(paused.status, 'paused')
  assert.equal(paused.reason, 'CUBE_UNAVAILABLE')
  assert.equal(paused.next, undefined)
  assert.equal(paused.stats['当期维度'].requests, 2)
  assert.equal(writes.length, 0)
  assert.equal(presentations.length, 0)
  const continued = await run({ ...options, input: paused.resumeAfterTurn, now: () => Date.parse('2026-12-21T06:27:00Z') })
  assert.deepEqual(requests[43], failed)
  assert.equal(continued.stats['模型与全国当期'].reused, 18)
  assert.equal(continued.stats['当期维度'].reused, 1)
  assert.deepEqual(continued.week, ['2026-12-07', '2026-12-13'])
  const clean = managedOptions()
  const reference = await run({ ...clean.options, now, input })
  assert.deepEqual(continued.facts, reference.facts)
  assert.deepEqual(continued.coverage, reference.coverage)
  assert.deepEqual(requests, clean.requests)
  const deliver = { action: 'deliver', resumeId: continued.resumeId, analysisJson: JSON.stringify([recommendation]) }
  const receipt = await run({ ...options, input: deliver })
  const original = await run({ ...clean.options, input: { ...deliver, resumeId: reference.resumeId } })
  assert.equal(receipt.status, 'delivered')
  assert.deepEqual(receipt.counts, original.counts)
  assert.equal(writes.length, 1)
  assert.equal(writes[0].html, clean.writes[0].html)
  assert.deepEqual(presentations, [receipt.path])
})

test('身份切换和写入失败均不提前展示，交付重试无需重新取数', async () => {
  const run = flow.createWorkflow()
  const { options, requests, presentations, writes } = managedOptions()
  const controller = new AbortController()
  const session = { ...options, identity: controller.signal }
  const brief = await run({ ...session, input: { action: 'report', ...period } })
  const count = requests.length
  const input = { action: 'deliver', resumeId: brief.resumeId, analysisJson: JSON.stringify([recommendation]) }
  await assert.rejects(
    run({
      ...session,
      input,
      save: () => {
        throw Error('写入失败')
      }
    }),
    /写入失败/
  )
  assert.equal(presentations.length, 0)
  await run({ ...session, input })
  assert.deepEqual(presentations, [writes[0].path])
  assert.equal(requests.length, count)
  const next = await run({ ...session, input: { action: 'report', ...period } })
  controller.abort()
  await assert.rejects(run({ ...session, input: { ...input, resumeId: next.resumeId } }), { name: 'AbortError' })
  assert.equal(writes.length, 1)
  assert.equal(presentations.length, 1)
})

test('当期主表未完成即遇切批则停止，不追新批次', async () => {
  const { options, writes, presentations, requests } = managedOptions()
  const run = flow.createWorkflow()
  let refresh = false
  const call = async (m, a) => {
    if (!refresh && a.queries?.[0].query.dimensions?.some(k => k.endsWith('.province_name'))) {
      refresh = true
      throw Error('CUBE_QUERY_REJECTED')
    }
    const result = await options.call(m, a)
    if (refresh && a.queries?.[0].query.dimensions?.some(field => field.endsWith('.metric_result'))) result.datasets[0].dataStatus = 'partial'
    return refresh ? JSON.parse(JSON.stringify(result).replaceAll('batch-A', 'batch-B')) : result
  }
  const interrupted = await run({ ...options, call, now: () => (refresh ? 245000 : 0), input: { action: 'report', ...period } })
  assert.equal(interrupted.status, 'stopped')
  assert.equal(interrupted.reason, 'CUBE_QUERY_REJECTED')
  assert.equal(interrupted.failedQuery.stage, '当期维度')
  assert.equal(interrupted.failedQuery.generation, 'batch-A')
  assert.equal(interrupted.failedQuery.latestGeneration, 'batch-B')
  assert.equal(interrupted.stats['批次复核'].requests, 1)
  assert.equal(interrupted.next, undefined)
  assert.equal(requests.filter(([m]) => m === 'inspect_cube_model').length, 6)
  assert.equal(writes.length + presentations.length, 0)
})

test('同批次查询被拒时阻止误交付，持续切换批次也不反复重跑', async () => {
  for (const changed of [false, true]) {
    const { options, writes, presentations } = managedOptions()
    const run = flow.createWorkflow()
    let rejected = 0
    const call = async (m, a) => {
      if (a.queries?.[0].name === 'month' && a.queries[0].query.dimensions?.some(k => k.endsWith('.province_name'))) {
        rejected++
        return JSON.stringify({ code: 'CUBE_QUERY_REJECTED' })
      }
      const result = await options.call(m, a)
      return changed ? JSON.parse(JSON.stringify(result).replaceAll('batch-A', 'batch-' + rejected)) : result
    }
    const first = await run({ ...options, call, input: { action: 'report', ...period } })
    const last = first
    assert.equal(last.status, 'stopped')
    assert.equal(last.reason, 'CUBE_QUERY_REJECTED')
    assert.equal(last.next, undefined)
    assert.equal(last.resumeAfterTurn, undefined)
    assert.equal(rejected, 1)
    assert.equal(writes.length, 0)
    assert.equal(presentations.length, 0)
  }
})

test('区域判断不能虚构基地归属，参考全国分档不能写成正式考核结论', () => {
  const facts = [{ id: 'E1', scope: '大区省区', reference: '全国分档' }]
  const analyze = judgment => flow.validateAnalysis(JSON.stringify([{ ...recommendation, judgment }]), facts)
  assert.throws(() => analyze('该区域所属基地与下钻品类同步出现缺口'), /区域证据/)
  assert.throws(() => analyze('该销售组织作废率严重超标'), /筛查线/)
  assert.equal(analyze('作废率高于全国参考筛查线，需核实可判定样本范围')[0].fact.id, 'E1')
})

test('趋势按未舍入值由程序生成，阻断无证据的状态转变和跨组织归属', async () => {
  const { options, writes } = managedOptions()
  const run = flow.createWorkflow()
  const brief = await run({ ...options, input: { action: 'report', ...period } })
  const fact = brief.facts.find(f => f.scope === '全国' && f.metric === '订单满足率')
  assert.equal(fact.previousStatus, 'severe')
  const review = judgment => JSON.stringify([{ ...recommendation, id: fact.id, judgment }])
  for (const [scope, judgment] of [
    ['全国', '货龄由达标转为预警'],
    ['大区省区', '准交率周环比回落'],
    ['基地', '下钻品类与省区同步出现缺口']
  ]) {
    assert.throws(() => flow.validateAnalysis(review(judgment), [{ ...fact, scope }]), /趋势|下级/)
  }
  await run({ ...options, input: { action: 'deliver', resumeId: brief.resumeId, analysisJson: review('需重点核实供给可用时间与订单需求日期是否错位') } })
  assert.match(writes[0].html, /周环比基本持平，按本周目标对照，上一周严重、本周严重/)
})

test('同工作区同周并发仅一份取数，定时进度不公开断点，续查不重发成功查询', async () => {
  const run = flow.createWorkflow()
  const { options, requests, writes } = managedOptions()
  let time = Date.parse('2026-12-15T06:27:00Z')
  let active = 0,
    peak = 0
  const args = {
    ...options,
    workspace: 'wk',
    turn: 1,
    now: () => time,
    input: { action: 'report', ...period },
    call: async (...p) => {
      peak = Math.max(peak, ++active)
      await setImmediate()
      active--
      time += 7000
      return options.call(...p)
    }
  }
  const pending = run(args)
  const duplicate = await run({ ...args, session: 'other' })
  assert.equal(duplicate.status, 'already_running')
  assert.equal(duplicate.resumeId, undefined)
  let reply = await pending
  assert.equal(reply.status, 'progress')
  assert.equal((await run({ ...args, session: 'other' })).status, 'already_running')
  assert.deepEqual(await run(args), reply)
  let count = 0
  while (reply.status === 'progress') {
    assert.equal(writes.length, 0)
    assert.ok(reply.stage && reply.metric)
    assert.ok(reply.completedRequests > count)
    assert.equal(reply.completedRequests, requests.length)
    count = reply.completedRequests
    reply = await run({ ...args, input: reply.next })
  }
  assert.equal(reply.status, 'analysis')
  assert.equal(peak, 2)
  const clean = managedOptions()
  const full = await run({ ...clean.options, input: args.input })
  assert.deepEqual(reply.coverage, full.coverage)
  assert.deepEqual(reply.facts, full.facts)
  assert.deepEqual(requests, clean.requests)
  assert.equal(reply.totals.elapsedMs, requests.length * 7000)
  assert.deepEqual(await run(args), reply)
  assert.deepEqual(requests, clean.requests)
})

test('网关限流后本轮拒绝重发和续查，下轮复用成功请求并回到串行', async () => {
  const run = flow.createWorkflow()
  const { options, requests } = managedOptions()
  let n = 0,
    active = 0,
    peak = 0
  const input = { action: 'report', ...period }
  const args = {
    ...options,
    turn: 7,
    call: async (...p) => {
      if (++n === 19) throw Error('GEA_MCP_HTTP_429')
      peak = Math.max(peak, ++active)
      await setImmediate()
      active--
      return options.call(...p)
    }
  }
  const paused = await run({ ...args, input })
  assert.equal(paused.status, 'paused')
  assert.equal(paused.reason, 'GEA_MCP_HTTP_429')
  assert.equal(n, 20)
  assert.deepEqual(await run({ ...args, input: paused.resumeAfterTurn }), paused)
  assert.deepEqual(await run({ ...args, input }), paused)
  assert.equal(n, 20)
  peak = 0
  const complete = await run({ ...args, turn: 8, input: paused.resumeAfterTurn })
  assert.equal(complete.status, 'analysis')
  assert.equal(peak, 1)
  const clean = managedOptions()
  await run({ ...clean.options, input })
  assert.deepEqual(requests.map(r => JSON.stringify(r)).sort(), clean.requests.map(r => JSON.stringify(r)).sort())
})

test('区域准交率只复用可核验单行，保守达标才跳过，边界和跨基地重复 SKU 仍按执行单复查', async () => {
  const mapping = new Map(Object.entries({ A: 0, B: 1, C: 1, D: 2, E: 2, F: 3, G: 4 }).map(([sku, group]) => [sku, { name: '组' + group, code: String(100 + group) }]))
  const rows = [
    ['A', 8, 10, 80],
    ['B', 99, 100, 99],
    ['C', 1, 1, 100],
    ['D', 19, 20, 95],
    ['E', 1, 1, 100],
    ['F', 1, 2, 50],
    ['F', 1, 1, 100],
    ['G', 9, 10, 99]
  ]
  const checks = []
  const call = async (method, args) => {
    if (method === 'inspect_cube_model') return regionalModel(args.model)
    const { name, query } = args.queries[0]
    if (query.filters) {
      checks.push(query.filters[0].values)
      return regionReply(name, [{ region_name: '东', province_name: '甲', value_final: 91 }])
    }
    return regionReply(
      name,
      rows.map(([sku_code, numerator_final, denominator_final, value_final], i) => ({
        sku_code,
        numerator_final,
        denominator_final,
        value_final,
        base_name: '厂' + i,
        province_name: '甲'
      }))
    )
  }
  const out = await queries.queryExceptions(
    { ...period, metric: '准交率', scope: regionScope, cache: { mapping, width: 2 }, provinces: { '["东","甲"]': 99 }, policy: { child: rule } },
    call
  )
  assert.equal(out.status, 'complete')
  assert.deepEqual(out.verification, { single: 1, healthyBound: 1, lookups: 3 })
  assert.equal(out.examined, 5)
  assert.deepEqual(
    out.exceptions.map(e => e.value),
    [80, 91, 91, 91]
  )
  assert.deepEqual(checks, [['D', 'E'], ['F'], ['G']])
})

test('即使已发布商品、销售组、物料组，整份周报只查单层交叉及销售组，按同批次交付', async () => {
  const { options, requests, writes } = managedOptions()
  const run = flow.createWorkflow()
  const call = async (method, args) => {
    const result = await options.call(method, args)
    return method === 'inspect_cube_model'
      ? regionalModel(args.model, ['sales_group_name', 'material_group_name', 'sku_code', 'customer_code', 'metric_result', 'expected_generation'])
      : result
  }
  const brief = await run({ ...options, call, input: { action: 'report', ...period } })
  assert.equal(brief.status, 'analysis')
  assert.equal(brief.generation, 'batch-A')
  const dimensions = new Set()
  for (const [method, args] of requests) {
    if (method === 'inspect_cube_model') {
      assert.ok([...queries.models.values()].includes(args.model))
      continue
    }
    for (const job of args.queries) {
      assert.ok(['month', 'week', 'prevMonth', 'prevWeek', 'yearMonth', 'yearWeek', 'exceptions', 'regional_groups'].includes(job.name))
      dimensions.add((job.query.dimensions || []).map(k => k.split('.')[1]).join('/'))
    }
  }
  assert.deepEqual(
    dimensions,
    new Set([
      'metric_result',
      'base_name',
      'base_name/director_name',
      'category_name',
      'region_name',
      'region_name/province_name',
      'base_name/category_name',
      'base_name/director_name/category_name',
      'region_name/province_name/sales_group_name'
    ])
  )
  assert.equal(brief.totals.requests, requests.length)
  const receipt = await run({ ...options, input: { action: 'deliver', resumeId: brief.resumeId, analysisJson: JSON.stringify([recommendation]) } })
  assert.equal(receipt.status, 'delivered')
  const html = writes[0].html
  assert.doesNotMatch(html, /物料组|attachDrills\(table\)|>尚未核全</)
  assert.match(html, /销售组异常/)
  assert.match(html, /<template class="child-exceptions"/)
  assert.match(html, /仅看风险/)
  assert.match(html, /大区合计/)
  assert.equal(html.match(/<section class="section"/g).length, 6)
})

test('本周按上海已结束业务日截断，周一不生成空周报，跨年仍按实际日期', () => {
  assert.deepEqual(flow.request({ weeksAgo: 0 }, Date.parse('2026-12-17T07:00:00Z')), flow.request({ start: '2026-12-14', end: '2026-12-16' }))
  assert.throws(() => flow.request({ weeksAgo: 0 }, Date.parse('2026-12-13T16:00:00Z')), /尚无已结束/)
  const dates = flow.request({ weeksAgo: 0 }, Date.parse('2027-01-02T03:15:00Z'))
  assert.deepEqual([dates.start, dates.end], ['2026-12-28', '2027-01-01'])
})

test('当期主表完成后切批，保留原批次结果、明确未查完的层级，不向新批次重发', async () => {
  for (const [job, stage] of [
    ['exceptions', '品类交叉明细'],
    ['regional_groups', '销售组明细'],
    ['prevMonth', '维度比较期']
  ]) {
    const { options, writes, requests } = managedOptions()
    const run = flow.createWorkflow()
    let cut = false
    const call = async (m, a) => {
      if (!cut && a.queries?.[0].name === job && !a.queries[0].query.dimensions?.some(field => field.endsWith('.metric_result'))) {
        cut = true
        throw Error('CUBE_QUERY_REJECTED')
      }
      const result = await options.call(m, a)
      return cut && !a.queries?.[0].query.filters && a.queries?.[0].query.dimensions?.some(k => k.endsWith('.metric_result'))
        ? JSON.parse(JSON.stringify(result).replaceAll('batch-A', 'batch-B'))
        : result
    }
    const brief = await run({ ...options, call, input: { action: 'report', ...period } })
    assert.equal(brief.status, 'analysis')
    assert.equal(brief.generation, 'batch-A')
    assert.equal(brief.cutoff, stage)
    assert.ok(brief.limited)
    assert.equal(requests.filter(([m]) => m === 'inspect_cube_model').length, 6)
    assert.equal(brief.stats['批次复核'].requests, 1)
    const delivered = await run({ ...options, input: { action: 'deliver', resumeId: brief.resumeId, analysisJson: JSON.stringify([recommendation]) } })
    assert.equal(delivered.cutoff, stage)
    assert.equal(delivered.latestGeneration, 'batch-B')
    assert.equal(delivered.generation, 'batch-A')
    assert.match(writes[0].html, /原批次已切换/)
    assert.doesNotMatch(writes[0].html, /batch-B|CUBE_QUERY_REJECTED/)
  }
})

test('首笔有效数值缺少批次时拒绝交付，不用后续请求补认批次', async () => {
  for (const meta of [undefined, '{', '{}', '{"dataset_generation":" "}']) {
    const { options, writes, requests } = managedOptions()
    const call = async (method, args) => {
      const result = await options.call(method, args)
      if (args.queries) result.datasets[0].rows[0].metric_result = meta
      return result
    }
    const reply = await flow.createWorkflow()({ ...options, call, input: { action: 'report', ...period } })
    assert.equal(reply.status, 'stopped')
    assert.equal(reply.reason, 'GEA_WEEKLY_GENERATION_MISSING')
    assert.equal(requests.filter(([, args]) => args.queries).length, 1)
    assert.equal(writes.length, 0)
  }
})

function pairedGateway(options, onReply) {
  return async (method, args) => {
    if (method === 'inspect_cube_model') {
      const info = await options.call(method, args)
      info.semanticModel[0].meta.ai_context = '允许单模型批量queries'
      return info
    }
    const datasets = []
    for (const job of args.queries) datasets.push((await options.call(method, { queries: [job] })).datasets[0])
    onReply(args.queries, datasets)
    return { datasets: datasets.reverse() }
  }
}

test('同指标成对查询，断点复用首批，响应逆序时按窗口名称还原全国比较期', async () => {
  const { options, writes } = managedOptions()
  const run = flow.createWorkflow()
  const jobs = []
  let time = 0
  const call = pairedGateway(options, (group, datasets) => {
    jobs.push(...group)
    if (group.length === 2 && time === 0) time = 241000
    if (group[0].query.measures[0].startsWith(queries.models.get('订单满足率') + '.')) {
      for (const d of datasets) if (d.name === 'prevWeek') Object.assign(d.rows[0], { value_final: 70, numerator_final: 70 })
    }
  })
  const args = { ...options, now: () => time, call }
  const progress = await run({ ...args, input: { action: 'report', ...period } })
  assert.equal(progress.status, 'progress')
  assert.equal(progress.generation, 'batch-A')
  const brief = await run({ ...args, input: progress.next })
  assert.equal(brief.status, 'analysis')
  assert.equal(brief.generation, progress.generation)
  assert.equal(brief.stats['全国比较期'].requests, 12)
  assert.ok(brief.totals.reused > 0)
  assert.equal(jobs[0].query.filters, undefined)
  for (const job of jobs.slice(1)) {
    const pin = job.query.filters?.find(f => f.member.endsWith('.expected_generation'))
    assert.deepEqual(pin?.values, ['batch-A'])
  }
  const national = jobs.slice(0, 36)
  assert.ok(national.every(j => j.query.dimensions.some(field => field.endsWith('.metric_result'))))
  for (const window of ['month', 'week', 'prevMonth', 'yearMonth', 'prevWeek', 'yearWeek']) assert.equal(national.filter(j => j.name === window).length, 6)
  const receipt = await run({ ...args, input: { action: 'deliver', resumeId: brief.resumeId, analysisJson: JSON.stringify([recommendation]) } })
  assert.equal(receipt.generation, 'batch-A')
  assert.match(writes[0].html, /周环比.{0,50}\+10\.00 个百分点/)
  assert.doesNotMatch(writes[0].html, /<svg[^>]*class="[^"]*trend/)
})

test('同批成对取数遇到跨批结果即停止，缺失或重复窗口不得进入报告', async () => {
  for (const mode of ['mixed', 'missing', 'duplicate']) {
    const { options, writes } = managedOptions()
    let changed = false
    const call = pairedGateway(options, (group, datasets) => {
      if (changed || group.length < 2) return
      changed = true
      if (mode === 'mixed') datasets[1].rows[0].metric_result = JSON.stringify({ dataset_generation: 'batch-B' })
      if (mode === 'missing') datasets.pop()
      if (mode === 'duplicate') datasets[1].name = datasets[0].name
    })
    const result = await flow.createWorkflow()({ ...options, call, input: { action: 'report', ...period } })
    assert.equal(changed, true)
    assert.equal(result.status, mode === 'mixed' ? 'stopped' : 'paused')
    assert.equal(result.reason, mode === 'mixed' ? 'GEA_WEEKLY_GENERATION_CHANGED' : 'GEA_MCP_RESULT_INVALID')
    assert.equal(writes.length, 0)
  }
})

test('先反向分组再取前五，品类方向仍可见基地前五之外的异常，库存同快照复用', async () => {
  const { options, requests, writes } = managedOptions()
  const run = flow.createWorkflow()
  const call = async (method, args) => {
    const result = await options.call(method, args)
    const job = args.queries?.[0]
    if (job?.name !== 'exceptions') return result
    assert.ok(job.query.filters.some(f => f.member.endsWith('.expected_generation') && f.values[0] === 'batch-A'))
    if (!job.query.measures[0].startsWith(queries.models.get('订单满足率') + '.')) return result
    const rows = Array.from({ length: 8 }, (_, i) => ({
      base_name: '北基地',
      director_name: '甲',
      category_name: '品类' + i,
      value_final: 70 + i
    }))
    return regionReply(job.name, rows)
  }
  const brief = await run({ ...options, call, input: { action: 'report', ...period } })
  const info = brief.coverage.find(c => c.metric === '订单满足率')
  assert.equal(info.exceptions.基地, 8)
  assert.equal(info.exceptions.品类, 8)
  assert.equal(info.exceptions.应责总监, 8)
  const jobs = requests.flatMap(([, args]) => args.queries || []).filter(x => x.name === 'exceptions')
  assert.equal(jobs.length, 20)
  assert.equal(jobs.filter(x => x.query.dimensions.length === 2).length, 10)
  assert.equal(new Set(jobs.map(x => JSON.stringify(x))).size, 20)
  await run({ ...options, input: { action: 'deliver', resumeId: brief.resumeId, analysisJson: JSON.stringify([recommendation]) } })
  const html = writes[0].html
  const base = html.split('id="base-week"')[1].split('</section>')[0]
  const category = html.split('id="category-week"')[1].split('</section>')[0]
  assert.doesNotMatch(base, /品类7/)
  assert.match(category, /品类7<template class="child-exceptions">[\s\S]*?<th>基地<\/th>[\s\S]*?北基地[\s\S]*?77\.00%/)
  assert.doesNotMatch(html, /2026-12-14|2026-12-16|物料组|attachDrills\(table\)/)
})

test('整报销售组兜底仅采用唯一客户归属与可加总基础量，准交率无去重字段时不发起替代查询', async () => {
  const jobs = []
  const call = async (method, args) => {
    if (method === 'inspect_cube_model') {
      if (args.model !== 'dealer_data_qa') return regionalModel(args.model)
      return {
        semanticModel: [
          {
            name: args.model,
            dimensions: ['cust_code', 'region_name', 'province_region_name', 'sales_group_code', 'sales_group_name'].map(k => ({
              name: args.model + '.' + k,
              aliasMember: 'agents_dim_dealer_data_d.' + k
            }))
          }
        ]
      }
    }
    const job = args.queries[0]
    jobs.push(job)
    if (job.name === 'sales_lookup')
      return regionReply(
        job.name,
        ['甲', '乙'].map(c => ({
          'agents_dim_dealer_data_d.cust_code': c,
          'agents_dim_dealer_data_d.region_name': '东区',
          'agents_dim_dealer_data_d.province_region_name': '一省',
          'agents_dim_dealer_data_d.sales_group_code': 'A',
          'agents_dim_dealer_data_d.sales_group_name': '一组'
        }))
      )
    return regionReply(
      job.name,
      [
        ['甲', 0, 1],
        ['乙', 90, 99]
      ].map(([customer_code, numerator_final, denominator_final]) => ({
        region_name: '东区',
        province_name: '一省',
        customer_code,
        numerator_final,
        denominator_final
      }))
    )
  }
  const request = { ...period, scope: regionScope, policy: { child: rule }, salesOnly: true }
  const fulfilled = await queries.queryExceptions({ ...request, metric: '订单满足率' }, call)
  assert.equal(fulfilled.status, 'complete')
  assert.deepEqual(
    fulfilled.exceptions.map(x => [x.leaf, x.child, x.value]),
    [['销售组', '一组', 90]]
  )
  const ontime = await queries.queryExceptions({ ...request, metric: '准交率' }, call)
  assert.equal(ontime.status, 'incomplete')
  assert.match(ontime.gaps.join(''), /去重/)
  assert.equal(jobs.length, 2)
  assert.doesNotMatch(JSON.stringify(jobs), /sku_code|material_group/)
})

test('只查当期及同比环比，跨年不把短周延长，订单列按工作台口径取数', () => {
  const dates = weekly.windows('2026-12-28', '2027-01-01')
  assert.deepEqual(dates.prevWeek, ['2026-12-21', '2026-12-25'])
  for (const metric of queries.models.keys()) {
    assert.deepEqual(weekly.periods(metric, '全国'), ['month', 'week', 'prevMonth', 'prevWeek', 'yearMonth', 'yearWeek'])
    for (const scope of ['基地', '应责总监', '品类', '大区', '大区省区']) {
      const names = weekly.periods(metric, scope)
      assert.ok(!names.includes('weekMinus2'))
      assert.ok(!names.includes('yearWeek'))
      assert.equal(names.includes('prevWeek'), scope !== '大区')
      assert.ok(names.includes('prevMonth'))
      assert.equal(names.includes('yearMonth'), scope === '品类' || ['作废率', '改单率', '订单满足率', '可发货天数'].includes(metric))
    }
  }
})

test('全国卡片移除趋势图，保留组成数量、四项比较与改善建议', async () => {
  const { options, writes } = managedOptions()
  const run = flow.createWorkflow()
  const brief = await run({ ...options, input: { action: 'report', ...period } })
  const input = { action: 'deliver', resumeId: brief.resumeId, analysisJson: JSON.stringify([recommendation]) }
  await run({ ...options, input })
  const html = writes[0].html
  assert.doesNotMatch(html, /spark|近四周|前两周|前三周/)
  assert.equal((html.match(/class="delta-row"/g) || []).length, 30)
  assert.match(html, /订单量 100 件<\/span><span>缺货量（已开订单） 20 件/)
  assert.match(html, /订单张数 100 张<\/span><span>未准交张数 20 张/)
  assert.match(html, /作废量 80 件/)
  assert.match(html, /改单量 80 件/)
  assert.match(html, /月环比.*月同比.*周环比.*周同比/)
  assert.match(html, /短期行动.*验收依据.*长期机制/)
  assert.throws(() => flow.validateAnalysis(JSON.stringify([{ ...recommendation, mechanism: recommendation.action }]), brief.facts), /分开写/)
})

test('四个分组章节只在月表展示比较值，周表保留数量和下钻，全国四项对比不变', async () => {
  const { options, requests, writes } = managedOptions()
  const run = flow.createWorkflow()
  const call = pairedGateway(options, (jobs, data) => {
    for (const d of data) if (d.name === 'prevWeek' || d.name === 'prevMonth') Object.assign(d.rows[0], { value_final: 70, numerator_final: 70 })
  })
  const brief = await run({ ...options, call, input: { action: 'report', ...period } })
  const receipt = await run({ ...options, input: { action: 'deliver', resumeId: brief.resumeId, analysisJson: JSON.stringify([recommendation]) } })
  const html = writes[0].html
  const overview = html.split('id="overview">')[1].split('</section>')[0]
  for (const label of ['月环比', '月同比', '周环比', '周同比']) assert.ok(overview.includes(label))
  let visible = 24
  for (const id of ['base', 'director', 'category', 'region']) {
    const body = html.split('id="' + id + '-month">')[1].split('</section>')[0]
    const [monthly, weeklyBody] = body.split('id="' + id + '-week">')
    assert.match(monthly, /月环比.*月同比/)
    visible += monthly.match(/class="period-diff"/g).length
    assert.doesNotMatch(weeklyBody, /周环比|周同比|较上周|连续两周|订单满足率环比|period-diff/)
    assert.match(weeklyBody, /class="metric-parts"/)
    assert.match(weeklyBody, /class="child-exceptions"/)
  }
  assert.equal(receipt.counts.comparison.total, visible)
  const yearWeek = requests.flatMap(([, a]) => a.queries || []).filter(j => j.name === 'yearWeek')
  assert.equal(yearWeek.length, 6)
  assert.ok(yearWeek.every(j => j.query.dimensions.some(d => d.endsWith('.metric_result'))))
})

test('分组数量无法验证时不按比例倒推，仍可核查原始比率', async () => {
  const { options, writes } = managedOptions()
  const run = flow.createWorkflow()
  const call = async (method, args) => {
    const reply = await options.call(method, args)
    const job = args.queries?.[0]
    if (job?.query.dimensions?.[0]?.endsWith('.base_name') && job.query.dimensions.length === 1 && job.query.measures[0].includes('fulfillment')) {
      reply.datasets[0].rows[0].numerator_final = 19
    }
    return reply
  }
  const brief = await run({ ...options, call, input: { action: 'report', ...period } })
  await run({ ...options, input: { action: 'deliver', resumeId: brief.resumeId, analysisJson: JSON.stringify([recommendation]) } })
  assert.doesNotMatch(writes[0].html, /缺货量（已开订单） 81 件/)
  assert.match(writes[0].html, /订单基础量不完整或与指标不符/)
})

test('周报按指标和期间独立展示组成量，交叉明细、反向下钻和销售组取原始数量', async () => {
  const { options, writes } = managedOptions()
  const run = flow.createWorkflow()
  const call = async (method, args) => {
    const response = await options.call(method, args)
    const job = args.queries?.[0]
    if (!job) return response
    const { name, query } = job
    const model = query.measures[0].split('.')[0]
    const detail = name === 'regional_groups' || name === 'exceptions'
    if (detail)
      assert.deepEqual(
        query.measures.map(m => m.split('.')[1]),
        ['value_final', 'numerator_final', 'denominator_final']
      )
    const row = response.datasets[0].rows[0]
    if (model === queries.models.get('订单满足率')) {
      if (detail) Object.assign(row, { numerator_final: 13794, denominator_final: 15105, value_final: 91.32 })
      else if (name === 'week') Object.assign(row, { numerator_final: 80001, denominator_final: 100000, value_final: 80 })
    }
    if (model === queries.models.get('准交率') && detail) Object.assign(row, { numerator_final: 2206, denominator_final: 2253, value_final: 97.91 })
    if (model === queries.models.get('改单率') && name === 'week') Object.assign(row, { numerator_final: 0, denominator_final: 101, value_final: 0 })
    return response
  }
  const brief = await run({ ...options, call, input: { action: 'report', ...period } })
  await run({ ...options, input: { action: 'deliver', resumeId: brief.resumeId, analysisJson: JSON.stringify([recommendation]) } })
  const html = writes[0].html
  for (const id of ['base', 'director', 'category', 'region']) {
    for (const period of ['week', 'month']) {
      const section = html
        .split('<h3 id="' + id + '-' + period + '">')[1]
        .split('<div class="summary-grid">')[0]
        .split('</section>')[0]
        .split('<h3')[0]
      const main = section.replace(/<template class="child-exceptions">.*?<\/template>(?:<\/template>)?/g, '')
      assert.ok(main.includes(period === 'week' ? '缺货量（已开订单） 19,999 件' : '缺货量（已开订单） 20 件'))
      if (period === 'week') assert.ok(main.includes('订单量 101 件</span><span>改单量 0 件'))
      assert.ok(section.includes('订单量 15,105 件</span><span>缺货量（已开订单） 1,311 件'), id + period)
      assert.ok(section.includes('订单张数 2,253 张</span><span>未准交张数 47 张'), id + period)
    }
  }
})

test('订单基础量拒绝缺失值、零分母、非整数张数和错误比率，保留真实零值', () => {
  assert.equal(queries.orderQuantities('准交率', 2.5, 5, 50), undefined)
  assert.equal(queries.orderQuantities('订单满足率', null, 100, 0), undefined)
  assert.equal(queries.orderQuantities('作废率', 0, 0, 0), undefined)
  assert.equal(queries.orderQuantities('改单率', 10, 100, 12), undefined)
  assert.deepEqual(queries.orderQuantities('作废率', 0, 100, 0), { numerator: 0, denominator: 100 })
})
