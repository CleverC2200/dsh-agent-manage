import { mkdtempSync, renameSync, rmSync, existsSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { holdBuildAdmission } from '../../dsh-gea-plugin/scripts/build-admission.mjs'
import { run } from '../../dsh-gea-plugin/scripts/development-dependencies.mjs'

const { values } = parseArgs({ options: { client: { type: 'boolean', default: false } } })
holdBuildAdmission({ operation: 'build' })
run(process.execPath, ['scripts/generate-plugin-package-version.mjs'], process.cwd())
if (values.client) {
  run('corepack', ['pnpm', 'exec', 'tsdown'], process.cwd())
  run(process.execPath, ['scripts/normalize-client-banner.mjs'], process.cwd())
} else {
  const stage = mkdtempSync('.manage-build-')
  try {
    run(process.execPath, ['node_modules/typescript/bin/tsc', '-p', 'tsconfig.json', '--outDir', stage + '/lib', '--declarationDir', stage + '/lib/types'], process.cwd())
    run('corepack', ['pnpm', 'run', 'build:client'], process.cwd())
    if (existsSync('lib')) renameSync('lib', stage + '/previous')
    try {
      renameSync(stage + '/lib', 'lib')
    } catch (error) {
      if (existsSync(stage + '/previous')) renameSync(stage + '/previous', 'lib')
      throw error
    }
  } finally {
    if (!existsSync(stage + '/previous') || existsSync('lib')) rmSync(stage, { recursive: true, force: true })
  }
}
