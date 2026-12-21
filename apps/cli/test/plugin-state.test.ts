import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { isBuiltinEnabled } from '@notrecode/runtime'
import { ConfigProvider, Effect, FileSystem, Path, type Schema } from 'effect'
import { builtinPlacements } from '../src/exposed/builtin-operations.gen.ts'
import { pluginState } from '../src/exposed/plugin-state.ts'
import { capabilities, cliCatalog } from '../src/profile.ts'

/** The CLI profile's own entries: what the pre-boot guard answers for. */
const cliEntries = await Effect.runPromise(
  cliCatalog({ enabled: new Set(capabilities), scripted: undefined, autoWorkspace: false }).pipe(Effect.provide(NodeServices.layer)),
)

/**
 * The pre-boot guard answers "is this word a built-in that is off?" from the generated placements, not from the runtime's
 * catalogue (`apps/cli/test/thin-import-graph.test.ts` holds the import side). These tests hold the answers: the same as
 * the CLI profile's `cliCatalog` for an entry with nothing recorded, and for a conditional one with a config.
 */

/** Why a solo home leaves a people built-in off, and the command that turns sharing on. */
const solo = { why: 'only you use this installation', command: 'notre sharing start' }

const inScratch = <A, E>(config: Schema.Json | undefined, test: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>, recognised?: Schema.Json) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notre-plugin-state-home-' })
    const project = yield* fs.makeTempDirectoryScoped({ prefix: 'notre-plugin-state-project-' })
    if (config !== undefined) yield* fs.writeFileString(path.join(home, 'config.json'), JSON.stringify(config))
    if (recognised !== undefined) yield* fs.writeFileString(path.join(home, 'sharing-recognised.json'), JSON.stringify(recognised))
    return yield* test.pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: { NOTRECODE_HOME: home, NOTRECODE_PROJECT: project } }))))
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))

describe('the pre-boot plugin state', () => {
  it('the generated placements are the CLI profile’s, entry for entry', () => {
    // The guard answers for the CLI's boot, not the distribution's catalogue: the distribution ships the capability entries
    // off and the CLI's profile turns them on, so a table read from the catalogue refused commands the boot served.
    assert.deepStrictEqual(
      builtinPlacements,
      cliEntries.map(entry => ({
        id: entry.id,
        enabled: isBuiltinEnabled(entry, { plugins: { builtin: {} } }),
        conditional: entry.enabledWhen !== undefined,
        people: entry.people === true,
        operations: entry.manifest?.capabilities?.operations ?? [],
      })),
    )
  })

  it.effect('a built-in off by default is builtin-off, one on by default is absent, with nothing recorded', () =>
    inScratch(
      undefined,
      Effect.gen(function* () {
        assert.deepStrictEqual(yield* pluginState('tracing'), { state: 'builtin-off' })
        assert.deepStrictEqual(yield* pluginState('threads'), { state: 'absent' })
        assert.deepStrictEqual(yield* pluginState('no-such-plugin'), { state: 'absent' })
      }),
    ),
  )

  it.effect('a conditional built-in follows the config this installation records for it', () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(yield* inScratch({ plugins: { builtin: { backlog: { config: {} } } } }, pluginState('backlog')), { state: 'builtin-off' })
      assert.deepStrictEqual(yield* inScratch({ plugins: { builtin: { backlog: { config: { sources: [] } } } } }, pluginState('backlog')), { state: 'absent' })
      assert.deepStrictEqual(yield* inScratch({ plugins: { builtin: { tracing: { enabled: true } } } }, pluginState('tracing')), { state: 'enabled' })
    }),
  )
  it.effect('a people built-in is builtin-off on a fresh home, with the reason, and absent once the home shares (M36, PR #82 review 2)', () =>
    Effect.gen(function* () {
      // A fresh home is solo (M34): the boot leaves members, invitations and comments out, so the guard must say so too
      // rather than let a people command boot to find nothing serving it. It is the normal off state (point 1), with why.
      for (const id of ['members', 'invites', 'comments']) {
        assert.deepStrictEqual(yield* inScratch(undefined, pluginState(id)), { state: 'builtin-off', reason: solo }, id)
      }
      // Shared by the setting: they load, nothing to refuse.
      assert.deepStrictEqual(yield* inScratch({ sharing: true }, pluginState('members')), { state: 'absent' })
      // Another people built-in switched on turns that one on, never sharing (point 1): invites stays off.
      assert.deepStrictEqual(yield* inScratch({ plugins: { builtin: { presence: { enabled: true } } } }, pluginState('invites')), {
        state: 'builtin-off',
        reason: solo,
      })
      // A sharing answer the first boot kept beside config.json (point 2) is read too.
      assert.deepStrictEqual(yield* inScratch(undefined, pluginState('invites'), { database: 'data/notrecode.sqlite', on: true, detail: 'invites' }), {
        state: 'absent',
      })
      // An explicit switch is still the whole answer, solo or not, and carries no reason.
      assert.deepStrictEqual(yield* inScratch({ plugins: { builtin: { comments: { enabled: false } } } }, pluginState('comments')), { state: 'builtin-off' })
      assert.deepStrictEqual(yield* inScratch({ plugins: { builtin: { members: { enabled: true } } } }, pluginState('members')), { state: 'enabled' })
      // A built-in that is not a people one never asks about sharing.
      assert.deepStrictEqual(yield* inScratch(undefined, pluginState('threads')), { state: 'absent' })
    }),
  )
})
