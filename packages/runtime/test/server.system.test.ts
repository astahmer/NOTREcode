import * as NodeSocket from '@effect/platform-node/NodeSocket'
import { assert, beforeAll, describe, it } from '@effect/vitest'
import { fleetEnroll } from '@notrecode/fleet/contracts'
import { contribute } from '@notrecode/kernel/contribution'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { exposeTools, toolsList } from '@notrecode/runtime-contracts/exposure'
import { toolsIds } from '@notrecode/mcp/contracts/tools'
import { installationInfo } from '@notrecode/federation/contracts'
import { threadsCreate } from '@notrecode/threads/contracts'
import { connect } from '@notrecode/transport/client'
import { Effect, Layer, Option, Schema } from 'effect'
import { FetchHttpClient, HttpClient, HttpClientRequest } from 'effect/http'
import { InvalidConfig, Runtime, runtimeInfo, SecretNotFound, server } from '../src/index.ts'
import { environment, platform, scratch } from './harness.ts'
import { expand } from './distributed-operations.ts'

const token = 'alice-token-7c1e'

const post = (options: { readonly url: string; readonly operation: string; readonly token?: string; readonly body?: string }) =>
  Effect.gen(function* () {
    const client = yield* HttpClient.HttpClient
    const request = HttpClientRequest.post(`${options.url}/invoke/${options.operation}`).pipe(
      HttpClientRequest.bodyText(options.body ?? '{}', 'application/json'),
    )
    const response = yield* client.execute(
      options.token === undefined ? request : HttpClientRequest.setHeader(request, 'authorization', `Bearer ${options.token}`),
    )

    return response.status
  }).pipe(Effect.orDie)

const get = (url: string) =>
  Effect.gen(function* () {
    const client = yield* HttpClient.HttpClient
    const response = yield* client.execute(HttpClientRequest.get(url))

    return { status: response.status, body: yield* response.json }
  }).pipe(Effect.orDie)

const postFederation = (url: string, path: string, body: string) =>
  Effect.gen(function* () {
    const client = yield* HttpClient.HttpClient
    const response = yield* client.execute(HttpClientRequest.post(`${url}${path}`).pipe(HttpClientRequest.bodyText(body, 'application/json')))

    return response.status
  }).pipe(Effect.orDie)

const aliceConfig = { server: { port: 0, tokens: [{ token: 'secret:ALICE', participant: { id: 'alice', kind: 'human' } }] } }

const viewRead = defineOperation({
  id: 'fixture.view.read',
  kind: 'query',
  description: 'Read the fixture panel.',
  input: Schema.Struct({}),
  output: Schema.Boolean,
})

const viewPlugin = definePlugin({
  id: 'fixture-view',
  version: '1.0.0',
  operations: [viewRead],
  setup: Effect.succeed([
    contribute(viewRead).impl({ name: 'read', run: () => Effect.succeed(true) }),
    exposeTools({ name: 'view', entries: [{ _tag: 'View', operation: viewRead.id, reason: 'Rendered by the fixture panel.' }] }),
  ]),
})

/**
 * The first server-profile boot in a worker loads the plugin graph, the transport server, the HTTP and WebSocket clients
 * and the fleet and federation modules through Vite, and the first WebSocket handshake loads the transport's session
 * path: 3.3–3.8 s for the file's first test against 0.2–1.3 s for the tests after it. Pay that once here with the profile
 * the fleet test boots and one real handshake, so a test's budget measures its own loopback calls; the 60 s hook
 * timeout is for this shared boot.
 */
beforeAll(
  () =>
    Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const dirs = yield* scratch
          yield* dirs.writeJson(dirs.installationFile, {
            ...aliceConfig,
            plugins: {
              builtin: {
                fleet: { enabled: true, config: { listen: { port: 0 } } },
                federation: { enabled: true, config: { publicUrl: 'http://127.0.0.1:7340' } },
              },
            },
          })
          yield* Effect.scoped(
            Effect.gen(function* () {
              const runtime = yield* Runtime
              const client = yield* connect(Option.getOrThrow(runtime.server).wsUrl, { token })
              yield* client.invoke(runtimeInfo, {})
            }).pipe(
              Effect.provide(
                server({ project: null, pluginLoad: 'off' }).pipe(Layer.provide(environment({ NOTRECODE_HOME: dirs.home, NOTRECODE_SECRET_ALICE: token }))),
              ),
            ),
          )
        }).pipe(Effect.provide(Layer.mergeAll(NodeSocket.layerWebSocketConstructor, platform))),
      ),
    ),
  60_000,
)

/**
 * Each test boots a real loopback server and talks to it over HTTP and WebSocket: 0.17–0.75 s measured once the shared
 * boot is warm, 1.1–2.1 s under eight CPU burners. The @tools sweep adds one request per offered and per @admin id
 * (~430 calls, eight at a time: 1.5–1.9 s measured). 10 s is that budget with room for a loaded runner.
 */
const timeout = 10_000

describe('server profile over loopback', () => {
  it.layer(Layer.mergeAll(NodeSocket.layerWebSocketConstructor, FetchHttpClient.layer, platform), { excludeTestServices: true })(it => {
    it.effect(
      'serves the client operations to a configured token and refuses everything else',
      () =>
        Effect.gen(function* () {
          const dirs = yield* scratch
          yield* dirs.writeJson(dirs.installationFile, aliceConfig)
          yield* Effect.gen(function* () {
            const runtime = yield* Runtime
            const running = Option.getOrThrow(runtime.server)
            const client = yield* connect(running.wsUrl, { token })
            assert.deepStrictEqual(client.participant, { id: 'alice', kind: 'human' })
            const thread = yield* client.invoke(threadsCreate, { title: 'remote' })
            assert.deepInclude(thread.createdBy, { id: 'alice', kind: 'human' }, 'provenance comes from the token, not the payload')
            const info = yield* client.invoke(runtimeInfo, {})
            assert.deepStrictEqual([info.profile, info.server?.url], ['server', running.url])

            assert.strictEqual(yield* post({ url: running.url, operation: 'runtime.info' }), 401, 'no token')
            assert.strictEqual(yield* post({ url: running.url, operation: 'runtime.info', token: 'guess' }), 401, 'unknown token')
            assert.strictEqual(yield* post({ url: running.url, operation: 'runs.recover', token }), 403, 'not in the default exposure')
            assert.strictEqual(yield* post({ url: running.url, operation: 'runtime.info', token }), 200)
            assert.deepStrictEqual(
              yield* get(`${running.url}/health`),
              { status: 200, body: { status: 'ok' } },
              'the server profile answers liveness without a token',
            )
          }).pipe(
            Effect.provide(
              server({ project: null, pluginLoad: 'off' }).pipe(Layer.provide(environment({ NOTRECODE_HOME: dirs.home, NOTRECODE_SECRET_ALICE: token }))),
            ),
          )
        }).pipe(Effect.scoped),
      timeout,
    )

    it.effect(
      '@tools does not grant transport access merely because a plugin declares a View',
      () =>
        Effect.gen(function* () {
          const dirs = yield* scratch
          yield* dirs.writeJson(dirs.installationFile, { server: { ...aliceConfig.server, expose: ['@tools'] } })
          yield* Effect.gen(function* () {
            const kernel = yield* Kernel
            const runtime = yield* Runtime
            const running = Option.getOrThrow(runtime.server)
            assert.include((yield* kernel.invoke(toolsIds, {})).views, viewRead.id)
            assert.strictEqual(yield* post({ url: running.url, operation: viewRead.id, token }), 403)
          }).pipe(
            Effect.provide(
              server({ project: null, pluginLoad: 'off', plugins: [viewPlugin] }).pipe(
                Layer.provide(environment({ NOTRECODE_HOME: dirs.home, NOTRECODE_SECRET_ALICE: token })),
              ),
            ),
          )
        }).pipe(Effect.scoped),
      timeout,
    )

    it.effect(
      '@tools serves what tools.list offers and refuses the rest, and an admin operation still needs @admin',
      () =>
        Effect.gen(function* () {
          const dirs = yield* scratch
          yield* dirs.writeJson(dirs.installationFile, {
            server: { port: 0, expose: ['@tools'], tokens: [{ token: 'secret:ALICE', participant: { id: 'alice', kind: 'human' } }] },
          })
          yield* Effect.gen(function* () {
            const runtime = yield* Runtime
            const running = Option.getOrThrow(runtime.server)
            const client = yield* connect(running.wsUrl, { token })
            const offered = new Set((yield* client.invoke(toolsList, {})).tools.map(tool => tool.operation))
            assert.includeMembers([...offered], ['tools.list'], 'the tool catalog itself is a tool')
            assert.notInclude(offered, 'plugins.install', 'an @admin operation is never a tool')

            // What tools.list offers is served...
            assert.strictEqual(yield* post({ url: running.url, operation: 'tools.list', token }), 200)
            assert.strictEqual(yield* post({ url: running.url, operation: 'threads.list', token }), 200)
            // ...the rest is not, neither an unexposed operation nor an @admin one.
            assert.notInclude(offered, 'runs.recover')
            assert.strictEqual(yield* post({ url: running.url, operation: 'runs.recover', token }), 403)
            assert.strictEqual(yield* post({ url: running.url, operation: 'plugins.install', token }), 403, '@tools never widens to @admin')

            /**
             * The whole set, not one sample of it. `null` is the input of no operation in the catalog (`tools.list`
             * builds every input Schema, and every root rejects it), so the transport decodes it as InvalidInput before
             * any contribution runs: 400 is "served, input refused", 403 is the unexposed refusal. That makes the sweep
             * destructive-safe by construction — nothing runs, so a guard's own refusal never masks a leak — while the
             * verdict is the transport's exposure check itself, the one this and the two assertions above come from.
             *
             * `@tools` serves what `tools.list` offers minus the @admin family (`grantOf` drops it), the documented
             * carve-out: an @admin operation is still a `notre` command on this machine (rule 3), while a transport caller
             * needs `@admin` for it. Written down, because it is a permission set — an operation that joins or leaves it
             * is a review event, not something the sweep may absorb by reading the admin audience back at run time. An
             * owner-only operation (`ownerOnly`: leftovers' land, abandon and rescue, guards' approve) is refused the same way to every
             * token but the owner's, so it sits in the carve-out too. So does a person's unsent text (`drafts.keep`, `drafts.kept`): it is a
             * command and a palette action of theirs, never a tool, so only a token of the page's own audiences reaches it.
             */
            const carveOut = [
              'approvals.getMode',
              'approvals.setMode',
              'artifacts.reveal',
              'assist.list',
              'clients.disconnect',
              'clients.rename',
              'clients.revoke',
              'drafts.keep',
              'drafts.kept',
              'events.recent',
              'fs.browseRoots',
              'fs.open',
              'fs.reveal',
              'guards.approve',
              'guards.compile',
              'improve.apply',
              'improve.dismiss',
              'improve.review',
              'installation.backup',
              'installation.databaseSizes',
              'installation.recentBackup',
              'installation.restore',
              'installation.restorePreview',
              'integrations.cancel',
              'integrations.dismiss',
              'integrations.enqueue',
              'integrations.move',
              'integrations.retry',
              'invites.audit',
              'landing.closePullRequest',
              'landing.enqueue',
              'leftovers.abandon',
              'leftovers.land',
              'leftovers.lastCleanup',
              'leftovers.list',
              'leftovers.openSaved',
              'leftovers.remove',
              'leftovers.keepCopy',
              'lkg.status',
              'mcp.servers.add',
              'mcp.servers.config',
              'mcp.servers.disable',
              'mcp.servers.enable',
              'mcp.servers.signIn',
              'mcp.servers.signInComplete',
              'mcp.servers.signOut',
              'mcp.servers.refresh',
              'mcp.servers.remove',
              'mcp.servers.restore',
              'members.decide',
              'models.catalog.refresh',
              'models.fallbacks.set',
              'models.route.set',
              'orgs.create',
              'orgs.hiring.set',
              'orgs.joinPolicy.set',
              'orgs.remove',
              'participants.list',
              'participants.setFor',
              'projects.clone',
              'projects.cloneProgress',
              'projects.summary',
              'runs.compactDatabase',
              'runs.reclaimSpace',
              'runs.storeLists',
              'secrets.backends',
              'secrets.list',
              'secrets.remove',
              'secrets.set',
              'serve.restart',
              'serve.status',
              'server.clients',
              'server.history',
              'server.ownerToken',
              'servers.add',
              'servers.check',
              'servers.remove',
              'servers.suggest',
              'skills.import',
              'skills.importable',
              'skills.remove',
              'thread.pullRequest.open',
              'threads.archiveMessages',
              'threads.import',
              'threads.delete',
              'toolchain.upgrade',
              'triggers.create',
              'triggers.runNow',
              'triggers.remove',
              'triggers.update',
              'trust.grant',
              'tui.call',
              'tui.tools',
              'usage.archive',
              'usage.check',
              'usage.correct',
              'usage.import',
              'usage.putBack',
              'usage.restore',
              'vcs.abandon',
              'vcs.abandon.set',
              'vcs.bookmark.set',
              'vcs.describe',
              'vcs.describe.set',
              'vcs.duplicate',
              'vcs.edit',
              'vcs.fetch',
              'vcs.new',
              'vcs.pullRequest.get',
              'vcs.pullRequest.merge',
              'vcs.pullRequest.overview',
              'vcs.pullRequest.search',
              'vcs.push',
              'vcs.rebase',
              'vcs.revert',
              'vcs.tag.set',
              'vcs.undo',
              'web.accessRequests',
              'web.approveAccess',
              'web.denyAccess',
              'web.listenOnLan',
              'web.signIn',
              'web.open',
              'web.passkeyRemove',
              'web.pinRemove',
              'web.revoke',
              'web.serverStart',
              'web.servers',
              'web.sessions',
              'workspaces.autoLand',
              'workspaces.create',
              'workspaces.landAll',
              'workspaces.recipe',
              'workspaces.remove',
              'workspaces.snapshot',
              'workspaces.startThread',
            ]
            const verdicts = new Map(
              yield* Effect.forEach(
                [...new Set([...offered, ...expand(['@admin'])])].sort(),
                operation => Effect.map(post({ url: running.url, operation, token, body: 'null' }), status => [operation, status] as const),
                { concurrency: 8 },
              ),
            )
            // Served is exactly "offered, and not @admin": the refusal over the offered set is the carve-out, no more...
            assert.deepStrictEqual(
              [...offered].filter(operation => verdicts.get(operation) === 403).sort(),
              carveOut,
              'the offered set is served minus the @admin carve-out',
            )
            // ...and nothing else came back: a 200 would be a probe input that ran, any other status a third answer.
            assert.deepStrictEqual(
              [...verdicts].filter(([, status]) => status !== 400 && status !== 403).map(([operation, status]) => `${operation}: ${status}`),
              [],
              'every probed id answers the transport exposure verdict: 400 served, 403 refused',
            )
            // No @admin leak anywhere in the family, offered as a tool or not.
            assert.deepStrictEqual(
              expand(['@admin']).filter(operation => verdicts.get(operation) !== 403),
              [],
              '@tools never widens to @admin',
            )
          }).pipe(
            Effect.provide(
              server({ project: null, pluginLoad: 'off' }).pipe(Layer.provide(environment({ NOTRECODE_HOME: dirs.home, NOTRECODE_SECRET_ALICE: token }))),
            ),
          )
        }).pipe(Effect.scoped),
      timeout,
    )

    it.effect(
      'refuses to start without tokens, or with a token whose secret is not set',
      () =>
        Effect.gen(function* () {
          const dirs = yield* scratch
          const boot = (variables: Record<string, string>) =>
            Effect.flip(
              Effect.scoped(
                Layer.build(server({ project: null, pluginLoad: 'off' }).pipe(Layer.provide(environment({ NOTRECODE_HOME: dirs.home, ...variables })))),
              ),
            )

          const empty = yield* boot({})
          assert.instanceOf(empty, InvalidConfig)
          assert.include(empty.message, 'server.tokens is empty')

          yield* dirs.writeJson(dirs.installationFile, aliceConfig)
          const missing = yield* boot({})
          assert.instanceOf(missing, SecretNotFound)
          assert.strictEqual(missing.variable, 'NOTRECODE_SECRET_ALICE')
          assert.include(missing.message, 'secret:ALICE is not stored in any backend')
          assert.include(missing.hint, 'notre secrets set ALICE')
          assert.include(missing.hint, 'export NOTRECODE_SECRET_ALICE')
        }).pipe(Effect.scoped),
      timeout,
    )

    it.effect(
      'a fleet-enabled, federated server hosts the coordinator and mounts the peer app on the same address',
      () =>
        Effect.gen(function* () {
          const dirs = yield* scratch
          const fleetToken = 'fleet-token-3f9a'
          yield* dirs.writeJson(dirs.installationFile, {
            server: { host: '127.0.0.1', port: 0, tokens: [{ token: 'secret:FLEET', participant: { id: 'alice', kind: 'human' } }] },
            plugins: {
              builtin: {
                fleet: { enabled: true, config: { listen: { port: 0 } } },
                federation: { enabled: true, config: { publicUrl: 'http://127.0.0.1:7340' } },
              },
            },
          })
          yield* Effect.gen(function* () {
            const runtime = yield* Runtime
            const running = Option.getOrThrow(runtime.server)
            const client = yield* connect(running.wsUrl, { token: fleetToken })

            const info = yield* client.invoke(runtimeInfo, {})
            assert.include(info.plugins.builtin, 'fleet', 'the coordinator is a built-in of the server profile')
            assert.include(info.plugins.builtin, 'federation', 'federation is loaded as a built-in')

            // fleet.enroll is exposed on the transport when the coordinator is hosted: that is what `notre fleet enroll` calls.
            const enrollment = yield* client.invoke(fleetEnroll, {})
            assert.match(enrollment.url, /^ws:\/\/[^:]+:\d+$/)
            assert.isAbove(enrollment.expiresInMs, 0)

            const kernel = yield* Kernel
            const identity = yield* kernel.invoke(installationInfo, {})
            assert.strictEqual(identity.url, 'http://127.0.0.1:7340')
            assert.match(identity.did, /^did:key:z/)

            // One address: the transport's liveness and the federation app are both mounted.
            assert.deepStrictEqual(yield* get(`${running.url}/health`), { status: 200, body: { status: 'ok' } })
            assert.strictEqual(yield* postFederation(running.url, '/federation/call', '{}'), 400, 'the federation app handled the path, not the transport')
          }).pipe(
            Effect.provide(
              server({ project: null, pluginLoad: 'off' }).pipe(Layer.provide(environment({ NOTRECODE_HOME: dirs.home, NOTRECODE_SECRET_FLEET: fleetToken }))),
            ),
          )
        }).pipe(Effect.scoped),
      timeout,
    )
  })
})
