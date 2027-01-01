import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { withConfigBuiltin } from '@notrecode/config/builtin'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { Effect, FileSystem, Path, Schema } from 'effect'
import { PackDocument, packsInstall, packsList, packsPreview, packsRemove, pluginsInfo, pluginsList } from '../src/contracts.ts'
import { managerBuiltins, scratch, session } from './harness.ts'

/** The built-ins Claude Code has an equivalent of; each one has a row in the README table that names its Claude Code page. */
const enabledIds = [
  'threads',
  'runs',
  'tools',
  'web-tools',
  'triggers',
  'models',
  'agent-loop',
  'agent-runtimes',
  'ai-accounts',
  'secret-stores',
  'cli-repl',
  'cli-headless',
  'instructions',
  'memory',
  'skills',
  'external-hooks',
  'agent-presets',
  'delegation',
  'mcp',
  'checkpoints',
  'agent-plan',
  'usage',
  'policies',
  'sessions',
  'workspace',
  'output-styles',
  'notreclaude-themes',
  'side-chat',
  'goals',
  'processes',
  'reviews',
  'code-viewer',
  'thread-titles',
  'artifacts',
  'doctor',
  'decide',
]

/** Built-ins the pack leaves as they are: the boot and the web UI, which stands for Claude Code's desktop and web apps. */
const keptIds = ['config', 'plugin-manager', 'participants', 'ui-host', 'docklayout', 'web-app', 'web-auth', 'web']

/** A README table row: the plugin and the Claude Code documentation page it matches. */
const tableRow = /^\| `([a-z-]+)` \| [^|]+ \| \[[^\]]+\]\(https:\/\/code\.claude\.com\/docs\/en\/[a-z/-]+\.md\) \|$/gm

describe('NOTREclaude pack', () => {
  it.live(
    'decodes, plans with no skips on a fresh home, installs, and removing it puts the previous switches and settings back',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const dirs = yield* scratch
        const folder = path.resolve(import.meta.dirname, '../../../packs/notreclaude')
        const document = yield* fs
          .readFileString(path.join(folder, 'notrecode.pack.json'))
          .pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(PackDocument))))
        assert.strictEqual(document.name, 'notreclaude')
        assert.strictEqual(document.version, '0.1.0')
        const plugins = document.plugins ?? []
        const enabled = plugins.filter(plugin => plugin.enabled !== false).map(plugin => plugin.id)
        const disabled = plugins.filter(plugin => plugin.enabled === false).map(plugin => plugin.id)
        assert.deepStrictEqual(enabled, enabledIds)
        assert.deepStrictEqual(disabled, disabled.toSorted(), 'the disabled list reads in a stable order')
        assert.deepStrictEqual(
          plugins.map(plugin => plugin.id),
          [...enabled, ...disabled],
        )
        assert.includeMembers(disabled, ['approved-command', 'codemode', 'code-intel', 'themes'], 'no Claude Code equivalent, or off by default there')
        // Every plugin the pack leaves on names the Claude Code feature it matches: no row, no plugin.
        const rows = [...(document.readme ?? '').matchAll(tableRow)].map(match => match[1])
        assert.deepStrictEqual(rows, [...enabledIds, ...keptIds], 'one README row per enabled or kept plugin, in pack order')
        assert.include(document.readme ?? '', 'not affiliated')
        assert.include(document.readme ?? '', 'all rights reserved')
        assert.include(document.readme ?? '', 'official CLI or an API key')
        assert.include(document.readme ?? '', 'notre packs remove notreclaude --yes')
        assert.strictEqual(document.readme, yield* fs.readFileString(path.join(folder, 'README.md')))
        // The user's settings before the pack: both are plugins the pack also configures.
        yield* fs.makeDirectory(dirs.home, { recursive: true })
        yield* fs.writeFileString(
          path.join(dirs.home, 'config.json'),
          JSON.stringify({
            plugins: {
              builtin: {
                'external-hooks': { enabled: true, config: { sources: ['codex'], timeoutSeconds: 90 } },
                skills: { enabled: true, config: { projectRoots: ['.agents/skills'] } },
              },
            },
          }),
        )

        yield* session({
          home: dirs.home,
          // ai-accounts reads the user's CLI profiles under HOME: an empty scratch folder here.
          env: { HOME: path.join(dirs.home, 'user') },
          // The settings registry (the config plugin) checks the pack's settings.
          profile: { builtins: () => withConfigBuiltin(managerBuiltins) },
          use: Effect.gen(function* () {
            const kernel = yield* Kernel
            assert.strictEqual((yield* kernel.invoke(pluginsInfo, { id: 'output-styles' })).status, 'disabled')

            // Every built-in is named once: on in the table, kept for the boot, or off.
            const builtins = (yield* kernel.invoke(pluginsList, {})).filter(plugin => plugin.kind === 'builtin').map(plugin => plugin.id)
            const statuses = Effect.forEach(builtins, id => kernel.invoke(pluginsInfo, { id }).pipe(Effect.map(info => `${id} ${info.status}`)))
            const before = yield* statuses
            assert.deepStrictEqual([...enabledIds, ...keptIds, ...disabled].toSorted(), builtins.toSorted())

            const plan = yield* kernel.invoke(packsPreview, { source: folder })
            assert.strictEqual(plan.pack, 'notreclaude')
            assert.strictEqual(plan.origin, 'notrecode')
            assert.strictEqual(plan.version, '0.1.0')
            assert.isFalse(plan.installed)
            assert.deepStrictEqual(plan.unmapped, [])
            assert.deepStrictEqual(
              plan.items.filter(item => item.action === 'skip').map(item => `${item.kind} ${item.id}: ${item.reason}`),
              [],
            )
            assert.deepStrictEqual(
              plan.items
                .filter(item => item.kind === 'plugin')
                .map(item => item.id)
                .sort(),
              [...enabledIds, ...disabled].toSorted(),
            )
            assert.deepStrictEqual(
              plan.items.filter(item => item.kind === 'setting').map(item => `${item.action} ${item.id}`),
              [
                'add web.theme',
                'add web.tintOwnMessages',
                'add web.hiddenParts',
                'add web.looks',
                'add web.composerPlaceholder',
                'add web.newThreadHeading',
                'add web.newThreadPlaceholder',
                'add web.modeLabels',
                'add web.toolCalls',
                'add web.phoneBar',
                'add web.newestAtBottom',
                'add threads.listDisplay',
                'add approvals.cycle',
                'add tui.look',
                'add cli.defaultInterface',
                'add approvals.autoReview.enabled',
              ],
            )
            assert.strictEqual(plan.readme, document.readme)
            assert.strictEqual((yield* kernel.invoke(pluginsInfo, { id: 'output-styles' })).status, 'disabled', 'preview changes nothing')

            const installed = yield* kernel.invoke(packsInstall, { source: folder, confirm: true })
            assert.deepStrictEqual(
              installed.items.filter(item => item.action === 'skip'),
              [],
            )
            // A built-in whose code this test boot does not load (web-tools) reads `settings-only`: switched on all the same.
            for (const id of enabledIds)
              assert.include(['enabled', 'settings-only'], (yield* kernel.invoke(pluginsInfo, { id })).status, `${id} is on after install`)
            assert.deepStrictEqual((yield* kernel.invoke(pluginsInfo, { id: 'external-hooks' })).settings.installation.config, {
              sources: ['notrecode', 'claude'],
            })
            assert.deepStrictEqual((yield* kernel.invoke(pluginsInfo, { id: 'skills' })).settings.installation.config, {
              projectRoots: ['.claude/skills', '.agents/skills'],
              claudeCommands: true,
            })
            assert.deepStrictEqual((yield* kernel.invoke(pluginsInfo, { id: 'agent-presets' })).settings.installation.config, { claudeAgents: true })
            assert.deepStrictEqual((yield* kernel.invoke(pluginsInfo, { id: 'policies' })).settings.installation.config, { claudeSettings: true })
            assert.deepStrictEqual((yield* kernel.invoke(pluginsInfo, { id: 'cli-repl' })).settings.installation.config, {
              aliases: { cost: 'usage' },
              look: 'transcript',
            })
            assert.deepStrictEqual((yield* kernel.invoke(pluginsInfo, { id: 'mcp' })).settings.installation.config, { projectMcpJson: true })
            assert.deepStrictEqual((yield* kernel.invoke(pluginsInfo, { id: 'agent-loop' })).settings.installation.config, {
              turnSummary: { toolTiming: false, footerLine: 'time', footerMark: '✻' },
            })
            const installedConfig = JSON.parse(yield* fs.readFileString(path.join(dirs.home, 'config.json')))
            // The `web.*` settings belong to the web plugin, so it is stored in that plugin's config.
            assert.deepStrictEqual(installedConfig.plugins.builtin.web.config, {
              theme: { mode: 'dark', name: 'notreclaude-dark' },
              tintOwnMessages: false,
              hiddenParts: [
                'activity-rail',
                'history-buttons',
                'sidebar-header',
                'thread-row-marks',
                'tabs',
                'thread-launchers',
                'route-chip',
                'share',
                'turn-rail',
                'column-handle',
                'context-column',
                'date-dividers',
                'answer-receipts',
                'composer-extras',
                'status-bar',
                'thread-search',
                'list-sections',
                'row-actions',
                'archived-link',
                'message-actions',
                'run-outcome',
                'work-fold',
                'composer-more',
                'folder-chip',
              ],
              looks: [
                'flat-composer',
                'call-chips',
                'model-names',
                'top-transcript',
                'turn-mark',
                'approval-list',
                'soft-corners',
                'quiet-prose',
                'roomy-start',
                'list-heading',
                'header-rule',
                'live-line',
              ],
              composerPlaceholder: 'Type / for commands',
              newThreadHeading: 'What should we work on?',
              newThreadPlaceholder: 'Describe a task or ask a question',
              modeLabels: { ask: 'Manual', 'auto-edit': 'Auto accept edits', 'auto-review': 'Auto', 'full-access': 'Bypass permissions' },
              toolCalls: 'open',
              phoneBar: { places: ['threads', 'new', 'more'] },
              newestAtBottom: false,
            })
            assert.deepStrictEqual(installedConfig.plugins.builtin.threads.config.listDisplay, { projectName: true, dense: false })
            assert.deepStrictEqual(installedConfig.approvals, {
              cycle: ['ask', 'auto-edit', 'plan', 'full-access', 'auto-review'],
              autoReview: { enabled: true },
            })
            const listed = (yield* kernel.invoke(packsList, {})).find(pack => pack.name === 'notreclaude')
            assert.strictEqual(listed?.origin, 'builtin')
            assert.deepStrictEqual(listed?.contents.settings, [
              'web.theme',
              'web.tintOwnMessages',
              'web.hiddenParts',
              'web.looks',
              'web.composerPlaceholder',
              'web.newThreadHeading',
              'web.newThreadPlaceholder',
              'web.modeLabels',
              'web.toolCalls',
              'web.phoneBar',
              'web.newestAtBottom',
              'threads.listDisplay',
              'approvals.cycle',
              'tui.look',
              'cli.defaultInterface',
              'approvals.autoReview.enabled',
            ])
            assert.isTrue(listed?.applied)
            assert.strictEqual(listed?.readme, document.readme)
            assert.isNotNull(listed?.installed)

            const again = yield* kernel.invoke(packsPreview, { source: folder })
            assert.deepStrictEqual(
              again.items.filter(item => item.action !== 'unchanged').map(item => `${item.action} ${item.kind} ${item.id}`),
              [],
            )

            const removed = yield* kernel.invoke(packsRemove, { name: 'notreclaude', confirm: true })
            assert.includeMembers(
              removed.items.map(item => `${item.outcome} ${item.kind} ${item.id}`),
              [
                'restored plugin external-hooks',
                'restored plugin skills',
                'restored plugin agent-loop',
                'restored plugin workspace',
                'restored plugin sessions',
              ],
            )
            const hooksBack = yield* kernel.invoke(pluginsInfo, { id: 'external-hooks' })
            assert.deepStrictEqual(hooksBack.settings.installation.config, { sources: ['codex'], timeoutSeconds: 90 })
            assert.strictEqual(hooksBack.status, 'enabled')
            const skillsBack = yield* kernel.invoke(pluginsInfo, { id: 'skills' })
            assert.deepStrictEqual(skillsBack.settings.installation.config, { projectRoots: ['.agents/skills'] })
            assert.strictEqual(skillsBack.status, 'enabled')
            assert.deepStrictEqual(yield* statuses, before, 'every built-in is on or off again as before the install')
            const configBack = JSON.parse(yield* fs.readFileString(path.join(dirs.home, 'config.json')))
            assert.isUndefined(configBack.plugins?.builtin?.web?.config?.theme, 'the pack’s theme is removed')
            assert.isUndefined(configBack.approvals?.cycle, 'the pack’s permission mode cycle is removed')
            const after = (yield* kernel.invoke(packsList, {})).find(pack => pack.name === 'notreclaude')
            assert.strictEqual(after?.origin, 'builtin')
            assert.strictEqual(after?.installed, null)
            assert.isFalse(after?.applied)
          }),
        })
      }).pipe(Effect.provide(NodeServices.layer)),
    // One boot and two generations with every plugin the pack enables, on a scratch home.
    60_000,
  )
})
