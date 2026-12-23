import { assert, describe, it } from '@effect/vitest'
import { HeavyQueue } from '../admit.ts'

/**
 * The heavy/light line, and the worker cap that comes with an admission (orchestrator's decision, 2026-12-22; the owner
 * may veto). Both are decisions a person pays for on a busy machine: light work that queued would turn every small step
 * into a wait, and a cap on a run that never queued would slow every gate for a queue it never met.
 */

const line = (...args: ReadonlyArray<string>) => ['node', 'vitest', ...args]

describe('what counts as heavy work', () => {
  it('is one unit file on its own, with or without the project named', () => {
    assert.isFalse(HeavyQueue.isHeavyVitestRun(line('run', 'packages/host/test/launch-priority.test.ts')))
    assert.isFalse(HeavyQueue.isHeavyVitestRun(line('run', '--project', 'unit', 'packages/host/test/launch-priority.test.ts')))
  })

  it('is a related run, whose filters are source files', () => {
    assert.isFalse(HeavyQueue.isHeavyVitestRun(line('related', 'packages/host/src/heavy-runs.ts')))
  })

  it('is not knip, which reads the config and runs nothing', () => {
    assert.isFalse(HeavyQueue.isHeavyVitestRun(['node', '/repo/node_modules/knip/bin/knip.js', '--reporter', 'json']))
  })

  it('is heavy for a whole-repository run, which names no file at all', () => {
    assert.isTrue(HeavyQueue.isHeavyVitestRun(line('run')))
    assert.isTrue(HeavyQueue.isHeavyVitestRun(line('run', '--changed')))
  })

  it('is heavy for a system or acceptance file named without a project', () => {
    assert.isTrue(HeavyQueue.isHeavyVitestRun(line('run', 'plugins/agent-runtimes/test/keeper.system.test.ts')))
    assert.isTrue(HeavyQueue.isHeavyVitestRun(line('run', 'verification/acceptance/test/milestone.test.ts')))
  })

  it('is heavy for the two projects that start servers and browsers, whatever the filters say', () => {
    assert.isTrue(HeavyQueue.isHeavyVitestRun(line('run', '--project', 'system')))
    assert.isTrue(HeavyQueue.isHeavyVitestRun(line('run', '--project=acceptance')))
  })
})

describe('the workers an admitted run may use', () => {
  it('is a quarter of the cores, and only for a run this machine admitted itself', () => {
    // CI, a landing gate, a fleet worker and every light run keep the worker count they always had.
    assert.strictEqual(HeavyQueue.workersFor({ admission: undefined, cores: 10, fallback: 6 }), 6)
    assert.strictEqual(HeavyQueue.workersFor({ admission: 'Skipped', cores: 10, fallback: 6 }), 6)
    assert.strictEqual(HeavyQueue.workersFor({ admission: 'Inherited', cores: 10, fallback: 6 }), 6)
    assert.strictEqual(HeavyQueue.workersFor({ admission: 'Admitted', cores: 10, fallback: 6 }), 2)
  })
})
