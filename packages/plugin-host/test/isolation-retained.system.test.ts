import { assert, layer } from '@effect/vitest'
import { Host, layerNode } from '@notrecode/host'
import { contribute } from '@notrecode/kernel/contribution'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { Deferred, Effect, Fiber, Latch, Layer, Ref, Schedule, type Schema } from 'effect'
import { basePlugin, greet } from './fixtures.ts'
import { emptyGrant, isolatedWorkspace } from './isolation.ts'
import { expectTag, platform } from './workspace.ts'

const unenforced = { network: { allowUnenforced: true } } as const

const unrelated = (id: string, setup: Effect.Effect<[], string> = Effect.succeed([])) => definePlugin({ id, version: '1.0.0', setup })

const pidOf = (kernel: KernelShape, id: string) => Effect.map(kernel.invokeEncoded(`${id}.pid`, {}), Number)

/** The old child is stopped in the background once its last generation drained. */
const exits = (pid: number) =>
  Effect.gen(function* () {
    const host = yield* Host
    yield* host.isAlive(pid).pipe(Effect.repeat({ until: alive => !alive, schedule: Schedule.spaced('20 millis') }), Effect.timeout('5 seconds'))
  })

/** A plugin whose setup reads what `ask` names, and answers its own pid. */
const asking = (ask: string) => (options: { readonly id: string }) =>
  `
import { contribute } from '@notrecode/kernel/contribution'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { Context, Effect, Schema } from 'effect'

const Secrets = Context.Service('notrecode/runtime/Secrets')
const pid = defineOperation({ id: '${options.id}.pid', kind: 'query', input: Schema.Struct({}), output: Schema.Number })

export default definePlugin({
  id: '${options.id}',
  version: '1.0.0',
  operations: [pid],
  setup: Effect.gen(function* () {
    ${ask}
    return [contribute(pid).impl({ name: 'pid', run: () => Effect.sync(() => globalThis.process.pid) })]
  }),
})
`

// Each test boots its own child or two: one Node boot with the kernel and Effect each.
layer(Layer.mergeAll(platform, layerNode), { excludeTestServices: true, timeout: '20 seconds' })('an unchanged isolated plugin', it => {
  it.effect(
    'keeps its process when another plugin changes, through a call in flight and a rejected generation, until the last generation using it drains',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const started = yield* Deferred.make<void>()
          const open = yield* Latch.make(false)
          const gated = definePlugin({
            id: 'gated',
            version: '1.0.0',
            setup: Effect.succeed([
              contribute(greet).around({
                name: 'gate',
                wrap: next => input =>
                  input.name === 'slow' ? Effect.andThen(Effect.andThen(Deferred.succeed(started, undefined), open.await), next(input)) : next(input),
              }),
            ]),
          })
          const base = [basePlugin, gated]
          const { kernel, host } = yield* isolatedWorkspace({ id: 'kept', grant: emptyGrant, isolation: unenforced, base })
          yield* expectTag(yield* host.reload, 'Reloaded')
          const pid = yield* pidOf(kernel, 'kept')
          const slow = yield* Effect.forkScoped(kernel.invoke(greet, { name: 'slow' }))
          yield* Deferred.await(started)

          yield* expectTag(yield* host.reconfigure({ base: [...base, unrelated('first')] }), 'Reloaded')
          assert.strictEqual(yield* pidOf(kernel, 'kept'), pid)
          assert.strictEqual(yield* kernel.invoke(greet, { name: 'bob' }), 'isolated(hello bob)', 'the new generation reaches it')

          yield* expectTag(yield* host.reconfigure({ base: [...base, unrelated('broken', Effect.fail('exploded'))] }), 'Kept')
          assert.strictEqual(yield* pidOf(kernel, 'kept'), pid, 'a generation that never served did not take it down')

          yield* open.open
          assert.strictEqual(yield* Fiber.join(slow), 'isolated(hello slow)', 'the call pinned to the retired generation finished in it')
          yield* expectTag(yield* host.reconfigure({ base }), 'Reloaded')
          assert.strictEqual(yield* pidOf(kernel, 'kept'), pid)

          yield* expectTag(yield* host.reconfigure({ sources: [] }), 'Reloaded')
          yield* exits(pid)
        }),
      ),
    20_000,
  )

  it.effect(
    'starts again when its own settings changed, and the process with the old ones stops',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const settings = yield* Ref.make<Schema.Json>({ level: 1 })
          const { kernel, host } = yield* isolatedWorkspace({
            id: 'tuned',
            grant: emptyGrant,
            isolation: { ...unenforced, settingsOf: () => Ref.get(settings) },
          })
          yield* expectTag(yield* host.reload, 'Reloaded')
          const before = yield* pidOf(kernel, 'tuned')
          yield* Ref.set(settings, { level: 2 })
          yield* expectTag(yield* host.reconfigure({}), 'Reloaded')
          assert.notStrictEqual(yield* pidOf(kernel, 'tuned'), before)
          yield* exits(before)
        }),
      ),
    20_000,
  )

  it.effect(
    'starts again after a crash, on the next generation',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { kernel, host } = yield* isolatedWorkspace({ id: 'fallen', grant: emptyGrant, isolation: unenforced })
          yield* expectTag(yield* host.reload, 'Reloaded')
          const before = yield* pidOf(kernel, 'fallen')
          yield* Effect.exit(kernel.invokeEncoded('fallen.crash', {}))
          yield* expectTag(yield* host.reconfigure({ base: [basePlugin, unrelated('other')] }), 'Reloaded')
          assert.notStrictEqual(yield* pidOf(kernel, 'fallen'), before)
          assert.strictEqual(yield* kernel.invokeEncoded('fallen.ping', {}), 'pong')
        }),
      ),
    20_000,
  )

  it.effect(
    'starts again when its setup resolved a secret, whose value may have rotated',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { kernel, host } = yield* isolatedWorkspace({
            id: 'keyed',
            grant: { ...emptyGrant, secrets: ['key'] },
            isolation: { ...unenforced, resolveSecret: () => Effect.succeed('value') },
            source: asking(`yield* (yield* Secrets).resolve('secret:key')`),
          })
          yield* expectTag(yield* host.reload, 'Reloaded')
          const before = yield* pidOf(kernel, 'keyed')
          yield* expectTag(yield* host.reconfigure({ base: [basePlugin, unrelated('other')] }), 'Reloaded')
          assert.notStrictEqual(yield* pidOf(kernel, 'keyed'), before)
          yield* exits(before)
        }),
      ),
    20_000,
  )
})
