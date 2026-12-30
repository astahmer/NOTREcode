import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'
import { type BenchPlan, measure, modes } from '../bench/repl-first-operation.ts'
import { scratch } from '@notrecode/cli-testing/scratch'
import { platform } from './shared-server.ts'

/**
 * The live half of the first-usable-REPL bench: against real processes from sources, the queued read finds the seeded
 * marker in both modes — behind a local boot, and attached to a daemon that was ready first. It is a system test because
 * it starts a daemon and two REPLs in a pty and waits on signals, never a sleep; no wall-clock bound is asserted, only
 * that the milestones arrive in order and the marker is read in both modes. The deterministic reader, plan and table
 * cases stay in `repl-first-operation-bench.test.ts`, the unit file.
 */
describe('the first-usable-REPL bench', () => {
  /**
   * The live claim, in both cells: the queued read finds the seeded marker, so the terminal a person gets answers the
   * first thing they asked. No wall-clock bound is asserted — the numbers are the report's, the order is the test's.
   * Two boots and one daemon from sources, on a loaded machine: hence the budget below, not a sleep anywhere.
   */
  it.live(
    'reads the marker in both modes: behind a local boot, and attached to a daemon that was ready first',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const project = yield* fs.realPath(dirs.project)
        const plan: BenchPlan = {
          // What an installed `notre` boots, without a build: `main.ts` is the entry `test/shared-server.ts` spawns too.
          notre: `${import.meta.dirname}/../src/main.ts`,
          node: globalThis.process?.execPath ?? 'node',
          project,
          runs: 1,
          modes: [...modes],
          marker: 'j25-marker-live',
        }
        const samples = yield* measure({ plan, home: dirs.home })
        assert.deepStrictEqual(
          samples.map(sample => sample.mode),
          [...modes],
          'both cells were measured, in order',
        )
        for (const sample of samples) {
          assert.isAbove(sample.promptMs, 0, `${sample.mode} drew a prompt`)
          assert.isAtLeast(sample.echoMs, sample.promptMs, `${sample.mode} echoed the queued command after the prompt`)
          assert.isAbove(sample.resultMs, sample.promptMs, `${sample.mode} answered after the prompt, not before it`)
        }
        const [local, ready] = samples
        assert.strictEqual(local?.sessions, 0, 'the local cell has no daemon to attach to')
        assert.isAtLeast(ready?.sessions ?? 0, 1, 'the ready cell answered while its terminal was attached to the daemon')
        assert.isTrue(yield* fs.exists(path.join(dirs.home, 'servers')), 'the ready cell started its own daemon')
      }).pipe(Effect.scoped, Effect.provide(platform), Effect.orDie),
    // Seeding, one local boot, and one daemon from sources plus its attach: all three start a real CLI on a loaded runner.
    180_000,
  )
})
