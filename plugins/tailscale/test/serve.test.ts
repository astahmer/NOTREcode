import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { definePlugin } from '@notrecode/kernel/plugin'
import { configResolve } from '@notrecode/runtime-contracts/config-resolve'
import { Effect, FileSystem, Option, Path, Schema } from 'effect'
import { makeTailscalePlugin, tailscaleServeStart, tailscaleServeStatus, tailscaleServeStop } from '@notrecode/tailscale'
import { fakeTailscale } from './fake-tailscale.ts'

/**
 * `tailscale serve` for `notre serve` only: the status every channel reads, start that refuses a port somebody else uses,
 * and stop that removes nothing but our own entry. The fake binary records every argv, so the "never funnel" rule is
 * checked against what really ran. Fixtures are synthetic (`box-a.tail0000.ts.net`, `100.64.0.x`).
 */

const fixture = (name: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    return yield* fs.readFileString(yield* path.fromFileUrl(new URL(`./fixtures/${name}`, import.meta.url)))
  })

/** `config.resolve`, answered by a fixture: `server.port` is the port this installation's `notre serve` listens on. */
const configFixture = (serverPort: number | undefined) =>
  definePlugin({
    id: 'config-fixture',
    version: '1.0.0',
    operations: [configResolve],
    setup: Effect.succeed([
      contribute(configResolve).impl({
        name: 'fixture',
        run: input =>
          Effect.succeed({
            key: input.key,
            value: input.key === 'server.port' ? (serverPort ?? null) : null,
            source: 'installation' as const,
            apply: 'live' as const,
            threadScoped: false,
          }),
      }),
    ]),
  })

const ServeRefusal = Schema.Union([
  Schema.Struct({
    _tag: Schema.Literal('TailscaleUnavailable'),
    reason: Schema.Literals(['not-installed', 'not-connected', 'permission', 'https', 'timeout', 'failed']),
    message: Schema.String,
    hint: Schema.String,
  }),
  Schema.Struct({
    _tag: Schema.Literal('ServePortInUse'),
    httpsPort: Schema.Int,
    target: Schema.String,
    message: Schema.String,
    hint: Schema.String,
  }),
  Schema.Struct({
    _tag: Schema.Literal('ServeNotOurs'),
    httpsPort: Schema.Int,
    target: Schema.NullOr(Schema.String),
    message: Schema.String,
    hint: Schema.String,
  }),
  Schema.Struct({ _tag: Schema.Literal('ServeNotServing'), message: Schema.String, hint: Schema.String }),
])

/** The typed refusal of a serve call, decoded from what the kernel answered: no cast, and a success is a test bug. */
const refusalOf = <A>(effect: Effect.Effect<A, unknown>) =>
  Effect.gen(function* () {
    const failure = yield* Effect.flip(effect)

    const decoded = Schema.decodeUnknownOption(ServeRefusal)(failure)
    return Option.isSome(decoded) ? decoded.value : yield* Effect.die(`expected a serve refusal, got ${String(failure)}`)
  })

const kernelOf = (options: { readonly binary: string; readonly serverPort: number | undefined }) =>
  makeKernel([configFixture(options.serverPort), makeTailscalePlugin({ binary: options.binary, timeoutSeconds: 5 })])

const invoked = (calls: ReadonlyArray<ReadonlyArray<string>>) => calls.map(call => call.join(' '))

describe('tailscale serve', () => {
  it.live('reports every HTTPS entry and marks the one that proxies this notreserve port', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fake = yield* fakeTailscale({ serveStatus: yield* fixture('serve-status.json') })
        const kernel = yield* kernelOf({ binary: fake.binary, serverPort: 7340 })
        const answer = yield* kernel.invoke(tailscaleServeStatus, {})
        assert.deepStrictEqual(answer.entries, [
          { httpsPort: 443, url: 'https://box-a.tail0000.ts.net', target: 'http://127.0.0.1:3443', mine: false },
          { httpsPort: 8444, url: 'https://box-a.tail0000.ts.net:8444', target: 'http://127.0.0.1:7340', mine: true },
        ])
        assert.isFalse(answer.funnelOn)
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  )

  it.live('start refuses an HTTPS port that already proxies another target and changes nothing', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fake = yield* fakeTailscale({ status: yield* fixture('status.json'), serveStatus: yield* fixture('serve-status.json') })
        const kernel = yield* kernelOf({ binary: fake.binary, serverPort: 7340 })
        const failure = yield* refusalOf(kernel.invoke(tailscaleServeStart, { httpsPort: 443 }))
        if (failure._tag !== 'ServePortInUse') return yield* Effect.die(`expected ServePortInUse, got ${failure._tag}`)
        assert.strictEqual(failure.httpsPort, 443)
        assert.strictEqual(failure.target, 'http://127.0.0.1:3443')
        assert.include(failure.hint, '--https-port 8444')
        assert.deepStrictEqual(invoked(yield* fake.calls), ['serve status --json'], 'only the read ran: no serve command touched the entry')
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  )

  it.live('start runs `serve --bg --yes --https=<p> http://127.0.0.1:<server.port>` and answers the ts.net URL', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fake = yield* fakeTailscale({ status: yield* fixture('status.json'), serveStatus: yield* fixture('serve-status.json') })
        const kernel = yield* kernelOf({ binary: fake.binary, serverPort: 7340 })
        const answer = yield* kernel.invoke(tailscaleServeStart, { httpsPort: 9443 })
        assert.deepStrictEqual(answer, { url: 'https://box-a.tail0000.ts.net:9443' })
        assert.include(invoked(yield* fake.calls), 'serve --bg --yes --https=9443 http://127.0.0.1:7340')
        // Already ours on 8444 is success, and runs no second serve command.
        const before = (yield* fake.calls).length
        assert.deepStrictEqual(yield* kernel.invoke(tailscaleServeStart, { httpsPort: 8444 }), { url: 'https://box-a.tail0000.ts.net:8444' })
        assert.strictEqual((yield* fake.calls).length, before + 1, 'the idempotent start read the status once and ran nothing')
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  )

  it.live('start without a port serves on 8444, leaving 443 to whatever already holds it', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fake = yield* fakeTailscale({ status: yield* fixture('status.json') })
        const kernel = yield* kernelOf({ binary: fake.binary, serverPort: 7340 })
        assert.deepStrictEqual(yield* kernel.invoke(tailscaleServeStart, {}), { url: 'https://box-a.tail0000.ts.net:8444' })
        assert.include(invoked(yield* fake.calls), 'serve --bg --yes --https=8444 http://127.0.0.1:7340')
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  )

  it.live('an entry this process started is removed when its kernel stops; one it found already serving is left', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const ours = JSON.stringify({ Web: { 'box-a.tail0000.ts.net:8444': { Handlers: { '/': { Proxy: 'http://127.0.0.1:7340' } } } } })
        const started = yield* fakeTailscale({ status: yield* fixture('status.json') })
        yield* Effect.scoped(
          Effect.gen(function* () {
            const kernel = yield* kernelOf({ binary: started.binary, serverPort: 7340 })
            yield* kernel.invoke(tailscaleServeStart, {})
            yield* started.setServeStatus(ours)
          }),
        )
        assert.include(invoked(yield* started.calls), 'serve --https=8444 off', 'the entry did not outlive the kernel that started it')

        const found = yield* fakeTailscale({ status: yield* fixture('status.json'), serveStatus: ours })
        yield* Effect.scoped(
          Effect.gen(function* () {
            const kernel = yield* kernelOf({ binary: found.binary, serverPort: 7340 })
            yield* kernel.invoke(tailscaleServeStart, {})
          }),
        )
        assert.deepStrictEqual(invoked(yield* found.calls), ['serve status --json'], 'an entry this process did not add is not removed')
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  )

  it.live('an entry this process started survives a plugin reload and is removed only when the kernel stops', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const ours = JSON.stringify({ Web: { 'box-a.tail0000.ts.net:8444': { Handlers: { '/': { Proxy: 'http://127.0.0.1:7340' } } } } })
        const fake = yield* fakeTailscale({ status: yield* fixture('status.json') })
        yield* Effect.scoped(
          Effect.gen(function* () {
            const kernel = yield* kernelOf({ binary: fake.binary, serverPort: 7340 })
            yield* kernel.invoke(tailscaleServeStart, {})
            yield* fake.setServeStatus(ours)
            yield* kernel.refresh()
            // A config change or a hot reload hands the kernel a new plugin value, built from a fresh closure.
            yield* kernel.reload([configFixture(7340), makeTailscalePlugin({ binary: fake.binary, timeoutSeconds: 5 })])
            assert.notInclude(invoked(yield* fake.calls), 'serve --https=8444 off', 'a reload removed the serve it should hand over')
            assert.isTrue((yield* kernel.invoke(tailscaleServeStatus, {})).entries.some(entry => entry.mine))
          }),
        )
        assert.include(invoked(yield* fake.calls), 'serve --https=8444 off', 'the reloaded generation still removes it on shutdown')
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  )

  it.live('stop removes only our entry, and refuses an entry that proxies another target', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fake = yield* fakeTailscale({ serveStatus: yield* fixture('serve-status.json') })
        const kernel = yield* kernelOf({ binary: fake.binary, serverPort: 7340 })
        assert.deepStrictEqual(yield* kernel.invoke(tailscaleServeStop, { httpsPort: 8444 }), { stopped: true })
        assert.deepStrictEqual(invoked(yield* fake.calls), ['serve status --json', 'serve --https=8444 off'])
        const failure = yield* refusalOf(kernel.invoke(tailscaleServeStop, { httpsPort: 443 }))
        if (failure._tag !== 'ServeNotOurs') return yield* Effect.die(`expected ServeNotOurs, got ${failure._tag}`)
        assert.strictEqual(failure.target, 'http://127.0.0.1:3443')
        assert.include(failure.hint, 'tailscale serve --https=443 off')
        assert.deepStrictEqual(invoked(yield* fake.calls), ['serve status --json', 'serve --https=8444 off', 'serve status --json'], 'no off ran for 443')
        assert.deepStrictEqual(yield* kernel.invoke(tailscaleServeStop, { httpsPort: 10443 }), { stopped: false }, 'no entry is not an error')
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  )

  it.live('start with no `notre serve` port answers ServeNotServing instead of publishing the wrong thing', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fake = yield* fakeTailscale({ status: yield* fixture('status.json'), serveStatus: yield* fixture('serve-status.json') })
        const kernel = yield* kernelOf({ binary: fake.binary, serverPort: undefined })
        const failure = yield* refusalOf(kernel.invoke(tailscaleServeStart, {}))
        assert.strictEqual(failure._tag, 'ServeNotServing')
        assert.include(failure.hint, 'notre serve')
        assert.deepStrictEqual(yield* fake.calls, [], 'nothing ran, and nothing was published')
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  )

  it.live('never runs funnel: every recorded command stays inside status, serve and file cp', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fake = yield* fakeTailscale({ status: yield* fixture('status.json'), serveStatus: yield* fixture('serve-status.json') })
        const kernel = yield* kernelOf({ binary: fake.binary, serverPort: 7340 })
        yield* kernel.invoke(tailscaleServeStatus, {})
        yield* kernel.invoke(tailscaleServeStart, { httpsPort: 9443 })
        yield* kernel.invoke(tailscaleServeStop, { httpsPort: 9443 })
        const calls = yield* fake.calls
        assert.isAbove(calls.length, 2, 'the calls this rule covers really ran')
        assert.deepStrictEqual(
          calls.flatMap(call => call).filter(token => token === 'funnel'),
          [],
        )
        assert.deepStrictEqual([...new Set(calls.map(call => call[0]))].sort(), ['serve', 'status'], 'the plugin only ever runs status, serve and file cp')
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  )
})
