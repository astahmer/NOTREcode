import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { withConfigBuiltin } from '@notrecode/config/builtin'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { t3codeLayoutPreset } from '@notrecode/runtime-contracts/layout'
import { SettingsNav } from '@notrecode/runtime-contracts/settings-category'
import { Effect, FileSystem, Option, Path, Record, Schema } from 'effect'
import {
  PackDocument,
  packsInstall,
  packsList,
  packsPreview,
  packsRemove,
  pluginsConfigure,
  pluginsDisable,
  pluginsInfo,
  pluginsList,
} from '../src/contracts.ts'
import { managerBuiltins, scratch, session } from './harness.ts'

/**
 * The built-in t3code layout with the NOTREt3 thread sidebar in its left dock, 256 px wide and with no header over it, as
 * t3code draws it: the pack's own layout preset. Read back as JSON, the shape the decoded settings hold.
 */
const notret3Layout: Schema.Json = JSON.parse(
  JSON.stringify({
    ...t3codeLayoutPreset,
    id: 'notret3',
    document: {
      ...t3codeLayoutPreset.document,
      layout: {
        ...t3codeLayoutPreset.document.layout,
        panels: { ...t3codeLayoutPreset.document.layout.panels, p2: { id: 'p2', kind: 'notret3-sidebar.threads', params: {} } },
        docks: {
          ...t3codeLayoutPreset.document.layout.docks,
          left: { group: 'g2', collapsed: false, width: 256, rail: false, header: false },
          right: { group: 'g3', collapsed: true, width: 540, rail: false, header: false },
        },
        bottom: { ...t3codeLayoutPreset.document.layout.bottom, header: false },
      },
    },
  }),
)

/** The shipped NOTREt3 pack folder: a configuration of built-in plugins, never a fork. */
const packFolder = (path: Path.Path) => path.join(import.meta.dirname, '..', '..', '..', 'packs', 'notret3')

const decodePack = Effect.fn('decode notret3 pack')(function* (folder: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const text = yield* fs.readFileString(path.join(folder, 'notrecode.pack.json'))
  const readme = yield* fs.readFileString(path.join(folder, 'README.md'))
  const document = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(PackDocument))(text)

  return { document, readme }
})

/** The README's matching table: one `| \`plugin\` | t3code feature | source |` row per plugin the pack leaves on. */
const matchingRows = (readme: string) =>
  readme
    .split('\n')
    .map(line => /^\| `([a-z0-9-]+)` \| (.*) \| (.*) \|$/u.exec(line))
    .filter(match => match !== null)
    .map(([, id = '', feature = '', source = '']) => ({ id, feature: feature.trim(), source: source.trim() }))

describe('the NOTREt3 pack', () => {
  it.live('decodes as a schema 2 pack document whose readme is its README.md, with its list of built-in plugins', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const folder = packFolder(path)
      const { document, readme } = yield* decodePack(folder)

      assert.strictEqual(document.format, 'notrecode.pack')
      assert.strictEqual(document.schema, 2)
      assert.strictEqual(document.name, 'notret3')
      assert.strictEqual(document.version, '0.1.0')
      assert.isAbove(document.description.length, 20)
      assert.strictEqual(document.readme, readme, 'notrecode.pack.json and README.md say the same thing')
      assert.include(document.readme ?? '', 'not affiliated')
      assert.include(document.readme ?? '', 'T3 Tools Inc.')
      assert.include(document.readme ?? '', 'MIT')
      assert.include(document.readme ?? '', 'notre packs preview packs/notret3')
      assert.include(document.readme ?? '', 'notre packs install packs/notret3')
      assert.include(document.readme ?? '', 'notre packs remove notret3')
      assert.include(document.readme ?? '', 'threads.snoozePresets')
      assert.isTrue(yield* fs.exists(path.join(folder, 'README.md')))

      const ids = (document.plugins ?? []).map(plugin => plugin.id)
      assert.deepStrictEqual(ids, [...new Set(ids)], 'no plugin is named twice')
      for (const plugin of document.plugins ?? []) {
        assert.isUndefined(plugin.source, `${plugin.id}: a built-in needs no source`)
      }
      const enabled = (document.plugins ?? []).filter(plugin => plugin.enabled !== false).map(plugin => plugin.id)
      const disabled = (document.plugins ?? []).filter(plugin => plugin.enabled === false).map(plugin => plugin.id)
      const rows = matchingRows(readme)
      assert.deepStrictEqual(
        [...enabled].sort(),
        rows.map(row => row.id).sort(),
        'every plugin the pack leaves on has exactly one row naming the t3code feature it matches, and every row is on',
      )
      for (const row of rows) {
        assert.isAbove(row.feature.length, 0, `${row.id} names a t3code feature`)
        assert.isAbove(row.source.length, 0, `${row.id} names where t3code documents it`)
      }
      assert.includeMembers(enabled, [
        'threads',
        'agent-runtimes',
        'notret3-themes',
        'notret3-prompt-links',
        'notret3-stash',
        'notret3-header',
        'notret3-sidebar',
      ])
      // NOTREcode-only plugins with no t3code counterpart are off.
      assert.includeMembers(disabled, ['inbox', 'workflows', 'members', 'code-intel', 'themes', 'acp', 'tui-mcp', 'watchtower', 'multiplayer', 'prompt-stash'])
      assert.deepStrictEqual(
        (document.plugins ?? []).find(plugin => plugin.id === 'project-scripts')?.config,
        { sources: ['notrecode', 't3json'] },
        "project-scripts reads a project's t3.json",
      )
      const settings = Record.remove(document.settings ?? {}, 'web.settingsNav')
      const headings = Option.getOrElse(Schema.decodeUnknownOption(SettingsNav)(document.settings?.['web.settingsNav'] ?? []), () => [])
      assert.deepStrictEqual(
        settings,
        {
          'threads.snoozePresets': [
            { kind: 'after', minutes: 60 },
            { kind: 'after', minutes: 180 },
            { kind: 'at', day: 'today', time: '18:00' },
            { kind: 'at', day: 'tomorrow', time: '09:00' },
            { kind: 'at', day: 'monday', time: '09:00' },
          ],
          'web.theme': { mode: 'system', name: 'notret3-default' },
          'web.layoutPresets': [notret3Layout],
          'web.layoutPreset': 'notret3',
          'web.keymapActive': { web: 't3code' },
          'web.settingsOpensIn': 'overlay',
          'web.composerPlaceholder': 'Ask anything. @ files, $ skills, / commands',
          'web.replyPlaceholder': 'Ask anything. @ files, $ skills, / commands',
          'web.regions': {
            'shell.statusbar': { hidden: ['core:status-row'] },
            'thread.header': { hidden: ['core:actions', 'core:replay', 'core:launchers', 'core:trail'] },
            'thread.composer.start': { hidden: ['core:plan', 'core:status', 'core:messages'] },
            'thread.composer.end': { hidden: ['core:more', 'core:context'] },
            'thread.composer.meter': { hidden: ['core:folder', 'core:quota', 'usage.meter'] },
            'thread.rail': { hidden: ['core:rail'] },
            'thread.context': { hidden: ['core:context'], shown: ['workspace.folder-git'] },
            'thread.composer.dock': { shown: ['workspace.folder-git'], destinations: { 'workspace.folder-git': 'thread.context' } },
            'shell.phone-nav': { hidden: ['core:phone-nav'] },
            'shell.sidebar-top': { hidden: ['core:history', 'core:new-thread', 'core:palette'], shown: ['core:name'] },
            'shell.rail-foot': {
              hidden: ['open-browser', 'copy-url', 'pair-phone', 'pair-webmcp', 'core:theme'],
              order: ['core:settings', 'pull-requests', 'usage'],
            },
          },
          'threads.phoneHeader': 'crumb',
          'web.contextPlacement': 'card',
          'web.replyMeta': 'hidden',
          'web.answerActions': ['copy', 'threads/fork', 'annotations/reply', 'time'],
          'web.workSummary': 'actions',
          'web.composerStart': 'clip',
          'web.settingsFrame': 'wide',
          'web.settingsChrome': 'crumb',
          'web.timeDividers': 'hidden',
          'web.composerFocus': 'quiet',
          'web.composerPadding': 'roomy',
          'web.phoneComposer': 'collapsed',
          'web.sidebarLines': 'edge',
          'web.projectBadge': 'folder',
          'web.pathLinks': 'plain',
          'web.startRow': 'spread',
          'web.modelNames': 'short',
          'web.tintOwnMessages': false,
          'threads.newPageHeading': true,
          'threads.newPageQuestion': 'What should we build in {project}?',
          'threads.newPageMark': false,
          'threads.newPageWidth': 700,
          'reviews.filesStartCollapsed': true,
          'reviews.toolbar': 'source',
          'web.topBars': 'open',
          'web.threadStart': 'top',
          'web.workRow': 'ruled',
          'web.settingsRows': 'bare',
          'web.settingsControls': 'switches',
          'web.startHeading': 'regular',
          'web.startWorks': 'branch',
          'workspace.folderActions': { look: 'split' },
          'web.terminalChrome': 'floating',
        },
        'the t3code Snooze presets, the Default theme, the t3code layout with the NOTREt3 sidebar, the phone crumb, the details card, the reply and summary looks, the paperclip, the wide Settings, the t3code keymap, Settings as a dialog, the t3code message box hint and the t3code regions',
      )
      const navEntries = headings.flatMap(heading => heading.sections ?? [])
      assert.deepEqual(
        headings.map(heading => heading.title),
        ['', 'Agents', 'Code', 'Connections', 'Plugins'],
      )
      assert.isAbove(navEntries.length, 40, 'the pack names every section of its plugins')
      assert.isTrue(
        navEntries.every(entry => typeof entry.icon === 'string' && entry.icon.length > 0),
        'every section the pack names has an icon',
      )
      assert.strictEqual(new Set(navEntries.map(entry => entry.icon)).size, navEntries.length, 'every section has its own icon')
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.live(
    'plans on a scratch home with no skip items, and installing then removing it restores the previous settings',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const folder = packFolder(path)
        const { document } = yield* decodePack(folder)
        const ids = (document.plugins ?? []).map(plugin => plugin.id)
        const enabledIds = (document.plugins ?? []).filter(plugin => plugin.enabled !== false).map(plugin => plugin.id)
        const disabledIds = ids.filter(id => !enabledIds.includes(id))
        const configFile = path.join(dirs.home, 'config.json')

        yield* session({
          home: dirs.home,
          // ai-accounts, which the pack turns on, reads HOME for its CLI profiles: the scratch home, never the real one.
          env: { HOME: dirs.home },
          // The pack sets settings, which the config plugin's registry checks.
          profile: { builtins: () => withConfigBuiltin(managerBuiltins) },
          use: Effect.gen(function* () {
            const kernel = yield* Kernel
            // Previous settings: one of the pack's plugins switched off on purpose, and one configured.
            yield* kernel.invoke(pluginsDisable, { id: 'project-scripts' })
            yield* kernel.invoke(pluginsConfigure, { id: 'checkpoints', config: { eachTurn: true } })
            const before: unknown = JSON.parse(yield* fs.readFileString(configFile))

            const builtins = (yield* kernel.invoke(pluginsList, { onboarding: false })).filter(plugin => plugin.source === 'builtin').map(plugin => plugin.id)
            assert.includeMembers(ids, builtins, 'the pack names every built-in plugin, on or off, so nothing is left at its default')

            const plan = yield* kernel.invoke(packsPreview, { source: folder })
            assert.isFalse(plan.installed)
            assert.strictEqual(plan.pack, 'notret3')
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
                'add threads.snoozePresets',
                'add web.theme',
                'add web.layoutPresets',
                'add web.layoutPreset',
                'add web.keymapActive',
                'add web.settingsOpensIn',
                'add web.composerPlaceholder',
                'add web.replyPlaceholder',
                'add web.regions',
                'add threads.phoneHeader',
                'add web.contextPlacement',
                'add web.replyMeta',
                'add web.answerActions',
                'add web.workSummary',
                'add web.composerStart',
                'add web.settingsFrame',
                'add web.settingsChrome',
                'add web.settingsNav',
                'add web.timeDividers',
                'add web.composerFocus',
                'add web.composerPadding',
                'add web.phoneComposer',
                'add web.sidebarLines',
                'add web.projectBadge',
                'add web.pathLinks',
                'add web.startRow',
                'add web.modelNames',
                'add web.tintOwnMessages',
                'add threads.newPageHeading',
                'add threads.newPageQuestion',
                'add threads.newPageMark',
                'add threads.newPageWidth',
                'add reviews.filesStartCollapsed',
                'add reviews.toolbar',
                'add web.topBars',
                'add web.threadStart',
                'add web.workRow',
                'add web.settingsRows',
                'add web.settingsControls',
                'add web.startHeading',
                'add web.startWorks',
                'add workspace.folderActions',
                'add web.terminalChrome',
              ],
            )
            assert.isTrue(plan.items.some(item => item.id === 'project-scripts' && item.action === 'change'))

            const installed = yield* kernel.invoke(packsInstall, { source: folder, confirm: true })
            assert.deepStrictEqual(installed.installed, [], 'every plugin is a built-in')
            assert.deepStrictEqual(installed.enabled, enabledIds)
            assert.deepStrictEqual(
              installed.items.filter(item => item.action === 'skip'),
              [],
            )
            assert.isTrue(yield* fs.exists(path.join(dirs.home, 'packs', 'installed', 'notret3.json')))
            for (const id of enabledIds) {
              const info = yield* kernel.invoke(pluginsInfo, { id })
              assert.notStrictEqual(info.status, 'disabled', `${id} is enabled by the pack`)
            }
            for (const id of disabledIds) {
              assert.strictEqual((yield* kernel.invoke(pluginsInfo, { id })).status, 'disabled', `${id} is turned off by the pack`)
            }
            assert.deepInclude(yield* kernel.invoke(pluginsInfo, { id: 'checkpoints' }), { config: { eachTurn: true } })
            assert.deepInclude(JSON.parse(yield* fs.readFileString(configFile)).plugins.builtin.web.config, {
              theme: { mode: 'system', name: 'notret3-default' },
              layoutPreset: 'notret3',
              keymapActive: { web: 't3code' },
            })
            assert.deepEqual(JSON.parse(yield* fs.readFileString(configFile)).plugins.builtin.threads.config.snoozePresets, [
              { kind: 'after', minutes: 60 },
              { kind: 'after', minutes: 180 },
              { kind: 'at', day: 'today', time: '18:00' },
              { kind: 'at', day: 'tomorrow', time: '09:00' },
              { kind: 'at', day: 'monday', time: '09:00' },
            ])

            const removed = yield* kernel.invoke(packsRemove, { name: 'notret3', confirm: true })
            assert.strictEqual(removed.pack, 'notret3')
            assert.strictEqual((yield* kernel.invoke(pluginsInfo, { id: 'project-scripts' })).status, 'disabled', 'project-scripts is back off')
            assert.strictEqual(
              (yield* kernel.invoke(pluginsInfo, { id: 'checkpoints' })).status,
              'disabled',
              'checkpoints is back to the profile default (off)',
            )
            assert.deepInclude(yield* kernel.invoke(pluginsInfo, { id: 'checkpoints' }), { config: { eachTurn: true } })
            assert.deepStrictEqual(JSON.parse(yield* fs.readFileString(configFile)), before, 'the settings file is as it was')
            assert.isFalse(yield* fs.exists(path.join(dirs.home, 'packs', 'installed', 'notret3.json')))
            assert.isUndefined((yield* kernel.invoke(packsList, {})).find(pack => pack.name === 'notret3' && pack.installed !== null))
          }),
        })
      }).pipe(Effect.provide(NodeServices.layer)),
    // One runtime boot, the install generation and the removal generation: 21.5 s warm and 70 s cold on an 8-core host
    // at load 28-34 (2026-12-31); 30 s timed out under that load.
    90_000,
  )
})
