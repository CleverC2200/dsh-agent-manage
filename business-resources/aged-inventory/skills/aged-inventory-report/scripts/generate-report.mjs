import { readFile, writeFile } from 'node:fs/promises';

const [input, output] = process.argv.slice(2);
if (!input || !output) {
  throw new Error('用法: node scripts/generate-report.mjs report-data.json 大日期分析报告.html');
}

const report = JSON.parse((await readFile(input, 'utf8')).replace(/^\uFEFF/, ''));
const { snapshot, min_age: minAge, rows, expected_rows: expectedRows } = report;
const date = new Date(snapshot + 'T00:00:00Z');
if (typeof snapshot !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(snapshot)
    || !Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== snapshot) {
  throw new Error('snapshot 必须是有效的 YYYY-MM-DD 日期');
}
if (!Number.isInteger(minAge) || minAge < 0 || !Array.isArray(rows)) {
  throw new Error('min_age 必须是非负整数，rows 必须是数组');
}
if (expectedRows !== undefined && (!Number.isInteger(expectedRows) || expectedRows < rows.length)) {
  throw new Error('expected_rows 必须是大于或等于实际明细条数的整数');
}

const safe = value => String(value).replace(/[&<>"']/g, char => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
})[char]);
const display = value => typeof value === 'string' && value.trim() ? value : '—';
const formatInt = value => String(value).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
const allowedStates = new Set(['saved', 'candidate', 'unmatched', 'insufficient', 'pending', 'not_checked']);
const responsibilityByRule = new Map([
  ['R03', '产品问题'], ['R04', '销售问题'], ['R05', '销售问题'],
  ['R06', '基地生产问题'], ['R07', '仓库问题'],
]);
const responsibilities = [...new Set(responsibilityByRule.values())];
const responsibilityLevels = new Map([
  ['产品问题', '品类'], ['销售问题', '省区'],
  ['基地生产问题', '基地名称'], ['仓库问题', '仓库名称'],
]);
const labels = {
  saved: '已有系统分析', candidate: '待复核（候选线索）',
  unmatched: '未命中', insufficient: '证据不足', pending: '待分析', not_checked: '未取证',
};
const fallbackBasis = {
  saved: '按来源库存 ID 关联已保存的分析。',
  candidate: '依据明细中的批次证据提出候选方向，责任待核实。',
  unmatched: '已按顺序核验各规则，本批次无有效命中。',
  insufficient: '已查证据不足以确认原因，详见批次记录。',
  pending: '批次尚无可用分析结论。',
  not_checked: '本次尚未完成该批次取证。',
};

const ids = new Set();
const products = new Set();
const groups = new Map(responsibilities.map(name => [name, { count: 0, basis: new Set() }]));
let total = 0n;
let scale = 0;
let withReason = 0;
let missingResponsibilityUnit = 0;
const salesTotals = new Map([['saved', 0n], ['candidate', 0n]]);
let salesUnknown = 0;
const qtyFactor = 10n ** 20n;
const quantityUnits = value => {
  if (typeof value !== 'string' || !/^\d+(?:\.\d{1,20})?$/.test(value)) return 0n;
  const [whole, decimals = ''] = value.split('.');
  return BigInt(whole) * qtyFactor + BigInt(decimals.padEnd(20, '0'));
};
const displayQty = value => {
  const fraction = String(value % qtyFactor).padStart(20, '0').replace(/0+$/, '');
  return formatInt(value / qtyFactor) + (fraction ? '.' + fraction : '');
};
const sorted = [...rows].sort((left, right) => right.inventory_age - left.inventory_age);
const showQualityBatch = rows.some(row => Object.hasOwn(row, 'quality_batch'));
const details = sorted.map((row, index) => {
  const id = row.source_id;
  if (typeof id !== 'string' || !id.trim() || ids.has(id)) {
    throw new Error('source_id 缺失、重复或不是字符串');
  }
  ids.add(id);
  if (typeof row.material_code === 'string' && row.material_code.trim()) products.add(row.material_code);
  if (!Number.isInteger(row.inventory_age) || row.inventory_age < minAge) {
    throw new Error('货龄不符合本次筛选口径，来源 ID ' + id);
  }
  const match = typeof row.live_qty === 'string' && /^(\d+)(?:\.(\d{1,20}))?$/.exec(row.live_qty);
  const fractional = match?.[2] ?? '';
  const units = match && BigInt(match[1] + fractional);
  if (!match || units <= 0n) throw new Error('live_qty 必须是正十进制字符串，来源 ID ' + id);
  if (fractional.length > scale) {
    total *= 10n ** BigInt(fractional.length - scale);
    scale = fractional.length;
  }
  total += units * 10n ** BigInt(scale - fractional.length);

  const state = row.analysis_state;
  if (!allowedStates.has(state)) throw new Error('无效的 analysis_state，来源 ID ' + id);
  const {rule_id: ruleId} = row;
  if ((state === 'candidate' || (ruleId != null && ruleId !== '')) && !responsibilityByRule.has(ruleId)) {
    throw new Error('请提供一个有效的首个命中规则 rule_id，来源 ID ' + id);
  }
  if (Array.isArray(row.reason) || Array.isArray(row.direction) || row.reasons !== undefined || row.rule_ids !== undefined) {
    throw new Error('每条库存记录只接受一个原因和一个命中规则，来源 ID ' + id);
  }
  const reason = typeof row.reason === 'string' ? row.reason.trim() : '';
  if (state === 'saved' || state === 'candidate') {
    if (!reason) throw new Error('已有分析或候选线索必须有原因，来源 ID ' + id);
    withReason++;
  }
  const suppliedDirection = typeof row.direction === 'string' ? row.direction.trim() : '';
  const matchedDirection = responsibilityByRule.get(ruleId);
  const analyzed = state === 'saved' || state === 'candidate';
  if ((suppliedDirection && !groups.has(suppliedDirection))
    || (matchedDirection && suppliedDirection && matchedDirection !== suppliedDirection)
    || (!analyzed && (suppliedDirection || matchedDirection))) {
    throw new Error('责任方无效或与命中规则、分析状态不一致，来源 ID ' + id);
  }
  const direction = analyzed ? matchedDirection || suppliedDirection : '';
  const unitNames = row.responsibility_units === undefined ? [] : row.responsibility_units;
  if (!Array.isArray(unitNames) || unitNames.some(name => typeof name !== 'string' || !name.trim())) {
    throw new Error('responsibility_units 必须是非空业务名称组成的数组，来源 ID ' + id);
  }
  const distinctUnits = [...new Set(unitNames.map(name => name.trim()))];
  if ((!direction && distinctUnits.length) || (direction !== '销售问题' && distinctUnits.length > 1)) {
    throw new Error('二级责任方数量与一级责任方不一致，来源 ID ' + id);
  }
  let responsibilityDetail = '';
  if (direction) {
    const group = groups.get(direction);
    group.count++;
    group.basis.add(fallbackBasis[state]);
    const level = responsibilityLevels.get(direction);
    if (distinctUnits.length) {
      responsibilityDetail = level + '：' + distinctUnits.join('、');
    } else {
      responsibilityDetail = level + '待确认';
      missingResponsibilityUnit++;
    }
  }
  let salesDetail = '';
  if (direction === '销售问题') {
    const salesQty = quantityUnits(row.sales_responsibility_qty);
    if (row.sales_responsibility_qty != null && (salesQty <= 0n || salesQty > quantityUnits(row.live_qty))) {
      throw new Error('销售责任数量无效或超过现存量，来源 ID ' + id);
    }
    const allocations = row.sales_allocations ?? [];
    if (!Array.isArray(allocations)) throw new Error('省区分摊格式无效，来源 ID ' + id);
    const provinces = new Set();
    let allocatedQty = 0n;
    const provinceDetails = allocations.map(item => {
      const qty = quantityUnits(item?.qty);
      if (qty <= 0n || !distinctUnits.includes(item?.province) || provinces.has(item.province)) {
        throw new Error('省区分摊数量或归属无效，来源 ID ' + id);
      }
      provinces.add(item.province);
      allocatedQty += qty;
      return item.province + ' ' + displayQty(qty);
    });
    if (allocations.length && allocatedQty !== salesQty) {
      throw new Error('省区分摊合计与销售责任数量不一致，来源 ID ' + id);
    }
    if (salesQty) {
      salesTotals.set(state, salesTotals.get(state) + salesQty);
      salesDetail = (state === 'candidate' ? '销售候选责任数量 ' : '销售责任数量 ')
        + displayQty(salesQty) + (provinceDetails.length ? '（' + provinceDetails.join('、') + '）' : '（省区数量待核实）');
    } else {
      salesUnknown++;
      salesDetail = ruleId === 'R05' ? '已命中省区正剩余计划。正式分摊尚未核定，需核对可归销售数量及同单位分摊依据。' : '销售责任数量待核实';
      if (ruleId === 'R05' && row.sales_trial) {
        const t = row.sales_trial;
        const amounts = t.parts.map(p => p.province + ' ' + p.quota + ' → ' + p.rounded);
        salesDetail = '逐省试算（假设本行现存量 ' + t.stock + ' 全部归销售，按正余额比例分配、向上取整） ' +
          amounts.join('、') + '。取整合计 ' + t.rounded_total + '，超分 ' + t.excess + '。正式责任量待核定。';
      }
    }
  }
  let warehouseDetail = [];
  if (direction === '仓库问题') {
    const values = row.warehouse_quantities ?? {};
    const readWarehouseQty = key => {
      const value = values[key];
      if (value == null) return null;
      if (typeof value !== 'string' || !/^\d+(?:\.\d{1,20})?$/.test(value)) {
        throw new Error('仓库数量必须是非负十进制字符串，来源 ID ' + id);
      }
      return quantityUnits(value);
    };
    const previous = readWarehouseQty('previous_qty');
    const current = readWarehouseQty('current_qty');
    const responsible = readWarehouseQty('responsibility_qty');
    if (responsible !== null && (responsible > quantityUnits(row.live_qty)
      || (current !== null && responsible > current))) {
      throw new Error('本行仓库责任量超过本期库存，来源 ID ' + id);
    }
    const label = state === 'candidate' ? '本期仓库候选责任量' : '本期仓库责任量';
    warehouseDetail = [
      ['上期库存量（同仓同批）', previous],
      ['本期库存量（同仓同批）', current],
      [label, responsible],
    ].map(([name, value]) => name + ' ' + (value === null ? '待核实' : displayQty(value)));
    if (previous !== null && current !== null && responsible === null) {
      const delta = current - previous;
      warehouseDetail.push('同仓同批净变化 ' + (delta < 0n ? '−' : '+') +
        displayQty(delta < 0n ? -delta : delta) + '，需结合流水核定责任量。');
    }
  }
  const decimals = fractional.replace(/0+$/, '');
  const evidence = [ruleId && '首个命中规则 ' + ruleId, row.evidence].filter(Boolean).join(' · ');
  return [index + 1, display(row.material_name), display(row.material_code), display(showQualityBatch ? row.quality_batch : row.batch_no),
    display(row.warehouse_name), row.inventory_age, formatInt(BigInt(match[1])) + (decimals ? '.' + decimals : ''),
    direction, reason || fallbackBasis[state], id, row.issue_id || '', evidence, labels[state],
    responsibilityDetail, salesDetail, warehouseDetail];
});

const digits = String(total).padStart(scale + 1, '0');
const fraction = scale ? digits.slice(-scale).replace(/0+$/, '') : '';
const quantity = formatInt(scale ? digits.slice(0, -scale) : digits) + (fraction ? '.' + fraction : '');
const unit = report.unit || '源表数量单位未核实';
const metrics = [
  ['大日期产品', formatInt(products.size), '按物料编码去重'],
  ['库存明细', formatInt(rows.length), '一条库存记录一行'],
  ['现存量合计', quantity, unit],
  ['有原因或候选线索', formatInt(withReason), '已保存分析及可对应的批次线索'],
];
const metricsHtml = metrics.map(([label, value, note]) =>
  '<div class="metric"><dt>' + safe(label) + '</dt><dd>' + safe(value)
  + '</dd><small>' + safe(note) + '</small></div>').join('');
const summaryRows = [...groups]
  .map(([direction, group]) => {
    const basis = report.direction_basis && Object.hasOwn(report.direction_basis, direction)
      ? report.direction_basis[direction] : [...group.basis].join(' ') || '—';
    return '<tr><td><button class="summary-filter" data-category="' + safe(direction) + '">'
      + safe(direction) + '</button></td><td class="num">' + formatInt(group.count)
      + '</td><td class="basis">' + safe(direction === '产品问题' && rows.length &&
        report.branch_coverage?.R03?.gap === rows.length
          ? '新品责任未判定，' + formatInt(products.size) + ' 个产品涉及的批次请核对入库和生产日期证据。' +
            (rows.some(r => Number.isInteger(r.product_visible_month_difference)) ?
            '按首条可见入库月初筛，' + formatInt(rows.filter(r => Number.isInteger(r.product_visible_month_difference) &&
              r.product_visible_month_difference >= 0 && r.product_visible_month_difference <= 2).length) +
              ' 条库存落入新品窗口。详见每行 R03 证据。' : '') : basis) + '</td></tr>';
  }).join('');
const unassigned = rows.length - [...groups.values()].reduce((count, group) => count + group.count, 0);
const coverage = expectedRows !== undefined
  ? '报告覆盖 ' + formatInt(rows.length) + ' / ' + formatInt(expectedRows) + ' 条查询结果。'
  : '报告覆盖 ' + formatInt(rows.length) + ' 条已获取的库存明细。';
const ruleCoverage = [];
if (report.analysis_version === 'four-agent-v1') {
  for (const rule of responsibilityByRule.keys()) {
    const counts = report.branch_coverage?.[rule];
    const values = ['hit', 'miss', 'gap'].map(key => counts?.[key]);
    if (!values.every(n => Number.isInteger(n) && n >= 0) ||
        values.reduce((a,b) => a+b,0) !== rows.length) {
      throw new Error('分支覆盖与库存行数不符 ' + rule);
    }
    ruleCoverage.push(rule + ' 命中 ' + formatInt(counts.hit) + '、缺证 ' + formatInt(counts.gap));
  }
}
const replacements = {
  __BATCH_LABEL__: showQualityBatch ? '质检批次' : '产品批次',
  __SNAPSHOT__: safe(snapshot),
  __REPORT_META__: safe(['库存快照 ' + snapshot, '货龄 ≥' + minAge + ' 天', '现存量 >0', report.scope].filter(Boolean).join(' · ')),
  __METRICS__: metricsHtml,
  __ROW_COUNT__: formatInt(rows.length),
  __SUMMARY_ROWS__: summaryRows,
  __COVERAGE__: safe([
    coverage,
    '一级责任方待确认 ' + formatInt(unassigned) + ' 条。',
    '已有一级、二级责任方待确认 ' + formatInt(missingResponsibilityUnit) + ' 条。',
    groups.get('销售问题').count ? [
      salesTotals.get('saved') ? '已保存销售责任数量合计 ' + displayQty(salesTotals.get('saved')) + '。' : '',
      salesTotals.get('candidate') ? '销售候选责任数量合计 ' + displayQty(salesTotals.get('candidate')) + '。' : '',
      salesUnknown ? '销售责任数量待核实 ' + formatInt(salesUnknown) + ' 条。' : '',
    ].join(' ') : '',
    report.coverage_note,
    ruleCoverage.length ? '各规则独立取证：' + ruleCoverage.join('；') + '。' : '',
  ].filter(Boolean).join(' ')),
  __REPORT_DATA__: JSON.stringify(details).replace(/</g, '\\u003c'),
};
const template = await readFile(new URL('../assets/report-template.html', import.meta.url), 'utf8');
const marker = /__(?:BATCH_LABEL|SNAPSHOT|REPORT_META|METRICS|ROW_COUNT|SUMMARY_ROWS|COVERAGE|REPORT_DATA)__/g;
const rendered = template.replace(marker, name => replacements[name]);
await writeFile(output, rendered, 'utf8');
console.log('生成 ' + output + '，共 ' + rows.length + ' 条库存明细。');
