import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { CurrentInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin, type Plugin } from '@notrecode/kernel/plugin'
import { local } from '@notrecode/runtime'
import { ConfigProvider, Effect, FileSystem, Layer, Queue, type Scope } from 'effect'
import { TestClock } from 'effect/testing'
import { backlogReconcile } from '../src/contracts.ts'
import { backlogPlugin } from '../src/plugin.ts'

/** Handed to the runtime below with settings of its own. */
const ownPlugins = new Set(['backlog'])

/** Who called `backlog.reconcile`, as the observer saw it. */
interface Poll {
  readonly participant: string
  readonly correlationId: string
}

/**
 * Records every `backlog.reconcile` start with its caller. The scheduled poll goes through the kernel like any other
 * call, so this sees it only if the plugin really invokes the operation instead of reconciling in its own fiber.
 */
const pollObserver = (seen: Queue.Queue<Poll>): Plugin =>
  definePlugin({
    id: 'backlog-test-poll-observer',
    version: '0.0.0',
    setup: Effect.sync(() => [
      contribute(backlogReconcile).observe({
        name: 'count-polls',
        tap: event =>
          event._tag !== 'Started'
            ? Effect.void
            : Effect.flatMap(Effect.service(CurrentInvocation), invocation =>
                Queue.offer(seen, { participant: invocation.participant.id, correlationId: invocation.correlationId }),
              ),
      }),
    ]),
  })

/** One local runtime on a scratch home, with the backlog plugin's poll on and the observer loaded beside it. */
const session = (home: string, seen: Queue.Queue<Poll>, use: Effect.Effect<void, never, Kernel | Scope.Scope>) => {
  const runtime = local({
    project: null,
    pluginLoad: 'off',
    builtins: distribution => distribution.filter(entry => !ownPlugins.has(entry.id)),
    plugins: [backlogPlugin({ pollMinutes: 5 }), pollObserver(seen)],
  })
  const environment = Layer.mergeAll(NodeServices.layer, ConfigProvider.layer(ConfigProvider.fromEnv({ env: { NOTRECODE_HOME: home } })))
  return use.pipe(Effect.scoped, Effect.provide(runtime.pipe(Layer.provide(environment))))
}

describe('the scheduled reconcile', () => {
  it.effect(
    'reconciles again five minutes later, through the kernel, as the backlog-poll automation',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-backlog-poll-' })
        const seen = yield* Queue.unbounded<Poll>()
        yield* session(
          home,
          seen,
          Effect.gen(function* () {
            // The fork's first run happens as soon as the kernel is ready.
            const first = yield* Queue.take(seen)
            assert.deepStrictEqual(first, { participant: 'automation:backlog-poll', correlationId: 'backlog-poll' })

            yield* TestClock.adjust('4 minutes')
            yield* Effect.yieldNow
            assert.strictEqual(yield* Queue.size(seen), 0, 'nothing reconciles before the interval elapses')

            yield* TestClock.adjust('1 minute')
            yield* Effect.yieldNow
            assert.strictEqual(yield* Queue.size(seen), 1, 'five minutes on, the interval reconciles once more')
            assert.deepStrictEqual(yield* Queue.take(seen), { participant: 'automation:backlog-poll', correlationId: 'backlog-poll' })
            assert.strictEqual(yield* Queue.size(seen), 0, 'one reconcile per interval, not a burst')
          }),
        )
      }).pipe(Effect.provide(NodeServices.layer)),
    // Boots the local runtime once on a scratch SQLite home.
    10_000,
  )
})
