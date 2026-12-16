import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { ToolCallId } from '@deepseek-ai/dsh-llm/brand'
import { createRequire } from 'node:module'
import { open, realpath, lstat } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import type { GeaMcpService } from './gea-mcp.js'

const skillName = 'plan-operations-daily-report'
const { createDaily } = createRequire(import.meta.url)('../../business-resources/inventory-apsplan/skills/plan-operations-daily-report/scripts/workflow.cjs')

export function dailyReportTool(host: Context) {
  const run = createDaily()
  return defineTool({
    name: 'plan_daily_report',
    description: '仅产销协同。生成计划管理或计划运营日报必须先 prepare 取六项事实，再 render 交付 PNG 和 HTML。按 plan-operations-daily-report 操作。不要另查明细或写脚本。',
    timeoutMs: 1200000,
    parameters: {
      action: { type: 'string', required: true, enum: ['prepare', 'retry', 'render'] },
      reportDate: { type: 'string', description: '可选，已结束的截止日 YYYY-MM-DD，默认上海昨日' },
      runId: { type: 'string', description: 'retry 或 render 使用 prepare 返回的 runId' },
      adviceJson: { type: 'string', description: 'render 时传 JSON 对象，含 focus、insights 和 actions。仅引用摘要证据键，短评不写数字与对象名。' }
    },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    async execute(input, exec) {
      const agent = exec.agent
      const gateway = host.get('geaMcp') as GeaMcpService | undefined
      if (!agent || !gateway?.allows(agent.id)) throw Error('请在授权的产销协同会话中生成日报')
      const identity = gateway.identitySignal()
      const signal = AbortSignal.any([exec.signal, identity])
      const cwd = agent.session.header.cwd
      if (!cwd) throw Error('请先选择日报工作区')
      const ensure = () => {
        signal.throwIfAborted()
        if (!gateway.allows(agent.id) || host.agentPresets.composedPreset(agent.ctx) !== 'gea-html-inventory-apsplan') throw Error('需使用产销协同 Agent')
      }
      ensure()
      const skill = await host.skills.get(skillName, { scope: agent, cwd, signal })
      if (!skill?.invocation.modelInvocable) throw Error('日报 Skill 尚未启用')
      let sequence = 0
      async function dispatch(name: string, parameters: Record<string, unknown>) {
        ensure()
        const response = await host.tools.execute({
          name,
          arguments: parameters,
          agent,
          signal,
          parent: exec.token,
          rootCallId: exec.rootCallId,
          callId: ToolCallId(exec.callId + ':daily:' + ++sequence)
        })
        ensure()
        if (response.isError) throw Error(name === 'present' ? '日报文件展示失败' : '日报文件写入失败')
      }
      const save = async (file: string, content: string | Buffer) => {
        if (!/^po-daily-\d{4}-\d{2}-\d{2}-[a-f0-9-]{36}\/daily-\d{4}-\d{2}-\d{2}\.(html|png)$/.test(file)) throw Error('日报路径不合法')
        if (typeof content === 'string') return dispatch('write', { file_path: file, content })
        const root = await realpath(cwd)
        const target = resolve(root, file)
        const marker = 'PNG-' + exec.callId
        if ((await realpath(dirname(target))) !== dirname(target)) throw Error('日报目录已改变')
        await dispatch('write', { file_path: file, content: marker })
        const stat = await lstat(target)
        if (!stat.isFile() || stat.nlink !== 1 || (await realpath(target)) !== target) throw Error('日报目标无效')
        const fd = await open(target, 'r+')
        try {
          const current = await fd.stat()
          if (current.ino !== stat.ino || current.dev !== stat.dev || current.nlink !== 1 || current.size !== Buffer.byteLength(marker) || (await fd.readFile('utf8')) !== marker)
            throw Error('目标文件已变更')
          ensure()
          const written = await fd.write(content, 0, content.length, 0)
          if (written.bytesWritten !== content.length) throw Error('图片写入不完整')
        } finally {
          await fd.close()
        }
      }
      const call = async (name: string, args: Record<string, unknown>) => {
        ensure()
        if (!['inspect_cube_model', 'query_business_data'].includes(name)) throw Error('仅允许只读 Cube 查询')
        const data = await gateway.call(agent.id, name, args, signal)
        ensure()
        return data
      }
      const present = (files: string[]) => dispatch('present', { files: files.map(path => ({ path, description: '计划运营日报' })) })
      try {
        const result = await run({ input, session: agent.id, identity, signal, call, save, present })
        ensure()
        return JSON.stringify(result)
      } catch (error) {
        ensure()
        const message = error instanceof Error ? error.message : ''
        if (message === '数据缺失' && error instanceof Error && 'dailyGaps' in error && Array.isArray(error.dailyGaps)) {
          throw Error('全国数据不可用，' + error.dailyGaps.map(gap => gap.name + ' ' + gap.reason).join('、'))
        }
        if (['数据缺失', '任务过期或会话不匹配', '洞察格式错误', '摘要超限', '日报文件写入失败', '日报文件展示失败', '任务正在运行', '报告验收失败'].includes(message))
          throw Error(message)
        throw Error('日报未完成，请核对截止日、会话及数据授权')
      }
    }
  })
}
