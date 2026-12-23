import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { Effect, Layer, Option } from 'effect'
import { SqlClient } from 'effect/sql'
import { local, type ProfileOptions, type Runtime, runtimeInfo, distributionBuiltins } from '../src/index.ts'
import { environment, platform, scratch } from './harness.ts'

/** The distribution's built-in entries, the runtime's and those its plugin packages carry. */
const builtinPlugins = await Effect.runPromise(distributionBuiltins().pipe(Effect.provide(NodeServices.layer)))

const session = <A, E>(options: {
  readonly home: string
  readonly profile?: ProfileOptions
  readonly use: Effect.Effect<A, E, Kernel | Runtime | SqlClient.SqlClient>
}) => options.use.pipe(Effect.provide(local(options.profile).pipe(Layer.provide(environment({ NOTRECODE_HOME: options.home })))))

/**
 * The invites built-in (invite-collab C4, lead decision 2026-11-26): on by default because an installation that never
 * invites pays nothing, placed after the four built-ins it composes, and registering its four operations without
 * touching the database at setup.
 */
describe('the invites built-in', () => {
  it('is registered on by default, after the grant, link, profile and rule it composes', () => {
    const ids = builtinPlugins.map(entry => entry.id)
    const invites = builtinPlugins.find(entry => entry.id === 'invites')
    assert.isDefined(invites, 'the runtime ships the invites entry')
    assert.isTrue(invites.enabledByDefault, 'invitations cost nothing until the first call, so they are on by default')
    assert.include(invites.description, 'Invitations', 'the settings catalog explains what the built-in is for')
    assert.deepStrictEqual(
      invites.manifest?.requires?.plugins,
      ['threads', 'members', 'web-app', 'web-auth', 'participants'],
      'the grant, the browser link, the guest profile and the member rule are requirements, not notes',
    )
    for (const required of ['threads', 'members', 'participants', 'web-app', 'web-auth']) assert.isBelow(ids.indexOf(required), ids.indexOf('invites'))
  })

  it.live(
    'loads on a shared home, registers every operation and writes nothing at setup',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        // A shared installation: a solo home leaves invitations off until the first Share (multiplayer M34).
        yield* dirs.writeJson(dirs.installationFile, { sharing: true })
        yield* session({
          home: dirs.home,
          profile: { project: dirs.project, pluginLoad: 'off' },
          use: Effect.gen(function* () {
            const kernel = yield* Kernel
            assert.include((yield* kernel.invoke(runtimeInfo, {})).plugins.builtin, 'invites')
            for (const operation of ['invites.create', 'invites.list', 'invites.revoke', 'invites.audit'])
              assert.isTrue(Option.isSome(yield* Effect.option(kernel.operation(operation))), `${operation} is registered`)
            const sql = yield* SqlClient.SqlClient
            // The rows, not their tables: a home that starts from the shared migrated copy may already have the empty tables.
            const tables = yield* sql<{ readonly name: string }>`SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('invites', 'invite_events')`
            for (const { name } of tables) assert.deepStrictEqual(yield* sql`SELECT * FROM ${sql(name)}`, [], `setup writes no row to ${name}`)
          }),
        })
      }).pipe(Effect.provide(platform)),
    10_000,
  )
})
