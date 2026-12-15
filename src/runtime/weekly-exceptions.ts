import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { ToolCallId } from '@deepseek-ai/dsh-llm/brand'
import { createRequire } from 'node:module'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import type { GeaMcpService } from './gea-mcp.js'
import { publicToolName } from './mcp-client/tools.js'

const skillName = 'plan-operations-weekly-report'
const { queryExceptions } = createRequire(import.meta.url)('../../business-resources/inventory-apsplan/skills/plan-operations-weekly-report/scripts/query-exceptions.cjs')
const { runWeekly } = createRequire(import.meta.url)('../../business-resources/inventory-apsplan/skills/plan-operations-weekly-report/scripts/weekly-report.cjs')

export function weeklyExceptionsTool(host: Context) {
  return defineTool({
    name: 'plan_weekly_exceptions',
    description: '计划管理周报。action=report 按周起止日期自动查询六项指标、计算比较期、异常下钻并生成工作区 HTML；action=detail 查询单项异常。使用上海业务日期。',
    timeoutMs: 1200000,
    parameters: {
      action: { type: 'string', enum: ['report', 'detail'], description: '整份周报用 report，默认 detail' },
      metric: { type: 'string', description: '单项查询的指标名' },
      scope: { type: 'string', description: '单项查询的父维度，基地、应责总监或品类' },
      start: { type: 'string', required: true },
      end: { type: 'string', required: true },
      rulesJson: {
        type: 'string',
        required: true,
        description:
          '阈值 JSON。report 按指标名和适用层级（全国、基地、具体基地名、品类、应责总监、物料组、child）嵌套。detail 传 {"policy":该指标的层级规则} 或按父对象名称或 * 传独立子级规则。规则含 healthyOp、healthyValue、severeOp、severeValue。无子级阈值时参考父级目标筛查，保留来源。'
      }
    },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    async execute(args, exec) {
      const agent = exec.agent
      const gateway = host.get('geaMcp') as GeaMcpService | undefined
      if (!agent || !gateway?.allows(agent.id)) throw Error('当前业务会话无 GEA 查询权限')
      const signal = AbortSignal.any([exec.signal, gateway.identitySignal()])
      const skill = await host.skills.get(skillName, { scope: agent, cwd: agent.session.header.cwd, signal })
      if (!skill?.invocation.modelInvocable) throw Error('当前会话未启用计划运营周报 Skill')
      let sequence = 0
      async function dispatch(name: string, parameters: Record<string, unknown>) {
        signal.throwIfAborted()
        const response = await host.tools.execute({
          name,
          arguments: parameters,
          agent,
          signal,
          parent: exec.token,
          rootCallId: exec.rootCallId,
          callId: ToolCallId(exec.callId + ':weekly:' + ++sequence)
        })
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
      const input = { ...args, rules: JSON.parse(args.rulesJson) }
      const call = (name: string, params: Record<string, unknown>) => dispatch(publicToolName('gea-gateway', name), params)
      if (args.action !== 'report') return JSON.stringify(await queryExceptions(input, call, signal))
      const directory = 'weekly-report-' + randomUUID()
      const save = (file: string, content: string) => dispatch('write', { file_path: directory + '/' + file, content })
      const template = readFileSync(
        new URL('../../business-resources/inventory-apsplan/skills/plan-operations-weekly-report/assets/weekly-report-html-template.html', import.meta.url),
        'utf8'
      )
      const report = await runWeekly(input, call, save, signal, template)
      return JSON.stringify({ ...report, directory })
    }
  })
}
