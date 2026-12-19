import { assert, describe, it } from '@effect/vitest'
import { Context, Deferred, Duration, Effect, Layer, Option } from 'effect'
import { Runtime, server } from '../src/index.ts'
import { environment, platform, scratch } from './harness.ts'

/**
 * A successor that binds another host than the server it replaces (the pair screen's Wi-Fi press moves a loopback serve
 * to the LAN): macOS lets a wildcard or other-family bind share the port with the old listener, so a handoff that asks
 * only on EADDRINUSE never asked, and both servers kept serving.
 */
const booted = (options: { readonly host: string; readonly port?: number; readonly ask?: Effect.Effect<void> }) =>
  Effect.gen(function* () {
    const dirs = yield* scratch
    yield* dirs.writeJson(dirs.installationFile, {
      server: { port: 0, tokens: [{ token: 'secret:OWNER', participant: { id: 'owner', kind: 'human' } }] },
    })
    const context = yield* Layer.build(
      server({
        project: dirs.project,
        pluginLoad: 'off',
        server: {
          host: options.host,
          port: options.port,
          handoff: options.ask === undefined ? undefined : { ask: options.ask, within: Duration.seconds(5) },
        },
      }).pipe(Layer.provide(environment({ NOTRECODE_HOME: dirs.home, NOTRECODE_SECRET_OWNER: 'owner-token-7d2a' }))),
    )

    return Context.get(context, Runtime)
  })

describe('a takeover on another host', () => {
  it.live(
    'asks the server it replaces to let go even when its own bind did not collide',
    () =>
      Effect.gen(function* () {
        const previous = yield* booted({ host: '127.0.0.1' })
        const port = Number(new URL(Option.getOrThrow(yield* previous.address).url).port)
        const asked = yield* Deferred.make<void>()
        yield* booted({ host: '::1', port, ask: Deferred.succeed(asked, undefined).pipe(Effect.andThen(previous.release)) })
        assert.isTrue(yield* Deferred.isDone(asked), 'the successor never asked the old server to let go, so both kept serving')
      }).pipe(Effect.scoped, Effect.provide(platform)),
    // It boots the server profile twice.
    40_000,
  )
})
