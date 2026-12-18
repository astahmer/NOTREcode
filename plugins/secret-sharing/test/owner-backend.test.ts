import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { type Installation, startInstallation } from '@notrecode/federation/node'
import { type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { definePlugin, type Plugin } from '@notrecode/kernel/plugin'
import { secretsBackendNames, secretsLookup } from '@notrecode/runtime-contracts/secret-backends'
import { layerEnvSecrets } from '@notrecode/runtime-contracts/secrets'
import { secretStoresPlugin } from '@notrecode/secret-stores'
import { SqlitePlatform } from '@notrecode/storage-sqlite'
import { ConfigProvider, Effect, FileSystem, Layer, Path, Redacted } from 'effect'
import { ChildProcessSpawner } from 'effect/process'
import { SqlClient } from 'effect/sql'
import { secretsAudit, secretsGrantsApprove, secretsGrantsPropose, secretsGrantsRevoke } from '../src/contracts.ts'
import { makeSecretSharingPlugin, type SecretSharingPluginOptions } from '../src/index.ts'

/**
 * The chat bridge's path: a machine with no local copy of a bot token resolves `secret:DISCORD_BOT_TOKEN` through its
 * own secret-stores chain, and the owner-machine backend reads it from the owner over the signed peer channel. Two real
 * installations over loopback; nothing is mocked.
 */

const sentinel = 'sentinel-bridge-bot-token-91c4e2'

const as = (id: string, kind: 'human' | 'agent' = 'human'): Invocation => ({ participant: { id, kind }, scope: {}, correlationId: `corr-${id}` })
const owner = as('local')
const agent = as('claude', 'agent')

const withSecrets = (
  options: SecretSharingPluginOptions,
  env: Record<string, string>,
): Plugin<SqlClient.SqlClient | ChildProcessSpawner.ChildProcessSpawner> => {
  const plugin = makeSecretSharingPlugin(options)
  const secrets = layerEnvSecrets().pipe(Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env }))))
  return definePlugin({ id: plugin.id, version: plugin.version, operations: plugin.operations ?? [], setup: plugin.setup.pipe(Effect.provide(secrets)) })
}

const pair = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'notre-owner-backend-' })
  const store = yield* startInstallation({
    databasePath: path.join(directory, 'owner.sqlite'),
    plugins: [withSecrets({}, { NOTRECODE_SECRET_DISCORD_BOT_TOKEN: sentinel })],
  })
  const bridge = yield* startInstallation({
    databasePath: path.join(directory, 'bridge.sqlite'),
    plugins: [
      withSecrets({ ownerMachine: { url: store.url, secrets: ['DISCORD_BOT_TOKEN'] } }, {}),
      secretStoresPlugin({ home: path.join(directory, 'bridge-home'), platform: 'darwin', backends: [] }),
    ],
  })

  return { store, bridge }
})

const approved = (store: Installation, bridge: Installation, scope: string) =>
  Effect.gen(function* () {
    const proposed = yield* store.kernel
      .invoke(secretsGrantsPropose, { secret: 'DISCORD_BOT_TOKEN', machine: bridge.did, machineLabel: 'bridge-box', scope })
      .pipe(withInvocation(agent))
    return yield* store.kernel.invoke(secretsGrantsApprove, { id: proposed.grant.id }).pipe(withInvocation(owner))
  })

const lookup = (bridge: Installation, alias: string) => bridge.kernel.invoke(secretsLookup, { alias }).pipe(withInvocation(owner))

const onNode = <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.provide(Effect.scoped(effect), NodeServices.layer)

/** Every cell of every sharing table on the bridge: where a cached value would sit. */
const bridgeTables = (bridge: Installation) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    const tables = yield* sql<{ readonly name: string }>`SELECT name FROM sqlite_master WHERE type = 'table'`
    const rows = yield* Effect.forEach(tables, table => sql<ReadonlyArray<unknown>>`SELECT * FROM ${sql.literal(table.name)}`)

    return JSON.stringify(rows)
  }).pipe(Effect.provide(SqlitePlatform.node({ filename: bridge.databasePath })))

describe('the owner-machine secret backend', () => {
  it.live('a granted bridge token resolves through the chain from the owner, audited under the bridge scope and cached nowhere', () =>
    onNode(
      Effect.gen(function* () {
        const { store, bridge } = yield* pair
        yield* approved(store, bridge, 'bridge')

        const found = yield* lookup(bridge, 'DISCORD_BOT_TOKEN')
        assert.strictEqual(found.store, 'owner-machine')
        assert.strictEqual(found.value === null ? null : Redacted.value(found.value), sentinel)
        const audit = yield* store.kernel.invoke(secretsAudit, {}).pipe(withInvocation(owner))
        assert.deepStrictEqual(
          audit.entries.map(entry => [entry.secret, entry.machine, entry.scope, entry.outcome]),
          [['DISCORD_BOT_TOKEN', bridge.did, 'bridge', 'granted']],
        )
        assert.notInclude(yield* bridgeTables(bridge), sentinel)
      }),
    ),
  )

  it.live('a revoked grant fails the next read with the owner refusal: no value was kept from the first one', () =>
    onNode(
      Effect.gen(function* () {
        const { store, bridge } = yield* pair
        const grant = yield* approved(store, bridge, 'bridge')
        yield* lookup(bridge, 'DISCORD_BOT_TOKEN')
        yield* store.kernel.invoke(secretsGrantsRevoke, { id: grant.grant.id, confirm: true }).pipe(withInvocation(owner))

        const failed = yield* lookup(bridge, 'DISCORD_BOT_TOKEN').pipe(Effect.flip)
        assert.strictEqual(failed._tag, 'SecretBackendFailure')
        assert.strictEqual(failed._tag === 'SecretBackendFailure' ? failed.backend : null, 'owner-machine')
        assert.notInclude(JSON.stringify(failed), sentinel)
      }),
    ),
  )

  it.live('a grant for another run kind does not open the bridge scope', () =>
    onNode(
      Effect.gen(function* () {
        const { store, bridge } = yield* pair
        yield* approved(store, bridge, 'fleet')

        const failed = yield* lookup(bridge, 'DISCORD_BOT_TOKEN').pipe(Effect.flip)
        assert.strictEqual(failed._tag === 'SecretBackendFailure' ? failed.backend : failed._tag, 'owner-machine')
      }),
    ),
  )

  it.live('holds only the listed aliases: any other alias is a miss that never asks the owner', () =>
    onNode(
      Effect.gen(function* () {
        const { store, bridge } = yield* pair
        yield* approved(store, bridge, 'bridge')

        const names = yield* bridge.kernel.invoke(secretsBackendNames, { backend: 'owner-machine' }).pipe(withInvocation(owner))
        assert.deepStrictEqual(names.names, ['DISCORD_BOT_TOKEN'])
        const missed = yield* lookup(bridge, 'ANTHROPIC_API_KEY')
        assert.deepStrictEqual([missed.value, missed.store], [null, null])
        const audit = yield* store.kernel.invoke(secretsAudit, {}).pipe(withInvocation(owner))
        assert.deepStrictEqual(audit.entries, [])
      }),
    ),
  )
})
