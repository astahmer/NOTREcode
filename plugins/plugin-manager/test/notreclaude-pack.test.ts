import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { withConfigBuiltin } from '@notrecode/config/builtin'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { Effect, FileSystem, Path, Schema } from 'effect'
import { PackDocument, packsInstall, packsList, packsPreview, packsRemove, pluginsInfo } from '../src/contracts.ts'
import { managerBuiltins, scratch, session } from './harness.ts'

const pluginIds = [
  'threads',
  'runs',
  'tools',
  'triggers',
  'models',
  'agent-loop',
  'agent-runtimes',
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
  'approved-command',
  'sessions',
  'workspace',
  'output-styles',
  'notreclaude-themes',
]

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
        assert.deepStrictEqual(
          document.plugins?.map(plugin => plugin.id),
          pluginIds,
        )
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
          // The settings registry (the config plugin) checks the pack's settings.
          profile: { builtins: () => withConfigBuiltin(managerBuiltins) },
          use: Effect.gen(function* () {
            const kernel = yield* Kernel
            assert.strictEqual((yield* kernel.invoke(pluginsInfo, { id: 'agent-loop' })).status, 'disabled')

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
              pluginIds.toSorted(),
            )
            assert.deepStrictEqual(
              plan.items.filter(item => item.kind === 'setting').map(item => `${item.action} ${item.id}`),
              ['add web.theme', 'add web.tintOwnMessages', 'add web.contextColumnStartsFolded', 'add web.threadMarks', 'add approvals.cycle'],
            )
            assert.strictEqual(plan.readme, document.readme)
            assert.strictEqual((yield* kernel.invoke(pluginsInfo, { id: 'agent-loop' })).status, 'disabled', 'preview changes nothing')

            const installed = yield* kernel.invoke(packsInstall, { source: folder, confirm: true })
            assert.deepStrictEqual(
              installed.items.filter(item => item.action === 'skip'),
              [],
            )
            for (const id of pluginIds) assert.strictEqual((yield* kernel.invoke(pluginsInfo, { id })).status, 'enabled', `${id} is enabled after install`)
            assert.deepStrictEqual((yield* kernel.invoke(pluginsInfo, { id: 'external-hooks' })).settings.installation.config, {
              sources: ['notrecode', 'claude'],
            })
            assert.deepStrictEqual((yield* kernel.invoke(pluginsInfo, { id: 'skills' })).settings.installation.config, {
              projectRoots: ['.claude/skills', '.agents/skills'],
              claudeCommands: true,
            })
            assert.deepStrictEqual((yield* kernel.invoke(pluginsInfo, { id: 'agent-presets' })).settings.installation.config, { claudeAgents: true })
            assert.deepStrictEqual((yield* kernel.invoke(pluginsInfo, { id: 'policies' })).settings.installation.config, { claudeSettings: true })
            assert.deepStrictEqual((yield* kernel.invoke(pluginsInfo, { id: 'cli-repl' })).settings.installation.config, { aliases: { cost: 'usage' }, look: 'transcript' })
            assert.deepStrictEqual((yield* kernel.invoke(pluginsInfo, { id: 'mcp' })).settings.installation.config, { projectMcpJson: true })
            const installedConfig = JSON.parse(yield* fs.readFileString(path.join(dirs.home, 'config.json')))
            // The `web.*` settings belong to the web plugin, so it is stored in that plugin's config.
            assert.deepStrictEqual(installedConfig.plugins.builtin.web.config, {
              theme: { mode: 'dark', name: 'notreclaude-dark' },
              tintOwnMessages: false,
              contextColumnStartsFolded: true,
              threadMarks: 'list',
            })
            assert.deepStrictEqual(installedConfig.approvals, { cycle: ['ask', 'auto-edit', 'plan', 'auto-review', 'full-access'] })
            const listed = (yield* kernel.invoke(packsList, {})).find(pack => pack.name === 'notreclaude')
            assert.strictEqual(listed?.origin, 'builtin')
            assert.deepStrictEqual(listed?.contents.settings, ['web.theme', 'web.tintOwnMessages', 'web.contextColumnStartsFolded', 'web.threadMarks', 'approvals.cycle'])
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
            for (const id of ['agent-loop', 'workspace', 'sessions', 'tools', 'output-styles', 'notreclaude-themes'])
              assert.strictEqual((yield* kernel.invoke(pluginsInfo, { id })).status, 'disabled', `${id} is off again`)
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
