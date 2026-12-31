import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { isBuiltinEnabled, requiredPlugins } from '@notrecode/runtime'
import { ConfigProvider, Effect, FileSystem, Path, type Schema } from 'effect'
import { builtinPlacements } from '../src/exposed/builtin-operations.gen.ts'
import { offOwnerOf, pluginState } from '../src/exposed/plugin-state.ts'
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
const solo = { kind: 'solo', why: 'only you use this installation', command: 'notre sharing start' }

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
        requires: requiredPlugins(entry.manifest ?? {}).map(required => required.id),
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

  it.effect('a built-in that is on is off while a plugin it requires is switched off by hand, and names that plugin (q7m2xk4d)', () =>
    Effect.gen(function* () {
      // `threads` off by hand: the boot turns on no requirement a person switched off and leaves `inbox` out with it
      // (`enabledBuiltinIds`), so `notre inbox list` must name threads, not answer `unknown command "inbox"`.
      const threadsOff = { plugins: { builtin: { threads: { enabled: false } } } }
      const becauseThreads = { kind: 'requires', plugin: 'threads', why: 'the threads plugin it requires is disabled', command: 'notre plugins enable threads' }
      assert.deepStrictEqual(yield* inScratch(threadsOff, pluginState('inbox')), { state: 'builtin-off', reason: becauseThreads })
      assert.deepStrictEqual(yield* inScratch(threadsOff, offOwnerOf(['inbox', 'list'])), { plugin: 'inbox', state: 'builtin-off', reason: becauseThreads })
      // Through another requirement: delegation needs triggers, which needs threads.
      assert.deepStrictEqual(yield* inScratch(threadsOff, pluginState('delegation')), { state: 'builtin-off', reason: becauseThreads })
      // Its own switch on changes nothing while the requirement stays off.
      const inboxOn = { plugins: { builtin: { threads: { enabled: false }, inbox: { enabled: true } } } }
      assert.deepStrictEqual(yield* inScratch(inboxOn, pluginState('inbox')), { state: 'builtin-off', reason: becauseThreads })
      // Its own switch off is the whole answer: no requirement reason.
      const bothOff = { plugins: { builtin: { threads: { enabled: false }, inbox: { enabled: false } } } }
      assert.deepStrictEqual(yield* inScratch(bothOff, pluginState('inbox')), { state: 'builtin-off' })
      // A requirement off by default is turned on by the boot (`closeOverRequirements`): not a reason.
      assert.deepStrictEqual(yield* inScratch(undefined, pluginState('inbox')), { state: 'absent' })
    }),
  )

  it.effect('the pull-request lines name the GitHub pull requests plugin as off, whatever GitHub Issues is set to', () =>
    Effect.gen(function* () {
      const line = ['vcs', 'pull-request', 'list']
      // Nothing recorded: the off plugin that owns `vcs pullRequest list` is the pull-requests one, named.
      assert.deepStrictEqual(yield* inScratch(undefined, offOwnerOf(line)), { plugin: 'pull-requests-github', state: 'builtin-off' })
      // GitHub Issues on does not switch pull requests on: the line is still refused, by the same plugin.
      const issuesOn = { plugins: { builtin: { 'workstream-github': { enabled: true, config: { command: '/usr/local/bin/gh' } } } } }
      assert.deepStrictEqual(yield* inScratch(issuesOn, offOwnerOf(line)), { plugin: 'pull-requests-github', state: 'builtin-off' })
      // Its own switch on serves the line: nothing is off.
      const prOn = { plugins: { builtin: { 'pull-requests-github': { enabled: true } } } }
      assert.strictEqual(yield* inScratch(prOn, offOwnerOf(line)), undefined)
      assert.deepStrictEqual(yield* inScratch(prOn, pluginState('pull-requests-github')), { state: 'enabled' })
    }),
  )
})
