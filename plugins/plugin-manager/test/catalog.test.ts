import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { Effect, FileSystem, Path, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { pluginsAsset, pluginsCatalog, pluginsList } from '../src/contracts.ts'
import { Marketplace } from '../src/marketplace.ts'
import { scratch, session } from './harness.ts'

// Each test boots a runtime: seconds, not milliseconds.
const boots = 30_000

/**
 * The build carries its own marketplace (plans/work/marketplace-plan.md D1): `plugins.catalog` answers every plugin
 * the installation lists with its catalog page and `features.json`, with no docs build, and `plugins.asset` serves a
 * built-in's screenshot the catalog names — never another file of the checkout.
 */
describe('plugins.catalog', () => {
  it.live(
    'lists every plugin with its features and screenshots, filters by every word of a query, and serves a named screenshot',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        // The public index has its own test (plugin-index.test.ts); this one never reaches the network.
        yield* fs.makeDirectory(dirs.home, { recursive: true })
        yield* fs.writeFileString(
          path.join(dirs.home, 'config.json'),
          JSON.stringify({ plugins: { builtin: { 'plugin-manager': { config: { catalog: { enabled: false } } } } } }),
        )
        yield* session({
          home: dirs.home,
          use: Effect.gen(function* () {
            const kernel = yield* Kernel
            const listed = yield* kernel.invoke(pluginsList, {})
            const { entries } = yield* kernel.invoke(pluginsCatalog, {})
            assert.deepStrictEqual(entries.map(entry => entry.id).sort(), listed.map(plugin => plugin.id).sort())
            assert.deepStrictEqual(
              entries.map(entry => entry.name),
              entries.map(entry => entry.name).toSorted((left, right) => left.localeCompare(right, undefined, { sensitivity: 'base' })),
              'by name, case and accents aside, as localeCompare orders them',
            )

            // The date a card shows as "Updated": the commit date of the last change to the plugin's own directory,
            // from the checkout this build runs from. Its source has its own test below (a fixture checkout), so here a
            // date is either that source's answer or absent: never a guess from the day the test ran.
            for (const entry of entries) if (entry.updatedAt !== null) assert.isAbove(entry.updatedAt, Date.parse('2000-01-01'))

            const manager = entries.find(entry => entry.id === 'plugin-manager')
            assert.include(manager?.features.map(feature => feature.id) ?? [], 'publish-github')
            assert.isNotNull(manager?.pitch)

            const narrowed = yield* kernel.invoke(pluginsCatalog, { query: 'publish GITHUB' })
            assert.include(
              narrowed.entries.map(entry => entry.id),
              'plugin-manager',
            )
            assert.isBelow(narrowed.entries.length, entries.length)
            assert.deepStrictEqual((yield* kernel.invoke(pluginsCatalog, { query: 'zzz-no-such-word' })).entries, [])

            const shown = entries.find(entry => entry.kind === 'builtin' && entry.screenshots.length > 0)
            const pair = shown?.screenshots[0]
            assert.isDefined(shown)
            assert.isDefined(pair)
            const served = yield* kernel.invoke(pluginsAsset, { id: shown?.id ?? '', file: pair?.desktop ?? '' })
            assert.strictEqual(served.mediaType, 'image/png')
            assert.isAbove(served.size, 0)

            const refused = yield* Effect.flip(kernel.invoke(pluginsAsset, { id: shown?.id ?? '', file: 'package.json' }))
            assert.include(refused.message, 'not a screenshot the catalog names')
          }),
        })
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    boots,
  )
})

/**
 * The "Updated" source answers from the checkout it is pointed at, not from the one the test runs in: this builds a tiny
 * git repository with one dated commit and asks the same `Marketplace.updatedDates` a card asks. A build outside a
 * checkout (a shipped bundle, an rsync'd tree) then dates nothing, which is the contract, not an accident of CI.
 */
describe('marketplace updated dates', () => {
  const run = (
    spawner: ChildProcessSpawner.ChildProcessSpawner['Service'],
    cwd: string,
    args: ReadonlyArray<string>,
    env: Readonly<Record<string, string>> = {},
  ) =>
    Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* spawner.spawn(ChildProcess.make('git', [...args], { cwd, env, extendEnv: true, stdin: 'ignore' }))
        const [exitCode, stdout] = yield* Effect.all([handle.exitCode, Stream.decodeText(handle.stdout).pipe(Stream.mkString)], { concurrency: 'unbounded' })

        assert.strictEqual(Number(exitCode), 0, `git ${args.join(' ')}: ${stdout}`)
        return stdout
      }),
    )

  it.live(
    'reads the commit date of each plugin directory from the checkout it is given, and nothing for one it lacks',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
        const root = yield* fs.makeTempDirectoryScoped()
        const fixed = { GIT_AUTHOR_DATE: '2021-03-04T05:06:07Z', GIT_COMMITTER_DATE: '2021-03-04T05:06:07Z' }
        yield* run(spawner, root, ['init', '-q'])
        yield* fs.makeDirectory(path.join(root, 'plugins', 'plugin-manager'), { recursive: true })
        yield* fs.writeFileString(path.join(root, 'plugins', 'plugin-manager', 'catalog.txt'), 'the catalog a card draws\n')
        yield* run(spawner, root, ['add', '-A'])
        yield* run(spawner, root, ['-c', 'user.name=test', '-c', 'user.email=test@example.test', 'commit', '-q', '-m', 'the one dated change'], fixed)

        const dates = yield* Marketplace.updatedDates({ root, ids: ['plugin-manager', 'no-such-plugin'] })
        assert.strictEqual(dates.get('plugin-manager'), Date.parse('2021-03-04T05:06:07Z'))
        assert.isFalse(dates.has('no-such-plugin'))

        // Each plugin keeps its own newest commit, and a file moved to another plugin is a change to both.
        const moved = { GIT_AUTHOR_DATE: '2022-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2022-02-03T04:05:06Z' }
        const last = { GIT_AUTHOR_DATE: '2023-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2023-02-03T04:05:06Z' }
        const commit = ['-c', 'user.name=test', '-c', 'user.email=test@example.test', 'commit', '-q', '-m', 'a later change']
        yield* fs.makeDirectory(path.join(root, 'plugins', 'storage'))
        yield* run(spawner, root, ['mv', 'plugins/plugin-manager/catalog.txt', 'plugins/storage/catalog.txt'])
        yield* run(spawner, root, commit, moved)
        yield* fs.makeDirectory(path.join(root, 'plugins', 'vcs'))
        yield* fs.writeFileString(path.join(root, 'plugins', 'vcs', 'notes.txt'), 'the newest change\n')
        yield* run(spawner, root, ['add', '-A'])
        yield* run(spawner, root, commit, last)
        assert.deepStrictEqual([...(yield* Marketplace.updatedDates({ root, ids: ['storage', 'vcs', 'plugin-manager'] }))].sort(), [
          ['plugin-manager', Date.parse('2022-02-03T04:05:06Z')],
          ['storage', Date.parse('2022-02-03T04:05:06Z')],
          ['vcs', Date.parse('2023-02-03T04:05:06Z')],
        ])

        // A root that is no repository dates nothing instead of failing the marketplace.
        const outside = yield* fs.makeTempDirectoryScoped()
        assert.isFalse((yield* Marketplace.updatedDates({ root: outside, ids: ['plugin-manager'] })).has('plugin-manager'))
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    boots,
  )
})
