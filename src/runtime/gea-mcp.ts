import { isDeepStrictEqual } from 'node:util'
import type { Context } from '@deepseek-ai/cordis'
import { publicToolName, type ToolHost, type ToolDefinition } from './mcp-client/tools.js'
import { restrictGeaMcp, type GeaScopeHost } from './gea-mcp-scope.js'

export interface GeaMcpTool {
  name: string
  description: string
  inputSchema: Record<string, unknown>
}

export interface GeaMcpService {
  version: 2
  authenticated(): boolean
  identitySignal(): AbortSignal
  watch(listener: () => void): () => void
  allows(sessionId: string, name?: string): boolean
  listTools(signal: AbortSignal, refreshSessions?: readonly string[]): Promise<GeaMcpTool[]>
  call(sessionId: string, name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<string>
}
interface Mount {
  refreshScope?(): void
  await(): Promise<unknown>
  dispose(): void | Promise<void>
}

export interface GeaLoginRuntime {
  readonly revision: number
  refresh(sessionId: string): void
  ready(signal?: AbortSignal): Promise<void>
  dispose(): Promise<void>
}

export function followGeaLogin(service: GeaMcpService, mount: (tools: GeaMcpTool[], signal: AbortSignal) => Mount, warn: () => void): GeaLoginRuntime {
  let closed = false
  let generation = new AbortController()
  let current: { mount: Mount; identity: AbortSignal; tools: GeaMcpTool[] } | undefined
  let revision = 0
  let lifecycleFailure: Error | undefined
  let queue = Promise.resolve()
  const refreshSessions = new Set<string>()
  const retire = async (): Promise<void> => {
    if (current === undefined) return
    await current.mount.dispose()
    current = undefined
    revision++
  }
  const changed = (): Promise<void> => {
    generation.abort()
    generation = new AbortController()
    const identity = service.identitySignal()
    const signal = AbortSignal.any([generation.signal, identity])
    const next = queue
      .then(async () => {
        if (closed || signal.aborted) return
        if (current !== undefined && (current.identity !== identity || !service.authenticated())) await retire()
        if (!service.authenticated()) {
          refreshSessions.clear()
          lifecycleFailure = undefined
          return
        }
        let tools: GeaMcpTool[]
        try {
          tools = await service.listTools(signal, [...refreshSessions])
        } catch {
          if (!closed && !signal.aborted) {
            refreshSessions.clear()
            await retire()
            warn()
          }
          return
        }
        if (closed || signal.aborted || !service.authenticated()) return
        refreshSessions.clear()
        if (current?.mount.refreshScope && isDeepStrictEqual(current.tools, tools)) {
          current.mount.refreshScope()
          revision++
          lifecycleFailure = undefined
          return
        }
        await retire()
        if (closed || signal.aborted || !service.authenticated()) return
        current = { mount: mount(tools, identity), identity, tools }
        try {
          await current.mount.await()
          revision++
          lifecycleFailure = undefined
        } catch {
          await retire()
          throw Error('GEA_MCP_MOUNT_FAILED')
        }
      })
      .catch(error => {
        if (!closed && !signal.aborted) {
          lifecycleFailure = error instanceof Error ? error : Error(String(error))
          warn()
        }
      })
    queue = next
    return queue
  }
  const unwatch = service.watch(changed)
  void changed()
  return {
    get revision() {
      return revision
    },
    refresh(sessionId) {
      if (closed || !service.authenticated() || lifecycleFailure || refreshSessions.has(sessionId)) return
      refreshSessions.add(sessionId)
      void changed()
    },
    async ready(signal) {
      let observed: Promise<void>
      do {
        signal?.throwIfAborted()
        observed = queue
        if (signal === undefined) await observed
        else {
          const aborted = Promise.withResolvers<never>()
          const abort = () => aborted.reject(signal.reason)
          signal.addEventListener('abort', abort, { once: true })
          if (signal.aborted) abort()
          try {
            await Promise.race([observed, aborted.promise])
          } finally {
            signal.removeEventListener('abort', abort)
          }
        }
      } while (observed !== queue && !closed)
      signal?.throwIfAborted()
      if (closed) throw Error('GEA_MCP_DISPOSED')
      if (lifecycleFailure) throw lifecycleFailure
    },
    async dispose() {
      closed = true
      generation.abort()
      unwatch()
      await queue
      await retire()
    }
  }
}

export function mountGeaMcp(ctx: Context): void {
  ctx.inject(['geaMcp', 'tools', 'agents', 'agentPresets', 'systemPrompt'], host => {
    const service = (host as unknown as { geaMcp: GeaMcpService }).geaMcp
    if (service.version !== 2) throw Error('Unsupported GEA MCP service version')
    host.effect(() => {
      const rawNames = new Map<string, string>()
      const stopScope = restrictGeaMcp(
        host as unknown as GeaScopeHost,
        (agent, name) => {
          const raw = rawNames.get(name)
          return typeof agent.id === 'string' && raw !== undefined && service.allows(agent.id, raw)
        },
        listener => service.watch(listener)
      )
      const registry = (host as unknown as ToolHost).tools
      const login = followGeaLogin(
        service,
        (tools, identity) => {
          const offs: Array<() => void> = []
          try {
            for (const tool of tools) {
              const definition: ToolDefinition = {
                name: publicToolName('gea-gateway', tool.name),
                description: tool.description,
                parameters: tool.inputSchema,
                output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }] },
                async execute(args, exec) {
                  const agent = exec.agent
                  const id = agent && 'id' in agent && typeof agent.id === 'string' ? agent.id : undefined
                  identity.throwIfAborted()
                  if (!id || !service.allows(id)) throw Error('GEA_BUSINESS_PROFILE_REQUIRED')
                  if (!service.allows(id, tool.name)) throw Error('GEA_MCP_TOOL_UNAVAILABLE')
                  if (!args || typeof args !== 'object' || Array.isArray(args)) throw Error('GEA_MCP_ARGUMENTS_INVALID')

                  return service.call(id, tool.name, args as Record<string, unknown>, exec.signal)
                }
              }
              if (rawNames.has(definition.name)) throw Error('GEA_MCP_PUBLIC_NAME_CONFLICT')
              rawNames.set(definition.name, tool.name)
              offs.push(() => rawNames.delete(definition.name))
              offs.push(registry.register(definition))
            }
          } catch (error) {
            offs.reverse().forEach(off => off())
            throw error
          }
          return {
            refreshScope: stopScope.sync,
            await: async () => {},
            dispose: () => {
              offs.reverse().forEach(off => off())
              offs.length = 0
            }
          }
        },
        () => host.logger?.warn('GEA MCP discovery failed; check the current login and published tool grants.')
      )
      const stopRefresh = host.on('agent/inbox/inserted', ({ agent }) => {
        if (service.allows(agent.id)) login.refresh(agent.id)
      })

      const observed = new WeakMap<object, number>()
      const stopCapture = host.systemPrompt.tools(context => {
        observed.set(context, login.revision)
        return { schemas: [] }
      })
      const stopAssembly = host.on(
        'system-prompt/assemble',
        async (_assembly, context, next) => {
          const agent = context.agent
          if (agent === undefined || !service.allows(agent.id)) return next()
          await login.ready(context.signal)
          if (observed.get(context) !== login.revision) return host.systemPrompt.assemble(context)
          return next()
        },
        true
      )
      return async () => {
        stopRefresh()
        stopAssembly()
        stopCapture()
        await login.dispose()
        stopScope()
      }
    }, 'dsh-agent-manage: GEA MCP login lifecycle')
  })
}
