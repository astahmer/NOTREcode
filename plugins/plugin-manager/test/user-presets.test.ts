import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { AgentLoopSettings } from '@notrecode/agent-loop'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { builtin } from '@notrecode/runtime'
import { Effect, FileSystem, Path, Schema } from 'effect'
import { pluginsConfigure, pluginsInfo, presetsApply, presetsInstallPreview, presetsList, presetsPreview } from '../src/contracts.ts'
import { PresetDocument } from '../src/preset-document.ts'
import { managerBuiltins, scratch, session } from './harness.ts'

/** The agent loop as configuration only, so a preset that names it plans a switch the test runtime has. */
const agentLoop = builtin({
  id: 'agent-loop',
  description: 'Agents (config only, for tests).',
  enabledByDefault: true,
  config: AgentLoopSettings,
  plugins: () => [],
})
const profile = { builtins: () => [...managerBuiltins, agentLoop] }

/** One preset of a person's own, as the profile files hold it. */
const preset = (options: { readonly id: string; readonly sentence: string; readonly plugins: Readonly<Record<string, boolean>> }) => ({
  id: options.id,
  sentence: options.sentence,
  plugins: options.plugins,
})

/** A preset document written where a layer reads it: `<home>/presets.json`, or `<project>/.notrecode/presets.json`. */
const writeDocument = (options: { readonly file: string; readonly document: unknown }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    yield* fs.makeDirectory(path.dirname(options.file), { recursive: true })
    yield* fs.writeFileString(options.file, `${JSON.stringify(options.document, null, 2)}\n`)
  })

describe('user presets', () => {
  it.live(
    'a project preset file is listed after the built-ins with its layer, and previews every switch it changes',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const path = yield* Path.Path
        const fs = yield* FileSystem.FileSystem
        yield* writeDocument({
          file: path.join(dirs.project, '.notrecode', 'presets.json'),
          document: { presets: [preset({ id: 'quiet', sentence: 'Reviews on, web search off.', plugins: { 'agent-loop': true, 'web-tools': false } })] },
        })
        // A project with a file under .notrecode/ is not trusted until a human grants it: the test grants it once.
        yield* writeDocument({ file: path.join(dirs.home, 'config.json'), document: { trust: { default: 'trusted' } } })
        yield* session({
          home: dirs.home,
          profile: { ...profile, project: dirs.project },
          use: Effect.gen(function* () {
            const kernel = yield* Kernel
            const listed = yield* kernel.invoke(presetsList, {})
            assert.deepStrictEqual(
              listed.map(entry => entry.name),
              ['essentials', 'daily', 'team', 'review-first', 'offline', 'quiet'],
              'a declared preset is listed after the built-in ones',
            )
            assert.deepStrictEqual(
              listed.filter(entry => entry.name !== 'quiet').map(entry => entry.source),
              ['builtin', 'builtin', 'builtin', 'builtin', 'builtin'],
            )
            assert.strictEqual(listed.find(entry => entry.name === 'quiet')?.source, 'project', 'the project file is its layer')
            assert.strictEqual(listed.find(entry => entry.name === 'quiet')?.version, '1.0.0')
            assert.strictEqual(listed.find(entry => entry.name === 'quiet')?.description, 'Reviews on, web search off.')
            assert.deepStrictEqual(listed.find(entry => entry.name === 'quiet')?.plugins, ['agent-loop', 'web-tools'])
            assert.isFalse(listed.find(entry => entry.name === 'quiet')?.applied)

            const plan = yield* kernel.invoke(presetsPreview, { name: 'quiet' })
            assert.strictEqual(plan.preset, 'quiet')
            assert.strictEqual(plan.description, 'Reviews on, web search off.')
            assert.deepStrictEqual(
              plan.items.filter(item => item.kind === 'plugin').map(item => `${item.id} ${item.action}`),
              ['agent-loop unchanged', 'web-tools change'],
              'every switch it names is in the plan, the ones it leaves as they are included',
            )
            assert.include(plan.items.find(item => item.id === 'web-tools')?.detail ?? '', 'disabled')
            assert.deepStrictEqual(
              plan.items.filter(item => item.action === 'remove'),
              [],
              'a preset never removes a plugin',
            )

            yield* kernel.invoke(presetsApply, { name: 'quiet', confirm: true })
            assert.strictEqual((yield* kernel.invoke(pluginsInfo, { id: 'web-tools' })).status, 'disabled')
            assert.isTrue((yield* kernel.invoke(presetsList, {})).find(entry => entry.name === 'quiet')?.applied, 'it is applied now')
            yield* fs.exists(path.join(dirs.home, 'packs', 'installed', 'quiet.json'))
          }),
        })
      }).pipe(Effect.provide(NodeServices.layer)),
    // One runtime boot, a preview and the generation an apply builds.
    25_000,
  )

  it.live(
    'applying a stale preview is refused with nothing written, and the fresh plan applies',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const path = yield* Path.Path
        yield* writeDocument({
          file: path.join(dirs.home, 'presets.json'),
          document: { presets: [preset({ id: 'webless', sentence: 'No web tools.', plugins: { 'web-tools': false } })] },
        })
        yield* session({
          home: dirs.home,
          profile,
          use: Effect.gen(function* () {
            const kernel = yield* Kernel
            const listed = yield* kernel.invoke(presetsList, {})
            assert.strictEqual(listed.find(entry => entry.name === 'webless')?.source, 'installation', 'the installation file is its layer')
            const preview = yield* kernel.invoke(presetsInstallPreview, { name: 'webless' })
            assert.match(preview.preset.token, /^preset-[0-9a-f]{32}$/)
            // The state moves after the preview: any plugin switch, config or installation record is what a plan was read on.
            yield* kernel.invoke(pluginsConfigure, { id: 'agent-loop', config: { agents: [{ id: 'later', systemPrompt: 'Later.' }] } })
            const stale = yield* Effect.flip(kernel.invoke(presetsApply, { name: 'webless', token: preview.preset.token, confirm: true }))
            assert.include(stale.message, 'webless changed since the preview')
            assert.include(stale.hint, 'Nothing was written')
            assert.strictEqual((yield* kernel.invoke(pluginsInfo, { id: 'web-tools' })).status, 'enabled', 'the refused apply wrote no switch')

            const fresh = yield* kernel.invoke(presetsInstallPreview, { name: 'webless' })
            assert.notStrictEqual(fresh.preset.token, preview.preset.token, 'a change to the state makes a new token')
            const applied = yield* kernel.invoke(presetsApply, { name: 'webless', token: fresh.preset.token, confirm: true })
            assert.strictEqual(applied.pack, 'webless')
            assert.strictEqual((yield* kernel.invoke(pluginsInfo, { id: 'web-tools' })).status, 'disabled')
          }),
        })
      }).pipe(Effect.provide(NodeServices.layer)),
    // One runtime boot, two previews and the generation an apply builds.
    25_000,
  )

  it.live(
    'a preset saved before federation discovery was renamed still switches it under its current id',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const path = yield* Path.Path
        yield* writeDocument({
          file: path.join(dirs.home, 'presets.json'),
          document: { presets: [preset({ id: 'publish', sentence: 'Discovery on.', plugins: { discovery: true } })] },
        })
        yield* session({
          home: dirs.home,
          profile,
          use: Effect.gen(function* () {
            const kernel = yield* Kernel
            const listed = yield* kernel.invoke(presetsList, {})
            assert.deepStrictEqual(listed.find(entry => entry.name === 'publish')?.plugins, ['federation-discovery'])
            const plan = yield* kernel.invoke(presetsPreview, { name: 'publish' })
            assert.deepStrictEqual(
              plan.items.filter(item => item.kind === 'plugin').map(item => `${item.id} ${item.action}`),
              ['federation-discovery change'],
            )
          }),
        })
      }).pipe(Effect.provide(NodeServices.layer)),
    // One runtime boot and a preview.
    25_000,
  )

  it.live(
    'everything is refused as a preset id, naming what to do instead',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const path = yield* Path.Path
        const refused = yield* Effect.flip(
          Schema.decodeUnknownEffect(PresetDocument)({
            presets: [preset({ id: 'everything', sentence: 'Every plugin there is.', plugins: { 'web-tools': true } })],
          }),
        )
        assert.include(refused.message, 'everything is the built-in pack')
        assert.include(refused.message, '["presets"][0]["id"]', 'the refusal names the preset it read')

        // The same refusal reaches a person through the operation, with the file it came from.
        yield* writeDocument({
          file: path.join(dirs.home, 'presets.json'),
          document: { presets: [preset({ id: 'everything', sentence: 'Every plugin there is.', plugins: { 'web-tools': true } })] },
        })
        yield* session({
          home: dirs.home,
          profile,
          use: Effect.gen(function* () {
            const kernel = yield* Kernel
            const failed = yield* Effect.flip(kernel.invoke(presetsList, {}))
            assert.include(failed.message, 'presets.json')
            assert.include(failed.message, 'everything is the built-in pack')
            assert.include(failed.hint, 'rename')
          }),
        })
      }).pipe(Effect.provide(NodeServices.layer)),
    // One runtime boot.
    15_000,
  )
})
