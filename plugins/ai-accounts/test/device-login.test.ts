import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { Duration, Effect, Fiber, FileSystem, Option, Path, Ref, Schedule, Stream } from 'effect'
import {
  deviceLogin,
  deviceLoginEnvironment,
  deviceLoginShapes,
  type DeviceChallenge,
  type DeviceLoginEvent,
  type DeviceLoginFailed,
  type DeviceLoginResult,
} from '../src/device-login.ts'

/**
 * Signing one provider in on the target's own official CLI, through the device-code flow it documents: the challenge is
 * the only thing that leaves the child, the record that the login happened comes from the CLI's own status command (or
 * its recorded exit where it has none), and no code, token or line of CLI output reaches an event, a message or a hint.
 * The fixture stands where the trusted configured binary stands, so every test here runs the real adapter through the
 * real spawner and no test ever contacts a provider.
 */

/** The code the fixture prints. It is not a secret (a person reads it off a screen), but nothing but the event carries it. */
const fixtureCode = 'WXYZ-2345'

/** A token-like run a CLI might print: no typed event, message, hint or inspect may ever carry it. */
const tokenSentinel = 'gho_SENTINELmustnotleak0123456789'

/**
 * What an inherited shell would hold for each provider: each one authenticates the CLI another way than the device grant,
 * so none may ever reach it. The fixture refuses every one of them, whichever provider it was started for.
 */
const ambientCredentials = {
  claude: [['ANTHROPIC_API_KEY', 'ambient-anthropic-key-must-not-reach-the-cli']],
  codex: [
    ['OPENAI_API_KEY', 'ambient-openai-key-must-not-reach-the-cli'],
    ['CODEX_API_KEY', 'ambient-codex-key-must-not-reach-the-cli'],
  ],
  copilot: [
    ['COPILOT_GITHUB_TOKEN', 'ambient-copilot-token-must-not-reach-the-cli'],
    ['GH_TOKEN', 'ambient-gh-token-must-not-reach-the-cli'],
    ['GITHUB_TOKEN', 'ambient-github-token-must-not-reach-the-cli'],
  ],
} as const

/**
 * The credentials another provider's CLI reads, unset for one login: the adapter scrubs only its own provider's, and the
 * fixture refuses every one, so a host that exports one (a CI runner's `GITHUB_TOKEN`) must not decide the outcome.
 */
const foreignCredentials = (provider: keyof typeof ambientCredentials): ReadonlyArray<readonly [string, undefined]> =>
  Object.entries(ambientCredentials)
    .filter(([owner]) => owner !== provider)
    .flatMap(([, entries]) => entries.map(([name]) => [name, undefined] as const))

/** Sets (or, for `undefined`, unsets) variables for one scope and puts them back: the child inherits them, and no later test sees them. */
const withEnvironment = <A, E, R>(entries: ReadonlyArray<readonly [string, string | undefined]>, effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      const saved = entries.map(([name]) => [name, globalThis.process.env[name]] as const)
      for (const [name, value] of entries) {
        if (value === undefined) delete globalThis.process.env[name]
        else globalThis.process.env[name] = value
      }
      return saved
    }),
    () => effect,
    saved =>
      Effect.sync(() => {
        for (const [name, value] of saved) {
          if (value === undefined) delete globalThis.process.env[name]
          else globalThis.process.env[name] = value
        }
      }),
  )

interface LoginOptions {
  readonly provider: 'claude' | 'codex' | 'copilot'
  readonly mode: string
  readonly deadline?: Duration.Input
  /** The home the fixture insists the adapter pinned; the fresh temporary profile unless a test says otherwise. */
  readonly expectHome?: string
}

/**
 * The real adapter over the real spawner, with a fresh profile home per call: the fixture refuses an undocumented argv,
 * a home other than the pinned one or an inherited credential, so an answer proves all three reached the child.
 */
const login = (options: LoginOptions) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const root = yield* fs.makeTempDirectoryScoped({ prefix: `notrecode-${options.provider}-device-` }).pipe(Effect.orDie)
    const profileDir = path.join(root, 'profile')
    yield* fs.makeDirectory(profileDir).pipe(Effect.orDie)
    const events = yield* Ref.make<ReadonlyArray<DeviceLoginEvent>>([])
    const outcome = yield* withEnvironment(
      [
        ['FAKE_DEVICE_LOGIN_MODE', options.mode],
        ['FAKE_DEVICE_LOGIN_EXPECT_HOME', options.expectHome ?? profileDir],
        ['FAKE_DEVICE_LOGIN_CODE', fixtureCode],
        ['FAKE_DEVICE_LOGIN_SENTINEL', tokenSentinel],
        ...foreignCredentials(options.provider),
        ...ambientCredentials[options.provider],
      ],
      deviceLogin({
        provider: options.provider,
        binary: new URL('./fixtures/fake-device-login.mjs', import.meta.url).pathname,
        profileDir,
        spawner,
        deadline: options.deadline ?? '10 seconds',
        onEvent: event => Ref.update(events, recorded => [...recorded, event]),
      }),
    ).pipe(Effect.result)

    return { outcome, events: yield* Ref.get(events), profileDir }
  }).pipe(Effect.scoped)

/** A login with the fixture's own environment, over this machine's real platform services. */
const run = (options: LoginOptions) => login(options).pipe(Effect.provide(NodeServices.layer))

/**
 * Every live process this test process started that runs the fixture: a login cut short leaves nothing here. Keyed on the
 * parent, so a concurrent run of the same fixture in another process never counts.
 */
const fixtureChildren = Effect.gen(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const handle = yield* spawner.spawn(ChildProcess.make('ps', ['-A', '-o', 'pid=,ppid=,args='], { stdin: 'ignore' }))
  const [code, out] = yield* Effect.all([handle.exitCode, Stream.mkString(Stream.decodeText(handle.stdout))], {
    concurrency: 'unbounded',
  })
  if (Number(code) !== 0) return yield* Effect.die(`ps exited ${code}`)

  return out
    .split('\n')
    .filter(line => line.includes('fake-device-login.mjs'))
    .filter(line => line.trim().split(/\s+/)[1] === String(globalThis.process.pid))
}).pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie)

/** Real-clock wait for a claim about the process table (10 ms apart, 5 s cap): the assertion waits for the claim. */
const eventually = <A>(read: Effect.Effect<A>, done: (value: A) => boolean, claim: string) =>
  read.pipe(
    Effect.repeat({ until: done, schedule: Schedule.spaced(Duration.millis(10)) }),
    Effect.timeoutOption(Duration.seconds(5)),
    Effect.flatMap(result => (Option.isSome(result) ? Effect.succeed(result.value) : Effect.sync(() => assert.fail(claim)))),
  )

describe('the device challenge shapes the supported official CLIs print', () => {
  it('reads one documented page and one bounded uppercase code per provider, and nothing else', () => {
    assert.strictEqual(deviceLoginShapes.codex.flag, '--device-auth')
    assert.strictEqual(deviceLoginShapes.codex.verificationUri, 'https://auth.openai.com/codex/device')
    assert.strictEqual(deviceLoginShapes.copilot.flag, '--device-code')
    assert.strictEqual(deviceLoginShapes.copilot.verificationUri, 'https://github.com/login/device')
    for (const shape of [deviceLoginShapes.codex, deviceLoginShapes.copilot]) {
      assert.isTrue(shape.code.test('ABCD-EFGH'))
      assert.isTrue(shape.code.test('1A2B-3C4D'))
      // Lowercase words, a code cut short and a long word are not a device code.
      assert.isFalse(shape.code.test('abcd-efgh'))
      assert.isFalse(shape.code.test('ABC'))
      assert.isFalse(shape.code.test('MERCHANTABILITY'))
    }
  })

  it('selects each provider profile by its own variable and scrubs the credentials that outrank a device login', () => {
    assert.deepStrictEqual(deviceLoginEnvironment('codex', '/p/codex'), { CODEX_HOME: '/p/codex', OPENAI_API_KEY: null, CODEX_API_KEY: null })
    assert.deepStrictEqual(deviceLoginEnvironment('copilot', '/p/copilot'), {
      COPILOT_HOME: '/p/copilot',
      COPILOT_GITHUB_TOKEN: null,
      GH_TOKEN: null,
      GITHUB_TOKEN: null,
    })
  })
})

describe('a provider is signed in on its own official CLI, and only a challenge plus its record proves it', () => {
  it.live('reads a challenge split across writes and confirms the login through the CLI’s own status command', () =>
    Effect.gen(function* () {
      const { outcome, events } = yield* run({ provider: 'codex', mode: 'split' })
      assert.isTrue(outcome._tag === 'Success', 'the fixture refuses an undocumented argv, a foreign home or an ambient credential')
      if (outcome._tag !== 'Success') return
      const challenge: DeviceChallenge = outcome.success.challenge
      assert.deepStrictEqual(challenge, {
        provider: 'codex',
        verificationUri: 'https://auth.openai.com/codex/device',
        userCode: fixtureCode,
        expiresInMinutes: 15,
      })
      const result: DeviceLoginResult = outcome.success
      assert.strictEqual(result.confirmed, 'status')
      assert.strictEqual(result.method, 'chatgpt')
      // The challenge arrives as its own typed event, before the login is proven; no line of output is an event.
      assert.deepStrictEqual(
        events.map(event => event._tag),
        ['Awaiting', 'Challenge'],
      )
      assert.notInclude(JSON.stringify(events), 'SENTINELmustnotleak')
    }),
  )

  it.live('accepts the recorded exit where the CLI has no status command, and only after a challenge', () =>
    Effect.gen(function* () {
      const { outcome, events } = yield* run({ provider: 'copilot', mode: 'recorded' })
      assert.isTrue(outcome._tag === 'Success')
      if (outcome._tag !== 'Success') return
      assert.strictEqual(outcome.success.challenge.verificationUri, 'https://github.com/login/device')
      assert.strictEqual(outcome.success.confirmed, 'recorded')
      assert.deepStrictEqual(
        events.map(event => event._tag),
        ['Awaiting', 'Challenge'],
      )
    }),
  )

  it.live('refuses a page outside the documented flow, and never hands the challenge to a caller', () =>
    Effect.gen(function* () {
      const { outcome, events } = yield* run({ provider: 'codex', mode: 'malformed-url' })
      assert.isTrue(outcome._tag === 'Failure')
      if (outcome._tag !== 'Failure') return
      assert.strictEqual(outcome.failure.reason, 'malformed-url')
      assert.deepStrictEqual(
        events.map(event => event._tag),
        ['Awaiting'],
      )
      assert.notInclude(JSON.stringify(outcome.failure), 'SECRETmustnotleak')
    }),
  )

  it.live('bounds an oversized answer instead of keeping it', () =>
    Effect.gen(function* () {
      const { outcome } = yield* run({ provider: 'codex', mode: 'oversized' })
      assert.isTrue(outcome._tag === 'Failure')
      if (outcome._tag !== 'Failure') return
      assert.strictEqual(outcome.failure.reason, 'oversized')
    }),
  )

  it.live('maps an expired code and a refusal to their own sanitized outcomes, never to the CLI’s own text', () =>
    Effect.gen(function* () {
      const expired = yield* run({ provider: 'codex', mode: 'expired' })
      assert.isTrue(expired.outcome._tag === 'Failure')
      if (expired.outcome._tag === 'Failure') {
        assert.strictEqual(expired.outcome.failure.reason, 'expired')
        assert.notInclude(expired.outcome.failure.message, 'SENTINELmustnotleak')
        assert.notInclude(expired.outcome.failure.hint, 'SENTINELmustnotleak')
        // A challenge did reach the owner before the code expired: the event stands, the login does not.
        assert.deepStrictEqual(
          expired.events.map(event => event._tag),
          ['Awaiting', 'Challenge'],
        )
      }
      const declined = yield* run({ provider: 'codex', mode: 'declined' })
      assert.isTrue(declined.outcome._tag === 'Failure')
      if (declined.outcome._tag === 'Failure') assert.strictEqual(declined.outcome.failure.reason, 'declined')
    }),
  )

  it.live('does not treat a clean exit as a login: no challenge, or a signed-out status, is a refusal', () =>
    Effect.gen(function* () {
      const absent = yield* run({ provider: 'codex', mode: 'no-challenge' })
      assert.isTrue(absent.outcome._tag === 'Failure')
      if (absent.outcome._tag === 'Failure') {
        assert.strictEqual(absent.outcome.failure.reason, 'no-challenge')
        // The recovery path is the command a person runs, not a dead end.
        assert.include(absent.outcome.failure.hint, 'codex login --device-auth')
      }
      const signedOut = yield* run({ provider: 'codex', mode: 'no-confirm' })
      assert.isTrue(signedOut.outcome._tag === 'Failure')
      if (signedOut.outcome._tag === 'Failure') assert.strictEqual(signedOut.outcome.failure.reason, 'unconfirmed')
    }),
  )

  it.live('states that a provider whose official CLI has no device flow cannot sign in this way', () =>
    Effect.gen(function* () {
      const { outcome, events } = yield* run({ provider: 'claude', mode: 'split' })
      assert.isTrue(outcome._tag === 'Failure')
      if (outcome._tag !== 'Failure') return
      const refusal: DeviceLoginFailed = outcome.failure
      assert.strictEqual(refusal.reason, 'unsupported')
      assert.include(refusal.hint, 'notre accounts sign-in')
      assert.deepStrictEqual(events, [])
    }),
  )

  it.live('proves the fixture checks bite: a home the adapter was not told to use is refused', () =>
    Effect.gen(function* () {
      const { outcome } = yield* run({ provider: 'codex', mode: 'split', expectHome: '/nonexistent/pinned-home' })
      assert.isTrue(outcome._tag === 'Failure')
      // The CLI refuses the wrong home, so no challenge forms and the login cannot be mistaken for a sign-in.
      if (outcome._tag === 'Failure') assert.strictEqual(outcome.failure.reason, 'nonzero')
    }),
  )

  it.live(
    'kills a CLI that never answers at its deadline, and leaves no process behind',
    () =>
      Effect.gen(function* () {
        const { outcome } = yield* run({ provider: 'codex', mode: 'hang', deadline: '400 millis' })
        assert.isTrue(outcome._tag === 'Failure')
        if (outcome._tag === 'Failure') assert.strictEqual(outcome.failure.reason, 'timed-out')
        yield* eventually(fixtureChildren, rows => rows.length === 0, 'the CLI outlived the login deadline')
      }),
    // The fixture answers a signal, not the clock: this block covers spawning `node`, `ps` and the kill.
    15_000,
  )

  it.live(
    'kills the CLI when the login is interrupted while the owner is deciding',
    () =>
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(run({ provider: 'codex', mode: 'hang', deadline: '60 seconds' }))
        yield* eventually(fixtureChildren, rows => rows.length > 0, 'the CLI never started')
        yield* Fiber.interrupt(fiber)
        yield* eventually(fixtureChildren, rows => rows.length === 0, 'the CLI outlived the interrupt')
      }),
    15_000,
  )
})
