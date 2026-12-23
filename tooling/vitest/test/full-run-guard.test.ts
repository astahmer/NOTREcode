import { assert, describe, it } from '@effect/vitest'
import { FullRunGuard } from '../full-run-guard.ts'

/** Owner 2026-12-16: a local run of every system test pinned the host for hours; it is refused outside CI. */
const argv = (...args: ReadonlyArray<string>) => ['node', 'vitest.mjs', 'run', ...args]

describe('the full system run guard', () => {
  it('refuses every system test, or every project, outside CI', () => {
    assert.isString(FullRunGuard.refusalOf({ argv: argv('--project', 'system'), ci: false, fleet: false }))
    assert.isString(FullRunGuard.refusalOf({ argv: argv('--project=unit', '--project=system'), ci: false, fleet: false }))
    assert.isString(FullRunGuard.refusalOf({ argv: argv(), ci: false, fleet: false }))
    assert.isString(FullRunGuard.refusalOf({ argv: argv('--project', 'system', '--reporter', 'dot'), ci: false, fleet: false }))
  })

  it('treats everything after `--` as passthrough, not a filter or flag (pnpm 12 forwards the `--`)', () => {
    assert.isString(FullRunGuard.refusalOf({ argv: argv('--project', 'system', '--', 'plugins/a/test/b.system.test.ts'), ci: false, fleet: false }))
    assert.isString(FullRunGuard.refusalOf({ argv: argv('--project', 'system', '--', '--shard=1/3'), ci: false, fleet: false }))
    assert.isUndefined(
      FullRunGuard.refusalOf({ argv: argv('--project', 'system', 'plugins/a/test/b.system.test.ts', '--', '--reporter', 'dot'), ci: false, fleet: false }),
    )
  })

  it('lets named files, a shard, the unit project and CI run', () => {
    assert.isUndefined(FullRunGuard.refusalOf({ argv: argv('--project', 'system', 'plugins/a/test/b.system.test.ts'), ci: false, fleet: false }))
    assert.isUndefined(FullRunGuard.refusalOf({ argv: argv('--project', 'system', '--shard=1/3'), ci: false, fleet: false }))
    assert.isUndefined(FullRunGuard.refusalOf({ argv: argv('--project', 'unit'), ci: false, fleet: false }))
    assert.isUndefined(FullRunGuard.refusalOf({ argv: argv('--project', 'system'), ci: true, fleet: true }))
  })

  it('lets knip read the config, whose own flags name no file', () => {
    const knip = ['node', '/repo/node_modules/knip/bin/knip.js', '--reporter', 'json', '--no-progress']
    assert.isUndefined(FullRunGuard.refusalOf({ argv: knip, ci: false, fleet: true }))
  })

  it('refuses every unit test where checks go to the fleet, also when a flag swallowed the file', () => {
    const file = 'plugins/a/test/b.test.ts'
    const beside = (...args: ReadonlyArray<string>) => FullRunGuard.refusalOf({ argv: argv('--project', 'unit', ...args), ci: false, fleet: true })
    assert.include(beside('--experimental.fsModuleCache', file) ?? '', 'node --run test:remote -- unit <files>')
    assert.isString(beside())
    assert.isString(beside('--', file))
    assert.isUndefined(beside('--experimental.fsModuleCache=true', file))
    assert.isUndefined(beside('--experimental.recordDependencies', file))
    assert.isUndefined(beside('--changed'))
    assert.isUndefined(beside('--shard=1/3'))
    assert.isUndefined(FullRunGuard.refusalOf({ argv: ['node', 'vitest.mjs', 'list', '--project', 'unit'], ci: false, fleet: true }))
    assert.isUndefined(FullRunGuard.refusalOf({ argv: ['node', 'vitest.mjs', 'related', 'a.ts', '--run', '--project', 'unit'], ci: false, fleet: true }))
    assert.isUndefined(FullRunGuard.refusalOf({ argv: argv('--project', 'unit'), ci: true, fleet: true }))
    assert.isUndefined(FullRunGuard.refusalOf({ argv: argv('--project', 'unit'), ci: false, fleet: false }))
  })
})
