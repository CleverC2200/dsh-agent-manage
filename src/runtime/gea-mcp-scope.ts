export interface GeaScopeAgent {
  id?: string
  ctx: { tools: { restrict(filter: { deny: string[] }): () => void } }
}

export interface GeaScopeHost {
  agents: { list(): GeaScopeAgent[] }
  agentPresets: { composedPreset(ctx: GeaScopeAgent['ctx']): string | undefined }
  tools: {
    schemas(): { name: string }[]
    guard(check: (exec: { name: string; agent?: GeaScopeAgent }) => string | undefined): () => void
  }

  on(event: string, listener: () => void): () => void
}

function isGatewayTool(name: string): boolean {
  return name.startsWith('mcp__gea_gateway__') || name.startsWith('mcp__gea-gateway__')
}

export function restrictGeaMcp(host: GeaScopeHost, permits: (agent: GeaScopeAgent, name: string) => boolean, watch?: (listener: () => void) => () => void) {
  const masks = new Map<GeaScopeAgent, { key: string; dispose: () => void }>()
  let updating = false
  let closed = false

  const unguard = host.tools.guard(exec =>
    isGatewayTool(exec.name) && (!exec.agent || !permits(exec.agent, exec.name))
      ? 'GEA MCP requires an enabled business Agent and current GEA identity with a current tool grant / 当前会话未获此工具授权，请核对登录身份、Agent 来源与服务端授权。'
      : undefined
  )

  const sync = (): void => {
    if (closed || updating) return
    updating = true
    try {
      const names = host.tools
        .schemas()
        .map(tool => tool.name)
        .filter(isGatewayTool)
        .sort()
      const agents = new Set(host.agents.list())
      for (const [agent, mask] of masks) {
        if (!agents.has(agent)) {
          masks.delete(agent)
          mask.dispose()
        }
      }
      for (const agent of agents) {
        const deny = names.filter(name => !permits(agent, name))
        const key = JSON.stringify(deny)
        const old = masks.get(agent)
        if (old?.key === key) continue

        const dispose = deny.length > 0 ? agent.ctx.tools.restrict({ deny }) : () => {}
        masks.set(agent, { key, dispose })
        old?.dispose()
      }
    } finally {
      updating = false
    }
  }
  const listeners = ['tools/change', 'agent/created', 'agent/disposed', 'agent-preset/selected'].map(event => host.on(event, sync))
  if (watch) listeners.push(watch(sync))
  try {
    sync()
  } catch (error) {
    closed = true
    listeners.forEach(dispose => dispose())
    masks.forEach(mask => mask.dispose())
    unguard()
    throw error
  }
  const dispose = () => {
    closed = true
    listeners.forEach(dispose => dispose())
    masks.forEach(mask => mask.dispose())
    masks.clear()
    unguard()
  }
  return Object.assign(dispose, { sync })
}
