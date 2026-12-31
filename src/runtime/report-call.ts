import type { Context } from '@deepseek-ai/cordis'
import type { ToolCallId } from '@deepseek-ai/dsh-llm'
import type { ToolExecutionResult, ToolRunContext } from '@deepseek-ai/dsh-tools'
import { ToolExecutionPipeline } from '@deepseek-ai/dsh-tools/pipeline'
import type { GeaMcpService } from './gea-mcp.js'

type ReportContext = ToolRunContext & {
  callBinding?(name: string, args: unknown, signal: AbortSignal): Promise<ToolExecutionResult>
}

export async function runReportCall(
  host: Context,
  parent: ReportContext,
  signal: AbortSignal,
  callId: ToolCallId,
  name: string,
  parameters: Record<string, unknown>
) {
  const agent = parent.agent
  if (!agent) throw Error('报告工具需要已授权的业务会话')
  const gateway = host.get('geaMcp') as GeaMcpService | undefined
  const prefix = 'mcp__gea-gateway__'
  const raw = name.startsWith(prefix) ? name.slice(prefix.length) : undefined
  const ensure = () => {
    signal.throwIfAborted()
    if (!gateway?.allows(agent.id, raw)) throw Error('当前业务会话无 GEA 查询权限')
  }
  ensure()
  if (parent.parent) {
    if (!parent.callBinding || parent.toolStep?.agent !== agent) throw Error('当前会话未向报告开放所需工具，请核对会话模式和工具授权')
    const result = await parent.callBinding(name, parameters, signal)
    ensure()
    return result
  }
  const pipeline = new ToolExecutionPipeline(host, {
    get(toolName, scope, step) {
      const entry = host.tools.get(toolName, scope)
      return entry && (!step || step.declares(entry)) ? entry : undefined
    }
  })
  const prepared = await pipeline.prepare({
    agent,
    callId,
    rootCallId: parent.rootCallId,
    parent: { token: parent.token, host: parent.host },
    toolStep: parent.toolStep,
    signal,
    name,
    arguments: parameters
  })
  const outcome = prepared.kind === 'dispatch' ? await pipeline.dispatch(prepared.exec) : prepared
  const result = await pipeline.complete(prepared.exec, outcome)
  ensure()
  for (const context of result.additionalContexts ?? []) parent.deferContext(context)
  if (result.concludesTurn) parent.concludeTurn()
  return result
}
