import { assert, describe, it } from '@effect/vitest'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { definePlugin, type Plugin } from '@notrecode/kernel/plugin'
import {
  defineProvider,
  ModelsConfig,
  type ModelsSettings,
  type ModelRequest,
  modelsAccount,
  modelsInvoke,
  modelsList,
  modelsPayers,
  modelsPlugin,
  modelsRoutes,
} from '@notrecode/models'
import { modelsUnserved } from '@notrecode/models/contracts/serving'
import { Effect, Redacted, Stream, Tracer } from 'effect'
import { AiError, LanguageModel, type Response } from 'effect/ai'
import { HttpClient, HttpClientResponse } from 'effect/http'
import { accountsAdd, accountsDisable, accountsList, accountsMarkRefused, accountsObserveRateLimits, accountsQuota } from '../src/contracts.ts'
import { accountsUpdate } from '../src/panel-contracts.ts'
import { aiAccountsModelsPlugin } from '../src/models-routing.ts'
import { accountsKernel, recordingTracer, sentinel, withEnv } from './harness.ts'

const exhaustedKey = `${sentinel}-exhausted`

/**
 * A provider that refuses one key for quota and answers with the alias of every other one: who paid is visible. Every
 * call it starts is recorded in `hits`, so a test can prove a refused pin sends it nothing at all.
 */
const keyed = (hits: Array<string> = [], id = 'keyed') =>
  defineProvider({
    id,
    version: '1.0.0',
    needsAccount: true,
    catalog: [{ name: 'm' }],
    languageModel: call =>
      LanguageModel.make({
        generateText: () =>
          Effect.fail(AiError.make({ module: 'Keyed', method: 'generateText', reason: new AiError.InvalidUserInputError({ description: 'stream only' }) })),
        streamText: () => {
          hits.push(call.account?.id ?? 'nobody')
          const key = call.apiKey === undefined ? '' : Redacted.value(call.apiKey)
          if (key === exhaustedKey)
            return Stream.fail(AiError.make({ module: 'Keyed', method: 'streamText', reason: new AiError.QuotaExhaustedError({ metadata: { key } }) }))
          const parts: Array<Response.StreamPartEncoded> = [
            { type: 'text-start', id: 't' },
            { type: 'text-delta', id: 't', delta: `paid by ${call.account?.id ?? 'nobody'}` },
            { type: 'text-end', id: 't' },
            { type: 'finish', reason: 'stop', usage: { inputTokens: { total: 1 }, outputTokens: { total: 1 } } },
          ]
          return Stream.fromIterable(parts)
        },
      }),
  })

const keyedProvider = keyed()

const env = { KEY_A: exhaustedKey, KEY_B: `${sentinel}-ok` }

/** The models plugin reads `models.accounts` in its own setup, so a test that configures a local key provides the settings there. */
const withModelsSettings = <R>(settings: ModelsSettings, plugin: Plugin<R | ModelsConfig>): Plugin<R> =>
  definePlugin({
    id: plugin.id,
    version: plugin.version,
    operations: plugin.operations ?? [],
    setup: Effect.provideService(plugin.setup, ModelsConfig, settings),
  })

describe('models.invoke through API-key accounts', () => {
  it.effect('a quota refusal before any output falls back to the next account and records the exhaustion', () =>
    Effect.gen(function* () {
      const { spans, tracer } = recordingTracer()
      const { kernel } = yield* accountsKernel({ plugins: [modelsPlugin({ usage: false }), keyedProvider, aiAccountsModelsPlugin()] })
      yield* kernel.invoke(accountsAdd, { id: 'key-a', kind: 'api', provider: 'keyed', secret: 'secret:KEY_A', priority: 0 })
      yield* kernel.invoke(accountsAdd, { id: 'key-b', kind: 'api', provider: 'keyed', secret: 'secret:KEY_B', priority: 1 })
      const parts = Array.from(
        yield* Stream.runCollect(kernel.stream(modelsInvoke, { model: 'keyed/m', messages: [{ role: 'user', content: 'hi' }] })).pipe(
          withEnv(env),
          Effect.provideService(Tracer.Tracer, tracer),
        ),
      )
      const text = parts.flatMap(part => (part._tag === 'TextDelta' ? [part.delta] : [])).join('')
      assert.strictEqual(text, 'paid by key-b')
      const finish = parts.at(-1)
      assert(finish?._tag === 'Finish')
      assert.strictEqual(finish.account, 'key-b')
      const views = yield* kernel.invoke(accountsList, { kind: 'api' })
      assert.isTrue(views.find(view => view.account.id === 'key-a')?.quota?.exhausted)
      const route = spans.find(span => span.name === 'models account route')
      assert.strictEqual(route?.attributes.get('account.fallback.from'), 'key-a')
      // Neither the provider's message (which echoes the key) nor any span leaks a key.
      const everything = JSON.stringify([views, spans.map(span => ({ name: span.name, attributes: [...span.attributes.entries()], events: span.events }))])
      assert.notInclude(everything, sentinel)

      // The next call skips the exhausted key without trying it.
      const again = Array.from(
        yield* Stream.runCollect(kernel.stream(modelsInvoke, { model: 'keyed/m', messages: [{ role: 'user', content: 'again' }] })).pipe(withEnv(env)),
      )
      assert.strictEqual(again.flatMap(part => (part._tag === 'TextDelta' ? [part.delta] : [])).join(''), 'paid by key-b')
    }),
  )

  it.effect('every account refused: one models error naming each account and the way out, never a key', () =>
    Effect.gen(function* () {
      const { kernel } = yield* accountsKernel({ plugins: [modelsPlugin({ usage: false }), keyedProvider, aiAccountsModelsPlugin()] })
      yield* kernel.invoke(accountsAdd, { id: 'key-a', kind: 'api', provider: 'keyed', secret: 'secret:KEY_A' })
      const error = yield* Effect.flip(
        Stream.runCollect(kernel.stream(modelsInvoke, { model: 'keyed/m', messages: [{ role: 'user', content: 'hi' }] })).pipe(withEnv(env)),
      )
      assert(error._tag === 'ModelError')
      assert.strictEqual(error.reason, 'quota')
      assert.match(error.message, /key-a \(already tried for this request\)\. .*wait for a reset/)
      assert.notInclude(error.message, sentinel)
    }),
  )

  it.effect('routes plan from the accounts: usable best first, a spent one skipped with why, "first, then any" lands on the next', () =>
    Effect.gen(function* () {
      const { kernel } = yield* accountsKernel({ plugins: [modelsPlugin({ usage: false }), keyedProvider, aiAccountsModelsPlugin()] })
      yield* kernel.invoke(accountsAdd, { id: 'key-a', kind: 'api', provider: 'keyed', secret: 'secret:KEY_A', priority: 0 })
      yield* kernel.invoke(accountsAdd, { id: 'key-b', kind: 'api', provider: 'keyed', secret: 'secret:KEY_B', priority: 1 })
      yield* kernel.invoke(accountsMarkRefused, { account: 'key-a', refusal: 'quota', message: 'plan window spent' })
      const payers = yield* kernel.invoke(modelsPayers, { provider: 'keyed' }).pipe(withEnv(env))
      assert.deepStrictEqual(
        payers.map(payer => [payer.id, payer.usable]),
        [
          ['key-b', true],
          ['key-a', false],
        ],
      )
      assert.match(payers[1]?.reason ?? '', /spent/)
      const plan = yield* kernel.invoke(modelsRoutes, { routes: [{ model: 'keyed/m', account: { ids: ['key-a'], rest: 'any' } }] }).pipe(withEnv(env))
      assert.deepStrictEqual(
        plan.attempts.map(attempt => attempt.account),
        ['key-b'],
      )
      assert.deepStrictEqual(
        plan.skipped.map(skip => skip.account),
        ['key-a'],
      )
      const request: ModelRequest = {
        model: 'keyed/m',
        messages: [{ role: 'user', content: 'hi' }],
        routes: [{ model: 'keyed/m', account: { ids: ['key-a'], rest: 'any' } }],
      }
      const parts = Array.from(yield* Stream.runCollect(kernel.stream(modelsInvoke, request)).pipe(withEnv(env)))
      assert.strictEqual(parts.flatMap(part => (part._tag === 'TextDelta' ? [part.delta] : [])).join(''), 'paid by key-b')
      // Only the spent account: nothing to call, and the error names it and why.
      const only: ModelRequest = { ...request, routes: [{ model: 'keyed/m', account: 'key-a' }] }
      const error = yield* Effect.flip(Stream.runCollect(kernel.stream(modelsInvoke, only)).pipe(withEnv(env)))
      assert(error._tag === 'ModelError')
      assert.strictEqual(error.reason, 'missing-account')
      assert.match(error.message, /key-a \(.*spent/)
    }),
  )

  // `notre setup` boots ['sessions', 'ai-accounts'] with no models plugin: the routing contributions must skip, not fail the generation.
  it.effect('loads beside ai-accounts alone, contributing nothing when models is off', () =>
    Effect.gen(function* () {
      const { kernel } = yield* accountsKernel({ plugins: [aiAccountsModelsPlugin()] })
      assert.deepStrictEqual(yield* kernel.invoke(accountsList, {}), [])
    }),
  )

  it.effect('models.list marks a provider available once it has an enabled API-key account; a pinned account bypasses routing', () =>
    Effect.gen(function* () {
      const { kernel } = yield* accountsKernel({ plugins: [modelsPlugin({ usage: false }), keyedProvider, aiAccountsModelsPlugin()] })
      assert.isFalse((yield* kernel.invoke(modelsList, {}))[0]?.available)
      yield* kernel.invoke(accountsAdd, { id: 'key-a', kind: 'api', provider: 'keyed', secret: 'secret:KEY_A' })
      yield* kernel.invoke(accountsAdd, { id: 'key-b', kind: 'api', provider: 'keyed', secret: 'secret:KEY_B', priority: 5 })
      assert.isTrue((yield* kernel.invoke(modelsList, {}))[0]?.available)
      const pinned = Array.from(
        yield* Stream.runCollect(kernel.stream(modelsInvoke, { model: 'keyed/m', account: 'key-b', messages: [{ role: 'user', content: 'hi' }] })).pipe(
          withEnv(env),
        ),
      )
      assert.strictEqual(pinned.flatMap(part => (part._tag === 'TextDelta' ? [part.delta] : [])).join(''), 'paid by key-b')
    }),
  )

  it.effect('a pinned exhausted account sends zero provider requests and names the quota, never a sibling', () =>
    Effect.gen(function* () {
      const hits: Array<string> = []
      const { kernel } = yield* accountsKernel({ plugins: [modelsPlugin({ usage: false }), keyed(hits), aiAccountsModelsPlugin()] })
      yield* kernel.invoke(accountsAdd, { id: 'key-a', kind: 'api', provider: 'keyed', secret: 'secret:KEY_A', priority: 0 })
      yield* kernel.invoke(accountsAdd, { id: 'key-b', kind: 'api', provider: 'keyed', secret: 'secret:KEY_B', priority: 1 })
      yield* kernel.invoke(accountsMarkRefused, { account: 'key-b', refusal: 'quota', message: 'spent for this request' })
      const error = yield* Effect.flip(
        Stream.runCollect(kernel.stream(modelsInvoke, { model: 'keyed/m', account: 'key-b', messages: [{ role: 'user', content: 'hi' }] })).pipe(withEnv(env)),
      )
      assert(error._tag === 'ModelError')
      assert.strictEqual(error.reason, 'quota')
      // The pin is a pin: not one provider request, and the healthy sibling was not contacted either.
      assert.deepStrictEqual(hits, [])
      assert.notInclude(error.message, 'key-a')
      assert.notInclude(`${error.message} ${error.hint}`, sentinel)
      assert.notInclude(`${error.message} ${error.hint}`, 'secret:KEY_B')
      assert.match(error.hint, /pin another account/)
    }),
  )

  it.effect('models.account names a spent account and its reset, pinned or not, never "no account is configured"', () =>
    Effect.gen(function* () {
      const { kernel } = yield* accountsKernel({ plugins: [modelsPlugin({ usage: false }), keyed(), aiAccountsModelsPlugin()] })
      yield* kernel.invoke(accountsAdd, { id: 'key-a', kind: 'api', provider: 'keyed', secret: 'secret:KEY_A', priority: 0 })
      const until = Date.UTC(2026, 11, 21)
      yield* kernel.invoke(accountsMarkRefused, { account: 'key-a', refusal: 'quota', message: 'Weekly limit', until })
      const pinned = yield* Effect.flip(kernel.invoke(modelsAccount, { provider: 'keyed', model: 'keyed/m', account: 'key-a' }))
      assert(pinned._tag === 'ModelError')
      assert.strictEqual(pinned.reason, 'quota')
      assert.include(pinned.message, 'key-a is spent')
      assert.include(pinned.message, new Date(until).toISOString())
      const routed = yield* Effect.flip(kernel.invoke(modelsAccount, { provider: 'keyed', model: 'keyed/m' }))
      assert(routed._tag === 'ModelError')
      assert.include(routed.message, 'key-a')
      assert.notInclude(`${pinned.message} ${routed.message}`, 'is configured')
      assert.notInclude(`${pinned.message} ${routed.message}`, 'secret:KEY_A')
    }),
  )

  it.effect('a thread keeps its account while usable and moves only when it is spent, staying there after it returns', () =>
    Effect.gen(function* () {
      const hits: Array<string> = []
      const okEnv = { KEY_A: `${sentinel}-ok-a`, KEY_B: `${sentinel}-ok-b` }
      const { kernel } = yield* accountsKernel({ plugins: [modelsPlugin({ usage: false }), keyed(hits), aiAccountsModelsPlugin()] })
      yield* kernel.invoke(accountsAdd, { id: 'key-a', kind: 'api', provider: 'keyed', secret: 'secret:KEY_A', priority: 0 })
      yield* kernel.invoke(accountsAdd, { id: 'key-b', kind: 'api', provider: 'keyed', secret: 'secret:KEY_B', priority: 1 })
      const call = (thread: string) =>
        Stream.runCollect(kernel.stream(modelsInvoke, { model: 'keyed/m', cache: { key: thread }, messages: [{ role: 'user', content: 'hi' }] })).pipe(
          withEnv(okEnv),
          Effect.map(parts => parts.flatMap(part => (part._tag === 'TextDelta' ? [part.delta] : [])).join('')),
        )
      assert.strictEqual(yield* call('thread-1'), 'paid by key-a')
      yield* kernel.invoke(accountsMarkRefused, { account: 'key-a', refusal: 'quota', message: 'spent', until: 4_000_000_000_000 })
      assert.strictEqual(yield* call('thread-1'), 'paid by key-b', 'a spent account moves the thread to the next usable one')
      yield* kernel.invoke(accountsMarkRefused, { account: 'key-a', refusal: 'quota', message: 'spent', until: 0 })
      assert.strictEqual(yield* call('thread-1'), 'paid by key-b', 'the thread stays on the account it moved to, not back to priority')
      assert.strictEqual(yield* call('thread-2'), 'paid by key-a', 'another thread still starts at priority')
      assert.deepStrictEqual(hits, ['key-a', 'key-b', 'key-b', 'key-a'])
    }),
  )

  // Ask sfp94rvk: @executor's API credit was spent and its Vibe plan had room, but the plan knew API keys only.
  it.effect('a route a CLI runs is planned from that CLI’s own accounts, a spent one skipped with why', () =>
    Effect.gen(function* () {
      const { kernel } = yield* accountsKernel({ plugins: [modelsPlugin({ usage: false }), keyedProvider, aiAccountsModelsPlugin()] })
      yield* kernel.invoke(accountsAdd, { id: 'key-a', kind: 'api', provider: 'keyed', secret: 'secret:KEY_A' })
      yield* kernel.invoke(accountsMarkRefused, { account: 'key-a', refusal: 'quota', message: 'credit spent' })
      yield* kernel.invoke(accountsAdd, { id: 'vibe-1', kind: 'vibe', priority: 0 })
      yield* kernel.invoke(accountsAdd, { id: 'vibe-2', kind: 'vibe', priority: 1 })
      yield* kernel.invoke(accountsMarkRefused, { account: 'vibe-1', refusal: 'quota', message: 'plan spent' })
      const planOf = (account: string) =>
        kernel
          .invoke(modelsRoutes, {
            routes: [
              { model: 'keyed/m', account: 'key-a' },
              { model: 'vibe/m', account },
            ],
          })
          .pipe(withEnv(env))
      const withRoom = yield* planOf('vibe-2')
      assert.deepStrictEqual(
        withRoom.attempts.map(attempt => [attempt.model, attempt.account, attempt.route]),
        [['vibe/m', 'vibe-2', 1]],
      )
      assert.deepStrictEqual(
        withRoom.skipped.map(skip => skip.account),
        ['key-a'],
      )
      const spent = yield* planOf('vibe-1')
      assert.deepStrictEqual(spent.attempts, [])
      assert.match(spent.skipped.find(skip => skip.account === 'vibe-1')?.reason ?? '', /spent/)
    }),
  )

  it.effect('a pinned managed account is checked before its secret: provider, enabled and auth, then a healthy one pays', () =>
    Effect.gen(function* () {
      const hits: Array<string> = []
      const { kernel } = yield* accountsKernel({ plugins: [modelsPlugin({ usage: false }), keyed(hits), aiAccountsModelsPlugin()] })
      yield* kernel.invoke(accountsAdd, { id: 'key-a', kind: 'api', provider: 'keyed', secret: 'secret:KEY_A' })
      yield* kernel.invoke(accountsAdd, { id: 'key-other', kind: 'api', provider: 'other', secret: 'secret:KEY_B' })
      yield* kernel.invoke(accountsAdd, { id: 'key-off', kind: 'api', provider: 'keyed', secret: 'secret:KEY_B', enabled: false })
      yield* kernel.invoke(accountsAdd, { id: 'key-out', kind: 'api', provider: 'keyed', secret: 'secret:KEY_B' })
      yield* kernel.invoke(accountsMarkRefused, { account: 'key-out', refusal: 'auth', message: 'the provider refused the key' })
      yield* kernel.invoke(accountsAdd, { id: 'key-up', kind: 'api', provider: 'keyed', secret: 'secret:KEY_B' })
      const pinned = (account: string) =>
        Stream.runCollect(kernel.stream(modelsInvoke, { model: 'keyed/m', account, messages: [{ role: 'user', content: 'hi' }] })).pipe(withEnv(env))
      const refusal = (account: string) =>
        Effect.gen(function* () {
          const error = yield* Effect.flip(pinned(account))

          assert(error._tag === 'ModelError')
          assert.notInclude(`${error.message} ${error.hint}`, sentinel)
          // The alias may be named ("store a new key under secret:KEY_B"): it is a reference, never the value, which the sentinel check above covers.
          return error
        })
      const wrongProvider = yield* refusal('key-other')
      assert.strictEqual(wrongProvider.reason, 'missing-account')
      assert.match(wrongProvider.message, /key-other/)
      const disabled = yield* refusal('key-off')
      assert.strictEqual(disabled.reason, 'missing-account')
      assert.match(disabled.hint, /notre accounts enable key-off/)
      const signedOut = yield* refusal('key-out')
      assert.strictEqual(signedOut.reason, 'auth')
      assert.match(signedOut.hint, /notre accounts sign-in key-out/)
      // An id ai-accounts does not manage keeps the settings behaviour: no managed refusal, the provider's own message.
      const unmanaged = yield* refusal('settings-key')
      assert.strictEqual(unmanaged.reason, 'missing-account')
      assert.match(unmanaged.message, /no keyed account is configured/)
      assert.deepStrictEqual(hits, [])
      const healthy = Array.from(yield* pinned('key-up'))
      assert.strictEqual(healthy.flatMap(part => (part._tag === 'TextDelta' ? [part.delta] : [])).join(''), 'paid by key-up')
      assert.deepStrictEqual(hits, ['key-up'])
    }),
  )
})

/**
 * A row on a fleet worker holds a key that lives on that worker: nothing on this installation can resolve it. Routing is
 * host-local, so a remote row bills neither a local alias nor a configured `models.accounts` key.
 */
describe('native account routing stays on this installation', () => {
  const settings: ModelsSettings = { accounts: [{ id: 'settings-key', provider: 'keyed', apiKey: 'secret:KEY_B' }] }
  const routed = (hits: Array<string>) =>
    accountsKernel({ plugins: [withModelsSettings(settings, modelsPlugin({ usage: false })), keyed(hits), aiAccountsModelsPlugin()] })
  const paid = (kernel: KernelShape, input: { readonly account?: string }) =>
    Stream.runCollect(kernel.stream(modelsInvoke, { model: 'keyed/m', ...input, messages: [{ role: 'user', content: 'hi' }] })).pipe(
      Effect.map(parts => parts.flatMap(part => (part._tag === 'TextDelta' ? [part.delta] : [])).join('')),
      withEnv(env),
    )

  it.effect('a remote API row cannot bill a local alias, and resolves to no account', () =>
    Effect.gen(function* () {
      const hits: Array<string> = []
      const { kernel } = yield* routed(hits)
      // The alias the configured local key resolves: a wrong route would pay for it and look like a success.
      yield* kernel.invoke(accountsAdd, { id: 'vibe-linux-key', kind: 'api', host: 'vibe-linux', provider: 'keyed', secret: 'secret:KEY_B' })
      const error = yield* Effect.flip(paid(kernel, { account: 'vibe-linux-key' }))
      assert(error._tag === 'ModelError')
      assert.strictEqual(error.reason, 'missing-account')
      assert.match(error.message, /vibe-linux/)
      assert.match(error.hint, /local account/)
      // Neither the provider nor the resolver ran: no key was read and nothing was billed.
      assert.deepStrictEqual(hits, [])
      assert.notInclude(`${error.message} ${error.hint}`, sentinel)
      assert.notInclude(`${error.message} ${error.hint}`, 'secret:KEY_B')
      // A pinned id known on another host is refused with why, as any other refused pin: never the configured key.
      const refused = yield* Effect.flip(kernel.invoke(modelsAccount, { provider: 'keyed', model: 'keyed/m', account: 'vibe-linux-key' }))
      assert(refused._tag === 'ModelError')
      assert.match(refused.message, /vibe-linux/)
    }),
  )

  it.effect('a remote pin is refused before its secret is resolved', () =>
    Effect.gen(function* () {
      const hits: Array<string> = []
      const { kernel } = yield* routed(hits)
      // This alias is set nowhere: resolving it would report the variable, not the host.
      yield* kernel.invoke(accountsAdd, { id: 'vibe-linux-unset', kind: 'api', host: 'vibe-linux', provider: 'keyed', secret: 'secret:KEY_UNSET' })
      const error = yield* Effect.flip(paid(kernel, { account: 'vibe-linux-unset' }))
      assert(error._tag === 'ModelError')
      assert.strictEqual(error.reason, 'missing-account')
      assert.match(error.message, /vibe-linux/)
      assert.notInclude(error.message, 'KEY_UNSET')
      assert.notInclude(error.hint, 'KEY_UNSET')
      assert.deepStrictEqual(hits, [])
    }),
  )

  it.effect('a remote-only provider adds no locally available model and keeps the configured local fallback', () =>
    Effect.gen(function* () {
      const hits: Array<string> = []
      const { kernel } = yield* routed(hits)
      yield* kernel.invoke(accountsAdd, { id: 'vibe-linux-key', kind: 'api', host: 'vibe-linux', provider: 'keyed', secret: 'secret:KEY_B' })
      const listed = yield* kernel.invoke(modelsList, { provider: 'keyed' })
      assert.isFalse(listed[0]?.available)
      // No local row exists, so the configured local account still pays: a remote row never stands in for one.
      assert.strictEqual(yield* paid(kernel, {}), 'paid by settings-key')
      assert.deepStrictEqual(hits, ['settings-key'])
    }),
  )

  it.effect('a local managed or configured account still pays, never the remote row ahead of it', () =>
    Effect.gen(function* () {
      const hits: Array<string> = []
      const { kernel } = yield* routed(hits)
      // Lower priority runs first: were the remote row routable here, it would always win.
      yield* kernel.invoke(accountsAdd, { id: 'vibe-linux-key', kind: 'api', host: 'vibe-linux', provider: 'keyed', secret: 'secret:KEY_B', priority: 0 })
      yield* kernel.invoke(accountsAdd, { id: 'local-key', kind: 'api', provider: 'keyed', secret: 'secret:KEY_B', priority: 5 })
      assert.strictEqual(yield* paid(kernel, {}), 'paid by local-key')
      assert.strictEqual(yield* paid(kernel, { account: 'local-key' }), 'paid by local-key')
      // A pin on an id ai-accounts does not manage keeps the settings behaviour.
      assert.strictEqual(yield* paid(kernel, { account: 'settings-key' }), 'paid by settings-key')
      assert.deepStrictEqual(hits, ['local-key', 'local-key', 'settings-key'])
    }),
  )
})

describe('API-key account model allow-lists', () => {
  /** The same provider as `keyed`, with two catalog models to choose between. */
  const keyedPair = (hits: Array<string> = []) =>
    defineProvider({
      id: 'keyed',
      version: '1.0.0',
      needsAccount: true,
      catalog: [{ name: 'm' }, { name: 'n' }],
      languageModel: call =>
        LanguageModel.make({
          generateText: () =>
            Effect.fail(AiError.make({ module: 'Keyed', method: 'generateText', reason: new AiError.InvalidUserInputError({ description: 'stream only' }) })),
          streamText: () => {
            hits.push(call.account?.id ?? 'nobody')
            const parts: Array<Response.StreamPartEncoded> = [
              { type: 'text-start', id: 't' },
              { type: 'text-delta', id: 't', delta: `paid by ${call.account?.id ?? 'nobody'}` },
              { type: 'text-end', id: 't' },
              { type: 'finish', reason: 'stop', usage: { inputTokens: { total: 1 }, outputTokens: { total: 1 } } },
            ]
            return Stream.fromIterable(parts)
          },
        }),
    })
  const okEnv = { KEY_A: `${sentinel}-ok`, KEY_B: `${sentinel}-ok` }
  const paid = (kernel: KernelShape, model: string, extra: { readonly account?: string } = {}) =>
    Stream.runCollect(kernel.stream(modelsInvoke, { model, ...extra, messages: [{ role: 'user', content: 'hi' }] })).pipe(
      Effect.map(parts => parts.flatMap(part => (part._tag === 'TextDelta' ? [part.delta] : [])).join('')),
      withEnv(okEnv),
    )

  it.effect('a model outside the list fails as missing-account naming what the account allows, before any provider call', () =>
    Effect.gen(function* () {
      const hits: Array<string> = []
      const { kernel } = yield* accountsKernel({ plugins: [modelsPlugin({ usage: false }), keyedPair(hits), aiAccountsModelsPlugin()] })
      yield* kernel.invoke(accountsAdd, { id: 'key-a', kind: 'api', provider: 'keyed', secret: 'secret:KEY_A' })
      yield* kernel.invoke(accountsUpdate, { account: 'key-a', models: ['keyed/m'] })
      const error = yield* Effect.flip(paid(kernel, 'keyed/n'))
      assert(error._tag === 'ModelError')
      assert.strictEqual(error.reason, 'missing-account')
      assert.include(error.message, 'keyed/m')
      assert.deepStrictEqual(hits, [])
    }),
  )

  it.effect('an unlimited account still pays for the models a limited sibling does not allow', () =>
    Effect.gen(function* () {
      const hits: Array<string> = []
      const { kernel } = yield* accountsKernel({ plugins: [modelsPlugin({ usage: false }), keyedPair(hits), aiAccountsModelsPlugin()] })
      yield* kernel.invoke(accountsAdd, { id: 'key-a', kind: 'api', provider: 'keyed', secret: 'secret:KEY_A', priority: 0 })
      yield* kernel.invoke(accountsAdd, { id: 'key-b', kind: 'api', provider: 'keyed', secret: 'secret:KEY_B', priority: 1 })
      yield* kernel.invoke(accountsUpdate, { account: 'key-a', models: ['keyed/m'] })
      assert.strictEqual(yield* paid(kernel, 'keyed/n'), 'paid by key-b')
      assert.strictEqual(yield* paid(kernel, 'keyed/m'), 'paid by key-a')
      const listed = yield* kernel.invoke(modelsList, {})
      assert.isTrue(listed.find(model => model.id === 'keyed/n')?.available, 'the unlimited account keeps every model available')
    }),
  )

  it.effect('pinning a limited account for a model it does not allow is refused, naming the models it allows', () =>
    Effect.gen(function* () {
      const hits: Array<string> = []
      const { kernel } = yield* accountsKernel({ plugins: [modelsPlugin({ usage: false }), keyedPair(hits), aiAccountsModelsPlugin()] })
      yield* kernel.invoke(accountsAdd, { id: 'key-a', kind: 'api', provider: 'keyed', secret: 'secret:KEY_A' })
      yield* kernel.invoke(accountsUpdate, { account: 'key-a', models: ['keyed/m'] })
      const error = yield* Effect.flip(paid(kernel, 'keyed/n', { account: 'key-a' }))
      assert(error._tag === 'ModelError')
      assert.strictEqual(error.reason, 'missing-account')
      assert.include(error.message, 'keyed/m')
      assert.deepStrictEqual(hits, [])
    }),
  )

  it.effect('models.list marks a model unavailable when every local enabled account limits it away', () =>
    Effect.gen(function* () {
      const { kernel } = yield* accountsKernel({ plugins: [modelsPlugin({ usage: false }), keyedPair(), aiAccountsModelsPlugin()] })
      yield* kernel.invoke(accountsAdd, { id: 'key-a', kind: 'api', provider: 'keyed', secret: 'secret:KEY_A' })
      yield* kernel.invoke(accountsUpdate, { account: 'key-a', models: ['keyed/m'] })
      const listed = yield* kernel.invoke(modelsList, {})
      assert.isFalse(listed.find(model => model.id === 'keyed/n')?.available)
      assert.isTrue(listed.find(model => model.id === 'keyed/m')?.available)
    }),
  )

  it.effect('API credit turned off sends the provider nothing, names the switch, and pays again once on', () =>
    Effect.gen(function* () {
      const hits: Array<string> = []
      const configured = withModelsSettings({ accounts: [{ id: 'settings-key', provider: 'mistral', apiKey: 'secret:KEY_B' }] }, modelsPlugin({ usage: false }))
      const { kernel } = yield* accountsKernel({ plugins: [configured, keyed(hits, 'mistral'), aiAccountsModelsPlugin()] })
      yield* kernel.invoke(accountsAdd, { id: 'mistral-key', kind: 'api', provider: 'mistral', secret: 'secret:KEY_B' })
      const call = (account?: string) =>
        Stream.runCollect(
          kernel.stream(modelsInvoke, { model: 'mistral/m', messages: [{ role: 'user', content: 'hi' }], ...(account === undefined ? {} : { account }) }),
        ).pipe(withEnv(env))
      yield* kernel.invoke(accountsUpdate, { account: 'mistral-key', spendCredit: false })
      for (const pin of [undefined, 'mistral-key']) {
        const error = yield* Effect.flip(call(pin))
        assert(error._tag === 'ModelError')
        assert.strictEqual(error.reason, 'missing-account')
        assert.match(error.message, /mistral-key.*API credit is off/)
        assert.match(`${error.message} ${error.hint}`, /notre accounts update mistral-key --spend-credit/)
      }
      assert.deepStrictEqual(hits, [], 'neither the account nor the key configured in settings paid')
      assert.isFalse((yield* kernel.invoke(modelsList, {})).find(model => model.id === 'mistral/m')?.available)
      const [payer] = yield* kernel.invoke(modelsPayers, { provider: 'mistral' })
      assert.deepInclude(payer, { id: 'mistral-key', usable: false, reason: 'API credit off' })

      const unserved = yield* kernel.invoke(modelsUnserved, { model: 'mistral/m' })
      assert.match(unserved?.hint ?? '', /notre accounts update mistral-key --spend-credit/, 'a turn refused up front names the switch, not a new account')

      yield* kernel.invoke(accountsUpdate, { account: 'mistral-key', spendCredit: true })
      yield* call()
      assert.deepStrictEqual(hits, ['mistral-key'])
      assert.isTrue((yield* kernel.invoke(modelsList, {})).find(model => model.id === 'mistral/m')?.available)
      assert.isNull(yield* kernel.invoke(modelsUnserved, { model: 'mistral/m' }))
    }),
  )

  it.effect('with no allow-list anywhere routing and models.list answer as before', () =>
    Effect.gen(function* () {
      const hits: Array<string> = []
      const { kernel } = yield* accountsKernel({ plugins: [modelsPlugin({ usage: false }), keyedPair(hits), aiAccountsModelsPlugin()] })
      yield* kernel.invoke(accountsAdd, { id: 'key-a', kind: 'api', provider: 'keyed', secret: 'secret:KEY_A' })
      assert.strictEqual(yield* paid(kernel, 'keyed/m'), 'paid by key-a')
      assert.strictEqual(yield* paid(kernel, 'keyed/n'), 'paid by key-a')
      const listed = yield* kernel.invoke(modelsList, {})
      assert.isTrue(listed.every(model => model.available))
      assert.deepStrictEqual(hits, ['key-a', 'key-a'])
    }),
  )
})

describe('agent routes across providers', () => {
  it.effect('every account of the first model spent: the route on another provider pays with its own account and model', () =>
    Effect.gen(function* () {
      const { kernel } = yield* accountsKernel({ plugins: [modelsPlugin({ usage: false }), keyed(), keyed([], 'other'), aiAccountsModelsPlugin()] })
      yield* kernel.invoke(accountsAdd, { id: 'key-a', kind: 'api', provider: 'keyed', secret: 'secret:KEY_B' })
      yield* kernel.invoke(accountsAdd, { id: 'key-b', kind: 'api', provider: 'keyed', secret: 'secret:KEY_B' })
      yield* kernel.invoke(accountsAdd, { id: 'other-1', kind: 'api', provider: 'other', secret: 'secret:KEY_B' })
      yield* kernel.invoke(accountsMarkRefused, { account: 'key-a', refusal: 'quota', message: 'weekly limit' })
      yield* kernel.invoke(accountsMarkRefused, { account: 'key-b', refusal: 'quota', message: 'weekly limit' })
      const request: ModelRequest = {
        model: 'keyed/m',
        messages: [{ role: 'user', content: 'hi' }],
        routes: [
          { model: 'keyed/m', account: 'key-a' },
          { model: 'keyed/m', account: 'key-b' },
          { model: 'other/m', account: 'other-1' },
        ],
      }
      const parts = Array.from(yield* Stream.runCollect(kernel.stream(modelsInvoke, request)).pipe(withEnv(env)))
      assert.strictEqual(parts.flatMap(part => (part._tag === 'TextDelta' ? [part.delta] : [])).join(''), 'paid by other-1')
      const finish = parts.at(-1)
      assert(finish?._tag === 'Finish')
      assert.strictEqual(finish.model, 'other/m')
    }),
  )

  it.effect('a Mistral key with credit left is passed over in a fallback list until a person turns its credit on', () =>
    Effect.gen(function* () {
      const hits: Array<string> = []
      const bucket = { usage_percentage: 0, initial_budget: 25.5, currency: 'EUR', reset_at: '2027-02-01T00:00:00Z', payg_enabled: false }
      const { kernel } = yield* accountsKernel({
        plugins: [modelsPlugin({ usage: false }), keyed(hits), keyed(hits, 'mistral'), aiAccountsModelsPlugin()],
        httpClient: HttpClient.make(request =>
          Effect.sync(() =>
            HttpClientResponse.fromWeb(request, new globalThis.Response(JSON.stringify({ api_budget: bucket, vibe_budget: bucket }), { status: 200 })),
          ),
        ),
      })
      yield* kernel.invoke(accountsAdd, { id: 'go-1', kind: 'api', provider: 'keyed', secret: 'secret:KEY_B' })
      yield* kernel.invoke(accountsMarkRefused, { account: 'go-1', refusal: 'quota', message: 'plan spent' })
      yield* kernel.invoke(accountsAdd, { id: 'mistral-1', kind: 'api', provider: 'mistral', secret: 'secret:KEY_B' })
      yield* kernel.invoke(accountsAdd, { id: 'vibe-1', kind: 'vibe' })
      const quota = yield* kernel.invoke(accountsQuota, { account: 'mistral-1' }).pipe(withEnv(env))
      assert.deepStrictEqual([quota.exhausted, quota.windows.find(window => window.id === 'api-credit')?.usedPercent], [false, 0], 'its credit is all there')

      const viaApi = [
        { model: 'keyed/m', account: 'go-1' },
        { model: 'mistral/m', account: 'mistral-1' },
      ]
      const plan = kernel.invoke(modelsRoutes, { routes: [...viaApi, { model: 'vibe/m', account: 'vibe-1' }] }).pipe(withEnv(env))
      const call = Stream.runCollect(kernel.stream(modelsInvoke, { model: 'keyed/m', messages: [{ role: 'user', content: 'hi' }], routes: viaApi })).pipe(
        withEnv(env),
      )

      const off = yield* plan
      assert.deepStrictEqual(
        off.attempts.map(attempt => attempt.account),
        ['vibe-1'],
      )
      assert.strictEqual(off.skipped.find(skip => skip.account === 'mistral-1')?.reason, 'API credit off')
      yield* Effect.flip(call)
      assert.deepStrictEqual(hits, [], 'nothing was sent on its key')

      yield* kernel.invoke(accountsUpdate, { account: 'mistral-1', spendCredit: true })
      assert.deepStrictEqual(
        (yield* plan).attempts.map(attempt => attempt.account),
        ['mistral-1', 'vibe-1'],
      )
      yield* call
      assert.deepStrictEqual(hits, ['mistral-1'])
    }),
  )
})

describe('a Vibe login on the Mistral key lanes', () => {
  const resetAt = '2099-01-01T00:00:00Z'
  const reset = Date.parse(resetAt)
  const bucket = (usage: number) => ({ usage_percentage: usage, initial_budget: 100, currency: 'EUR', reset_at: resetAt, payg_enabled: false })
  const billing = (readings: ReadonlyArray<{ readonly api: number; readonly vibe: number }>) => {
    let index = 0
    return HttpClient.make(request =>
      Effect.sync(() => {
        const reading = readings[Math.min(index, readings.length - 1)] ?? { api: 0, vibe: 0 }
        index += 1
        return HttpClientResponse.fromWeb(
          request,
          new globalThis.Response(JSON.stringify({ api_budget: bucket(reading.api), vibe_budget: bucket(reading.vibe) }), { status: 200 }),
        )
      }),
    )
  }

  it.effect('a Mistral key with its Vibe lane at 99.85% marks the Vibe login limited until that reset', () =>
    Effect.gen(function* () {
      const { kernel } = yield* accountsKernel({
        plugins: [modelsPlugin({ usage: false }), aiAccountsModelsPlugin()],
        httpClient: billing([{ api: 0, vibe: 99.85 }]),
      })
      yield* kernel.invoke(accountsAdd, { id: 'mistral-1', kind: 'api', provider: 'mistral', secret: 'secret:KEY_B' })
      yield* kernel.invoke(accountsAdd, { id: 'vibe-1', kind: 'vibe' })
      yield* kernel.invoke(accountsQuota, { account: 'mistral-1' }).pipe(withEnv(env))
      const payers = yield* kernel.invoke(modelsPayers, { provider: 'vibe' })
      const vibe = payers.find(payer => payer.id === 'vibe-1')
      assert.isTrue(vibe?.usable)
      assert.strictEqual(vibe?.until, reset)
      assert.isTrue(Math.abs((vibe?.left ?? -1) - 0.15) < 1e-6, `left is 0.15, not ${vibe?.left}`)
      const plan = yield* kernel.invoke(modelsRoutes, { routes: [{ model: 'vibe/m', account: 'vibe-1' }] })
      assert.deepStrictEqual(
        plan.attempts.map(attempt => [attempt.account, attempt.until, Math.round(attempt.left ?? -1)]),
        [['vibe-1', reset, 0]],
      )
    }),
  )

  it.effect('a spent API credit with the Vibe lane at 40% does not mark the Vibe login limited', () =>
    Effect.gen(function* () {
      const { kernel } = yield* accountsKernel({
        plugins: [modelsPlugin({ usage: false }), aiAccountsModelsPlugin()],
        httpClient: billing([{ api: 100, vibe: 40 }]),
      })
      yield* kernel.invoke(accountsAdd, { id: 'mistral-1', kind: 'api', provider: 'mistral', secret: 'secret:KEY_B' })
      yield* kernel.invoke(accountsAdd, { id: 'vibe-1', kind: 'vibe' })
      yield* kernel.invoke(accountsQuota, { account: 'mistral-1' }).pipe(withEnv(env))
      const payers = yield* kernel.invoke(modelsPayers, { provider: 'vibe' })
      const vibe = payers.find(payer => payer.id === 'vibe-1')
      assert.deepStrictEqual([vibe?.usable, vibe?.until, vibe?.left], [true, null, null])
      const plan = yield* kernel.invoke(modelsRoutes, { routes: [{ model: 'vibe/m', account: 'vibe-1' }] })
      assert.deepStrictEqual(
        plan.attempts.map(attempt => [attempt.account, attempt.until, attempt.left]),
        [['vibe-1', null, null]],
      )
    }),
  )

  it.effect('two Mistral keys, one with its Vibe lane at 40%, leave the Vibe login not limited', () =>
    Effect.gen(function* () {
      const { kernel } = yield* accountsKernel({
        plugins: [modelsPlugin({ usage: false }), aiAccountsModelsPlugin()],
        httpClient: billing([
          { api: 0, vibe: 99.85 },
          { api: 0, vibe: 40 },
        ]),
      })
      yield* kernel.invoke(accountsAdd, { id: 'mistral-a', kind: 'api', provider: 'mistral', secret: 'secret:KEY_A', priority: 0 })
      yield* kernel.invoke(accountsAdd, { id: 'mistral-b', kind: 'api', provider: 'mistral', secret: 'secret:KEY_B', priority: 1 })
      yield* kernel.invoke(accountsAdd, { id: 'vibe-1', kind: 'vibe' })
      yield* kernel.invoke(accountsQuota, { account: 'mistral-a' }).pipe(withEnv(env))
      yield* kernel.invoke(accountsQuota, { account: 'mistral-b' }).pipe(withEnv(env))
      const payers = yield* kernel.invoke(modelsPayers, { provider: 'vibe' })
      const vibe = payers.find(payer => payer.id === 'vibe-1')
      assert.deepStrictEqual([vibe?.usable, vibe?.until, vibe?.left], [true, null, null])
      const plan = yield* kernel.invoke(modelsRoutes, { routes: [{ model: 'vibe/m', account: 'vibe-1' }] })
      assert.deepStrictEqual(
        plan.attempts.map(attempt => [attempt.account, attempt.until, attempt.left]),
        [['vibe-1', null, null]],
      )
    }),
  )
})

describe('a model a CLI runs', () => {
  /** A CLI with no program behind it: nothing here may start the real one. */
  const claude = (only?: ReadonlyArray<string>) =>
    accountsKernel({
      accounts: { cli: { claude: { binary: '/nonexistent/claude', ...(only === undefined ? {} : { only: [...only] }) } } },
      plugins: [modelsPlugin({ usage: false }), aiAccountsModelsPlugin()],
    })

  it.effect('is served unless the list of allowed models leaves it out, and the answer names that list', () =>
    Effect.gen(function* () {
      const { kernel } = yield* claude(['claude-opus-5-6'])
      assert.isNull(yield* kernel.invoke(modelsUnserved, { model: 'claude-code/claude-opus-5-6' }))
      const refused = yield* kernel.invoke(modelsUnserved, { model: 'claude-code/claude-haiku-5-5' })
      assert.strictEqual(refused?.provider, 'claude-code')
      assert.include(refused?.message, 'ai-accounts.cli.claude.only')
    }),
  )

  it.effect('a usable account whose tightest plan window rounds to 0% left stays in the plan with its reset in until', () =>
    Effect.gen(function* () {
      const { kernel } = yield* claude()
      const until = 2_000_000
      yield* kernel.invoke(accountsAdd, { id: 'claude-a', kind: 'claude' })
      yield* kernel.invoke(accountsObserveRateLimits, {
        account: 'claude-a',
        windows: [{ id: 'seven_day', usedPercent: 99.85, resetsAt: until, status: 'allowed' }],
      })
      const payers = yield* kernel.invoke(modelsPayers, { provider: 'claude-code' })
      assert.deepStrictEqual(
        payers.map(payer => [payer.id, payer.usable, Math.round(payer.left ?? -1), payer.until]),
        [['claude-a', true, 0, until]],
      )
      const plan = yield* kernel.invoke(modelsRoutes, { routes: [{ model: 'claude-code/opus', account: 'claude-a' }] })
      assert.deepStrictEqual(
        plan.attempts.map(attempt => [attempt.model, attempt.account, attempt.route, Math.round(attempt.left ?? -1), attempt.until]),
        [['claude-code/opus', 'claude-a', 0, 0, until]],
        'the attempt stays in the plan in its place and carries its reset',
      )
    }),
  )

  it.effect('is not served while every account of that CLI is off; one that is on, or no account at all, serves it', () =>
    Effect.gen(function* () {
      const { kernel } = yield* claude()
      const asked = kernel.invoke(modelsUnserved, { model: 'claude-code/claude-opus-5-6' })
      assert.isNull(yield* asked, 'the CLI runs on its own login')
      yield* kernel.invoke(accountsAdd, { id: 'first', kind: 'claude' })
      yield* kernel.invoke(accountsAdd, { id: 'second', kind: 'claude' })
      yield* kernel.invoke(accountsDisable, { account: 'first' })
      assert.isNull(yield* asked, 'the second account is on')
      yield* kernel.invoke(accountsDisable, { account: 'second' })
      const refused = yield* asked
      assert.strictEqual(refused?.provider, 'claude-code')
      assert.include(refused?.hint, 'notre accounts enable first')
    }),
  )
})
