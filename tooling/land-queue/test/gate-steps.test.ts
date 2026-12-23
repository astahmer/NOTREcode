import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { LintAll } from '../../lint-all/main.ts'
import { GateSteps } from '../gate-steps.ts'

/**
 * The gate ran every static step on every batch (owner, 2026-12-17: "skip a check the change cannot affect, not only
 * tests"): ledger entry 56fd3c0a changed plans and notes only and still paid typecheck 59 s, regen 30 s and the CLI bundle
 * smoke. The planner skips what no changed path reaches and keeps everything for a toolchain move.
 */
describe('gate-steps', () => {
  it('a plans-only batch runs the plans lint and the formatter, nothing else', () => {
    const plan = GateSteps.plan({ changed: ['plans/09-decisions.md', 'COMPARISON.md'], deleted: [] })
    assert.deepStrictEqual(plan.steps, ['lint', 'fmt'])
    assert.deepStrictEqual(plan.lintSteps, ['plans'])
    assert.isFalse(plan.systemAlways)
  })

  it('a unit test change lints that file, keeps the trees it reaches and drops the CLI bundle smoke', () => {
    const plan = GateSteps.plan({ changed: ['plugins/integration-queue/test/fleet-lanes.test.ts'], deleted: [] })
    assert.deepStrictEqual(plan.steps, ['typecheck', 'lint', 'fmt', 'features'])
    assert.deepStrictEqual(plan.lintSteps, ['oxlint', 'unused', 'boundaries'])
    assert.deepStrictEqual(plan.oxlintFiles, ['plugins/integration-queue/test/fleet-lanes.test.ts'])
    assert.isFalse(plan.systemAlways)
  })

  it('an edited test file reaches neither regen nor map: no generator reads it and map only asks that it exists', () => {
    // PR #36 c3b2a (ef69007a) edited one system test and paid regen 153 s and map 113 s for it (landq 1628).
    const system = GateSteps.plan({ changed: ['plugins/workspace/test/new-thread-start.system.test.ts'], deleted: [] })
    assert.deepStrictEqual(system.steps, ['typecheck', 'lint', 'fmt', 'features'])
    const withSource = GateSteps.plan({ changed: ['plugins/workspace/test/a.test.ts', 'plugins/workspace/src/a.ts'], deleted: [] })
    assert.deepStrictEqual(withSource.steps, GateSteps.staticSteps)
  })

  it('a deleted test file still reaches map, and a test a generator reads still reaches regen', () => {
    const deleted = GateSteps.plan({ changed: ['plugins/workspace/test/a.test.ts'], deleted: ['plugins/workspace/test/a.test.ts'] })
    assert.deepStrictEqual(deleted.steps, ['typecheck', 'lint', 'fmt', 'map', 'features'])
    const generatorInput = GateSteps.plan({ changed: ['docs/src/test/catalog.test.ts'], deleted: [] })
    assert.include(generatorInput.steps, 'regen')
  })

  it('a landing-script change skips the registry steps but keeps the system smoke', () => {
    const plan = GateSteps.plan({ changed: ['tooling/land-queue/land-git.sh', 'tooling/land-queue/gate-steps.ts'], deleted: [] })
    assert.deepStrictEqual(plan.steps, ['typecheck', 'lint', 'fmt'])
    assert.deepStrictEqual(plan.lintSteps, ['oxlint', 'unused'])
    assert.isTrue(plan.systemAlways)
  })

  it('a manifest runs every step over the whole tree', () => {
    const plan = GateSteps.plan({ changed: ['plugins/x/package.json'], deleted: [] })
    assert.deepStrictEqual(plan.steps, GateSteps.staticSteps)
    assert.deepStrictEqual(plan.lintSteps, ['cycles', 'unused', 'boundaries', 'toolchain-pin', 'dependency-pins'])
    const root = GateSteps.plan({ changed: ['pnpm-lock.yaml'], deleted: [] })
    assert.deepStrictEqual([root.steps, root.lintSteps, root.oxlintFiles, root.systemAlways], [GateSteps.staticSteps, GateSteps.lintSteps, undefined, true])
  })

  it.effect('the planner and the shell fallback list every step the whole lint runs', () =>
    Effect.gen(function* () {
      const names = LintAll.steps.map(step => step.name)
      assert.deepStrictEqual<ReadonlyArray<string>>(GateSteps.lintSteps, names)
      const fs = yield* FileSystem.FileSystem
      const script = yield* fs.readFileString(new URL('../land-git.sh', import.meta.url).pathname)
      assert.strictEqual(/^GATE_ALL_LINT_STEPS=(.*)$/mu.exec(script)?.[1], names.join(','))
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it('a toolchain change that leaves oxlint as it was lints the changed files only', () => {
    const script = '--- a/package.json\n+++ b/package.json\n@@ -20,0 +21 @@\n+    "preflight:quick": "node tooling/preflight/quick.ts",\n'
    const moved = (changed: ReadonlyArray<string>, diff: string) => GateSteps.oxlintMoved({ changed, diff })
    assert.isFalse(moved(['package.json', 'pnpm-lock.yaml'], script))
    assert.isTrue(moved(['pnpm-lock.yaml'], '-  oxlint@1.98.0:\n+  oxlint@1.99.0:\n'))
    assert.isTrue(moved(['package.json', '.node-version'], script))
    assert.isTrue(moved(['tsconfig.base.json'], ''))

    const changed = ['package.json', 'plugins/x/src/a.ts', 'plans/a.md']
    const plan = GateSteps.plan({ changed, deleted: [], oxlintMoved: false })
    assert.deepStrictEqual([plan.steps, plan.lintSteps, plan.oxlintFiles], [GateSteps.staticSteps, GateSteps.lintSteps, ['plugins/x/src/a.ts']])
    assert.isUndefined(GateSteps.plan({ changed, deleted: [] }).oxlintFiles)
    assert.isUndefined(GateSteps.plan({ changed: [...changed, 'tooling/antislop/index.mjs'], deleted: [], oxlintMoved: false }).oxlintFiles)
    // An empty list reads as the whole tree further down: with no code file changed, oxlint leaves the plan.
    assert.notInclude(GateSteps.plan({ changed: ['pnpm-lock.yaml'], deleted: [], oxlintMoved: false }).lintSteps, 'oxlint')
  })

  it('a rule change lints the whole tree and a deletion runs every lint step', () => {
    assert.isUndefined(GateSteps.plan({ changed: ['.oxlintrc.json'], deleted: [] }).oxlintFiles)
    const removed = GateSteps.plan({ changed: ['plugins/x/src/a.ts', 'plugins/x/src/b.ts'], deleted: ['plugins/x/src/b.ts'] })
    assert.deepStrictEqual(removed.lintSteps, GateSteps.lintSteps)
    assert.deepStrictEqual(removed.oxlintFiles, ['plugins/x/src/a.ts'])
  })

  it.effect(
    'the CLI prints assignments bash evaluates and writes the oxlint files',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const dir = yield* fs.makeTempDirectoryScoped()
          yield* fs.writeFileString(`${dir}/changed`, 'plans/a.md\nplugins/x/test/a.test.ts\n')
          yield* fs.writeFileString(`${dir}/deleted`, '')
          const main = new URL('../gate-steps-main.ts', import.meta.url).pathname
          const script = `eval "$(node ${main} --changed ${dir}/changed --deleted ${dir}/deleted --oxlint-files ${dir}/ox)" && echo "$GATE_STEPS|$GATE_LINT_STEPS|$GATE_LINT_SCOPED|$GATE_SYSTEM_ALWAYS|$GATE_STEPS_NOTE"`
          const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
          const handle = yield* spawner.spawn(ChildProcess.make('bash', ['-c', script], { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', extendEnv: true }))
          const [code, stdout, stderr] = yield* Effect.all(
            [handle.exitCode, Stream.mkString(Stream.decodeText(handle.stdout)), Stream.mkString(Stream.decodeText(handle.stderr))],
            { concurrency: 'unbounded' },
          )
          assert.strictEqual(Number(code), 0, stderr)
          assert.strictEqual(
            stdout.trim(),
            'typecheck lint fmt features|oxlint,unused,boundaries,plans|1|0|skipped regen,map: no path they read changed; oxlint on 1 changed file(s); lint skipped cycles,toolchain-pin,dependency-pins,commands; system always files skipped: nothing the CLI bundle holds changed',
          )
          assert.strictEqual(yield* fs.readFileString(`${dir}/ox`), 'plugins/x/test/a.test.ts\n')
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
    30_000,
  )
})
