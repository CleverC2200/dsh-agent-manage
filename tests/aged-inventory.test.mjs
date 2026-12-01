import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import process from 'node:process'
import { fileURLToPath, URL } from 'node:url'
import test from 'node:test'

const root = new URL('../business-resources/aged-inventory/', import.meta.url)
const read = name => readFileSync(new URL(name, root), 'utf8')

test('aged inventory profile enables each formal skill by its declared name', () => {
  const profile = JSON.parse(read('profile.json'))
  const expected = ['analysis', 'base', 'filter', 'management', 'product', 'report', 'sales', 'warehouse']
  assert.deepEqual(
    profile.skills.map(skill => skill.name).sort(),
    expected.map(name => 'aged-inventory-' + name)
  )
  for (const skill of profile.skills) {
    assert.equal(skill.enabled, true)
    assert.ok(
      read(skill.entry)
        .split(/\r?\n/)
        .includes('name: ' + skill.name)
    )
  }
})

test('aged inventory evidence, allocation and merge regressions', () => {
  const folder = fileURLToPath(new URL('./aged_inventory/', import.meta.url))
  const executable = process.env.PYTHON || (process.platform === 'win32' ? 'python' : 'python3')
  execFileSync(executable, ['-B', '-m', 'unittest', 'discover', '-s', folder], { stdio: 'inherit' })
})
