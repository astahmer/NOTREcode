import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, type Scope } from 'effect'
import { runCliIn } from '@notrecode/cli-testing'
import { scratch, type Scratch } from '@notrecode/cli-testing/scratch'

/**
 * `notre help runs` promises what a fresh installation can run. `runs.inspect` is not one of them: the inspector lives in
 * the `tracing` plugin (`packages/runtime/src/observability-builtin.ts`), which is off by default, so the group's own
 * description names the verbs that always exist (`show`, `timeline`) and says what turns `inspect` on. The listing is
 * prose, so only a real help run proves it.
 */

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout?: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), timeout)

// A first call in a fresh home boots the runtime to build the exposed manifest: 5-6 s on an idle M4, more under load.
const bootsRuntime = 60_000

const notre = (dirs: Scratch, args: ReadonlyArray<string>) => runCliIn({ home: dirs.home, project: dirs.project, args })

describe('notre help runs: the verbs a fresh installation can actually run', () => {
  live(
    'the group description lists show and timeline, and says inspect needs tracing',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const result = yield* notre(dirs, ['help', 'runs'])
        assert.equal(result.exitCode, 0)
        assert.include(result.stdout, 'list, show, timeline, watch')
        assert.include(result.stdout, 'notre plugins enable tracing')
        assert.notInclude(result.stdout, 'list, inspect, watch')
      }),
    bootsRuntime,
  )

  live(
    'show and timeline answer --help on their own',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const show = yield* notre(dirs, ['runs', 'show', '--help'])
        assert.equal(show.exitCode, 0)
        assert.include(show.stdout, 'run')
        const timeline = yield* notre(dirs, ['runs', 'timeline', '--help'])
        assert.equal(timeline.exitCode, 0)
        assert.include(timeline.stdout, 'run')
      }),
    bootsRuntime,
  )
})
