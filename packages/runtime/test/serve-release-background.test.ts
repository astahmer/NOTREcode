import { assert, describe, it } from '@effect/vitest'
import { chatBridgeServe } from '@notrecode/chat-bridge/contracts'
import { contribute } from '@notrecode/kernel/contribution'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { PluginControl, type PluginControlShape } from '@notrecode/runtime-contracts/services'
import { triggersRun } from '@notrecode/triggers/contracts'
import { Deferred, Duration, Effect, Layer, Option, Stream } from 'effect'
import { FetchHttpClient, HttpClient, HttpClientRequest } from 'effect/http'
import { operationsList, Runtime, server } from '../src/index.ts'
import { environment, platform, scratch, shoutPlugin } from './harness.ts'

/**
 * A `notre serve` that handed its port to a successor keeps its kernel to finish its runs, and keeps the trigger supervisor,
 * the chat listener and the relay connection until the successor passed its probation (`stopBackground`): a draining
 * server that kept them past that would fire schedules and answer chat messages twice, and one that dropped them at the
 * handoff would serve on without them after a rollback (plans/03-harness.md, zero-downtime restart).
 */
type Signals = { readonly started: Deferred.Deferred<void>; readonly stopped: Deferred.Deferred<void> }

const watched = (signals: Signals) =>
  Stream.unwrap(Effect.as(Deferred.succeed(signals.started, undefined), Stream.never)).pipe(Stream.ensuring(Deferred.succeed(signals.stopped, undefined)))

const backgroundPlugin = (options: { readonly chat: Signals; readonly triggers: Signals }) =>
  definePlugin({
    id: 'fixture-background',
    version: '1.0.0',
    operations: [chatBridgeServe, triggersRun],
    setup: Effect.succeed([
      contribute(chatBridgeServe).impl({ name: 'fixture-chat-listener', run: () => watched(options.chat) }),
      contribute(triggersRun).impl({ name: 'fixture-trigger-supervisor', overrides: ['triggers/supervisor'], run: () => watched(options.triggers) }),
    ]),
  })

/** Hands the test the `PluginControl` plugins get, the way the plugin manager reads whether its process still serves. */
const controlPlugin = (control: Deferred.Deferred<PluginControlShape>) =>
  definePlugin({
    id: 'fixture-control',
    version: '1.0.0',
    setup: Effect.flatMap(PluginControl, shape => Effect.as(Deferred.succeed(control, shape), [])),
  })

const signals = Effect.all({ started: Deferred.make<void>(), stopped: Deferred.make<void>() })

const stoppedWithin = (signal: Signals) => Deferred.await(signal.stopped).pipe(Effect.timeoutOption(Duration.seconds(5)))

const served = <A, E>(
  body: (input: {
    readonly chat: Signals
    readonly triggers: Signals
    readonly control: Deferred.Deferred<PluginControlShape>
    readonly holding: Deferred.Deferred<void>
    readonly letGo: Deferred.Deferred<void>
  }) => Effect.Effect<A, E, Runtime | Kernel>,
) =>
  Effect.gen(function* () {
    const dirs = yield* scratch
    yield* dirs.writeJson(dirs.installationFile, {
      server: { port: 0, tokens: [{ token: 'secret:OWNER', participant: { id: 'owner', kind: 'human' } }], expose: ['@default', 'fixture.step'] },
    })
    const chat = yield* signals
    const triggers = yield* signals
    const control = yield* Deferred.make<PluginControlShape>()
    // `fixture.step` on the word `hold` answers only once the test lets it go: a call left on an operation that runs for hours.
    const holding = yield* Deferred.make<void>()
    const letGo = yield* Deferred.make<void>()
    const held = shoutPlugin({ hold: Effect.andThen(Deferred.succeed(holding, undefined), Deferred.await(letGo)), executed: () => Effect.void })
    return yield* body({ chat, triggers, control, holding, letGo }).pipe(
      Effect.provide(
        server({ project: dirs.project, pluginLoad: 'off', plugins: [backgroundPlugin({ chat, triggers }), controlPlugin(control), held] }).pipe(
          Layer.provide(environment({ NOTRECODE_HOME: dirs.home, NOTRECODE_SECRET_OWNER: 'owner-token-7d2a' })),
        ),
      ),
    )
  }).pipe(Effect.scoped, Effect.provide(platform))

describe('a served runtime handing its port over', () => {
  it.live(
    'keeps its triggers and chat listener through the release, and stops them only once the successor is trusted',
    () =>
      served(({ chat, triggers }) =>
        Effect.gen(function* () {
          const runtime = yield* Runtime
          yield* Deferred.await(chat.started)
          yield* Deferred.await(triggers.started)
          yield* runtime.release
          assert.isFalse(yield* Deferred.isDone(triggers.stopped), 'the trigger supervisor stopped at the release: a rollback would serve on without it')
          yield* runtime.stopBackground
          assert.isTrue(Option.isSome(yield* stoppedWithin(chat)), 'the chat listener still runs once the successor is trusted')
          assert.isTrue(Option.isSome(yield* stoppedWithin(triggers)), 'the trigger supervisor still runs once the successor is trusted')
          const listed = yield* (yield* Kernel).invoke(operationsList, {})
          assert.isAbove(listed.operations.length, 0, 'the kernel keeps serving the runs it finishes')
        }),
      ),
    // It boots the server profile once.
    30_000,
  )

  it.live(
    'a successor that dies during probation leaves the old server serving with its triggers still running',
    () =>
      served(({ triggers }) =>
        Effect.gen(function* () {
          const runtime = yield* Runtime
          yield* Deferred.await(triggers.started)
          yield* runtime.release
          // The successor died within probation: the old server binds the address again and serves on.
          const rebound = yield* runtime.rebind
          assert.isTrue(Option.isSome(rebound), 'the released address binds again')
          assert.isFalse(yield* Deferred.isDone(triggers.stopped), 'the rolled-back server lost its trigger supervisor')
          yield* runtime.startBackground
          assert.isFalse(yield* Deferred.isDone(triggers.stopped), 'starting the background again replaced the running supervisor')
        }),
      ),
    // It boots the server profile once.
    30_000,
  )

  it.live(
    'lets the port go without waiting for a call still running, so the handover after it is not held up',
    () =>
      served(({ holding, letGo }) =>
        Effect.gen(function* () {
          const runtime = yield* Runtime
          const url = Option.getOrThrow(runtime.server).url
          const client = yield* HttpClient.HttpClient
          yield* client
            .execute(
              HttpClientRequest.post(`${url}/invoke/fixture.step`).pipe(
                HttpClientRequest.bodyText(JSON.stringify({ text: 'hold' }), 'application/json'),
                HttpClientRequest.setHeader('authorization', 'Bearer owner-token-7d2a'),
              ),
            )
            .pipe(Effect.ignore, Effect.forkChild)
          yield* Deferred.await(holding)
          // 2026-12-20 00:28: a handed-off server hung here for 30 min, still attached to every warm session, while its
          // successor waited for it to exit before adopting its runs.
          const released = yield* runtime.release.pipe(Effect.timeoutOption(Duration.seconds(5)))
          assert.isTrue(Option.isSome(released), 'the release waited on a call that never ends')
          assert.isTrue(Option.isSome(yield* runtime.rebind), 'the released address binds again while the call still runs')
          yield* Deferred.succeed(letGo, undefined)
        }).pipe(Effect.provide(FetchHttpClient.layer)),
      ),
    // It boots the server profile once.
    30_000,
  )

  it.live(
    'tells plugins it no longer holds the address from the release on, and holds it again after a rollback',
    () =>
      served(({ control }) =>
        Effect.gen(function* () {
          const runtime = yield* Runtime
          const plugins = yield* Deferred.await(control)
          assert.isTrue(yield* plugins.holdsAddress, 'a serving runtime said it does not hold its address')
          yield* runtime.release
          // 2026-12-19 06:50: a handed-off server kept following lands and restarted the server over its successor.
          assert.isFalse(yield* plugins.holdsAddress, 'a handed-off runtime still said it holds the address')
          yield* runtime.rebind
          assert.isTrue(yield* plugins.holdsAddress, 'a rolled-back runtime said it does not hold the address it bound again')
        }),
      ),
    // It boots the server profile once.
    30_000,
  )
})
