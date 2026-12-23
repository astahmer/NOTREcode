import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Layer, type Scope } from 'effect'
import { bufferedOutput } from '../src/output.ts'
import { scratch } from '@notrecode/cli-testing/scratch'

/**
 * The thin TUI reads the shared-server mode from `Host.env` (a snapshot of the process's own environment), so the test
 * sets it there for one start, exactly as the harness pins it for an in-process `notre`.
 */
const withEnv = (values: Readonly<Record<string, string>>): Effect.Effect<void, never, Scope.Scope> =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const previous = new Map(Object.keys(values).map(key => [key, globalThis.process.env[key]]))
      for (const [key, value] of Object.entries(values)) globalThis.process.env[key] = value
      return previous
    }),
    previous =>
      Effect.sync(() => {
        for (const [key, value] of previous) {
          if (value === undefined) delete globalThis.process.env[key]
          else globalThis.process.env[key] = value
        }
      }),
  )

/**
 * A process's name belongs to its entry point (`packages/host/src/process-name.ts`, `claimProcessName`). A module
 * imported into somebody else's process — a vitest worker that starts `notre tui` in-process — must leave it alone: it
 * used to rename the worker, which then showed as `notre tui` in `ps` at whatever memory it had reached. The spawned
 * cases, where the entry point really is `notre`, are `process-titles.system.test.ts`.
 */
describe('a process that is not an entry point keeps its own name', () => {
  it.live(
    'importing and starting the TUI in-process leaves process.title alone',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const before = globalThis.process.title
        const tui = yield* Effect.promise(() => import('@notrecode/tui/cli/thin-tui'))
        assert.strictEqual(globalThis.process.title, before, 'importing the module names nothing')
        // A depth the TUI does not draw: the start reaches the same first line every TUI start crosses, then answers false.
        yield* withEnv({ HOME: dirs.home, NOTRECODE_HOME: dirs.home, NOTRECODE_PROJECT: dirs.project, NOTRECODE_SHARED_SERVER: 'off' })
        const drawn = yield* tui.runLocalTui({ tokenEnv: undefined, color: 'not-a-depth', mouse: false, onLoop: Effect.void, inProcess: () => Effect.never })
        assert.isFalse(drawn, 'an invalid --color draws no TUI: the in-process command reports it')
        assert.strictEqual(globalThis.process.title, before, 'the TUI leaves a borrowed process named as it was')
      }).pipe(
        Effect.scoped,
        Effect.provide(Effect.map(bufferedOutput, buffered => Layer.merge(buffered.layer, NodeServices.layer)).pipe(Layer.unwrap)),
        Effect.orDie,
      ),
    // One in-process TUI start: a temp home's settings, then flags that draw nothing.
    30_000,
  )
})
