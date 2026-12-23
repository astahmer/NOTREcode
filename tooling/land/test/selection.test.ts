import { assert, describe, it } from '@effect/vitest'
import { heavyTargetOf, localHeavyWarning, planSelection } from '../selection.ts'

describe('what a land runs on this machine', () => {
  it('runs the unit project only by default, with the system always-run test left out', () => {
    const selection = planSelection({ localHeavy: false, workersConfigured: false })
    assert.deepEqual(selection.projects, ['unit'])
    assert.deepEqual(selection.alwaysRun, ['tooling/tree-rules/test/tree-rules.test.ts'])
    assert.equal(selection.heavy, 'ci')
    assert.notInclude(selection.projects, 'system')
    assert.notInclude(selection.alwaysRun.join(' '), 'docs-current.system.test.ts')
  })

  it('says where the heavy suites went instead of running them', () => {
    const ci = planSelection({ localHeavy: false, workersConfigured: false })
    assert.include(ci.notice, 'system and acceptance do not run here')
    assert.include(ci.notice, '--local-heavy')

    const remote = planSelection({ localHeavy: false, workersConfigured: true })
    assert.deepEqual(remote.projects, ['unit'])
    assert.equal(remote.heavy, 'remote')
    assert.include(remote.notice, 'remote workers')
  })

  it('runs the system suite here only when the flag asks for it, and then says why that is loud', () => {
    const local = planSelection({ localHeavy: true, workersConfigured: true })
    assert.equal(local.heavy, 'local')
    assert.deepEqual(local.projects, ['unit', 'system'])
    assert.deepEqual(local.alwaysRun, ['tooling/tree-rules/test/tree-rules.test.ts', 'docs/test/docs-current.system.test.ts'])
    assert.equal(local.notice, '')
    assert.include(localHeavyWarning, '--local-heavy')
    assert.include(localHeavyWarning, 'saturate the host')
  })

  it('lets the flag win over the configured workers', () => {
    assert.equal(heavyTargetOf({ localHeavy: true, workersConfigured: true }), 'local')
    assert.equal(heavyTargetOf({ localHeavy: false, workersConfigured: true }), 'remote')
    assert.equal(heavyTargetOf({ localHeavy: false, workersConfigured: false }), 'ci')
  })
})
