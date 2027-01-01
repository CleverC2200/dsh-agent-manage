import { expect, it } from 'vitest'
import { agentOn, completion, presetHarness } from './core-preset-harness.js'

it('delegates a saved role to a distinct Core child with only its declared tools and preserves the parent', async () => {
  const { executeAgentRole } = await import('../src/runtime/agent-role-router.js')
  const { ctx } = await presetHarness()
  const requests = await completion(ctx)
  const parent = await agentOn(ctx, 'role-delegation-parent', 'standard')
  const before = ctx.tools
    .getAll(parent)
    .map(tool => tool.name)
    .sort()
  expect(before).toContain('write')
  const entries = async () => [
    {
      name: 'report',
      path: 'report.md',
      description: 'Read only',
      disabled: false,
      rawText: '---\nmodel: inherit\ntools: [read, grep]\ndisallowedTools: [grep]\n---\nROLE_REVIEW_TEXT'
    }
  ]
  const result = await executeAgentRole(ctx, entries, 'report', 'Check a local reference.', parent, new AbortController().signal)
  expect(result.runId).not.toBe(parent.id)
  expect(result.output.length).toBeGreaterThan(0)
  const request = requests.find(request => JSON.stringify(request.messages).includes('Check a local reference.'))
  expect(JSON.stringify(request?.messages)).toContain('ROLE_REVIEW_TEXT')
  expect(request?.tools?.map(tool => tool.name)).toEqual(['read'])
  expect(
    ctx.tools
      .getAll(parent)
      .map(tool => tool.name)
      .sort()
  ).toEqual(before)
})

it('restores the same restricted child through the registered role tool and Core message delivery', async () => {
  const { mountAgentRoleTool } = await import('../src/runtime/agent-role-router.js')
  const { ctx } = await presetHarness()
  const requests = await completion(ctx)
  const parent = await agentOn(ctx, 'role-parent-reentry', 'standard')
  const dispose = mountAgentRoleTool(ctx, async () => [
    { name: 'catalog-review', disabled: false, path: 'local.md', description: 'Review', rawText: '---\ntools: [read]\n---\nPRIVATE_ROLE_REENTRY' }
  ])
  try {
    const signal = new AbortController().signal
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: 'review-call', name: 'subagents_run', arguments: JSON.stringify({ role: 'catalog-review', prompt: 'First review request' }) }],
      agent: parent,
      signal
    })
    const { value, isError } = batch.results[0].result
    expect(isError, JSON.stringify(value)).toBe(false)
    const childId = value.runId
    expect(childId).toBeTruthy()
    await ctx.subagents.sendMessage(parent, childId, [{ type: 'text', text: 'Second review request' }], { signal })
    await ctx.subagents.waitForTreeWork(parent)
    for (const text of ['First review request', 'Second review request']) {
      const request = requests.find(row => JSON.stringify(row.messages).includes(text))
      expect(JSON.stringify(request?.messages)).toContain('PRIVATE_ROLE_REENTRY')
      expect(request?.tools?.map(tool => tool.name)).toEqual(['read'])
    }
  } finally {
    dispose()
  }
})

it('keeps concurrent role assignments separate', async () => {
  const { executeAgentRole } = await import('../src/runtime/agent-role-router.js')
  const { ctx } = await presetHarness()
  const requests = await completion(ctx)
  const parent = await agentOn(ctx, 'role-parallel-parent', 'standard')
  const roles = ['read', 'grep'].map(name => ({ name, disabled: false, path: name + '.md', description: name, rawText: '---\ntools: [' + name + ']\n---\nROLE_' + name }))
  const children = await Promise.all(
    roles.map(entry => executeAgentRole(ctx, async () => roles, entry.name, 'Scope check for ' + entry.name, parent, new AbortController().signal))
  )
  expect(children[0].runId).not.toBe(children[1].runId)
  for (const entry of roles) {
    const r = requests.find(row => JSON.stringify(row.messages).includes('Scope check for ' + entry.name))
    expect(r?.tools?.map(tool => tool.name)).toEqual([entry.name])
    expect(JSON.stringify(r?.messages)).toContain('ROLE_' + entry.name)
  }
})
