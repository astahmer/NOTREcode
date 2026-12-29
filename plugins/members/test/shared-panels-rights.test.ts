import { assert, describe, it } from '@effect/vitest'
import { type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { threadsShare, threadsUnshare } from '@notrecode/members/contracts'
import { builtin } from '@notrecode/runtime'
import { sharePanel } from '@notrecode/runtime-contracts/shared-panels'
import { Deferred, Effect, Fiber, Schema, Stream } from 'effect'
import { agentOf, alice, bob, boot, type Calls, carol, dave, guest, root, scene } from './thread-scene.ts'

/** The values of a shared panel follow the thread they are set in: who reads it reads them, who may post in it sets them. */
const counter = builtin({
  id: 'counter',
  description: 'Shares a counter.',
  enabledByDefault: true,
  config: Schema.Struct({}),
  plugins: () => [
    definePlugin({
      id: 'counter',
      version: '1.0.0',
      operations: [],
      setup: Effect.succeed(sharePanel({ kind: 'counter', plugin: 'counter', value: Schema.Int })),
    }),
  ],
})
const withCounter = { also: ['shared-panels'], own: [counter] }

const at = (thread: string) => ({ thread, kind: 'counter', id: 'votes' })
const decodePanels = Schema.decodeUnknownEffect(Schema.Struct({ panels: Schema.Array(Schema.Struct({ values: Schema.Record(Schema.String, Schema.Json) })) }))
const setTo = (made: Calls, who: Invocation, thread: string, count: number) =>
  made.said(who, 'sharedPanels.set', { ...at(thread), changes: [{ key: 'count', value: count }], write: { client: who.participant.id, count } })
const valuesFor = (made: Calls, who: Invocation, thread: string) =>
  made.read(who, 'sharedPanels.get', { thread }).pipe(
    Effect.flatMap(decodePanels),
    Effect.map(({ panels }) => panels.map(({ values }) => values)),
  )
/** What a view hears until `count` elements came, or how it was refused. */
const heard = (made: Calls, who: Invocation, thread: string, count: number, started?: Deferred.Deferred<void>) =>
  made.kernel.streamEncoded('sharedPanels.watch', at(thread)).pipe(
    Stream.tap(() => (started === undefined ? Effect.void : Deferred.succeed(started, undefined))),
    Stream.take(count),
    Stream.runCollect,
    Effect.match({ onSuccess: all => JSON.stringify(all), onFailure: ({ _tag }) => _tag }),
    withInvocation(who),
  )

// The first case pays the cold start of the runtime, as in thread-content.test.ts.
describe('the values of a shared panel follow the rights on their thread', { timeout: 30_000 }, () => {
  it.live('whoever may only read the thread gets the values and sets none', () =>
    boot(
      Effect.gen(function* () {
        const made = yield* scene
        const thread = made.shared.id
        assert.include(yield* setTo(made, alice, thread, 1), '"saved":true')
        for (const [name, who] of [
          ['viewer', bob],
          ['guest of this thread', guest],
        ] as const) {
          assert.deepStrictEqual(yield* valuesFor(made, who, thread), [{ count: 1 }], name)
          assert.include(yield* heard(made, who, thread, 1), '"count"', name)
          assert.strictEqual(yield* setTo(made, who, thread, 9), 'OperationDenied', name)
        }
        assert.deepStrictEqual(yield* valuesFor(made, alice, thread), [{ count: 1 }], 'nothing was set')
      }),
      withCounter,
    ),
  )

  it.live('whoever cannot read the thread gets no value and sets none', () =>
    boot(
      Effect.gen(function* () {
        const made = yield* scene
        const thread = made.secret.id
        assert.include(yield* setTo(made, alice, thread, 1), '"saved":true')
        for (const [name, who] of [
          ['member', dave],
          ['agent of a member', agentOf(dave)],
          ['viewer', bob],
          ['no organization', carol],
          ['guest of another thread', guest],
        ] as const) {
          assert.strictEqual(yield* made.said(who, 'sharedPanels.get', { thread }), 'OperationDenied', name)
          assert.strictEqual(yield* heard(made, who, thread, 1), 'OperationDenied', name)
          assert.strictEqual(yield* setTo(made, who, thread, 9), 'OperationDenied', name)
        }
      }),
      withCounter,
    ),
  )

  it.live('whoever may post in the thread reads and sets, also with a right on this one thread and no organization', () =>
    boot(
      Effect.gen(function* () {
        const made = yield* scene
        const thread = made.shared.id
        yield* made.kernel.invoke(threadsShare, { thread, with: 'carol', rights: ['read', 'queue'] }).pipe(withInvocation(root))
        let count = 0
        for (const [name, who] of [
          ['creator', alice],
          ['member', dave],
          ['no organization', carol],
        ] as const) {
          const started = yield* Deferred.make<void>()
          const view = yield* Effect.forkScoped(heard(made, who, thread, 2, started))
          yield* Deferred.await(started)
          count += 1
          assert.include(yield* setTo(made, who, thread, count), '"saved":true', name)
          assert.include(yield* Fiber.join(view), `"value":${count}`, `${name} hears the change`)
          assert.deepStrictEqual(yield* valuesFor(made, who, thread), [{ count }], name)
        }
      }),
      withCounter,
    ),
  )

  it.live('an open panel ends when the right to read its thread is taken', () =>
    boot(
      Effect.gen(function* () {
        const made = yield* scene
        const thread = made.secret.id
        yield* made.kernel.invoke(threadsShare, { thread, with: 'dave', rights: ['read'] }).pipe(withInvocation(alice))
        const started = yield* Deferred.make<void>()
        const view = yield* Effect.forkScoped(heard(made, dave, thread, 2, started))
        yield* Deferred.await(started)
        yield* made.kernel.invoke(threadsUnshare, { thread, with: 'dave' }).pipe(withInvocation(alice))
        assert.strictEqual(yield* Fiber.join(view), 'OperationDenied')
      }),
      withCounter,
    ),
  )
})
