import { test } from 'vitest'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Catalog } from '../src/application/catalog.js'
import { SuiteSkillProvider } from '../src/runtime/skills-provider.js'
import { createForecastTool } from '../src/runtime/forecast-compute.js'

import { official } from './core-preset-harness.js'
const { Context } = await official('@deepseek-ai/cordis')
const { default: Tools } = await official('@deepseek-ai/dsh-tools')
const { default: SystemPrompt } = await official('@deepseek-ai/dsh-system-prompt')
const { default: Skills } = await official('@deepseek-ai/dsh-skill')
const { createScope } = await official('@deepseek-ai/dsh-scope')
const { MemorySessionDataService, createUnpublishedSession } = await official('@deepseek-ai/dsh-agent-loop-testkit')
const { default: Projections } = await official('@deepseek-ai/dsh-session-projection')
const { SessionId } = await official('@deepseek-ai/dsh-session')

test('the fixed official Skill and tool registries execute Manage computation only for an actually enabled Catalog suite', async t => {
  const root = await mkdtemp(join(tmpdir(), 'manage-actual-registry-'))
  t.onTestFinished(() => rm(root, { recursive: true, force: true }))
  const source = join(root, 'source')
  await mkdir(join(source, 'skills', 'sinian-demand-baseline'), {
    recursive: true
  })
  await writeFile(
    join(source, 'plugin.json'),
    JSON.stringify({
      name: 'forecast-fixture',
      version: '1.0.0',
      skills: './skills'
    })
  )
  const original = '---\nname: sinian-demand-baseline\ndescription: Known baseline\n---\nExact baseline fixture body\n'
  await writeFile(join(source, 'skills', 'sinian-demand-baseline', 'SKILL.md'), original)
  let control
  const catalog = new Catalog({
    userRoot: join(root, 'user'),
    dataRoot: join(root, 'data'),
    onChanged: () => control?.invalidate()
  })
  await catalog.load()
  await catalog.mergeSources([{ id: 'fixture', url: source, local: true }])
  const ctx = new Context()
  await ctx.plugin(MemorySessionDataService)
  await ctx.plugin(Projections)
  await ctx.plugin(SystemPrompt, {})
  await ctx.plugin(Tools)
  await ctx.plugin(await official('@deepseek-ai/dsh-tool-registry-native'))
  await ctx.plugin(Skills)
  t.onTestFinished(() => ctx.fiber.dispose())
  let runtime
  await ctx.plugin(
    Object.assign(
      host => {
        host.skills.registerProvider(current => {
          control = current
          return new SuiteSkillProvider(catalog)
        })
        host.tools.register(createForecastTool(host.skills))
        runtime = host
      },
      { inject: ['skills', 'tools'] }
    )
  )
  const id = SessionId('session-33333333-3333-4333-8333-333333333333')
  const agent = {
    id,
    ctx: undefined as unknown,
    session: await createUnpublishedSession(ctx, { id, meta: { cwd: root } })
  }
  agent.ctx = createScope(runtime, agent).ctx
  const reference = JSON.parse(await readFile(new URL('./fixtures/forecast-v2-reference.json', import.meta.url), 'utf8'))
  const input = structuredClone(reference.cases[0].input)
  for (const row of input.records)
    for (const field of ['base_plan_qty', 'base_actual_to_cutoff_qty', 'prior_base_actual_qty', 'prior_target_actual_qty', 'target_yoy_growth', 'target_mom_growth'])
      row[field] = String(row[field])
  const execute = () =>
    runtime.tools
      .execute({
        calls: [{ type: 'tool-call', id: 'pure-calculation', name: 'forecast_compute', arguments: JSON.stringify(input) }],
        agent: agent,
        signal: new AbortController().signal
      })
      .then(batch => batch.results[0].result)
  const absent = await execute()
  assert.equal(absent.isError, true)
  assert.match(JSON.stringify(absent), /FORECAST_CAPABILITY_DISABLED/)
  await catalog.install('fixture', 'forecast-fixture')
  assert.equal(
    (
      await runtime.skills.get('sinian-demand-baseline', {
        scope: agent,
        cwd: root
      })
    ).content,
    'Exact baseline fixture body\n'
  )
  const enabled = await execute()
  assert.equal(enabled.isError, false, JSON.stringify(enabled))
  const result = JSON.parse(enabled.content.find(block => block.type === 'text').text)
  assert.equal(result.source_verified_by_calculator, false)
  assert.equal(result.source.businessAuthorization, false)
  assert.equal(result.calculator_version, 'gea-v2-5.5-decimal-1')
  await catalog.setEnabled('fixture', 'forecast-fixture', false)
  assert.equal(
    await runtime.skills.get('sinian-demand-baseline', {
      scope: agent,
      cwd: root
    }),
    undefined
  )
  assert.equal((await execute()).isError, true)
})
