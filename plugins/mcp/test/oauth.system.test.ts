import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { backendSecretsLookup, secretsLookup, secretsRemove, secretsSet } from '@notrecode/runtime-contracts/secret-backends'
import { HomeSecrets, layerEnvSecrets, SecretNotFound } from '@notrecode/runtime-contracts/secrets'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { layerStaticTokens, makeNodeHttpServer } from '@notrecode/transport'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { ConfigProvider, Effect, FileSystem, Layer, Option, Path, Redacted, Ref, Schedule } from 'effect'
import { FetchHttpClient, HttpClient, HttpServer, HttpServerResponse } from 'effect/http'
import { SqlClient } from 'effect/sql'
import {
  mcpServersAdd,
  mcpServersConfig,
  mcpServersList,
  mcpServersSignIn,
  mcpServersSignInComplete,
  mcpServersSignOut,
  mcpServersRefresh,
  mcpSignInCallbackPath,
} from '../src/contracts/servers.ts'
import { httpMount } from '../src/http-mount.ts'
import { mcpPlugin } from '../src/index.ts'
import { hostedServer } from './fixtures/hosted-oauth.ts'

const owner: Invocation = { participant: { id: 'owner', kind: 'human' }, scope: {}, correlationId: 'test' }
const agent: Invocation = { participant: { id: 'agent:default', kind: 'agent' }, scope: {}, correlationId: 'test' }

/** `secrets.set` and `secrets.remove` over the home's secrets directory, the file backend the runtime reads too. */
const fileSecrets = (directory: string) =>
  definePlugin({
    id: 'test-secrets',
    version: '1',
    operations: [secretsSet, secretsRemove],
    setup: Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path

      return [
        contribute(secretsSet).impl({
          name: 'file',
          run: input =>
            Effect.gen(function* () {
              const alias = input.alias ?? 'UNNAMED'
              yield* HomeSecrets.write({ directory, alias, value: Redacted.value(input.value) }).pipe(
                Effect.orDie,
                Effect.provideService(FileSystem.FileSystem, fs),
                Effect.provideService(Path.Path, path),
              )

              return { alias, reference: `secret:${alias}`, store: 'file', location: directory }
            }),
        }),
        contribute(secretsRemove).impl({
          name: 'file',
          run: input =>
            fs.remove(path.join(directory, input.alias)).pipe(
              Effect.as({ alias: input.alias, store: 'file' }),
              Effect.mapError(() => new SecretNotFound({ ref: `secret:${input.alias}`, variable: input.alias, message: 'absent', hint: 'none' })),
            ),
        }),
      ]
    }),
  })

const stored = (directory: string, alias: string) => Effect.flatMap(FileSystem.FileSystem, fs => Effect.option(fs.readFileString(`${directory}/${alias}`)))

/** The browser: opens the authorization URL and follows the provider back to the redirect with its code and state. */
const browse = (authorizationUrl: string) =>
  Effect.gen(function* () {
    const client = yield* HttpClient.HttpClient
    const location = new URL(
      yield* client.get(authorizationUrl).pipe(
        Effect.flatMap(response => response.text),
        Effect.scoped,
      ),
    )

    return { code: location.searchParams.get('code') ?? '', state: location.searchParams.get('state') ?? '' }
  }).pipe(Effect.provide(FetchHttpClient.layer))

const installation = (directory: string) =>
  Layer.mergeAll(
    SqlitePlatform.node({ filename: ':memory:' }),
    NodeServices.layer,
    layerEnvSecrets({ homeSecrets: directory }).pipe(Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })))),
  )

/** `secrets.lookup` over what one installation stored: the keychain's part, which only a loaded secret-stores plugin plays. */
const keychain = (held: Map<string, string>) =>
  definePlugin({
    id: 'test-keychain',
    version: '1',
    operations: [secretsLookup, secretsSet],
    setup: Effect.succeed([
      contribute(secretsLookup).impl({
        name: 'memory',
        run: input =>
          Effect.sync(() => {
            const value = held.get(input.alias)
            return value === undefined ? { value: null, store: null, blocked: [] } : { value: Redacted.make(value), store: 'keychain', blocked: [] }
          }),
      }),
      contribute(secretsSet).impl({
        name: 'memory',
        run: input =>
          Effect.sync(() => {
            const alias = input.alias ?? 'UNNAMED'
            held.set(alias, Redacted.value(input.value))
            return { alias, reference: `secret:${alias}`, store: 'keychain', location: 'memory' }
          }),
      }),
    ]),
  })

/**
 * One start of `notre serve` over a kept database: a first generation without the built-ins, then the reload that loads
 * them, so the MCP plugin sets up while no secret store is live yet.
 */
const start = (held: Map<string, string>) =>
  Effect.gen(function* () {
    const live = yield* Ref.make(Option.none<KernelShape>())
    const secrets = layerEnvSecrets({ lookup: backendSecretsLookup({ kernel: Ref.get(live) }) }).pipe(
      Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} }))),
    )
    const kernel = yield* makeKernel([]).pipe(Effect.provide(secrets))
    yield* Ref.set(live, Option.some(kernel))
    yield* kernel.reload([mcpPlugin({ defaultExposures: false }), keychain(held)])

    return kernel
  })

const asOwner = <A, E, R>(effect: Effect.Effect<A, E, R>) => withInvocation(owner)(effect)

const signIn = (kernel: KernelShape) =>
  Effect.gen(function* () {
    const started = yield* asOwner(kernel.invoke(mcpServersSignIn, { name: 'remote', redirectUri: 'http://127.0.0.1:1/callback' }))
    const answer = yield* browse(started.authorizationUrl)
    assert.strictEqual(answer.state, started.state)
    return yield* asOwner(kernel.invoke(mcpServersSignInComplete, answer))
  })

describe('remote MCP sign-in (OAuth)', () => {
  it.live(
    'signs in once, keeps the tokens as secret references, refreshes a refused token and signs out',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-mcp-oauth-' })
          const hosted = yield* hostedServer()
          yield* Effect.gen(function* () {
            const kernel = yield* makeKernel([mcpPlugin({ defaultExposures: false }), fileSecrets(directory)])
            const before = yield* kernel.invoke(mcpServersAdd, { server: { name: 'remote', transport: { _tag: 'Http', url: hosted.url } } })
            assert.strictEqual(before.state, 'failed')
            assert.match(before.error ?? '', /sign in with `notre mcp sign-in remote`/)

            const status = yield* signIn(kernel)
            assert.strictEqual(status.state, 'connected', status.error ?? '')
            assert.isTrue(status.operations.some(id => id.startsWith('mcp.remote.')))
            assert.notInclude(JSON.stringify(status), 'access-1', 'no answer carries a token')
            assert.deepStrictEqual(yield* stored(directory, 'MCP_REMOTE_TOKEN'), Option.some('Bearer access-1'))
            assert.deepStrictEqual(yield* stored(directory, 'MCP_REMOTE_REFRESH'), Option.some('refresh-1'))
            const [config] = yield* kernel.invoke(mcpServersConfig, { name: 'remote' })
            assert.deepStrictEqual(config?.server.transport, { _tag: 'Http', url: hosted.url, headers: { Authorization: 'secret:MCP_REMOTE_TOKEN' } })

            // The provider expires the access token: the next connect is refused, refreshes once and goes on.
            hosted.provider.valid = new Set()
            const [refreshed] = yield* asOwner(kernel.invoke(mcpServersRefresh, { name: 'remote' }))
            assert.strictEqual(refreshed?.state, 'connected', refreshed?.error ?? '')
            assert.strictEqual(hosted.provider.refreshes, 1)
            assert.deepStrictEqual(yield* stored(directory, 'MCP_REMOTE_TOKEN'), Option.some('Bearer access-2'))
            assert.deepStrictEqual(yield* stored(directory, 'MCP_REMOTE_REFRESH'), Option.some('refresh-2'))

            const denied = yield* Effect.flip(withInvocation(agent)(kernel.invoke(mcpServersSignIn, { name: 'remote', redirectUri: 'http://127.0.0.1:1/' })))
            assert.strictEqual(denied._tag, 'OperationDenied')
            const relayed = yield* Effect.flip(
              withInvocation({ participant: { id: 'bob', kind: 'human', onBehalfOf: { id: 'alice', kind: 'human' } }, scope: {}, correlationId: 'relayed' })(
                kernel.invoke(mcpServersSignIn, { name: 'remote', redirectUri: 'http://127.0.0.1:1/' }),
              ),
            )
            assert.strictEqual(relayed._tag, 'OperationDenied')

            const out = yield* asOwner(kernel.invoke(mcpServersSignOut, { name: 'remote', confirm: true }))
            assert.deepStrictEqual(out, { name: 'remote', signedOut: true })
            assert.isTrue(Option.isNone(yield* stored(directory, 'MCP_REMOTE_TOKEN')))
            const [after] = yield* kernel.invoke(mcpServersConfig, { name: 'remote' })
            assert.deepStrictEqual(after?.server.transport, { _tag: 'Http', url: hosted.url, headers: {} })
          }).pipe(Effect.provide(installation(directory)))
        }),
      ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, SqlitePlatform.node({ filename: ':memory:' }), layerEnvSecrets()))),
    20_000,
  )

  it.live(
    'a sign-in started from the web page comes back to the server’s own callback, which finishes it and says so in the tab',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-mcp-oauth-web-' })
          const hosted = yield* hostedServer()
          yield* Effect.gen(function* () {
            const kernel = yield* makeKernel([mcpPlugin({ defaultExposures: false }), fileSecrets(directory)])
            yield* kernel.invoke(mcpServersAdd, { server: { name: 'remote', transport: { _tag: 'Http', url: hosted.url } } })
            const mounted = yield* httpMount({
              kernel,
              prefix: '/mcp',
              entry: undefined,
              participant: owner.participant,
              authenticate: layerStaticTokens(new Map()),
              resolveSecret: () => Effect.succeed(undefined),
            })
            assert.isDefined(mounted)
            const page = yield* makeNodeHttpServer({ port: 0, host: '127.0.0.1' })
            yield* page.serve(mounted?.app ?? Effect.succeed(HttpServerResponse.empty({ status: 404 })))
            const redirectUri = `${HttpServer.formatAddress(page.address)}${mcpSignInCallbackPath}`
            const tab = (url: string) =>
              Effect.flatMap(HttpClient.HttpClient, client =>
                client.get(url).pipe(
                  Effect.flatMap(response => Effect.map(response.text, text => ({ status: response.status, text }))),
                  Effect.scoped,
                ),
              ).pipe(Effect.provide(FetchHttpClient.layer))

            // A browser that comes back with a state nobody started reads why and what to do, and nothing signs in.
            const stale = yield* tab(`${redirectUri}?code=code-1&state=nobody`)
            assert.strictEqual(stale.status, 400)
            assert.include(stale.text, 'data-mcp-signin-result="failed"')
            assert.include(stale.text, 'no sign-in is waiting for this browser answer')

            const started = yield* asOwner(kernel.invoke(mcpServersSignIn, { name: 'remote', redirectUri }))
            const back = yield* tab(started.authorizationUrl)
            const done = yield* tab(back.text)
            assert.strictEqual(done.status, 200, done.text)
            assert.include(done.text, 'Signed in to remote. You can close this tab.')
            assert.notInclude(done.text, 'access-1', 'the tab never carries a token')
            const [after] = yield* kernel.invoke(mcpServersList, {})
            assert.strictEqual(after?.state, 'connected', after?.error ?? '')
          }).pipe(Effect.provide(installation(directory)))
        }),
      ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, SqlitePlatform.node({ filename: ':memory:' }), layerEnvSecrets()))),
    20_000,
  )

  for (const listed of [true, false])
    it.live(
      `a signed-in server connects by itself after a restart, ${listed ? 'with the tools it listed before' : 'also when no tool list was kept'}`,
      () =>
        Effect.scoped(
          Effect.gen(function* () {
            const hosted = yield* hostedServer()
            const held = new Map<string, string>()
            yield* Effect.scoped(
              Effect.gen(function* () {
                const kernel = yield* start(held)
                yield* kernel.invoke(mcpServersAdd, { server: { name: 'remote', transport: { _tag: 'Http', url: hosted.url } } })
                const status = yield* signIn(kernel)
                assert.strictEqual(status.state, 'connected', status.error ?? '')
              }),
            )
            const sql = yield* SqlClient.SqlClient
            if (!listed) yield* sql`DELETE FROM mcp_tool_lists`

            const kernel = yield* start(held)
            // Nobody calls a tool or presses Retry: the server list alone has to say it is connected.
            yield* kernel.invoke(mcpServersList, {}).pipe(
              Effect.repeat({
                until: servers => servers[0]?.state === 'connected',
                schedule: Schedule.spaced('20 millis').pipe(Schedule.upTo({ duration: '3 seconds' })),
              }),
            )
            const [status] = yield* kernel.invoke(mcpServersList, {})
            assert.strictEqual(status?.state, 'connected', status?.error ?? '')
            assert.isTrue(status?.operations.some(id => id.startsWith('mcp.remote.')))
            assert.strictEqual(hosted.provider.refreshes, 0, 'the stored token was enough')
          }),
        ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, SqlitePlatform.node({ filename: ':memory:' }), layerEnvSecrets()))),
      20_000,
    )
})
