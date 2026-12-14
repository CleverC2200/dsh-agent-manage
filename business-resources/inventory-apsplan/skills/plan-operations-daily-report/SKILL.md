---
name: plan-operations-daily-report
description: 生成计划运营一页纸日报、昨日经营简报、六项运营指标日度异常 Top 5 和 AI 洞察。适用于按自然日分析订单和库存并输出 HTML、PNG 与飞书报告链接。周报、单指标根因分析和定时发送配置另行处理。
---

# 计划运营日报

在本 Skill 目录运行 Node.js 脚本，输出放在用户工作目录的独立日期目录。默认只在当前对话交付。不要创建定时任务、代发飞书、修改业务数据或上传文件。

## 产销协同 Agent 的取数入口

优先用本 Agent 授权的 Cube 工具和计划运营周报 Skill 已核实的六个 workbench_*_qa 模型，用知识库及模型元数据确认当天口径。查询、分组必须在授权工具内执行，不直接访问接口。不依赖订单工作台专用工具。在已提供同日完整汇总和原始分组导出时复用。日报仅查日度、前一日和月累计，不生成整份周报，不用上周同日代替前一日。日度日期为闭区间 [day,day]，上一日 [previous,previous]，订单月累计 [monthStart,day]。库存核实 stat_time。按当前模型发布的正式度量汇总，不能自算平均率。若使用其他按右开区间取数的工具按其契约转换。完整分组不可得时按实际粒度标明缺口，不以部分分页代全量。确认同一指标、同一截点、同一批次后才作对比。数据检查与出图使用随包脚本。在当前会话工作区以相对目录保存，使用 GEA 内置 Node，执行 scripts/daily.cjs input.json 输出目录 --canvas。不要提权。

## 取数

1. 运行 node scripts/daily.cjs dates [YYYY-MM-DD]，省略日期默认上海昨天。day 为报告日，previous 为前一自然日，endExclusive 为次日，monthStart 为报告月首日。拒绝未结束日期。使用用户指定范围或当前明确授权范围，缺少范围先核实。
2. 用户明确要求重新取数时，建立全新输出目录并从授权数据源查询，不读取历史文件。其他情况先复用同日期、同范围、同批次的已核验真实日报 JSON。仅在订单工作台 Agent 下使用 GEA 订单工作台的 gea_order_kpi(metric,start,endExclusive,base,view)，先查 contract 确认指标、单位、日度可用性、目标及 grouping.supported，再按需查 summary、groups。日区间 [day,endExclusive)，日环比基期 [previous,day)，订单月累计 [monthStart,endExclusive)。复用相同查询结果。两个库存指标只取截至 day 的实际快照，保留快照日期。前一天没有同口径快照时不算日环比。不得把周报数改名、将日率平均、用样本当全量或替换未发布度量。
3. 作废率、改单率优先按客户，路径为大区、省区、销售组。其余四项优先按 SKU，路径为基地、品类、物料组。只使用 contract 支持的维度和稳定编码，不超过工具字段数限制。使用分组自身的目标和状态，禁止套用全国目标。读取 pagination.totalGroups、hasMore，按工具协议翻完并核对数量及唯一键。若仅能查基地或品项，明示实际粒度。无完整分组或请求失败保留原因，不给全量排名。未发布明细不等于分组不可用。
4. 优先用已有业务工具导出的结构化文件和固定适配器。无直接适配器时按下方契约映射已核实结果，不在对话转抄原始明细，不临时拼 SQL。拿不到任何真实指标时仅报告缺口和所需导出，不用样例补齐。只有用户要求演示时可用 assets/sample.json 。

## 输入与渲染

以 assets/sample.json 为字段示例。真实输入必须独立新建，example=false。day、scope、source（实际来源和批次）、metrics 必填。note 说明样本覆盖、缺数或统计限制。url 可选，只接受已提供的 https 飞书报告链接。PNG 不可点击，在交付消息另附链接。

metrics 以六个标准指标名为键。所有百分数用百分数数值（2.18 表示 2.18%），天数用天，禁止带单位的数字字符串。缺失值写 null。每项字段如下。

- value 为当日或快照值，previous 为昨日的前一日值，comparable 仅在同口径时为 true，mtd 为前四项的月累计，snapshot 为后两项实际快照 YYYY-MM-DD。
- target 为来源的目标描述，未核实填 null。status 用来源按未舍入值判断的达标、未达、待确认。仅部分可判定时 sample=true，另在 note 写覆盖率。过期快照不充当报告日数据。
- dimension 为实际分组路径，complete 表示已验收全量分页，reason 说明缺口。groupTargets=true 仅限分组目标全部核实且每行有 failed 布尔值。rows 逐行提供可识别的 name、上级 path、当日 value、来源判定的 failed。无分组目标只列待核查榜。不得混排不同范围和层级。
- 运行 node scripts/daily.cjs input.json check 获取固定统计和排名，先核对再写洞察。脚本按满足率、准交率从低到高，其余从高到低排序。少于五条按实展示。

## 榜单名称必查

先对 input.json 执行 node scripts/daily.cjs input.json codes，获取去重后的 customer 与 sku 编码。前两榜的行填 code 字符串和 name 为“客户 编码”，其余为“SKU 编码”，保留 path。历史输入仅有 name 时脚本也能提取编码。按原分组排序后再关联名称，不用名称分组或改变名次。

通过产销协同授权 Cube 批量精确查询上榜编码。先核实模型成员和当前授权。客户用 dealer_data_qa（agents_dim_dealer_data_d）dealer_code/dealer_name，实际别名可为 cust_code/cust_name。SKU 用 material_prod_sales_info_qa（agents_dim_material_prod_sales_info_d）material_code/material_name，保留产品名中的规格和包装。按编码原字符串匹配，不丢前导零。物料按渠道可能重复，同码同名去重，同码多名须核实渠道，否则留空。缺失或冲突禁止猜测，标记待核实并报告。不得把客户与 SKU 编码共用一个字典。

将结果保存到 input.json 同目录的 names.json，格式 {"customer":{"客户编码":"客户全称"},"sku":{"产品编码":"完整产品名"},"source":"模型、字段和查询日期"}。脚本自动读取。名称字段不要再拼包装换算公式。再次执行 check，逐项验证 top[].fullName、code、path 和排名。AI 洞察及行动建议提及对象时写名称并保留编码。每日报告只用本次核实的映射，不打包真实主数据。作废率为可判定样本时，状态用仅样本、comparable=false，样本范围与分组完整性独立判定。样本分组完整时 complete=true，照常执行 codes、查名及展示样本待核查榜，不判定未达。分页不完整时 complete=false，禁止补造。出图前检查每项有有效 rows 且 complete=true 的待核查榜，若 check 意外返回空榜须先排查。并列时优先按分母降序、编码升序，未取得分母时注明并列展示规则。全国卡只显示全国目标。

## 洞察提示词

面向计划运营负责人。以同批次输入和 check 结果为依据，保留原始指标。旧版 finding 和 action 不再使用，每次重新生成三个字段，缺项不得出图。

- headline 不超过36字，综合说明首要风险及其他指标局部集中情况。达标数由脚本统计。避免把并列问题写成因果。
- insights 对象以 metrics 的六个标准名称为键，各写一句判断，建议45字以内，最多75字。逐项写当日值和最有用的比较或局部证据。全国达标仍查 Top 5 的集中地区、并列、极值及小分母。榜单条数不是全国异常总数。无异常简述平稳依据，缺数说明缺口。仅样本说明范围，不推及全国，待确认不判超标。变化用百分点或天。无证据不得推断原因、连续趋势或贡献度。
- actions 对象固定用销售、履约、库存三个键，各写一条优先核查动作，最多75字。销售对应作废与改单，履约对应满足与准交，库存对应货龄与可发货天数。指明核查对象、依据及环节。可按区域或榜单名次定位，点名具体客户或产品时须带全名和编码。无风险时给出例行核对建议，不虚构问题。

逐项复核文案中的数字、方向、归属及限制。GEA 默认在当前会话工作区的相对目录 po-daily-日期/ 保存 input.json 和输出，禁止向技能目录写入。使用宿主内置 Node 和技能根目录下脚本的绝对路径，运行 node scripts/daily.cjs input.json 输出目录 --canvas，使用 @napi-rs/canvas 离线生成 PNG，无需浏览器。其他宿主可省略 --canvas 使用浏览器。需要 Node.js 18+、可解析的 playwright 模块及 Windows Edge（其他平台用 Playwright Chromium）。仅需 HTML 可加 --html。脚本不调用模型或网络。检查 HTML、PNG、实际榜单数量及可读性，回传文件与数据缺口。渲染失败只交付已成功生成的文件。若宿主不支持脚本，仅交付可核实的文字版并说明限制。

## GEA 实机兼容

使用 GEA 内置 Node 执行脚本，若本机已有 Codex 运行时 Playwright 则自动解析。先独立查询每项当日 summary。groups 返回成员缺失时保留已有汇总，未查独立汇总时补查。只有当日汇总的某个维度不可用时，才在合约支持范围内退至客户上级或基地汇总明示层级。缺失时保留简短中文说明。已发布的日度数据和同口径月累计可分别展示，不能把月累计当日值。缺项说明放在 note，不能将查询失败解释为未达标。交付前确认 PNG 文件存在，不能只看 HTML 成功日志。
