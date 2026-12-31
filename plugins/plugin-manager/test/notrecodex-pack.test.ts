import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { withConfigBuiltin } from '@notrecode/config/builtin'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { Effect, FileSystem, Path } from 'effect'
import { packsInstall, packsList, packsPreview, packsRemove, pluginsConfigure, pluginsDisable, pluginsInfo, pluginsList } from '../src/contracts.ts'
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

/** The core and TUI surface plugins the pack must never disable (audit §3). */
const neverDisabled = [
  'cli-repl',
  'participants',
  'config',
  'storage-libsql',
  'threads',
  'runs',
  'models',
  'agent-loop',
  'tools-core',
  'plugin-manager',
  'web-app',
  'web-auth',
  'docklayout',
  'tui',
]

const builtinsOf = (onlyBuiltins: ReadonlyArray<string>) => ({
  builtins: () => withConfigBuiltin(managerBuiltins),
  onlyBuiltins,
  pluginLoad: 'off' as const,
})

const expectedAliases = {
  btw: 'side',
  daemon: 'serve.status',
  'debug-config': 'config',
  delete: 'purge',
  experimental: 'plugins',
  goal: 'goals',
  import: 'sessions',
  logout: 'accounts.disable',
  mcp: 'mcp.servers.list',
  memories: 'memory',
  ps: 'processes',
  rename: 'threads.rename',
  warnings: 'health',
  worktree: 'workspaces.startThread',
}

const profile = builtinsOf(['config', 'plugin-manager'])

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
      assert.include(document.readme ?? '', 'cli-repl.aliases')
      assert.isTrue(yield* fs.exists(path.join(folder, 'README.md')))

      const plugins = document.plugins ?? []
      const ids = plugins.map(plugin => plugin.id)
      assert.deepStrictEqual(ids, [...new Set(ids)], 'no plugin is named twice')
      const enabled = plugins.filter(plugin => plugin.enabled !== false).map(plugin => plugin.id)
      const disabled = plugins.filter(plugin => plugin.enabled === false).map(plugin => plugin.id)
      assert.deepStrictEqual(enabled, enabledIds, 'the Codex-equivalent built-ins stay on')
      assert.strictEqual(disabled.length, 99, 'every Phase 0 audit §3 disable candidate is turned off')
      assert.deepStrictEqual(disabled, [...new Set(disabled)])
      assert.deepStrictEqual(disabled, disabled.toSorted(), 'the disabled list reads in a stable order')
      assert.deepStrictEqual(ids, [...enabled, ...disabled])
      assert.includeMembers(disabled, ['acp', 'activity', 'cli-chat', 'multiplayer', 'notreui', 'plans', 'projects', 'terminal', 'tui-mcp', 'watchtower'])
      for (const id of neverDisabled) assert.notInclude(disabled, id, `${id} stays on: the TUI and boot need it`)
      assert.notInclude(disabled, 'storage-libsql', 'a core storage driver is never disabled')
      assert.deepStrictEqual(document.settings, {
        'cli.defaultInterface': 'tui',
        'approvals.mode': 'auto-edit',
        'approvals.cycle': ['ask', 'auto-edit', 'full-access'],
        'approvals.cycleFullAccess': 'always',
      })
      assert.deepStrictEqual(plugins.find(plugin => plugin.id === 'cli-repl')?.config, { aliases: expectedAliases })
      for (const plugin of plugins) {
        assert.isUndefined(plugin.source, `${plugin.id}: a built-in needs no source`)
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.live(
    'plans on a scratch home with no skip items, installing then removing it restores the previous settings, and the disabled set still boots',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const folder = packFolder(path, 'notrecodex')
        const { document } = yield* decodePack(folder)
        const ids = (document.plugins ?? []).map(plugin => plugin.id)
        const disabledIds = (document.plugins ?? []).filter(plugin => plugin.enabled === false).map(plugin => plugin.id)
        const configFile = path.join(dirs.home, 'config.json')
        yield* fs.makeDirectory(dirs.home, { recursive: true })
        yield* fs.writeFileString(configFile, JSON.stringify({ cli: { defaultInterface: 'repl' } }))
        let before: unknown

        yield* session({
          home: dirs.home,
          profile,
          // The scratch home is the user's home too, so a plugin that reads HOME stays out of the real one.
          env: { HOME: dirs.home },
          use: Effect.gen(function* () {
            const kernel = yield* Kernel
            // Previous settings: one of the pack's plugins switched off on purpose, and one configured.
            yield* kernel.invoke(pluginsDisable, { id: 'reviews' })
            yield* kernel.invoke(pluginsConfigure, { id: 'checkpoints', config: { eachTurn: true } })
            before = JSON.parse(yield* fs.readFileString(configFile))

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
              ['change cli.defaultInterface', 'add approvals.mode', 'add approvals.cycle', 'add approvals.cycleFullAccess'],
            )
            assert.isTrue(plan.items.some(item => item.id === 'reviews' && item.action === 'change'))

            const listed = (yield* kernel.invoke(packsList, {})).find(pack => pack.name === 'notrecodex')
            assert.strictEqual(listed?.origin, 'builtin')
            assert.strictEqual(listed?.readme, document.readme)
            assert.deepStrictEqual(listed?.contents.settings, ['cli.defaultInterface', 'approvals.mode', 'approvals.cycle', 'approvals.cycleFullAccess'])

            const installed = yield* kernel.invoke(packsInstall, { source: folder, confirm: true })
            assert.deepStrictEqual(installed.installed, [], 'every plugin is a built-in')
            assert.deepStrictEqual(installed.enabled, enabledIds)
            assert.deepStrictEqual(
              installed.items.filter(item => item.action === 'skip'),
              [],
            )
            assert.isTrue(yield* fs.exists(path.join(dirs.home, 'packs', 'installed', 'notrecodex.json')))
            const statuses = new Map((yield* kernel.invoke(pluginsList, { onboarding: false })).map(plugin => [plugin.id, plugin.status]))
            for (const id of enabledIds) assert.notStrictEqual(statuses.get(id), 'disabled', `${id} is enabled by the pack`)
            for (const id of disabledIds) assert.strictEqual(statuses.get(id), 'disabled', `${id} is turned off by the pack`)
            assert.deepInclude(yield* kernel.invoke(pluginsInfo, { id: 'checkpoints' }), { config: { eachTurn: true } })
            const installedConfig = JSON.parse(yield* fs.readFileString(configFile))
            assert.deepStrictEqual(installedConfig.cli, { defaultInterface: 'tui' })
            assert.deepStrictEqual(installedConfig.approvals, {
              mode: 'auto-edit',
              cycle: ['ask', 'auto-edit', 'full-access'],
              cycleFullAccess: 'always',
            })
            assert.deepStrictEqual(installedConfig.plugins.builtin['cli-repl'].config, { aliases: expectedAliases })
          }),
        })

        // A fresh process boots the home with the disabled set and the core TUI/agent built-ins loaded.
        yield* session({
          home: dirs.home,
          profile: builtinsOf(['config', 'plugin-manager', 'threads', 'runs', 'models', 'tools', 'agent-loop', 'cli-repl']),
          env: { HOME: dirs.home },
          use: Effect.gen(function* () {
            const kernel = yield* Kernel
            assert.isDefined(yield* kernel.invokeEncoded('threads.list', {}), 'the core thread server serves after the disabled set boots')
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
            const afterRemove = JSON.parse(yield* fs.readFileString(configFile))
            assert.deepStrictEqual(afterRemove.cli, { defaultInterface: 'repl' })
            assert.isUndefined(afterRemove.plugins.builtin['cli-repl']?.config, 'the pack’s slash aliases are removed with its plugin config')
            assert.isFalse(yield* fs.exists(path.join(dirs.home, 'packs', 'installed', 'notrecodex.json')))
            assert.isUndefined((yield* kernel.invoke(packsList, {})).find(pack => pack.name === 'notrecodex' && pack.installed !== null))
          }),
        })
      }).pipe(Effect.provide(NodeServices.layer)),
    // boots a kernel with config and plugin-manager: about 2 s idle, 12 s measured at load 2.8 per core
    30_000,
  )
})
