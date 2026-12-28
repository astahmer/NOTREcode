import * as NodeHttpServer from '@effect/platform-node/NodeHttpServer'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Deferred, Effect, Exit, Fiber, Layer, Redacted, Ref, type Scope } from 'effect'
import { FetchHttpClient, type HttpClient } from 'effect/http'
import { makeAttempts } from '../src/attempts.ts'
import type { PlanSession } from '../src/shared.ts'
import { makePlanState } from '../src/state.ts'
import { makePlanTokens } from '../src/tokens.ts'
import { fakeSubject, type FakeOptions, refreshMarker, startFakeChatGpt } from './fixtures/fake-chatgpt.ts'
import { atT0, expiredSession, memoryVault } from './fixtures/vault.ts'

/** The sign-ins of the plugin over its real token handling, against the fake OpenAI, with the kept entry in memory. */
const scene = (options: FakeOptions = {}, kept: PlanSession | null = null) =>
  Effect.gen(function* () {
    const state = makePlanState()
    const server = yield* Layer.buildWithScope(yield* Effect.scope)(NodeHttpServer.layerTest)
    const fake = yield* startFakeChatGpt(options).pipe(Effect.provideContext(server))
    const vault = yield* memoryVault(kept)
    const endpoints = { auth: fake.base, api: fake.base }
    /** One load of the plugin on this store: a reload has two of them for a while. */
    const load = Effect.gen(function* () {
      const tokens = yield* makePlanTokens(endpoints, { retryDelay: 0, state }).pipe(Effect.provide(vault.layer))

      return { tokens, attempts: yield* makeAttempts({ endpoints, tokens, state }) }
    })
    const { tokens, attempts } = yield* load
    /** The address OpenAI sends the browser back to. */
    const begin = Effect.gen(function* () {
      const { address } = yield* attempts.begin({ differentAccount: false, kept: Effect.void })
      return yield* Effect.promise(async () => (await fetch(address, { redirect: 'manual' })).headers.get('location') ?? '')
    })
    const withdrawn = () =>
      fake.recorded.filter(request => request.path === '/api/accounts/oauth/revoke').map(request => new URLSearchParams(request.body).get('token'))

    const renewals = () => fake.recorded.filter(request => request.body.includes('grant_type=refresh_token')).length

    return { attempts, tokens, vault, begin, withdrawn, renewals, load, state }
  })

const run = (name: string, body: () => Effect.Effect<void, unknown, HttpClient.HttpClient | Scope.Scope>) =>
  it.live(name, () => body().pipe(atT0, Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, FetchHttpClient.layer))))

describe('a sign-in that ends when another took its place', () => {
  run('is withdrawn at OpenAI and never kept', () =>
    Effect.gen(function* () {
      const revoked = yield* Deferred.make<void>()
      const { attempts, vault, begin, withdrawn } = yield* scene({ onRevoke: Effect.asVoid(Deferred.succeed(revoked, undefined)) })
      const first = yield* begin
      // The second start holds the turn while the first one's answer comes in.
      const reading = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      yield* Ref.set(vault.beforeRead, Deferred.succeed(reading, undefined).pipe(Effect.andThen(Deferred.await(release))))
      const second = yield* Effect.forkChild(begin)
      yield* Deferred.await(reading)
      assert.strictEqual((yield* Effect.promise(() => fetch(first))).status, 200, 'the first one was answered')
      yield* Deferred.succeed(release, undefined)
      yield* Fiber.join(second)
      yield* Deferred.await(revoked)
      assert.deepStrictEqual(withdrawn(), [`${refreshMarker}-1`])
      assert.isNull(yield* Ref.get(vault.state))
      assert.isTrue(yield* attempts.waiting, 'the second one still waits')
    }),
  )
})

describe('two loads of the plugin at once, as during a reload', () => {
  run('renew once, and the second uses what the first stored', () =>
    Effect.gen(function* () {
      const { tokens, load, renewals } = yield* scene({}, expiredSession())
      const next = yield* load
      const bearers = yield* Effect.all([tokens.bearer, next.tokens.bearer], { concurrency: 'unbounded' })
      assert.strictEqual(renewals(), 1)
      assert.strictEqual(Redacted.value(bearers[0]), Redacted.value(bearers[1]))
    }),
  )

  run('a sign-out on the new one ends the sign-in that waits on the old one', () =>
    Effect.gen(function* () {
      const arrived = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const revoked = yield* Deferred.make<void>()
      const { attempts, vault, begin, load, withdrawn } = yield* scene({
        onCodeExchange: Deferred.succeed(arrived, undefined).pipe(Effect.andThen(Deferred.await(release))),
        onRevoke: Effect.asVoid(Deferred.succeed(revoked, undefined)),
      })
      const next = yield* load
      const pasted = yield* Effect.forkChild(Effect.exit(attempts.complete(yield* begin)))
      yield* Deferred.await(arrived)
      assert.isTrue(yield* next.attempts.waiting, 'the new one shows it')
      yield* next.attempts.signOut
      yield* Deferred.succeed(release, undefined)
      assert.isTrue(Exit.isFailure(yield* Fiber.join(pasted)))
      yield* Deferred.await(revoked)
      assert.deepStrictEqual(withdrawn(), [`${refreshMarker}-1`])
      assert.isNull(yield* Ref.get(vault.state))
    }),
  )

  run('a renewed sign-in the store refused is stored by the new one after the old one ended', () =>
    Effect.gen(function* () {
      const { load, vault, renewals, tokens } = yield* scene({}, expiredSession())
      yield* Ref.set(vault.failing, true)
      yield* Effect.scoped(
        Effect.gen(function* () {
          const old = yield* load
          assert.strictEqual((yield* Effect.flip(old.tokens.bearer)).reason, 'not-stored')
        }),
      )
      yield* Ref.set(vault.failing, false)
      yield* tokens.bearer
      assert.strictEqual(renewals(), 1, 'OpenAI is not asked again')
      assert.strictEqual(Redacted.value((yield* Ref.get(vault.state))?.tokens?.refresh ?? Redacted.make('')), `${refreshMarker}-1`)
    }),
  )

  run('a sign-in whose load ended is no longer waiting, and the page says why', () =>
    Effect.gen(function* () {
      const { attempts, load } = yield* scene()
      yield* Effect.scoped(
        Effect.gen(function* () {
          const old = yield* load
          yield* old.attempts.begin({ differentAccount: false, kept: Effect.void })
          assert.isTrue(yield* attempts.waiting)
        }),
      )
      assert.isFalse(yield* attempts.waiting)
      assert.include((yield* attempts.problem)?.message, 'loaded its plugins again')
    }),
  )
})

describe('a renewed sign-in the store refused, when the plugin stops', () => {
  /** Renews into a store that refuses it, does `before`, and stops the plugin. */
  const stopped = (before: (vault: Effect.Success<ReturnType<typeof memoryVault>>) => Effect.Effect<void>) =>
    Effect.scoped(
      Effect.gen(function* () {
        const made = yield* scene({}, expiredSession())
        yield* Ref.set(made.vault.failing, true)
        yield* Effect.flip(made.tokens.bearer)
        assert.deepStrictEqual(made.withdrawn(), [], 'control: it is kept for the next try')
        yield* before(made.vault)

        return made
      }),
    )

  run('is stored once more, and stays signed in', () =>
    Effect.gen(function* () {
      const { withdrawn, vault } = yield* stopped(kept => Ref.set(kept.failing, false))
      assert.strictEqual(Redacted.value((yield* Ref.get(vault.state))?.tokens?.refresh ?? Redacted.make('')), `${refreshMarker}-1`)
      assert.deepStrictEqual(withdrawn(), [])
    }),
  )

  run('is withdrawn when the store still refuses it', () =>
    Effect.gen(function* () {
      const { withdrawn } = yield* stopped(() => Effect.void)
      assert.deepStrictEqual(withdrawn(), [`${refreshMarker}-1`])
    }),
  )

  run('is withdrawn, and nothing is written, when the store cannot be read', () =>
    Effect.gen(function* () {
      const { withdrawn, vault } = yield* stopped(kept => Ref.set(kept.failing, false).pipe(Effect.andThen(Ref.set(kept.unreadable, true))))
      assert.deepStrictEqual(withdrawn(), [`${refreshMarker}-1`])
      assert.strictEqual(yield* Ref.get(vault.writes), 1, 'only the renewal tried to write')
    }),
  )
})

describe('a store that cannot be read', () => {
  run('does not keep a person from signing in, and a sign-out over it says it is not complete', () =>
    Effect.gen(function* () {
      const { attempts, tokens, vault, begin } = yield* scene({}, expiredSession())
      yield* Ref.set(vault.unreadable, true)
      assert.include((yield* Effect.flip(attempts.signOut)).message, 'not complete')
      yield* attempts.complete(yield* begin)
      yield* Ref.set(vault.unreadable, false)
      assert.isTrue((yield* tokens.session)?.signedIn)
    }),
  )
})

describe('an answer without the identity', () => {
  run('ends the sign-in, and the refresh token in it is withdrawn', () =>
    Effect.gen(function* () {
      const revoked = yield* Deferred.make<void>()
      const { begin, withdrawn } = yield* scene({ idToken: 'missing', onRevoke: Effect.asVoid(Deferred.succeed(revoked, undefined)) })
      const address = yield* begin
      assert.strictEqual((yield* Effect.promise(() => fetch(address))).status, 400)
      yield* Deferred.await(revoked)
      assert.deepStrictEqual(withdrawn(), [`${refreshMarker}-1`])
    }),
  )
})

describe('a pasted address whose sender is gone', () => {
  run('still ends the sign-in when OpenAI refuses it', () =>
    Effect.gen(function* () {
      const arrived = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const { attempts, begin, state } = yield* scene({
        codeRefused: true,
        onCodeExchange: Deferred.succeed(arrived, undefined).pipe(Effect.andThen(Deferred.await(release))),
      })
      const address = yield* begin
      const attempt = yield* Ref.get(state.waiting)
      assert.isNotNull(attempt)
      if (attempt === null) return
      const pasted = yield* Effect.forkChild(attempts.complete(address))
      yield* Deferred.await(arrived)
      yield* Fiber.interrupt(pasted)
      yield* Deferred.succeed(release, undefined)
      assert.isFalse(yield* Deferred.await(attempt.settled))
      assert.isFalse(yield* attempts.waiting)
      assert.strictEqual((yield* attempts.problem)?.reason, 'no-sign-in')
    }),
  )
})

describe('a sign-in that still waits', () => {
  run('does not hold up the end of the plugin', () =>
    Effect.gen(function* () {
      const address = yield* Effect.scoped(
        Effect.gen(function* () {
          const { attempts, begin } = yield* scene()
          const callback = yield* begin
          assert.isTrue(yield* attempts.waiting)

          return callback
        }),
      )
      const answered = yield* Effect.promise(() =>
        fetch(new URL(address).origin).then(
          () => true,
          () => false,
        ),
      )
      assert.isFalse(answered, 'its listener is closed')
    }),
  )
})

describe('a sign-in OpenAI gave that is not stored yet', () => {
  run('is withdrawn when the plugin stops', () =>
    Effect.gen(function* () {
      const reading = yield* Deferred.make<void>()
      const { withdrawn, vault } = yield* Effect.scoped(
        Effect.gen(function* () {
          const made = yield* scene()
          const address = yield* made.begin
          // The sign-in is handed over and waits here for the store when the plugin stops.
          yield* Ref.set(made.vault.beforeRead, Deferred.succeed(reading, undefined).pipe(Effect.andThen(Effect.never)))
          yield* Effect.forkChild(made.attempts.begin({ differentAccount: false, kept: Effect.void }))
          yield* Deferred.await(reading)
          assert.strictEqual((yield* Effect.promise(() => fetch(address))).status, 200)
          assert.deepStrictEqual(made.withdrawn(), [], 'control: nothing is withdrawn while it waits')

          return made
        }),
      )
      assert.deepStrictEqual(withdrawn(), [`${refreshMarker}-1`])
      assert.isNull(yield* Ref.get(vault.state))
    }),
  )
})

describe('a sign-in that replaces another', () => {
  run('is there at once, however long OpenAI takes to withdraw the old one', () =>
    Effect.gen(function* () {
      const arrived = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const { attempts, tokens, begin, withdrawn } = yield* scene(
        { onRevoke: Deferred.succeed(arrived, undefined).pipe(Effect.andThen(Deferred.await(release))) },
        { ...expiredSession(), sub: fakeSubject },
      )
      yield* attempts.complete(yield* begin).pipe(Effect.timeout('5 seconds'), Effect.ensuring(Deferred.succeed(release, undefined)))
      assert.isTrue((yield* tokens.session)?.signedIn)
      yield* Deferred.await(arrived)
      assert.deepStrictEqual(withdrawn(), ['old-refresh'])
    }),
  )
})

describe('a pasted address', () => {
  run('is answered with why the sign-in was not kept', () =>
    Effect.gen(function* () {
      const revoked = yield* Deferred.make<void>()
      const { attempts, vault, begin, withdrawn } = yield* scene({ onRevoke: Effect.asVoid(Deferred.succeed(revoked, undefined)) })
      const address = yield* begin
      yield* Ref.set(vault.failing, true)
      const error = yield* Effect.flip(attempts.complete(address))
      assert.strictEqual(error.reason, 'not-stored')
      assert.deepStrictEqual(yield* attempts.problem, error, 'the page says the same')
      yield* Deferred.await(revoked)
      assert.deepStrictEqual(withdrawn(), [`${refreshMarker}-1`])
    }),
  )

  run('finds the sign-in kept when the browser was first', () =>
    Effect.gen(function* () {
      const { attempts, tokens, vault, begin } = yield* scene()
      const address = yield* begin
      const reading = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      yield* Ref.set(vault.beforeRead, Deferred.succeed(reading, undefined).pipe(Effect.andThen(Deferred.await(release))))
      assert.strictEqual((yield* Effect.promise(() => fetch(address))).status, 200)
      yield* Deferred.await(reading)
      const pasted = yield* Effect.forkChild(attempts.complete(address))
      yield* Effect.yieldNow
      yield* Deferred.succeed(release, undefined)
      yield* Fiber.join(pasted)
      yield* Ref.set(vault.beforeRead, Effect.void)
      assert.isTrue((yield* tokens.session)?.signedIn)
    }),
  )
})

describe('a withdrawal', () => {
  run('is sent once and nobody waits for its answer', () =>
    Effect.gen(function* () {
      const arrived = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const { tokens, withdrawn } = yield* scene({ onRevoke: Deferred.succeed(arrived, undefined).pipe(Effect.andThen(Deferred.await(release))) })
      yield* tokens.withdraw({ clientId: 'oaiapp_fake_1', refresh: Redacted.make('not-kept') })
      yield* Deferred.await(arrived)
      yield* Deferred.succeed(release, undefined)
      assert.deepStrictEqual(withdrawn(), ['not-kept'])
    }),
  )
})
