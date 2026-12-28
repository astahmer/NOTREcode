import * as NodeHttpServer from '@effect/platform-node/NodeHttpServer'
import * as NodeServices from '@effect/platform-node/NodeServices'
import * as NodeSocket from '@effect/platform-node/NodeSocket'
import { assert, describe, it } from '@effect/vitest'
import { Deferred, Duration, Effect, Fiber, Layer, Redacted, Scope } from 'effect'
import { FetchHttpClient, type HttpClient } from 'effect/http'
import { Socket } from 'effect/socket'
import { TestClock } from 'effect/testing'
import { makeSignIn, type SignIn } from '../src/sign-in.ts'
import { type HeldSignIn, type PlanError, PlanError as PlanErrorClass, type PlanSession, planScope } from '../src/shared.ts'
import {
  accessMarker,
  fakeNowSeconds,
  fakeSubject,
  type FakeChatGpt,
  type FakeOptions,
  idMarker,
  refreshMarker,
  startFakeChatGpt,
} from './fixtures/fake-chatgpt.ts'

const hostId = 'urn:uuid:0b6f6d2e-6f1c-4c9e-9a57-1d2f3a4b5c6d'
const tenMinutes = 600_000
const markers = [accessMarker, refreshMarker, idMarker]

type Fake = FakeChatGpt

/**
 * A fake OpenAI on a random loopback port, the sign-in under test, and the clock at the fake's time. A second fake (`other`)
 * stands for another server: a test names it in the fake's options and checks that it received nothing.
 */
const scene = <A, E>(
  body: (fake: Fake, other: Fake) => Effect.Effect<A, E, Scope.Scope | HttpClient.HttpClient>,
  options: FakeOptions | ((other: Fake) => FakeOptions) = {},
) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(fakeNowSeconds * 1000)
    const other = yield* runFake({})
    const fake = yield* runFake(typeof options === 'function' ? options(other) : options)
    return yield* body(fake, other)
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, FetchHttpClient.layer)), Effect.scoped)

/**
 * A fake on its own loopback server. The server's layer is built into the scene's scope: `Effect.provide` would release
 * the server as soon as the fake's setup returned, and a refused connection would hide the fake's answers.
 */
const runFake = (options: FakeOptions) =>
  Effect.gen(function* () {
    const scope = yield* Effect.scope
    const context = yield* Layer.buildWithScope(scope)(NodeHttpServer.layerTest)
    return yield* startFakeChatGpt(options).pipe(Effect.provideContext(context))
  })

const signInFor = (
  fake: { readonly base: string },
  overrides: Partial<{
    userAgent: string
    endpoints: { auth: string; api: string }
    listenMillis: number
    held: Array<HeldSignIn>
    withdrawn: Array<HeldSignIn>
    onWithdraw: Effect.Effect<void>
  }> = {},
) =>
  makeSignIn({
    endpoints: overrides.endpoints ?? { auth: fake.base, api: fake.base },
    hostId,
    listenMillis: overrides.listenMillis ?? tenMinutes,
    hold: held => Effect.sync(() => void overrides.held?.push(held)),
    withdraw: held =>
      Effect.andThen(
        Effect.sync(() => void overrides.withdrawn?.push(held)),
        overrides.onWithdraw ?? Effect.void,
      ),
    ...(overrides.userAgent === undefined ? {} : { userAgent: overrides.userAgent }),
  })

/** The browser's part: the authorize address answers with a redirect to the loopback callback. */
const browse = (address: string) =>
  Effect.promise(async () => {
    const response = await fetch(address, { redirect: 'manual' })
    return response.headers.get('location') ?? ''
  })

/** A request to the loopback listener: its status, its headers and the text of its page. */
const visit = (url: string) =>
  Effect.promise(async () => {
    const response = await fetch(url, { redirect: 'manual' })
    return { status: response.status, headers: response.headers, text: await response.text() }
  })

/**
 * A raw HTTP/1.1 request over a TCP socket: the Host header is the one written here, which `fetch` would replace with the
 * target's. Resolves with the status of the answer.
 */
const rawStatus = (port: number, path: string, host: string) =>
  Effect.scoped(
    Effect.gen(function* () {
      const socket = yield* NodeSocket.makeNet({ host: '127.0.0.1', port })
      const pull = yield* Socket.readerString(socket)
      const writer = yield* socket.writer
      yield* writer.write(`GET ${path} HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`)
      const [first = ''] = yield* pull

      return Number(/^HTTP\/1\.1 (\d{3})/u.exec(first)?.[1] ?? 0)
    }),
  )

/**
 * Whether the listener still answers: a probe of its root, never of the callback (a GET there is a valid answer).
 * A closed listener refuses the connection.
 */
const reachable = (callback: string) =>
  Effect.promise(() =>
    fetch(`${new URL(callback).origin}/`, { redirect: 'manual' }).then(
      () => true,
      () => false,
    ),
  )

const refusedWith = <R>(effect: Effect.Effect<unknown, PlanError, R>, reason: string) =>
  Effect.flip(effect).pipe(
    Effect.map(error => {
      assert.instanceOf(error, PlanErrorClass, 'a refusal is a PlanError')
      assert.strictEqual(error.reason, reason)
      return error
    }),
  )

/** The text a failure shows: its name, its message and its own fields (reason, hint), for the leak checks. */
const serialized = (error: PlanError) => JSON.stringify({ ...error, name: error.name, message: error.message })

const sessionOf = (value: PlanSession | null): PlanSession => {
  assert.isNotNull(value, 'the sign-in yields a session')
  return value
}

const tokenOf = (
  session: PlanSession,
): { readonly access: Redacted.Redacted<string>; readonly refresh: Redacted.Redacted<string>; readonly scopes: ReadonlyArray<string> } => {
  assert.isNotNull(session.tokens, 'the session holds tokens')
  return session.tokens
}

const callbackPart = (address: string, query: string) => `${new URL(address).origin}/auth/callback?${query}`

describe('a first sign-in', () => {
  it.effect('the callback completes it: the session has the issued client id, the identity and the plan scope; the listener closes', () =>
    scene(
      Effect.fnUntraced(function* (fake) {
        const sign: SignIn = yield* signInFor(fake)
        const { address, completed } = yield* sign.begin({ saved: null, differentAccount: false })
        const callback = yield* browse(address)
        assert.match(callback, /^http:\/\/127\.0\.0\.1:\d+\/auth\/callback\?/u, 'the redirect is the loopback callback')
        const answered = yield* visit(callback)
        assert.strictEqual(answered.status, 200)
        assert.include(answered.text, 'history.replaceState(null,"","/")', 'the page takes the code out of the address bar and the history')
        const session = sessionOf(yield* completed)
        assert.strictEqual(session.clientId, 'oaiapp_fake_1')
        assert.strictEqual(session.hostId, hostId)
        assert.strictEqual(session.sub, fakeSubject)
        assert.include(tokenOf(session).scopes, planScope)

        const authorize = new URL(address)
        assert.strictEqual(authorize.searchParams.get('client_id'), 'dynamic_agent_client')
        assert.strictEqual(authorize.searchParams.get('agent_name_hint'), 'NOTREcode')
        assert.strictEqual(authorize.searchParams.get('ext_agent_host_id'), hostId)

        assert.isFalse(yield* reachable(callback), 'a second request finds the listener closed after success')
        yield* refusedWith(sign.complete(callback), 'no-sign-in')
      }),
    ),
  )

  it.effect('a callback without an issued client id is incomplete: nothing is returned and no token is in the failure', () =>
    scene(
      Effect.fnUntraced(function* (fake) {
        const sign = yield* signInFor(fake)
        const { address, completed } = yield* sign.begin({ saved: null, differentAccount: false })
        const answered = yield* visit((yield* browse(address)).replace(/&client_id=[^&]*/u, ''))
        assert.strictEqual(answered.status, 400, 'the failed sign-in answers with the failure page')
        const error = yield* refusedWith(completed, 'incomplete-registration')
        for (const marker of markers) assert.isFalse(serialized(error).includes(marker), 'no token in the failure')
      }),
      { issueClientId: false },
    ),
  )

  it.effect('a sign-in whose ID token has a wrong nonce is refused as a bad identity; the page and the failure hold no token or code', () =>
    scene(
      Effect.fnUntraced(function* (fake) {
        const sign = yield* signInFor(fake)
        const { address, completed } = yield* sign.begin({ saved: null, differentAccount: false })
        const callback = yield* browse(address)
        const code = new URL(callback).searchParams.get('code') ?? ''
        const answered = yield* visit(callback)
        const error = yield* refusedWith(completed, 'bad-identity')
        assert.isFalse(answered.text.includes(code), 'the page does not echo the code')
        for (const marker of markers) {
          assert.isFalse(answered.text.includes(marker), 'no token on the page')
          assert.isFalse(serialized(error).includes(marker), 'no token in the failure')
        }
        // Control: the same capture sees a token the fake answers in plain text.
        const refreshed = yield* Effect.promise(() =>
          fetch(`${fake.base}/api/accounts/oauth/token`, {
            method: 'POST',
            headers: { 'content-type': 'application/x-www-form-urlencoded' },
            body: 'grant_type=refresh_token&client_id=oaiapp_fake_1',
          }).then(response => response.text()),
        )
        assert.include(refreshed, accessMarker, 'the control sees the marker the capture looks for')
      }),
      { idToken: 'wrong-nonce' },
    ),
  )

  it.effect('an ID token of another audience is refused as a bad identity', () =>
    scene(
      Effect.fnUntraced(function* (fake) {
        const sign = yield* signInFor(fake)
        const { address, completed } = yield* sign.begin({ saved: null, differentAccount: false })
        yield* visit(yield* browse(address))
        yield* refusedWith(completed, 'bad-identity')
      }),
      { idToken: 'wrong-audience' },
    ),
  )

  it.effect('an ID token of another issuer or already expired is refused as a bad identity', () =>
    scene(
      Effect.fnUntraced(function* (fake) {
        const sign = yield* signInFor(fake)
        const { address, completed } = yield* sign.begin({ saved: null, differentAccount: false })
        yield* visit(yield* browse(address))
        yield* refusedWith(completed, 'bad-identity')
      }),
      { idToken: 'wrong-issuer' },
    ),
  )

  it.effect('an expired ID token is refused as a bad identity', () =>
    scene(
      Effect.fnUntraced(function* (fake) {
        const sign = yield* signInFor(fake)
        const { address, completed } = yield* sign.begin({ saved: null, differentAccount: false })
        yield* visit(yield* browse(address))
        yield* refusedWith(completed, 'bad-identity')
      }),
      { idToken: 'expired' },
    ),
  )

  it.effect('without the plan scope the sign-in is kept and plan use is not granted; with it, it is', () =>
    scene(
      Effect.fnUntraced(function* (fake) {
        const sign = yield* signInFor(fake)
        const { address, completed } = yield* sign.begin({ saved: null, differentAccount: false })
        yield* visit(yield* browse(address))
        const session = sessionOf(yield* completed)
        assert.strictEqual(session.clientId, 'oaiapp_fake_1', 'the registration is kept')
        assert.notInclude(tokenOf(session).scopes, planScope, 'plan use is not granted')
      }),
      { grantedScopes: 'openid profile email offline_access resource.invoke' },
    ),
  )
})

describe('a later sign-in', () => {
  it.effect('with the saved client id and no name hint completes when the identity is the saved one', () =>
    scene(
      Effect.fnUntraced(function* (fake) {
        const saved: PlanSession = { clientId: 'oaiapp_fake_1', hostId, sub: fakeSubject, email: null, tokens: null }
        const sign = yield* signInFor(fake)
        const { address, completed } = yield* sign.begin({ saved, differentAccount: false })
        const authorize = new URL(address)
        assert.strictEqual(authorize.searchParams.get('client_id'), 'oaiapp_fake_1')
        assert.isNull(authorize.searchParams.get('agent_name_hint'), 'reauthorization sends no name')
        yield* visit(yield* browse(address))
        assert.strictEqual(sessionOf(yield* completed).sub, fakeSubject)
      }),
    ),
  )

  it.effect('an account other than the saved one is refused and the session is not replaced', () =>
    scene(
      Effect.fnUntraced(function* (fake) {
        const saved: PlanSession = { clientId: 'oaiapp_fake_1', hostId, sub: 'someone-else', email: null, tokens: null }
        const sign = yield* signInFor(fake)
        const { address, completed } = yield* sign.begin({ saved, differentAccount: false })
        yield* visit(yield* browse(address))
        yield* refusedWith(completed, 'other-account')
      }),
    ),
  )

  it.effect('a different account on request registers anew with the first name hint', () =>
    scene(
      Effect.fnUntraced(function* (fake) {
        const saved: PlanSession = { clientId: 'oaiapp_fake_1', hostId, sub: 'someone-else', email: null, tokens: null }
        const sign = yield* signInFor(fake)
        const { address, completed } = yield* sign.begin({ saved, differentAccount: true })
        assert.strictEqual(new URL(address).searchParams.get('client_id'), 'dynamic_agent_client')
        yield* visit(yield* browse(address))
        const session = sessionOf(yield* completed)
        assert.strictEqual(session.clientId, 'oaiapp_fake_1', 'the fake issues the first client id to this registration')
        assert.strictEqual(session.sub, fakeSubject)
      }),
    ),
  )
})

describe('the listener takes one answer', () => {
  it.effect('a request with a wrong state is refused with the failure page and neither ends nor changes the sign-in', () =>
    scene(
      Effect.fnUntraced(function* (fake) {
        const sign = yield* signInFor(fake)
        const { address, completed } = yield* sign.begin({ saved: null, differentAccount: false })
        const callback = yield* browse(address)
        const stray = yield* visit(callbackPart(callback, 'code=stray&state=not-the-pending-state&client_id=oaiapp_fake_1'))
        assert.strictEqual(stray.status, 400)
        assert.isTrue(yield* reachable(callback), 'the stray request leaves the listener open')
        yield* visit(callback)
        assert.strictEqual(sessionOf(yield* completed).sub, fakeSubject)
      }),
    ),
  )

  it.effect('a pasted address of another host is refused and the sign-in stays pending; the right address completes it', () =>
    scene(
      Effect.fnUntraced(function* (fake) {
        const sign = yield* signInFor(fake)
        const { address, completed } = yield* sign.begin({ saved: null, differentAccount: false })
        const callback = yield* browse(address)
        const other = callbackPart(callback, '').replace('127.0.0.1', 'localhost')
        const query = new URL(callback).search.slice(1)
        yield* refusedWith(sign.complete(`${other}${query}`), 'wrong-callback')
        yield* sign.complete(callback)
        assert.strictEqual(sessionOf(yield* completed).sub, fakeSubject)
      }),
    ),
  )

  it.effect('cancel closes the listener and the sign-in ends with no-sign-in', () =>
    scene(
      Effect.fnUntraced(function* (fake) {
        const sign = yield* signInFor(fake)
        const { address, completed } = yield* sign.begin({ saved: null, differentAccount: false })
        const callback = yield* browse(address)
        assert.isTrue(yield* reachable(callback), 'the listener answers while the sign-in is pending')
        yield* sign.cancel
        assert.isFalse(yield* reachable(callback), 'a request after cancel finds the listener closed')
        yield* refusedWith(completed, 'no-sign-in')
      }),
    ),
  )

  it.effect('the time limit closes the listener and the sign-in ends with no-sign-in', () =>
    scene(
      Effect.fnUntraced(function* (fake) {
        const sign = yield* signInFor(fake, { listenMillis: tenMinutes })
        const { address, completed } = yield* sign.begin({ saved: null, differentAccount: false })
        const callback = yield* browse(address)
        yield* TestClock.adjust(Duration.minutes(9))
        assert.isTrue(yield* reachable(callback), 'still open before the limit')
        yield* TestClock.adjust(Duration.minutes(2))
        yield* refusedWith(completed, 'no-sign-in')
        assert.isFalse(yield* reachable(callback), 'closed after the limit')
      }),
    ),
  )

  it.effect('a second sign-in ends the first: its listener closes and the second one answers', () =>
    scene(
      Effect.fnUntraced(function* (fake) {
        const sign = yield* signInFor(fake)
        const first = yield* sign.begin({ saved: null, differentAccount: false })
        const firstCallback = yield* browse(first.address)
        const second = yield* sign.begin({ saved: null, differentAccount: false })
        const secondCallback = yield* browse(second.address)
        assert.isFalse(yield* reachable(firstCallback), 'the first listener is closed')
        assert.isTrue(yield* reachable(secondCallback), 'the second listener answers')
        yield* visit(secondCallback)
        assert.strictEqual(sessionOf(yield* second.completed).sub, fakeSubject)
      }),
    ),
  )
})

describe('where a sign-in may go', () => {
  it.effect('an address other than OpenAI or a loopback one is refused as an unsupported host; loopback is allowed', () =>
    scene(
      Effect.fnUntraced(function* (fake) {
        yield* refusedWith(
          signInFor(fake, { endpoints: { auth: 'https://evil.example', api: 'https://evil.example' } }).pipe(
            Effect.flatMap(sign => sign.begin({ saved: null, differentAccount: false })),
          ),
          'unsupported-host',
        )
        const { address } = yield* (yield* signInFor(fake)).begin({ saved: null, differentAccount: false })
        assert.match(address, /^http:\/\/127\.0\.0\.1/u, 'the fake is loopback, so its address is allowed')
      }),
    ),
  )

  it.effect('a Cloudflare Worker refuses the sign-in as an unsupported host; any other runtime starts it', () =>
    scene(
      Effect.fnUntraced(function* (fake) {
        yield* refusedWith(
          signInFor(fake, { userAgent: 'Cloudflare-Workers' }).pipe(Effect.flatMap(sign => sign.begin({ saved: null, differentAccount: false }))),
          'unsupported-host',
        )
        const started = yield* (yield* signInFor(fake, { userAgent: 'Node.js/24' })).begin({ saved: null, differentAccount: false })
        assert.isTrue(started.address.length > 0)
      }),
    ),
  )
})

describe('what a sign-in follows', () => {
  it.effect('a token request answered with a 307 is not followed: the sign-in fails unavailable and the other server receives nothing', () =>
    scene(
      Effect.fnUntraced(function* (fake, other) {
        const sign = yield* signInFor(fake)
        const { address, completed } = yield* sign.begin({ saved: null, differentAccount: false })
        yield* visit(yield* browse(address))
        yield* refusedWith(completed, 'unavailable')
        assert.strictEqual(other.recorded.length, 0, 'the other server receives no request, so no code or verifier went there')
      }),
      other => ({ tokenRedirectTo: `${other.base}/api/accounts/oauth/token` }),
    ),
  )

  it.effect('a discovery document naming a token or key address on another origin fails before anything is sent there', () =>
    scene(
      Effect.fnUntraced(function* (fake, other) {
        const sign = yield* signInFor(fake)
        const { address, completed } = yield* sign.begin({ saved: null, differentAccount: false })
        yield* visit(yield* browse(address))
        const error = yield* refusedWith(completed, 'unsupported-host')
        assert.match(error.hint, /does not know this sign-in address/u, 'the hint says this version does not know the address')
        assert.strictEqual(other.recorded.length, 0, 'the other origin receives no request')
        assert.isFalse(
          fake.recorded.some(request => request.path === '/.well-known/jwks.json'),
          'the key set is not fetched from the named address',
        )
      }),
      other => ({ foreignBase: other.base }),
    ),
  )

  it.effect('a revocation address on another origin fails the sign-in before anything is sent there', () =>
    scene(
      Effect.fnUntraced(function* (fake, other) {
        const sign = yield* signInFor(fake)
        const { address, completed } = yield* sign.begin({ saved: null, differentAccount: false })
        yield* visit(yield* browse(address))
        yield* refusedWith(completed, 'unsupported-host')
        assert.strictEqual(other.recorded.length, 0, 'the revocation origin receives no request')
      }),
      other => ({ revocationBase: other.base }),
    ),
  )
})

describe('an answer that fails once it is taken', () => {
  it.effect('a code the token request refuses ends the sign-in: completed fails no-sign-in and the listener closes, without moving the clock', () =>
    scene(
      Effect.fnUntraced(function* (fake) {
        const sign = yield* signInFor(fake)
        const { address, completed } = yield* sign.begin({ saved: null, differentAccount: false })
        const callback = yield* browse(address)
        const answered = yield* visit(callback)
        assert.strictEqual(answered.status, 400, 'the failed sign-in answers with the failure page')
        yield* refusedWith(completed, 'no-sign-in')
        assert.isFalse(yield* reachable(callback), 'the listener is closed')
      }),
      { codeRefused: true },
    ),
  )

  it.effect('the same through the pasted address: complete fails no-sign-in and the listener closes', () =>
    scene(
      Effect.fnUntraced(function* (fake) {
        const sign = yield* signInFor(fake)
        const { address } = yield* sign.begin({ saved: null, differentAccount: false })
        const callback = yield* browse(address)
        yield* refusedWith(sign.complete(callback), 'no-sign-in')
        assert.isFalse(yield* reachable(callback), 'the listener is closed')
      }),
      { codeRefused: true },
    ),
  )
})

describe('a sign-in OpenAI gave that is not kept', () => {
  const refreshOf = (held: ReadonlyArray<HeldSignIn>) => held.map(({ clientId, refresh }) => [clientId, Redacted.value(refresh)])

  it.effect('is withdrawn when its ID token is refused, and a kept one is not', () =>
    Effect.gen(function* () {
      const refused: Array<HeldSignIn> = []
      yield* scene(
        Effect.fnUntraced(function* (fake) {
          const sign = yield* signInFor(fake, { withdrawn: refused })
          const { address, completed } = yield* sign.begin({ saved: null, differentAccount: false })
          yield* visit(yield* browse(address))
          yield* refusedWith(completed, 'bad-identity')
        }),
        { idToken: 'wrong-nonce' },
      )
      assert.deepStrictEqual(refreshOf(refused), [['oaiapp_fake_1', `${refreshMarker}-1`]])

      const kept: Array<HeldSignIn> = []
      yield* scene(
        Effect.fnUntraced(function* (fake) {
          const sign = yield* signInFor(fake, { withdrawn: kept })
          const { address, completed } = yield* sign.begin({ saved: null, differentAccount: false })
          yield* visit(yield* browse(address))
          yield* completed
        }),
      )
      assert.lengthOf(kept, 0)
    }),
  )

  it.effect('is withdrawn when another account signed in than the saved one', () =>
    scene(
      Effect.fnUntraced(function* (fake) {
        const withdrawn: Array<HeldSignIn> = []
        const saved: PlanSession = { clientId: 'oaiapp_fake_1', hostId, sub: 'someone-else', email: null, tokens: null }
        const sign = yield* signInFor(fake, { withdrawn })
        const { address, completed } = yield* sign.begin({ saved, differentAccount: false })
        yield* visit(yield* browse(address))
        yield* refusedWith(completed, 'other-account')
        assert.deepStrictEqual(refreshOf(withdrawn), [['oaiapp_fake_1', `${refreshMarker}-1`]])
      }),
    ),
  )

  it.effect('is withdrawn when the time limit ended the sign-in while a pasted answer was checked', () =>
    Effect.gen(function* () {
      const arrived = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const withdrawn: Array<HeldSignIn> = []
      const done = yield* Deferred.make<void>()
      yield* scene(
        Effect.fnUntraced(function* (fake) {
          const sign = yield* signInFor(fake, { withdrawn, listenMillis: 10_000, onWithdraw: Effect.asVoid(Deferred.succeed(done, undefined)) })
          const { address, completed } = yield* sign.begin({ saved: null, differentAccount: false })
          const attempt = yield* Effect.forkChild(Effect.flip(sign.complete(yield* browse(address))))
          yield* Deferred.await(arrived)
          yield* TestClock.adjust(Duration.seconds(11))
          yield* refusedWith(completed, 'no-sign-in')
          assert.strictEqual((yield* Fiber.join(attempt)).reason, 'no-sign-in', 'whoever pasted it is answered before OpenAI is')
          yield* Deferred.succeed(release, undefined)
          yield* Deferred.await(done)
          assert.deepStrictEqual(refreshOf(withdrawn), [['oaiapp_fake_1', `${refreshMarker}-1`]])
        }),
        { onCodeExchange: Deferred.succeed(arrived, undefined).pipe(Effect.andThen(Deferred.await(release))) },
      )
    }),
  )
})

describe('OpenAI does not answer', () => {
  const heldExchange = Effect.gen(function* () {
    const arrived = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()

    return { arrived, release, options: { onCodeExchange: Deferred.succeed(arrived, undefined).pipe(Effect.andThen(Deferred.await(release))) } }
  })

  it.effect('a request that hangs ends the sign-in as unavailable after thirty seconds', () =>
    Effect.gen(function* () {
      const { arrived, release, options } = yield* heldExchange
      yield* scene(
        Effect.fnUntraced(
          function* (fake) {
            const sign = yield* signInFor(fake)
            const { address } = yield* sign.begin({ saved: null, differentAccount: false })
            const callback = yield* browse(address)
            const attempt = yield* Effect.forkChild(Effect.flip(sign.complete(callback)))
            yield* Deferred.await(arrived)
            yield* TestClock.adjust(Duration.seconds(31))
            assert.strictEqual((yield* Fiber.join(attempt)).reason, 'unavailable')
            assert.isFalse(yield* reachable(callback), 'the listener is closed')
          },
          Effect.ensuring(Deferred.succeed(release, undefined)),
        ),
        options,
      )
    }),
  )

  it.effect('cancel ends at once while the browser’s answer is still checked, and a sign-in OpenAI gives after it is withdrawn', () =>
    Effect.gen(function* () {
      const { arrived, release, options } = yield* heldExchange
      const withdrawn: Array<HeldSignIn> = []
      const done = yield* Deferred.make<void>()
      yield* scene(
        Effect.fnUntraced(
          function* (fake) {
            const sign = yield* signInFor(fake, { withdrawn, onWithdraw: Effect.asVoid(Deferred.succeed(done, undefined)) })
            const { address } = yield* sign.begin({ saved: null, differentAccount: false })
            const callback = yield* browse(address)
            const shown = yield* Effect.forkChild(visit(callback))
            yield* Deferred.await(arrived)
            yield* sign.cancel
            assert.isFalse(yield* reachable(callback), 'the listener is closed')
            assert.include((yield* Fiber.join(shown)).text, 'did not complete')
            yield* Deferred.succeed(release, undefined)
            yield* Deferred.await(done)
            assert.deepStrictEqual(
              withdrawn.map(({ refresh }) => Redacted.value(refresh)),
              [`${refreshMarker}-1`],
            )
          },
          Effect.ensuring(Deferred.succeed(release, undefined)),
        ),
        options,
      )
    }),
  )
})

describe('two sign-ins started at once', () => {
  it.effect('exactly one listener is left open, and it is the one that completes the sign-in', () =>
    scene(
      Effect.fnUntraced(function* (fake) {
        const sign = yield* signInFor(fake)
        const started = yield* Effect.all([sign.begin({ saved: null, differentAccount: false }), sign.begin({ saved: null, differentAccount: false })], {
          concurrency: 'unbounded',
        })
        const open: Array<boolean> = []
        for (const { address } of started) open.push(yield* reachable(new URL(address).searchParams.get('redirect_uri') ?? ''))
        assert.strictEqual(open.filter(Boolean).length, 1, 'exactly one listener answers')
        const live = started[open.indexOf(true)]
        assert.isDefined(live)
        yield* visit(yield* browse(live.address))
        assert.strictEqual(sessionOf(yield* live.completed).sub, fakeSubject)
      }),
    ),
  )
})

describe('a callback whose Host is not the listener', () => {
  it.effect('a raw request with a foreign Host and the right state and code is refused 400, and the sign-in stays pending and completes', () =>
    scene(
      Effect.fnUntraced(function* (fake) {
        const sign = yield* signInFor(fake)
        const { address, completed } = yield* sign.begin({ saved: null, differentAccount: false })
        const callback = yield* browse(address)
        const target = new URL(callback)
        const status = yield* rawStatus(Number(target.port), `${target.pathname}${target.search}`, 'evil.example')
        assert.strictEqual(status, 400, 'a foreign Host is refused')
        assert.isTrue(yield* reachable(callback), 'the listener stays open')
        const answered = yield* visit(callback)
        assert.strictEqual(answered.status, 200, 'the right address still completes the sign-in')
        assert.strictEqual(sessionOf(yield* completed).sub, fakeSubject)
      }),
    ),
  )

  it.effect('a pasted answer is checked to its end when whoever pasted it leaves: the sign-in completes and the listener closes', () =>
    Effect.gen(function* () {
      const arrived = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      return yield* scene(
        Effect.fnUntraced(function* (fake) {
          const sign = yield* signInFor(fake)
          const { address, completed } = yield* sign.begin({ saved: null, differentAccount: false })
          const callback = yield* browse(address)
          const attempt = yield* Effect.forkChild(sign.complete(callback))
          yield* Effect.raceFirst(
            Deferred.await(arrived),
            Fiber.await(attempt).pipe(Effect.andThen(Effect.die('the pasted answer ended before its answer was checked'))),
          )
          yield* Fiber.interrupt(attempt)
          yield* Deferred.succeed(release, undefined)
          assert.strictEqual(sessionOf(yield* completed).sub, fakeSubject)
          assert.isFalse(yield* reachable(callback), 'the listener is closed')
        }),
        { onCodeExchange: Deferred.succeed(arrived, undefined).pipe(Effect.andThen(Deferred.await(release))) },
      )
    }),
  )

  it.effect('the largest token lifetime the wire allows still gives a finite, whole expiry', () =>
    scene(
      Effect.fnUntraced(function* (fake) {
        const sign = yield* signInFor(fake)
        const { address, completed } = yield* sign.begin({ saved: null, differentAccount: false })
        yield* visit(yield* browse(address))
        const session = sessionOf(yield* completed)
        const expiresAt = session.tokens?.expiresAt ?? Number.NaN
        assert.isTrue(Number.isFinite(expiresAt), 'the expiry is finite')
        assert.isTrue(Number.isInteger(expiresAt), 'the expiry is a whole number')
        assert.isAbove(expiresAt, fakeNowSeconds * 1000)
      }),
      { expiresIn: Number.MAX_SAFE_INTEGER },
    ),
  )
})

describe('what a sign-in sends', () => {
  it.effect('every request we make names only our client, and the token request carries the exchange fields only', () =>
    scene(
      Effect.fnUntraced(function* (fake) {
        const sign = yield* signInFor(fake)
        const { address, completed } = yield* sign.begin({ saved: null, differentAccount: false })
        yield* visit(yield* browse(address))
        yield* completed
        const ours = fake.recorded.filter(request => request.path !== '/api/accounts/authorize')
        assert.isAbove(ours.length, 0)
        for (const request of ours) assert.match(request.headers['user-agent'] ?? '', /^notrecode\/\S+$/u, `${request.path} names our client`)
        const exchange = ours.find(request => request.path === '/api/accounts/oauth/token')
        assert.isDefined(exchange)
        const form = new URLSearchParams(exchange?.body ?? '')
        assert.strictEqual(form.get('grant_type'), 'authorization_code')
        assert.strictEqual(form.get('client_id'), 'oaiapp_fake_1')
        assert.isNotNull(form.get('code_verifier'))
        assert.isNull(form.get('scope'), 'the exchange names no scope')
        assert.isNull(form.get('client_secret'), 'there is no client secret')
      }),
    ),
  )
})
