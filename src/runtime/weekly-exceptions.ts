import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { runReportCall } from './report-call.js'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
import type { GeaMcpService } from './gea-mcp.js'
import { publicToolName } from './mcp-client/tools.js'

const skillName = 'plan-operations-weekly-report'
const { queryExceptions } = createRequire(import.meta.url)('../../business-resources/inventory-apsplan/skills/plan-operations-weekly-report/scripts/query-exceptions.cjs')
const { createWorkflow, request } = createRequire(import.meta.url)('../../business-resources/inventory-apsplan/skills/plan-operations-weekly-report/scripts/weekly-flow.cjs')

export function weeklyExceptionsTool(host: Context) {
  const run = createWorkflow()
  return defineTool({
    name: 'plan_weekly_exceptions',
    description:
      '计划管理周报。report 单批次取数、单层下钻和核验，默认上海上周，本周传 weeksAgo=0。返回 analysis 后基于 facts 判断并调用 deliver 自动交付。progress 时向用户简报当前阶段并立即按 next 续查。already_running 提示原任务仍在进行。遇 resumeAfterTurn 必须停止本轮。detail 查单项。',
    timeoutMs: 3900000,
    parameters: {
      action: { type: 'string', enum: ['report', 'resume', 'deliver', 'detail'], description: '整份周报从 report 开始，单项用 detail' },
      resumeId: { type: 'string', description: '续查或交付时使用该会话返回的编号' },
      weeksAgo: { type: 'number', description: '本周截至昨天为 0，上周为 1，上上周为 2，与显式日期二选一' },
      analysisJson: {
        type: 'string',
        description: 'deliver 传 JSON 数组，一至六条 {id,judgment,action,verify,mechanism}。id 取 facts，文字只写判断、建议、验证依据和长期机制，禁写数值或进度。'
      },
      metric: { type: 'string', description: '单项查询的指标名' },
      scope: { type: 'string', description: '单项查询的父维度，基地、应责总监、品类或大区省区。区域作废率、改单率仅到销售组，订单满足率、准交率仅到物料组。' },
      start: { type: 'string', description: 'YYYY-MM-DD，起止日成对传入' },
      end: { type: 'string', description: 'YYYY-MM-DD，起止日成对传入' },
      rulesJson: {
        type: 'string',
        description:
          '可选，仅覆盖有明确依据的阈值。report 按指标名和适用层级（全国、基地、具体基地名、品类、应责总监、物料组、child）嵌套。detail 传 {"policy":该指标的层级规则} 或按父对象名称或 * 传独立子级规则。规则含 healthyOp、healthyValue、severeOp、severeValue。无子级阈值时参考父级目标筛查，保留来源。'
      }
    },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    async execute(args, exec) {
      const agent = exec.agent
      const gateway = host.get('geaMcp') as GeaMcpService | undefined
      if (!agent || !gateway?.allows(agent.id)) throw Error('当前业务会话无 GEA 查询权限')
      const identity = gateway.identitySignal()
      const signal = AbortSignal.any([exec.signal, identity])
      const skill = await host.skills.get(skillName, { scope: agent, cwd: agent.session.header.cwd, signal })
      if (!skill?.invocation.modelInvocable) throw Error('当前会话未启用计划运营周报 Skill')
      let sequence = 0
      async function dispatch(name: string, parameters: Record<string, unknown>) {
        signal.throwIfAborted()
        const response = await runReportCall(host, exec, signal, ToolCallId(exec.callId + ':weekly:' + ++sequence), name, parameters)
        if (response.isError && response.error.info?.code === 'UNKNOWN_TOOL') throw Error('当前会话未向报告开放所需工具，请核对会话模式和工具授权')
        if (response.isError)
          throw Error(
            response.content
              .filter(x => x.type === 'text')
              .map(x => x.text)
              .join(' ')
              .slice(0, 450)
          )
        return response.value
      }
      const input = args
      const call = (name: string, params: Record<string, unknown>) => dispatch(publicToolName('gea-gateway', name), params)
      if (!args.action || args.action === 'detail') {
        const dates = args.start || args.end ? { start: args.start, end: args.end } : request({ weeksAgo: args.weeksAgo })
        const rules = args.rulesJson ? JSON.parse(args.rulesJson) : { policy: request({}).rules[args.metric ?? ''] }
        return JSON.stringify(await queryExceptions({ ...args, start: dates.start, end: dates.end, rules }, call, signal))
      }
      const present = (path: string) => dispatch('present', { files: [{ path, description: '计划运营周度管理报告' }] })
      const save = (file: string, content: string) => dispatch('write', { file_path: file, content })
      const template = readFileSync(
        new URL('../../business-resources/inventory-apsplan/skills/plan-operations-weekly-report/assets/weekly-report-html-template.html', import.meta.url),
        'utf8'
      )
      const session = agent.session.id ?? agent.session
      const turn = agent.session.snapshotEvents?.().findLast(e => e.type === 'turn/start')?.seq
      const workspace = agent.session.header.cwd
      return JSON.stringify(await run({ identity, session, workspace, turn, input, call, save, present, signal, template }))
    }
  })
}
