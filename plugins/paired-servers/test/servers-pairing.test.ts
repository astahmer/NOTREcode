import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { type ApprovalIssuerShape, makeApprovalIssuer, withApproval } from '@notrecode/kernel/approval'
import { contribute } from '@notrecode/kernel/contribution'
import { type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { approvalsPlugin } from '@notrecode/tools-core'
import { secretsRemove, secretsSet } from '@notrecode/runtime-contracts/secret-backends'
import { SecretNotFound } from '@notrecode/runtime-contracts/secrets'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { makeNodeHttpServer } from '@notrecode/transport'
import { Effect, Exit, FileSystem, Path, Redacted, Schema } from 'effect'
import { HttpServer, HttpServerRequest, HttpServerResponse } from 'effect/http'
import { pairedServersPlugin } from '../src/plugin.ts'
import { serversAdd, serversCheck, serversRemove } from '../src/contracts.ts'

/**
 * `servers.check` and `servers.add` (owner round 21, Add a machine…): the web UI's guided pairing and `notre servers add`
 * call the same two operations. The peer is one real socket answering `/health` and `/web/login` as `notre serve` does;
 * the setting and the secret store are this installation's `config.*` and `secrets.set`, kept in memory here.
 */
const code = 'one-time-code-abcdefghijklmnop'
const token = 'mws_redeemed_session_token'

const serving = Effect.gen(function* () {
  const seen: Array<string> = []
  const app = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest
    seen.push(`${request.method} ${request.url}`)
    if (request.url === '/health') return HttpServerResponse.jsonUnsafe({ status: 'ok' })
    if (request.method === 'POST' && request.url === '/web/login') {
      const body = yield* request.json
      return Schema.is(Schema.Struct({ code: Schema.Literal(code) }))(body)
        ? HttpServerResponse.jsonUnsafe({ token, participant: { id: 'owner', kind: 'human' }, expiresAt: 1 })
        : HttpServerResponse.jsonUnsafe({ error: 'this code is unknown or spent', hint: 'Run `notre web login` again.' }, { status: 401 })
    }

    return HttpServerResponse.text('not found', { status: 404 })
  })
  const server = yield* makeNodeHttpServer({ port: 0, host: '127.0.0.1' })
  yield* server.serve(app)

  return { url: HttpServer.formatAddress(server.address), seen }
})

const configGet = defineOperation({
  id: 'config.get',
  kind: 'query',
  description: 'Reads a setting. Read-only.',
  input: Schema.Struct({ key: Schema.String }),
  output: Schema.Struct({ settings: Schema.Array(Schema.Struct({ key: Schema.String, value: Schema.Json })) }),
})
class SettingsReadOnly extends Schema.TaggedError<SettingsReadOnly>()('SettingsReadOnly', { message: Schema.String }) {}
const configSet = defineOperation({
  id: 'config.set',
  kind: 'mutation',
  description: 'Writes a setting. Runs only when the user asked.',
  input: Schema.Struct({ key: Schema.String, value: Schema.Json }),
  output: Schema.Struct({ key: Schema.String }),
  error: SettingsReadOnly,
})
const configUnset = defineOperation({
  id: 'config.unset',
  kind: 'mutation',
  description: 'Removes a setting. Runs only when the user asked.',
  input: Schema.Struct({ key: Schema.String }),
  output: Schema.Struct({ key: Schema.String }),
})

/** The installation's settings and secret store, in memory: what `servers.add` writes is read back from them. */
const installation = () => {
  const settings = new Map<string, Schema.Json>()
  const secrets = new Map<string, string>()
  /** The settings a write fails on. */
  const readOnly = new Set<string>()
  const plugin = definePlugin({
    id: 'installation',
    version: '1.0.0',
    operations: [configGet, configSet, configUnset, secretsSet, secretsRemove],
    setup: Effect.succeed([
      contribute(configGet).impl({
        name: 'memory',
        run: input => Effect.succeed({ settings: settings.has(input.key) ? [{ key: input.key, value: settings.get(input.key) ?? null }] : [] }),
      }),
      contribute(configSet).impl({
        name: 'memory',
        run: input =>
          Effect.suspend(() =>
            readOnly.has(input.key)
              ? Effect.fail(new SettingsReadOnly({ message: 'the settings cannot be written' }))
              : Effect.sync(() => (settings.set(input.key, input.value), { key: input.key })),
          ),
      }),
      contribute(configUnset).impl({ name: 'memory', run: input => Effect.sync(() => (settings.delete(input.key), { key: input.key })) }),
      contribute(secretsRemove).impl({
        name: 'memory',
        run: ({ alias }) =>
          Effect.suspend(() =>
            secrets.delete(alias)
              ? Effect.succeed({ alias, store: 'memory' })
              : Effect.fail(
                  new SecretNotFound({
                    ref: `secret:${alias}`,
                    variable: alias,
                    message: `nothing holds ${alias}`,
                    hint: '`notre secrets` lists what is stored.',
                  }),
                ),
          ),
      }),
      contribute(secretsSet).impl({
        name: 'memory',
        run: input =>
          Effect.sync(() => {
            const alias = input.alias ?? 'UNNAMED'
            secrets.set(alias, Redacted.value(input.value))
            return { alias, reference: `secret:${alias}`, store: 'memory', location: 'memory' }
          }),
      }),
    ]),
  })
  return { plugin, settings, secrets, readOnly }
}

const agentIn = (thread: string): Invocation => ({
  participant: { id: 'claude', kind: 'agent', onBehalfOf: { id: 'alice', kind: 'human' } },
  scope: { thread },
  correlationId: `run-${thread}`,
})

const scenario = (
  title: string,
  body: (harness: {
    kernel: KernelShape
    url: string
    seen: Array<string>
    state: ReturnType<typeof installation>
    issuer: ApprovalIssuerShape
  }) => Effect.Effect<void, unknown>,
  options: { readonly approvals?: boolean } = {},
) =>
  it.live(title, () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const filename = path.join(yield* fs.makeTempDirectoryScoped(), 'pairing.db')
      const peer = yield* serving
      const state = installation()
      const issuer = makeApprovalIssuer()
      yield* Effect.gen(function* () {
        const kernel = yield* makeKernel([...(options.approvals === true ? [approvalsPlugin()] : []), state.plugin, pairedServersPlugin({})], {
          approvalIssuer: issuer,
        })
        yield* body({ kernel, url: peer.url, seen: peer.seen, state, issuer })
      }).pipe(Effect.provide(SqlitePlatform.node({ filename })))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

describe('servers.check and servers.add: pairing a machine from the web UI or the CLI', () => {
  scenario('check reads /health only, says the link carries its code and names the pairing after the host', ({ kernel, url, seen }) =>
    Effect.gen(function* () {
      const checked = yield* kernel.invoke(serversCheck, { url: `${url}/#login=${code}` })
      assert.deepStrictEqual(checked, { url, code: true, name: 'local' })
      assert.deepStrictEqual(seen, ['GET /health'], 'a check never spends the code')
      const bare = yield* kernel.invoke(serversCheck, { url })
      assert.isFalse(bare.code)
    }),
  )

  scenario('check refuses an address that is no URL and one nothing answers at, each with the next step', ({ kernel }) =>
    Effect.gen(function* () {
      const typo = yield* kernel.invoke(serversCheck, { url: 'box:7340' }).pipe(Effect.flip)
      assert.strictEqual(typo._tag, 'WebServerFailure')
      if (typo._tag === 'WebServerFailure') assert.include(typo.hint, 'notre serve')
      const nobody = yield* kernel.invoke(serversCheck, { url: 'http://127.0.0.1:9' }).pipe(Effect.flip)
      assert.strictEqual(nobody._tag, 'WebServerFailure')
      if (nobody._tag === 'WebServerFailure') assert.include(nobody.message, 'could not reach http://127.0.0.1:9')
    }),
  )

  scenario('add redeems the link, stores the token as a reference and records the server; the token is never answered', ({ kernel, url, state }) =>
    Effect.gen(function* () {
      const paired = yield* kernel.invoke(serversAdd, { name: 'box', url: `${url}/#login=${code}` })
      assert.deepStrictEqual(paired, { name: 'box', url, reference: 'secret:SERVER_BOX' })
      assert.notInclude(JSON.stringify(paired), token)
      assert.strictEqual(state.secrets.get('SERVER_BOX'), token)
      assert.deepStrictEqual(state.settings.get('paired-servers.servers'), [{ name: 'box', url, token: 'secret:SERVER_BOX' }])
      const again = yield* kernel.invoke(serversAdd, { name: 'box', url, code: Redacted.make(code) }).pipe(Effect.flip)
      assert.strictEqual(again._tag, 'WebServerFailure')
      if (again._tag === 'WebServerFailure') assert.include(again.hint, '--replace')
    }),
  )

  scenario('add refuses a spent code and a missing one, leaving no server and no secret behind', ({ kernel, url, state }) =>
    Effect.gen(function* () {
      const refused = yield* kernel.invoke(serversAdd, { name: 'box', url, code: Redacted.make('not-the-code') }).pipe(Effect.exit)
      assert.isTrue(Exit.isFailure(refused))
      const missing = yield* kernel.invoke(serversAdd, { name: 'box', url }).pipe(Effect.flip)
      if (missing._tag === 'WebServerFailure') assert.include(missing.message, 'no one-time code')
      assert.strictEqual(state.settings.size, 0)
      assert.strictEqual(state.secrets.size, 0)
    }),
  )

  scenario('add leaves no token behind when the server list cannot be written', ({ kernel, url, state }) =>
    Effect.gen(function* () {
      state.readOnly.add('paired-servers.servers')
      const refused = yield* kernel.invoke(serversAdd, { name: 'box', url, code: Redacted.make(code) }).pipe(Effect.flip)
      assert.strictEqual(refused._tag, 'WebServerFailure')
      assert.include(refused.message, 'could not be written')
      assert.strictEqual(state.secrets.size, 0)
      assert.strictEqual(state.settings.size, 0)
    }),
  )

  scenario('remove shows what it would forget, and with confirm deletes the server and its token', ({ kernel, url, state }) =>
    Effect.gen(function* () {
      yield* kernel.invoke(serversAdd, { name: 'box', url, code: Redacted.make(code) })
      const preview = yield* kernel.invoke(serversRemove, { name: 'box' })
      assert.deepStrictEqual(preview, { name: 'box', url, removed: false, token: 'kept' })
      assert.strictEqual(state.secrets.size, 1, 'a preview changes nothing')
      assert.deepStrictEqual(state.settings.get('paired-servers.servers'), [{ name: 'box', url, token: 'secret:SERVER_BOX' }])
      const removed = yield* kernel.invoke(serversRemove, { name: 'box', confirm: true })
      assert.deepStrictEqual(removed, { name: 'box', url, removed: true, token: 'deleted' })
      assert.strictEqual(state.settings.size, 0)
      assert.strictEqual(state.secrets.size, 0)
      const unknown = yield* kernel.invoke(serversRemove, { name: 'box', confirm: true }).pipe(Effect.flip)
      assert.strictEqual(unknown._tag, 'WebServerFailure')
    }),
  )

  scenario('remove keeps a token another pairing still uses', ({ kernel, url, state }) =>
    Effect.gen(function* () {
      state.secrets.set('SHARED', token)
      state.settings.set('paired-servers.servers', [
        { name: 'one', url, token: 'secret:SHARED' },
        { name: 'two', url, token: 'secret:SHARED' },
      ])
      const removed = yield* kernel.invoke(serversRemove, { name: 'one', confirm: true })
      assert.strictEqual(removed.token, 'kept')
      assert.strictEqual(state.secrets.get('SHARED'), token)
      assert.deepStrictEqual(state.settings.get('paired-servers.servers'), [{ name: 'two', url, token: 'secret:SHARED' }])
    }),
  )

  scenario(
    'an agent sees a removal’s preview unasked, asks once with confirm, and the yes removes both with no second question',
    ({ kernel, url, state, issuer }) =>
      Effect.gen(function* () {
        yield* kernel.invoke(serversAdd, { name: 'box', url, code: Redacted.make(code) })
        const agent = agentIn('t1')
        const preview = yield* kernel.invoke(serversRemove, { name: 'box' }).pipe(withInvocation(agent))
        assert.deepStrictEqual(preview, { name: 'box', url, removed: false, token: 'kept' }, 'a preview asks nothing')
        const asked = yield* Effect.flip(kernel.invoke(serversRemove, { name: 'box', confirm: true }).pipe(withInvocation(agent)))
        assert.strictEqual(asked._tag, 'ApprovalRequired', 'confirming asks for servers.remove')
        if (asked._tag !== 'ApprovalRequired') return
        assert.include(asked.reason, 'servers.remove removes a paired server (name: box, confirm: true)')
        assert.strictEqual(state.secrets.size, 1, 'a refused removal changes nothing')
        assert.deepStrictEqual(state.settings.get('paired-servers.servers'), [{ name: 'box', url, token: 'secret:SERVER_BOX' }])
        const approved = yield* kernel
          .invoke(serversRemove, { name: 'box', confirm: true })
          .pipe(withInvocation(agent), withApproval(issuer.issue({ operationId: serversRemove.id, input: { name: 'box', confirm: true }, by: 'alice' })))
        assert.deepStrictEqual(approved, { name: 'box', url, removed: true, token: 'deleted' })
        assert.strictEqual(state.settings.size, 0, 'the server is gone')
        assert.strictEqual(state.secrets.size, 0, 'its token is gone too, and neither inner write asked again')
      }),
    { approvals: true },
  )
})
