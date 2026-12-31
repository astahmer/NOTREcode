import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { withConfigBuiltin } from '@notrecode/config/builtin'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { KeymapActive, KeymapBinding, KeymapPreset } from '@notrecode/runtime-contracts/keymap'
import { Effect, FileSystem, Path, Schema } from 'effect'
import { packsInstall, packsList, packsPreview, packsRemove, pluginsConfigure, pluginsDisable, pluginsInfo, pluginsList } from '../src/contracts.ts'
import { managerBuiltins, scratch, session } from './harness.ts'
import { decodePack, packFolder } from './pack-skeleton.ts'

/** The plugins that match a Codex feature, in the order of the README table that names each one's source. */
const enabledIds = [
  'cli-repl',
  'cli-headless',
  'threads',
  'sessions',
  'runs',
  'agent-loop',
  'agent-runtimes',
  'ai-accounts',
  'models',
  'policies',
  'decide',
  'tools',
  'web-tools',
  'artifacts',
  'workspace',
  'reviews',
  'code-viewer',
  'diagrams',
  'processes',
  'processes-supervisor',
  'delegation',
  'agent-presets',
  'side-chat',
  'agent-plan',
  'goals',
  'triggers',
  'instructions',
  'skills',
  'prompt-stash',
  'external-hooks',
  'mcp',
  'memory',
  'usage',
  'thread-titles',
  'config',
  'plugin-manager',
  'doctor',
  'health',
  'secrets',
  'secret-stores',
  'cloud-sessions',
  'web-app',
  'web-auth',
  'web',
  'ui-host',
  'docklayout',
  'themes',
  'voice',
  'catch-up',
  'notrecodex-themes',
]

/** The core and surface plugins the pack must never disable: boot, the TUI and the desktop-app shell need them. */
const neverDisabled = [
  'cli-repl',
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
  recap: 'catchUp.recap',
  rename: 'threads.rename',
  warnings: 'health',
  worktree: 'workspaces.startThread',
}

/** The settings that lay the web shell out like the Codex desktop app, in the pack's order. */
const webSettings = [
  'web.theme',
  'web.tintOwnMessages',
  'web.composerPlaceholder',
  'threads.newPageHeading',
  'threads.newPageQuestion',
  'web.railKinds',
  'web.railPlace',
  'web.panelNames',
  'web.regions',
  'web.phoneBar',
  'web.hiddenParts',
  'web.contextColumnStartsFolded',
  'web.keymapPresets',
  'web.keymapActive',
]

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
      assert.include(document.readme ?? '', '/recap')
      assert.include(document.readme ?? '', '/feedback')
      assert.isTrue(yield* fs.exists(path.join(folder, 'README.md')))

      const plugins = document.plugins ?? []
      const ids = plugins.map(plugin => plugin.id)
      assert.deepStrictEqual(ids, [...new Set(ids)], 'no plugin is named twice')
      const enabled = plugins.filter(plugin => plugin.enabled !== false).map(plugin => plugin.id)
      const disabled = plugins.filter(plugin => plugin.enabled === false).map(plugin => plugin.id)
      assert.deepStrictEqual(enabled, enabledIds, 'only the built-ins that match a Codex feature are on')
      assert.strictEqual(disabled.length, 112, 'every built-in with no Codex feature is turned off')
      assert.deepStrictEqual(disabled, [...new Set(disabled)])
      assert.deepStrictEqual(disabled, disabled.toSorted(), 'the disabled list reads in a stable order')
      assert.deepStrictEqual(ids, [...enabled, ...disabled])
      assert.includeMembers(disabled, ['acp', 'activity', 'cli-chat', 'multiplayer', 'notreui', 'plans', 'projects', 'terminal', 'tui-mcp', 'watchtower'])
      for (const id of neverDisabled) assert.notInclude(disabled, id, `${id} stays on: the TUI and boot need it`)
      assert.notInclude(disabled, 'storage-libsql', 'a core storage driver is never disabled')
      const { 'tui.look': look, 'web.keymapPresets': webPresets, 'web.keymapActive': webActive, ...settings } = document.settings ?? {}
      assert.deepStrictEqual(settings, {
        'cli.defaultInterface': 'tui',
        'approvals.mode': 'auto-edit',
        'approvals.cycle': ['ask', 'auto-edit', 'full-access'],
        'approvals.cycleFullAccess': 'always',
        // The Codex desktop app's layout as web settings: the Codex palette, the rail it draws and no meters around the composer.
        'web.theme': { mode: 'system', name: 'codex' },
        'web.tintOwnMessages': false,
        // The app's empty thread: its heading over the project and its message box's words.
        'web.composerPlaceholder': 'Ask NOTREcodex anything, @ to use plugins or use files',
        'threads.newPageHeading': true,
        'threads.newPageQuestion': 'What should we build in {project}?',
        'web.railKinds': ['discover', 'triggers', 'skills'],
        // The app's one sidebar of rows: the rail's views as rows over the thread list.
        'web.railPlace': 'sidebar',
        'web.panelNames': { discover: 'Plugins', triggers: 'Automations' },
        'web.regions': {
          'thread.composer.start': { hidden: ['core:quota'] },
          'thread.composer.meter': { hidden: ['core:quota', 'usage.meter'] },
          'thread.composer.end': { hidden: ['core:context'] },
          'thread.context': { hidden: ['core:context'] },
          'shell.statusbar': { hidden: ['core:status-row'] },
        },
        'web.phoneBar': { places: ['threads', 'new', 'search', 'more'] },
        // What the app does not draw: tabs, a view header, row marks, the model chip, share, receipts, a status bar.
        'web.hiddenParts': [
          'sidebar-header',
          'thread-row-marks',
          'tabs',
          'route-chip',
          'share',
          'turn-rail',
          'date-dividers',
          'answer-receipts',
          'approval-receipts',
          'composer-extras',
          'status-bar',
        ],
        'web.contextColumnStartsFolded': true,
        'tui.statusLine': { items: ['model-effort', 'folder', 'thread-name'] },
      })
      // Codex's terminal as data: one column, the prompt between rules, a numbered approval list and two footer rows.
      assert.deepInclude(look, {
        frame: 'column',
        prompt: '› ',
        speakers: 'marks',
        answerMark: '• ',
        approval: 'menu',
        status: 'lines',
        hint: '? for shortcuts',
        overlay: 'bottom',
        pickerHint: 'enter select · esc back',
        modeNote: 'Restart to apply. Launch overrides still apply.',
        notes: { info: '• ', error: '■ ' },
        agentsHint: '← for agents',
        warningsHint: '⚠ {count} warning{s} · f2 to view',
      })
      assert.notInclude(JSON.stringify(look), 'Codex', 'the name Codex stays out of what NOTREcodex draws (decision X3)')
      assert.deepStrictEqual(webActive, { tui: 'codex' })
      assert.isTrue(Schema.is(KeymapActive)(webActive))
      const presets = Schema.decodeUnknownSync(Schema.Array(KeymapPreset))(webPresets)
      assert.deepStrictEqual(
        presets.map(preset => [preset.id, preset.name]),
        [['codex', 'Codex']],
      )
      const codexBindings = presets[0]?.bindings ?? []
      assert.isAbove(codexBindings.length, 0)
      for (const binding of codexBindings) {
        assert.strictEqual(binding.surface, 'tui', `${binding.key} is a TUI binding`)
        assert.isTrue(Schema.is(KeymapBinding)(binding))
      }
      assert.strictEqual(new Set(codexBindings.map(binding => binding.key)).size, codexBindings.length, 'no key is bound twice')
      assert.deepInclude(codexBindings, { key: 'ctrl+r', command: 'tui.composer.history.search', surface: 'tui' })
      assert.deepInclude(codexBindings, { key: 'ctrl+t', command: 'tui.panes.set', surface: 'tui', input: { mode: 'transcript' } })
      assert.isFalse(
        codexBindings.some(binding => binding.key.includes(' ')),
        'the keymap contract keys are single chords',
      )
      assert.deepStrictEqual(plugins.find(plugin => plugin.id === 'cli-repl')?.config, { aliases: expectedAliases })
      // The app draws no line under a turn and no time beside a tool row.
      assert.deepStrictEqual(plugins.find(plugin => plugin.id === 'agent-loop')?.config, { turnSummary: { footer: false, toolTiming: false } })
      for (const plugin of plugins) {
        assert.isUndefined(plugin.source, `${plugin.id}: a built-in needs no source`)
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.live('names every built-in, and turns one on only when the README table names the Codex feature it matches and its source', () =>
    Effect.gen(function* () {
      const path = yield* Path.Path
      const { document, readme } = yield* decodePack(packFolder(path, 'notrecodex'))
      const plugins = document.plugins ?? []
      const enabled = plugins.filter(plugin => plugin.enabled !== false).map(plugin => plugin.id)

      const rows = readme
        .split('\n')
        .map(line => /^\| `([a-z0-9-]+)` +\| (.+?) +\| `(codex-rs\/[^`]+)` +\|$/.exec(line))
        .filter(match => match !== null)
      for (const [line, , feature] of rows) assert.isAbove(feature?.trim().length ?? 0, 2, `${line}: the row names a Codex feature`)
      assert.deepStrictEqual(
        rows.map(([, id]) => id),
        enabled,
        'a plugin is on exactly when the README table has its row, in the same order',
      )
      assert.include(readme, 'openai/codex at `cfbdbdc` on 2026-12-31', 'the table says which Codex revision it was read in, and when')

      const builtinIds = withConfigBuiltin(managerBuiltins).map(builtin => builtin.id)
      assert.sameMembers(
        plugins.map(plugin => plugin.id),
        builtinIds,
        'the pack names every built-in of this runtime and nothing else, so a new built-in is decided, never left on by default',
      )

      const on = new Set(enabled)
      const gaps = withConfigBuiltin(managerBuiltins)
        .filter(builtin => on.has(builtin.id))
        .flatMap(builtin =>
          (builtin.manifest?.requires?.plugins ?? [])
            .map(required => (typeof required === 'string' ? required : required.id))
            .filter(required => builtinIds.includes(required) && !on.has(required))
            .map(required => `${builtin.id} needs ${required}`),
        )
      assert.deepStrictEqual(gaps, [], 'a plugin the pack turns on never needs one it turns off: it would fail to load on install')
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
              [
                'change cli.defaultInterface',
                'add approvals.mode',
                'add approvals.cycle',
                'add approvals.cycleFullAccess',
                ...webSettings.map(key => `add ${key}`),
                'add tui.statusLine',
                'add tui.look',
              ],
            )
            assert.isTrue(plan.items.some(item => item.id === 'reviews' && item.action === 'change'))

            const listed = (yield* kernel.invoke(packsList, {})).find(pack => pack.name === 'notrecodex')
            assert.strictEqual(listed?.origin, 'builtin')
            assert.strictEqual(listed?.readme, document.readme)
            assert.deepStrictEqual(listed?.contents.settings, [
              'cli.defaultInterface',
              'approvals.mode',
              'approvals.cycle',
              'approvals.cycleFullAccess',
              ...webSettings,
              'tui.statusLine',
              'tui.look',
            ])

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
            const webConfig = installedConfig.plugins.builtin.web.config
            assert.deepStrictEqual(webConfig.theme, { mode: 'system', name: 'codex' })
            assert.deepStrictEqual(webConfig.keymapActive, { tui: 'codex' })
            assert.deepStrictEqual(
              webConfig.keymapPresets.map((preset: KeymapPreset) => [
                preset.id,
                preset.name,
                preset.bindings.every((binding: KeymapBinding) => binding.surface === 'tui'),
              ]),
              [['codex', 'Codex', true]],
            )
            assert.isUndefined(webConfig.keymapBindings, 'the person’s own bindings stay empty for them to set')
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
