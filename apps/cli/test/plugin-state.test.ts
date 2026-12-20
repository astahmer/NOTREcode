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

const inScratch = <A, E>(config: Schema.Json | undefined, test: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notre-plugin-state-home-' })
    const project = yield* fs.makeTempDirectoryScoped({ prefix: 'notre-plugin-state-project-' })
    if (config !== undefined) yield* fs.writeFileString(path.join(home, 'config.json'), JSON.stringify(config))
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
        assert.strictEqual(yield* pluginState('tracing'), 'builtin-off')
        assert.strictEqual(yield* pluginState('threads'), 'absent')
        assert.strictEqual(yield* pluginState('no-such-plugin'), 'absent')
      }),
    ),
  )

  it.effect('a conditional built-in follows the config this installation records for it', () =>
    Effect.gen(function* () {
      assert.strictEqual(yield* inScratch({ plugins: { builtin: { backlog: { config: {} } } } }, pluginState('backlog')), 'builtin-off')
      assert.strictEqual(yield* inScratch({ plugins: { builtin: { backlog: { config: { sources: [] } } } } }, pluginState('backlog')), 'absent')
      assert.strictEqual(yield* inScratch({ plugins: { builtin: { tracing: { enabled: true } } } }, pluginState('tracing')), 'enabled')
    }),
  )
  it.effect('a people built-in is solo-off on a fresh home and absent once the home shares (M36)', () =>
    Effect.gen(function* () {
      // A fresh home is solo (M34): the boot leaves members, invitations and comments out, so the guard must say so too
      // rather than let a people command boot to find nothing serving it.
      for (const id of ['members', 'invites', 'comments']) assert.strictEqual(yield* inScratch(undefined, pluginState(id)), 'solo-off', id)
      // Shared by the setting, or by a people built-in switched on (the owner's live install): they load, nothing to refuse.
      assert.strictEqual(yield* inScratch({ sharing: true }, pluginState('members')), 'absent')
      assert.strictEqual(yield* inScratch({ plugins: { builtin: { presence: { enabled: true } } } }, pluginState('invites')), 'absent')
      // An explicit switch is still the whole answer, solo or not.
      assert.strictEqual(yield* inScratch({ plugins: { builtin: { comments: { enabled: false } } } }, pluginState('comments')), 'builtin-off')
      assert.strictEqual(yield* inScratch({ plugins: { builtin: { members: { enabled: true } } } }, pluginState('members')), 'enabled')
      // A built-in that is not a people one never asks about sharing.
      assert.strictEqual(yield* inScratch(undefined, pluginState('threads')), 'absent')
    }),
  )
})
