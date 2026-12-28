import { assert, describe, it } from '@effect/vitest'
import { Effect, Redacted, Stream } from 'effect'
import { ModelError, modelsInvoke, modelsList } from '../src/contracts.ts'
import { defineProvider } from '../src/provider.ts'
import { AiError, LanguageModel } from 'effect/ai'
import { modelsKernel, textOf } from './harness.ts'

/**
 * `ProviderSpec.credential` supplies the bearer for a turn or a list read in place of resolving the account's `apiKey`
 * reference. The account below points at a reference no secret store holds: with a `credential`, the list read still
 * lands, the credential is asked for the list read naming its account, and the bearer it gave is the one the list call
 * received.
 */
type Event =
  | { readonly kind: 'credential'; readonly purpose: 'turn' | 'list'; readonly account: string }
  | { readonly kind: 'list'; readonly bearer: string | undefined }

const events: Array<Event> = []

const credentialProvider = defineProvider({
  id: 'credseam',
  version: '1.0.0',
  catalog: [{ name: 'kept-model', description: 'kept by hand' }],
  needsAccount: true,
  languageModel: () => Effect.die('not called in this test'),
  listModels: call =>
    Effect.sync(() => {
      events.push({ kind: 'list', bearer: call.apiKey === undefined ? undefined : Redacted.value(call.apiKey) })
      return [{ name: 'listed-model', description: 'read from the provider' }]
    }),
  credential: call =>
    Effect.sync(() => {
      events.push({ kind: 'credential', purpose: call.purpose, account: call.account.id })
      return Redacted.make('renewed-bearer-7f3a')
    }),
})

describe('a provider with a credential', () => {
  it.live('lists with the bearer its credential gives and never resolves the account reference', () =>
    Effect.gen(function* () {
      events.length = 0
      const kernel = yield* modelsKernel([credentialProvider], {
        accounts: [{ id: 'plan', provider: 'credseam', apiKey: 'secret:CREDSEAM_REFERENCE_NOT_STORED' }],
      })
      const read = yield* kernel.invoke(modelsList, { provider: 'credseam', read: true })

      assert.isTrue(
        read.some(model => model.id === 'credseam/listed-model'),
        'the read list lands: nothing failed on the unstored reference before the list call',
      )
      assert.deepStrictEqual(events, [
        { kind: 'credential', purpose: 'list', account: 'plan' },
        { kind: 'list', bearer: 'renewed-bearer-7f3a' },
      ])
    }),
  )
})

/**
 * The same seam on a turn: `models.invoke` asks the credential for purpose `turn` before the provider builds its model,
 * and the bearer it gave is the one the provider's call receives. A credential that refuses sends nothing: the model is
 * never built and the caller gets the reason the credential gave.
 */
type TurnEvent = { readonly kind: 'credential'; readonly purpose: 'turn' | 'list' } | { readonly kind: 'model'; readonly bearer: string | undefined }

const turnEvents: Array<TurnEvent> = []
const turnText = (text: string) =>
  Stream.make(
    { type: 'text-start', id: 't' },
    { type: 'text-delta', id: 't', delta: text },
    { type: 'text-end', id: 't' },
    { type: 'finish', reason: 'stop', usage: { inputTokens: {}, outputTokens: {} } },
  ) as never

const turnProvider = (refuse: boolean) =>
  defineProvider({
    id: refuse ? 'credrefused' : 'credturn',
    version: '1.0.0',
    catalog: [{ name: 'turn-model' }],
    needsAccount: true,
    languageModel: call =>
      Effect.suspend(() => {
        turnEvents.push({ kind: 'model', bearer: call.apiKey === undefined ? undefined : Redacted.value(call.apiKey) })
        return LanguageModel.make({ generateText: () => Effect.die('streams only'), streamText: () => turnText('answered') })
      }),
    credential: call =>
      Effect.suspend(() => {
        turnEvents.push({ kind: 'credential', purpose: call.purpose })
        return refuse
          ? Effect.fail(
              new ModelError({
                model: call.model,
                provider: refuse ? 'credrefused' : 'credturn',
                reason: 'auth',
                message: 'the plan sign-in is not valid',
                hint: 'Sign in again.',
              }),
            )
          : Effect.succeed(Redacted.make('turn-bearer-91c2'))
      }),
  })

describe('a turn through a credential', () => {
  it.live('the bearer comes from the credential for purpose turn, and the provider receives it', () =>
    Effect.gen(function* () {
      turnEvents.length = 0
      const kernel = yield* modelsKernel([turnProvider(false)], {
        accounts: [{ id: 'turn-account', provider: 'credturn', apiKey: 'secret:CREDTURN_REFERENCE_NOT_STORED' }],
      })
      const parts = yield* Stream.runCollect(kernel.stream(modelsInvoke, { model: 'credturn/turn-model', messages: [{ role: 'user', content: 'hi' }] }))
      assert.include(textOf(Array.from(parts)), 'answered')
      assert.deepStrictEqual(turnEvents, [
        { kind: 'credential', purpose: 'turn' },
        { kind: 'model', bearer: 'turn-bearer-91c2' },
      ])
    }),
  )

  it.live('a credential that refuses sends nothing: the model is never built and the refusal is the reason', () =>
    Effect.gen(function* () {
      turnEvents.length = 0
      const kernel = yield* modelsKernel([turnProvider(true)], {
        accounts: [{ id: 'turn-account', provider: 'credrefused', apiKey: 'secret:CREDREFUSED_REFERENCE_NOT_STORED' }],
      })
      const error = yield* Effect.flip(
        Stream.runCollect(kernel.stream(modelsInvoke, { model: 'credrefused/turn-model', messages: [{ role: 'user', content: 'hi' }] })),
      )
      assert.propertyVal(error, 'reason', 'auth')
      assert.deepStrictEqual(turnEvents, [{ kind: 'credential', purpose: 'turn' }])
    }),
  )
})

/**
 * `ProviderSpec.failure` words a stream failure before the shared mapping. Its message and hint reach the caller, with the
 * credential the call used scrubbed out of both; a `undefined` answer keeps the shared mapping for that failure.
 */
const hookedBearer = 'hooked-bearer-3c9a'
const hookedProvider = (id: string, reason: AiError.AiErrorReason) =>
  defineProvider({
    id,
    version: '1.0.0',
    catalog: [{ name: 'hooked-model' }],
    needsAccount: true,
    languageModel: () =>
      LanguageModel.make({
        generateText: () => Effect.die('streams only'),
        streamText: () => Stream.fail(AiError.make({ module: 'hooked', method: 'stream', reason })),
      }),
    credential: () => Effect.succeed(Redacted.make(hookedBearer)),
    failure: (error, call) =>
      error.reason._tag === 'InvalidRequestError'
        ? new ModelError({
            model: call.model,
            provider: id,
            reason: 'invalid-request',
            message: `The plan limit is reached; the session ${hookedBearer} is not shown`,
            hint: `Check usage; token ${hookedBearer} stays hidden.`,
          })
        : undefined,
  })

describe('a failure the provider words itself', () => {
  it.live('its message and hint reach the caller, with the credential scrubbed out', () =>
    Effect.gen(function* () {
      const kernel = yield* modelsKernel([hookedProvider('hookedown', new AiError.InvalidRequestError({ description: 'limit' }))], {
        accounts: [{ id: 'hooked-account', provider: 'hookedown', apiKey: 'secret:HOOKED_REFERENCE_NOT_STORED' }],
      })
      const error = yield* Effect.flip(
        Stream.runCollect(kernel.stream(modelsInvoke, { model: 'hookedown/hooked-model', messages: [{ role: 'user', content: 'hi' }] })),
      )
      assert.propertyVal(error, 'reason', 'invalid-request')
      assert.include(error.message, 'The plan limit is reached')
      assert.include(error.hint, 'Check usage')
      assert.notInclude(error.message, hookedBearer)
      assert.notInclude(error.hint, hookedBearer)
    }),
  )

  it.live('an undefined answer keeps the shared mapping for that failure', () =>
    Effect.gen(function* () {
      const kernel = yield* modelsKernel([hookedProvider('hookedkept', new AiError.AuthenticationError({ kind: 'InvalidKey' }))], {
        accounts: [{ id: 'hooked-account', provider: 'hookedkept', apiKey: 'secret:HOOKED_REFERENCE_NOT_STORED' }],
      })
      const error = yield* Effect.flip(
        Stream.runCollect(kernel.stream(modelsInvoke, { model: 'hookedkept/hooked-model', messages: [{ role: 'user', content: 'hi' }] })),
      )
      assert.propertyVal(error, 'reason', 'auth')
      assert.notInclude(error.message, 'plan limit')
    }),
  )
})
