import { assert, describe, it } from '@effect/vitest'
import { localParticipant } from '@notrecode/kernel/invocation'
import { defineOperation } from '@notrecode/kernel/operation'
import { Effect, Exit, Fiber, Option, Schema, Stream } from 'effect'
import type { SceneFixtureEntry } from '../src/contracts.ts'
import { SceneKernel, type SceneKernelInput } from '../src/kernel.ts'

/**
 * The fake kernel answers every call a scene declares, decodes each answer through the operation's real output Schema,
 * and refuses anything else — loudly, with the call in its log. A scene therefore proves the same values in a test and in
 * a browser, and a fixture that drifted from its contract fails instead of rendering a shape the real one never sends.
 */

const list = defineOperation({
  id: 'health.list',
  kind: 'query',
  description: 'the background failures',
  input: Schema.Struct({ includeRecovered: Schema.optionalKey(Schema.Boolean) }),
  output: Schema.Struct({ entries: Schema.Array(Schema.Struct({ key: Schema.String })) }),
})

const dismiss = defineOperation({
  id: 'health.dismiss',
  kind: 'mutation',
  description: 'remove one background failure once its cause is fixed',
  input: Schema.Struct({ key: Schema.NonEmptyString }),
  output: Schema.Struct({ removed: Schema.Boolean }),
})

const watch = defineOperation({
  id: 'health.watch',
  kind: 'stream',
  description: 'the background failures as they change',
  input: Schema.Struct({}),
  output: Schema.Struct({ entries: Schema.Array(Schema.Struct({ key: Schema.String })) }),
})

const listInput: typeof list.input.Type = { includeRecovered: true }

const dismissInput: typeof dismiss.input.Type = { key: 'a|b' }

const fixture = (operation: string, output: Schema.Json): SceneFixtureEntry => ({ operation, reply: { ok: true, output } })

const kernelOf = (fixtures: ReadonlyArray<SceneFixtureEntry>, call?: SceneKernelInput['call']) =>
  Effect.runSync(SceneKernel.make(call === undefined ? { scene: 'health-populated', fixtures } : { scene: 'health-populated', fixtures, call }))

/** The success a faked call returned: the operation's own decoded value. */
const answerOf = <A, E extends { readonly message: string }>(effect: Effect.Effect<A, E>): A => {
  const exit = Effect.runSync(Effect.exit(effect))
  if (Exit.isFailure(exit)) throw new Error(`the fake kernel refused a call this scene declares: ${failureOf(effect).message}`)
  return exit.value
}

/** The failure a faked call ended with, which is always one the client can see (never the plugin's own error). */
const failureOf = <A, E>(effect: Effect.Effect<A, E>): E => Option.getOrThrow(Exit.findErrorOption(Effect.runSync(Effect.exit(effect))))

describe('scene fake kernel', () => {
  it('answers each input its own fixture when one names an input, and the rest with the one that names none', () => {
    const kernel = kernelOf([
      { operation: 'health.list', input: { includeRecovered: true }, reply: { ok: true, output: { entries: [{ key: 'recovered' }] } } },
      fixture('health.list', { entries: [{ key: 'current' }] }),
    ])
    assert.deepStrictEqual(answerOf(kernel.client.invoke(list, listInput)), { entries: [{ key: 'recovered' }] })
    assert.deepStrictEqual(answerOf(kernel.client.invoke(list, {})), { entries: [{ key: 'current' }] })
    assert.deepStrictEqual(answerOf(kernel.client.invokeById('health.list', { includeRecovered: true })), { entries: [{ key: 'recovered' }] })
  })

  it('answers a declared operation with its fixture, decoded through the operation’s own output Schema:', () => {
    const kernel = kernelOf([fixture('health.list', { entries: [{ key: 'usage.record|the usage write failed' }] })])
    assert.deepStrictEqual(answerOf(kernel.client.invoke(list, listInput)), { entries: [{ key: 'usage.record|the usage write failed' }] })
    assert.deepStrictEqual(kernel.refusedCalls(), [])
    assert.deepStrictEqual(kernel.client.participant, localParticipant)
  })

  it('refuses an operation the scene does not answer, with the kernel’s own failure and the call in its log:', () => {
    const kernel = kernelOf([fixture('health.list', { entries: [] })])
    const failure = failureOf(kernel.client.invoke(dismiss, dismissInput))
    assert.strictEqual(failure._tag, 'ResolutionError')
    assert.include(failure.message, 'health.dismiss has no answer in scene health-populated')
    assert.deepStrictEqual(
      failure.hint,
      "Fix scene health-populated in its plugin's ui/scenes.ts: a scene answers every operation its UI calls, and a scene never falls through to a live kernel.",
    )
    const [refusal, ...rest] = kernel.refusedCalls()
    assert.strictEqual(rest.length, 0)
    assert.strictEqual(refusal?.operation, 'health.dismiss')
    assert.deepStrictEqual(refusal?.input, { key: 'a|b' })
    assert.include(refusal?.hint ?? '', "Add { operation: 'health.dismiss' } to the fixtures of scene health-populated")
  })

  it('fails a fixture that drifted from its contract, naming the operation and the field that does not decode:', () => {
    const kernel = kernelOf([fixture('health.list', { entries: [{ key: 7 }] })])
    const failure = failureOf(kernel.client.invoke(list, listInput))
    assert.include(failure.message, 'has no answer in scene health-populated')
    assert.include(failure.message, 'the fixture does not match its output')
    assert.include(failure.message, 'Expected string')
    assert.include(failure.message, '["entries"][0]["key"]')
  })

  it('answers an error fixture with that failure, and an expected error is an answer, not a refusal:', () => {
    const kernel = kernelOf([{ operation: 'health.list', reply: { ok: false, error: 'HealthStoreError: database is locked' } }])
    assert.include(failureOf(kernel.client.invoke(list, listInput)).message, 'database is locked')
    assert.deepStrictEqual(kernel.refusedCalls(), [])
  })

  it('two scenes cannot see each other’s fixtures: one mutation answer never leaks into another scene', () => {
    const first = kernelOf([fixture('health.dismiss', { removed: true })])
    const second = kernelOf([fixture('health.dismiss', { removed: false })])
    assert.deepStrictEqual(answerOf(first.client.invoke(dismiss, dismissInput)), { removed: true })
    assert.deepStrictEqual(answerOf(second.client.invoke(dismiss, dismissInput)), { removed: false })
    assert.deepStrictEqual(first.refusedCalls(), [])
  })

  it('a script answers a call the fixtures leave open, so one scene varies a state per test:', () => {
    const kernel = kernelOf([], operation => (operation === 'health.list' ? { ok: true, output: { entries: [] } } : undefined))
    assert.deepStrictEqual(answerOf(kernel.client.invoke(list, listInput)), { entries: [] })
    assert.deepStrictEqual(kernel.refusedCalls(), [])
  })

  it.effect('a parked call waits on the test: the loading state is a real read still in flight, not a failure', () =>
    Effect.gen(function* () {
      const kernel = yield* SceneKernel.make({ scene: 'health-loading', fixtures: [], park: operation => operation === 'health.list' })
      const pending = yield* Effect.forkChild(kernel.client.invoke(list, listInput))
      // The read never settles on its own: a scene that answered or refused it would have left a refusal behind or
      // returned a value, and interrupting it is the UI closing the section mid-read.
      yield* Fiber.interrupt(pending)
      assert.deepStrictEqual(kernel.refusedCalls(), [])
    }),
  )

  it.effect('a scene has no live connection: reading its status or generations ends empty instead of inventing an event', () =>
    Effect.gen(function* () {
      const kernel = yield* SceneKernel.make({ scene: 'health-empty', fixtures: [fixture('health.list', { entries: [] })] })
      assert.deepStrictEqual(yield* Stream.runCollect(kernel.client.status), [])
      assert.deepStrictEqual(yield* Stream.runCollect(kernel.client.generations), [])
      assert.deepStrictEqual(kernel.refusedCalls(), [])
    }),
  )

  it.effect('sends what a stream fixture lists after its first answer, in order, each decoded like the first', () =>
    Effect.gen(function* () {
      const answer = (followedBy: ReadonlyArray<Schema.Json>) =>
        SceneKernel.make({ scene: 'health-populated', fixtures: [{ operation: 'health.watch', reply: { ok: true, output: { entries: [] }, followedBy } }] })
      const kernel = yield* answer([{ entries: [{ key: 'a' }] }])
      assert.deepStrictEqual(yield* Stream.runCollect(Stream.take(kernel.client.stream(watch, {}), 2)), [{ entries: [] }, { entries: [{ key: 'a' }] }])
      const drifted = yield* answer([{ entries: 7 }])
      assert.include((yield* Effect.flip(Stream.runCollect(drifted.client.stream(watch, {})))).message, 'the fixture does not match its output')
    }),
  )

  it.effect('answers a stream the scene declares with its fixture once, and leaves it open as a live watch stays', () =>
    Effect.gen(function* () {
      const kernel = yield* SceneKernel.make({ scene: 'health-populated', fixtures: [fixture('health.watch', { entries: [{ key: 'a' }] })] })
      assert.deepStrictEqual(yield* Stream.runCollect(Stream.take(kernel.client.stream(watch, {}), 1)), [{ entries: [{ key: 'a' }] }])
      const unanswered = yield* SceneKernel.make({ scene: 'health-empty', fixtures: [] })
      assert.deepStrictEqual(yield* Stream.runCollect(unanswered.client.stream(watch, {})), [])
      const refused = yield* SceneKernel.make({
        scene: 'health-error',
        fixtures: [{ operation: 'health.watch', reply: { ok: false, error: 'database is locked' } }],
      })
      const failure = yield* Effect.flip(Stream.runCollect(refused.client.stream(watch, {})))
      assert.include(failure.message, 'database is locked')
    }),
  )

  it('names the operation a caller cannot answer by contract too, through invokeById', () => {
    const kernel = kernelOf([])
    const failure = failureOf(kernel.client.invokeById('health.list', { includeRecovered: true }))
    assert.isTrue('message' in failure)
    assert.include(failure.message, 'health.list has no answer in scene health-populated')
  })
})
