import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { withConfigBuiltin } from '@notrecode/config/builtin'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { Effect, FileSystem, Path } from 'effect'
import { packsInstall, packsList, packsPreview, packsRemove, pluginsConfigure, pluginsDisable, pluginsInfo } from '../src/contracts.ts'
import { managerBuiltins, scratch, session } from './harness.ts'
import { decodePack, packFolder } from './pack-skeleton.ts'

/** The plugins Codex has an equivalent of that this runtime ships as built-ins. */
const enabledIds = [
  'cli-repl',
  'cli-headless',
  'threads',
  'sessions',
  'agent-loop',
  'agent-runtimes',
  'ai-accounts',
  'models',
  'policies',
  'workspace',
  'checkpoints',
  'reviews',
  'code-viewer',
  'processes',
  'delegation',
  'side-chat',
  'agent-plan',
  'goals',
  'triggers',
  'instructions',
  'skills',
  'external-hooks',
  'mcp',
  'memory',
  'usage',
]

const profile = { builtins: () => withConfigBuiltin(managerBuiltins), onlyBuiltins: ['config', 'plugin-manager'], pluginLoad: 'off' as const }

describe('the NOTREcodex pack', () => {
  it.live('decodes as a schema 2 pack document whose readme is its README.md, with its list of built-in plugins', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const folder = packFolder(path, 'notrecodex')
      const { document, readme } = yield* decodePack(folder)

      assert.strictEqual(document.format, 'notrecode.pack')
      assert.strictEqual(document.schema, 2)
      assert.strictEqual(document.name, 'notrecodex')
      assert.strictEqual(document.version, '0.1.0')
      assert.isAbove(document.description.length, 20)
      assert.strictEqual(document.readme, readme, 'notrecode.pack.json and README.md say the same thing')
      assert.include(document.readme ?? '', 'Unofficial')
      assert.include(document.readme ?? '', 'not affiliated')
      assert.include(document.readme ?? '', 'Apache-2.0')
      assert.include(document.readme ?? '', 'openai/codex')
      assert.include(document.readme ?? '', 'no OpenAI or Codex logos')
      assert.include(document.readme ?? '', 'notre packs preview packs/notrecodex')
      assert.include(document.readme ?? '', 'notre packs install packs/notrecodex')
      assert.include(document.readme ?? '', 'notre packs remove notrecodex')
      assert.isTrue(yield* fs.exists(path.join(folder, 'README.md')))

      const ids = (document.plugins ?? []).map(plugin => plugin.id)
      assert.deepStrictEqual(ids, [...new Set(ids)], 'no plugin is named twice')
      assert.deepStrictEqual(ids, enabledIds, 'every plugin Codex has an equivalent of, and only real built-ins')
      assert.deepStrictEqual(document.settings, { 'cli.defaultInterface': 'tui' })
      for (const plugin of document.plugins ?? []) {
        assert.notStrictEqual(plugin.enabled, false, `${plugin.id}: the skeleton disables no plugin yet`)
        assert.isUndefined(plugin.source, `${plugin.id}: a built-in needs no source`)
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.live(
    'plans on a scratch home with no skip items, and installing then removing it restores the previous settings',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const folder = packFolder(path, 'notrecodex')
        const { document } = yield* decodePack(folder)
        const ids = (document.plugins ?? []).map(plugin => plugin.id)
        const configFile = path.join(dirs.home, 'config.json')
        yield* fs.makeDirectory(dirs.home, { recursive: true })
        yield* fs.writeFileString(configFile, JSON.stringify({ cli: { defaultInterface: 'repl' } }))

        yield* session({
          home: dirs.home,
          profile,
          // The scratch home is the user's home too, so a plugin that reads HOME (`ai-accounts`, `sessions`, `instructions`) stays out of the real one.
          env: { HOME: dirs.home },
          use: Effect.gen(function* () {
            const kernel = yield* Kernel
            // Previous settings: one of the pack's plugins switched off on purpose, and one configured.
            yield* kernel.invoke(pluginsDisable, { id: 'reviews' })
            yield* kernel.invoke(pluginsConfigure, { id: 'checkpoints', config: { eachTurn: true } })
            const before: unknown = JSON.parse(yield* fs.readFileString(configFile))

            const plan = yield* kernel.invoke(packsPreview, { source: folder })
            assert.isFalse(plan.installed)
            assert.strictEqual(plan.pack, 'notrecodex')
            assert.strictEqual(plan.version, '0.1.0')
            assert.strictEqual(plan.origin, 'notrecode')
            assert.strictEqual(plan.readme, document.readme)
            assert.deepStrictEqual(plan.unmapped, [])
            assert.deepStrictEqual(plan.warnings, [])
            assert.deepStrictEqual(
              plan.items.filter(item => item.action === 'skip'),
              [],
              'every plugin of the pack exists as a built-in on this runtime',
            )
            assert.deepStrictEqual(
              plan.items.filter(item => item.kind === 'plugin').map(item => item.id),
              ids,
            )
            assert.deepStrictEqual(
              plan.items.filter(item => item.kind === 'setting').map(item => `${item.action} ${item.id}`),
              ['change cli.defaultInterface'],
            )
            assert.isTrue(plan.items.some(item => item.id === 'reviews' && item.action === 'change'))

            const listed = (yield* kernel.invoke(packsList, {})).find(pack => pack.name === 'notrecodex')
            assert.strictEqual(listed?.origin, 'builtin')
            assert.strictEqual(listed?.readme, document.readme)
            assert.deepStrictEqual(listed?.contents.settings, ['cli.defaultInterface'])

            const installed = yield* kernel.invoke(packsInstall, { source: folder, confirm: true })
            assert.deepStrictEqual(installed.installed, [], 'every plugin is a built-in')
            assert.deepStrictEqual(installed.enabled, ids)
            assert.deepStrictEqual(
              installed.items.filter(item => item.action === 'skip'),
              [],
            )
            assert.isTrue(yield* fs.exists(path.join(dirs.home, 'packs', 'installed', 'notrecodex.json')))
            for (const id of ids) {
              const info = yield* kernel.invoke(pluginsInfo, { id })
              assert.notStrictEqual(info.status, 'disabled', `${id} is enabled by the pack`)
            }
            assert.deepInclude(yield* kernel.invoke(pluginsInfo, { id: 'checkpoints' }), { config: { eachTurn: true } })
            assert.deepStrictEqual(JSON.parse(yield* fs.readFileString(configFile)).cli, { defaultInterface: 'tui' })

            const removed = yield* kernel.invoke(packsRemove, { name: 'notrecodex', confirm: true })
            assert.strictEqual(removed.pack, 'notrecodex')
            assert.strictEqual((yield* kernel.invoke(pluginsInfo, { id: 'reviews' })).status, 'disabled', 'reviews is back off')
            assert.strictEqual(
              (yield* kernel.invoke(pluginsInfo, { id: 'checkpoints' })).status,
              'disabled',
              'checkpoints is back to the profile default (off)',
            )
            assert.deepInclude(yield* kernel.invoke(pluginsInfo, { id: 'checkpoints' }), { config: { eachTurn: true } })
            assert.deepStrictEqual(JSON.parse(yield* fs.readFileString(configFile)), before, 'the settings file is as it was')
            assert.deepStrictEqual(JSON.parse(yield* fs.readFileString(configFile)).cli, { defaultInterface: 'repl' })
            assert.isFalse(yield* fs.exists(path.join(dirs.home, 'packs', 'installed', 'notrecodex.json')))
            assert.isUndefined((yield* kernel.invoke(packsList, {})).find(pack => pack.name === 'notrecodex' && pack.installed !== null))
          }),
        })
      }).pipe(Effect.provide(NodeServices.layer)),
    // boots a kernel with config and plugin-manager: about 2 s idle, 12 s measured at load 2.8 per core
    30_000,
  )
})
