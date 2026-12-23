import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, type Scope } from 'effect'
import { runMainIn } from '@notrecode/cli-testing'
import { scratch } from '@notrecode/cli-testing/scratch'

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout?: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), timeout)

/** An unknown id is a typo until proven otherwise: the command names the ids it probably meant. */
describe('unknown operation ids guide the caller', () => {
  live(
    '`notre ops run` suggests the closest operation ids',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const result = yield* runMainIn({ home: dirs.home, project: dirs.project, args: ['ops', 'run', 'threads.lst'] })
        assert.strictEqual(result.exitCode, 4)
        assert.strictEqual(result.stdout, '')
        assert.include(result.stderr, 'error: threads.lst: UnknownOperation')
        assert.match(result.stderr, /^hint: Did you mean threads\.list,/mu)
      }),
    // One in-process CLI boot (~0.7 s idle, up to 20 s when the machine is loaded).
    30_000,
  )

  live(
    '`notre tool` suggests the closest exposed tool ids',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const result = yield* runMainIn({ home: dirs.home, project: dirs.project, args: ['tool', 'threads.lst'] })
        assert.strictEqual(result.exitCode, 4)
        assert.strictEqual(result.stdout, '')
        assert.include(result.stderr, 'error: threads.lst is not an exposed tool')
        assert.match(result.stderr, /^hint: Did you mean threads\.list,/mu)
      }),
    // One in-process CLI boot (~0.7 s idle, up to 20 s when the machine is loaded).
    30_000,
  )
})
