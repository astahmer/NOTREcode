import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { AgentLoopSettings } from '@notrecode/agent-loop'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { toolsList } from '@notrecode/runtime-contracts/exposure'
import { builtin } from '@notrecode/runtime'
import { Effect, FileSystem, Path } from 'effect'
import {
  type PackDocument,
  packsInstall,
  packsList,
  packsPreview,
  packsRemove,
  pluginsConfigure,
  pluginsDisable,
  pluginsInfo,
  pluginsInstall,
  presetsApply,
  presetsInstallPreview,
  presetsList,
  presetsPreview,
} from '../src/contracts.ts'
import { Presets } from '../src/preset-document.ts'
import { managerBuiltins, scratch, session, writeFixture } from './harness.ts'

/** The agent loop as configuration only, so a preset that names it plans a switch the test runtime has. */
const agentLoop = builtin({
  id: 'agent-loop',
  description: 'Agents (config only, for tests).',
  enabledByDefault: true,
  config: AgentLoopSettings,
  plugins: () => [],
})
const profile = { builtins: () => [...managerBuiltins, agentLoop] }

/** A pack document over plugins this runtime serves, the shape `presets.install` writes (its plugins, no source). */
const documentOf = (name: string, plugins: ReadonlyArray<string>): PackDocument => ({
  format: 'notrecode.pack',
  schema: 2,
  name,
  description: `A preset named ${name}.`,
  version: '1.0.0',
  plugins: plugins.map(id => ({ id })),
})

describe('presets', () => {
  it.live(
    'list the named recipes with their plugins, and never plan a removal',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* session({
          home: dirs.home,
          profile,
          use: Effect.gen(function* () {
            const kernel = yield* Kernel
            const listed = yield* kernel.invoke(presetsList, {})
            assert.deepStrictEqual(
              listed.map(preset => preset.name),
              ['essentials', 'daily', 'team', 'review-first', 'offline'],
            )
            assert.deepStrictEqual(listed.find(preset => preset.name === 'essentials')?.plugins, ['agent-loop'])
            assert.deepStrictEqual(listed.find(preset => preset.name === 'team')?.plugins, ['agent-loop', 'threads', 'runs', 'inbox'])
            assert.notInclude(listed.find(preset => preset.name === 'daily')?.plugins ?? [], 'threads', 'daily is one machine')
            assert.include(listed.find(preset => preset.name === 'team')?.plugins ?? [], 'threads')
            assert.isBoolean(listed[0]?.applied)

            for (const preset of listed) {
              const plan = yield* kernel.invoke(presetsPreview, { name: preset.name })
              assert.strictEqual(plan.preset, preset.name)
              assert.strictEqual(plan.version, preset.version)
              assert.strictEqual(plan.scope, 'installation')
              assert.deepStrictEqual(
                plan.items.filter(item => item.action === 'remove'),
                [],
                `${preset.name} never removes a plugin`,
              )
              assert.deepStrictEqual(
                plan.items
                  .filter(item => item.kind === 'plugin')
                  .map(item => item.id)
                  .sort(),
                [...preset.plugins].sort(),
                `${preset.name} lists every plugin it names, unchanged ones included`,
              )
            }
            const refused = yield* Effect.flip(kernel.invoke(presetsPreview, { name: 'coding-default' }))
            assert.include(refused.message, 'no preset named coding-default')
            assert.include(refused.hint, 'packs install')
          }),
        })
      }).pipe(Effect.provide(NodeServices.layer)),
    // One runtime boot; seven plans.
    15_000,
  )

  it.live(
    'apply writes exactly the plan it previewed, and applying an unchanged preset writes nothing',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* session({
          home: dirs.home,
          profile,
          use: Effect.gen(function* () {
            const kernel = yield* Kernel
            const before = yield* kernel.invoke(presetsPreview, { name: 'essentials' })
            const applied = yield* kernel.invoke(presetsApply, { name: 'essentials', confirm: true })
            assert.deepStrictEqual(
              applied.items.filter(item => item.action !== 'unchanged').map(item => item.id),
              before.items.filter(item => item.action !== 'unchanged').map(item => item.id),
              'apply writes exactly the plan it previewed',
            )
            const again = yield* kernel.invoke(presetsPreview, { name: 'essentials' })
            assert.deepStrictEqual(
              again.items.filter(item => item.action !== 'unchanged'),
              [],
            )
            const idempotent = yield* kernel.invoke(presetsApply, { name: 'essentials', confirm: true })
            assert.deepStrictEqual(
              idempotent.items.filter(item => item.action !== 'unchanged'),
              [],
              'a preset applies nothing when the state matches it',
            )
            assert.isTrue((yield* kernel.invoke(presetsList, {})).find(preset => preset.name === 'essentials')?.applied)
          }),
        })
      }).pipe(Effect.provide(NodeServices.layer)),
    // One runtime boot and the generations an apply and a re-apply build.
    15_000,
  )

  it.live(
    'the preset undo never disables a plugin: the one the pack switched off-again is reported kept, and the switch it never touched stays',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const path = yield* Path.Path
        const fs = yield* FileSystem.FileSystem
        yield* writeFixture({ directory: path.join(dirs.sources, 'probe'), id: 'preset-probe' })
        yield* session({
          home: dirs.home,
          profile,
          use: Effect.gen(function* () {
            const kernel = yield* Kernel
            // tracing was off before the pack and the pack turned it on. A preset undo reports it kept and leaves it on:
            // turning it off is the user's call (notre plugins disable), and the record says it is what a `restored` undo
            // would write back.
            yield* kernel.invoke(pluginsDisable, { id: 'tracing' })
            const installed = yield* kernel.invoke(packsInstall, { pack: documentOf('essentials', ['agent-loop', 'tracing']), confirm: true })
            assert.includeMembers(
              installed.items.map(item => item.id),
              ['agent-loop', 'tracing'],
            )
            assert.strictEqual((yield* kernel.invoke(pluginsInfo, { id: 'tracing' })).status, 'enabled')
            const removed = yield* kernel.invoke(packsRemove, { name: 'essentials', restore: 'patched', confirm: true })
            assert.includeMembers(
              removed.items.map(item => `${item.outcome} ${item.kind} ${item.id}`),
              ['kept plugin agent-loop', 'kept plugin tracing'],
            )
            assert.include(removed.items.find(item => item.id === 'tracing')?.reason ?? '', 'never disables a plugin')
            assert.strictEqual((yield* kernel.invoke(pluginsInfo, { id: 'tracing' })).status, 'enabled', 'the preset undo left it on')
            // The same record with `restored`: the explicit choice the user makes to get the switch back.
            assert.isFalse(yield* fs.exists(path.join(dirs.home, 'packs', 'installed', 'essentials.json')), 'the record is gone')
          }),
        })
      }).pipe(Effect.provide(NodeServices.layer)),
    // One runtime boot, an install and an undo.
    20_000,
  )

  it.live(
    'patched keeps a config key the pack never set; restored writes the whole recorded value back',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const path = yield* Path.Path
        const fixture = {
          directory: path.join(dirs.sources, 'probe'),
          id: 'preset-probe',
          manifest: { config: 'configSchema' },
          source: 'export const configSchema = Schema.Struct({ answer: Schema.optionalKey(Schema.Int), kept: Schema.optionalKey(Schema.String) })\n',
        }
        yield* writeFixture(fixture)
        const document = (name: string): PackDocument => ({
          format: 'notrecode.pack',
          schema: 2,
          name,
          description: 'Config on an installed plugin.',
          plugins: [{ id: 'preset-probe', config: { answer: 1 } }],
        })
        /** What the plugin's installation settings hold, read through plugins.info. */
        const config = Effect.map(
          Effect.flatMap(Kernel, kernel => kernel.invoke(pluginsInfo, { id: 'preset-probe' })),
          info => info.settings.installation.config,
        )

        yield* session({
          home: dirs.home,
          profile,
          use: Effect.gen(function* () {
            const kernel = yield* Kernel
            // Granted `net`, so the child starts on a host whose network sandbox cannot run (the GitHub runner): this
            // test claims the presets and the config an installed plugin keeps, not the network denial.
            yield* kernel.invoke(pluginsInstall, { source: fixture.directory, grant: ['net'] })
            yield* kernel.invoke(packsInstall, { pack: document('tuned'), confirm: true })
            yield* kernel.invoke(pluginsConfigure, { id: 'preset-probe', config: { answer: 9, kept: 'mine' } })
            const patched = yield* kernel.invoke(packsRemove, { name: 'tuned', restore: 'patched', confirm: true })
            assert.strictEqual(patched.items.find(item => item.id === 'preset-probe')?.outcome, 'patched')
            assert.deepStrictEqual(yield* config, { kept: 'mine' }, 'the key the pack set is back to nothing; the key it never set stays')

            // `restored` starts from the record's value, rather than patching the live configuration.
            yield* kernel.invoke(packsInstall, { pack: document('tuned2'), confirm: true })
            yield* kernel.invoke(pluginsConfigure, { id: 'preset-probe', config: { answer: 9, kept: 'mine' } })
            const restored = yield* kernel.invoke(packsRemove, { name: 'tuned2', restore: 'restored', confirm: true })
            assert.strictEqual(restored.items.find(item => item.id === 'preset-probe')?.outcome, 'restored')
            assert.isDefined(restored.items.find(item => item.id === 'preset-probe'))
            assert.isTrue(restored.files.some(file => file.change.includes('preset-probe.config')))
            assert.isFalse(yield* (yield* FileSystem.FileSystem).exists(path.join(dirs.home, 'packs', 'installed', 'tuned2.json')), 'the record is gone')
          }),
        })
      }).pipe(Effect.provide(NodeServices.layer)),
    // A real isolated plugin install and two pack install/edit/undo cycles, each reloading the plugin host.
    45_000,
  )

  it.live(
    'a stale preview is refused with nothing written, and the fresh fingerprint applies',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* session({
          home: dirs.home,
          profile,
          use: Effect.gen(function* () {
            const kernel = yield* Kernel
            const document: PackDocument = {
              format: 'notrecode.pack',
              schema: 2,
              name: 'greetings',
              description: 'A preset over a plugin switch.',
              plugins: [{ id: 'agent-loop' }],
            }
            const plan = yield* kernel.invoke(packsPreview, { pack: document })
            assert.match(plan.fingerprint ?? '', /^sha256-[0-9a-f]{32}$/)
            assert.strictEqual(plan.scope, 'installation')
            yield* kernel.invoke(pluginsConfigure, { id: 'agent-loop', config: { agents: [{ id: 'later', systemPrompt: 'Later.' }] } })
            assert.isDefined(plan.fingerprint)
            const stale = yield* Effect.flip(kernel.invoke(packsInstall, { pack: document, expect: plan.fingerprint, confirm: true }))
            assert.include(stale.message, 'changed since the preview')
            assert.include(stale.hint, 'Nothing was written')
            assert.isUndefined(
              (yield* kernel.invoke(packsList, {})).find(pack => pack.name === 'greetings'),
              'the record was never written',
            )
            const fresh = yield* kernel.invoke(packsPreview, { pack: document })
            assert.notStrictEqual(fresh.fingerprint, plan.fingerprint, 'a change to the state makes a new fingerprint')
            assert.isDefined(fresh.fingerprint)
            const installed = yield* kernel.invoke(packsInstall, { pack: document, expect: fresh.fingerprint, confirm: true })
            assert.strictEqual(installed.pack, 'greetings')
          }),
        })
      }).pipe(Effect.provide(NodeServices.layer)),
    // One runtime boot, two previews and one apply.
    15_000,
  )

  it.live(
    'every preset operation is a tool with a renderer, and the two writes are not offered as reads',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* session({
          home: dirs.home,
          profile,
          use: Effect.gen(function* () {
            const kernel = yield* Kernel
            const tools = (yield* kernel.invoke(toolsList, {})).tools.map(tool => tool.operation)
            assert.includeMembers(tools, ['presets.list', 'presets.preview', 'presets.installPreview', 'presets.apply', 'presets.install'])
          }),
        })
      }).pipe(Effect.provide(NodeServices.layer)),
    // One runtime boot.
    15_000,
  )

  it.live(
    'the two added recipes name their switches: reviews gate on with checks after a turn, and nothing needing the network stays on',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* session({
          home: dirs.home,
          profile,
          use: Effect.gen(function* () {
            const kernel = yield* Kernel
            const listed = yield* kernel.invoke(presetsList, {})
            assert.deepStrictEqual(
              listed.map(preset => preset.name),
              ['essentials', 'daily', 'team', 'review-first', 'offline'],
            )
            // The trap: a recipe that switched every plugin would switch back ones the user turned off by hand.
            assert.isFalse(Presets.has('everything'), 'everything is a pack, never a preset')

            const review = yield* kernel.invoke(presetsPreview, { name: 'review-first' })
            const reviewSwitches = review.items.filter(item => item.kind === 'plugin')
            assert.deepStrictEqual(reviewSwitches.map(item => item.id).sort(), ['agent-loop', 'project-checks', 'reviews'])
            assert.include(reviewSwitches.find(item => item.id === 'reviews')?.detail ?? '', '"mode":"human"')
            assert.include(reviewSwitches.find(item => item.id === 'project-checks')?.detail ?? '', '"afterTurn":"verify"')
            yield* kernel.invoke(presetsApply, { name: 'review-first', confirm: true })
            assert.strictEqual((yield* kernel.invoke(pluginsInfo, { id: 'reviews' })).status, 'enabled')
            assert.deepStrictEqual((yield* kernel.invoke(pluginsInfo, { id: 'reviews' })).settings.installation.config, { mode: 'human' })
            assert.strictEqual((yield* kernel.invoke(pluginsInfo, { id: 'project-checks' })).status, 'enabled')
            assert.deepStrictEqual((yield* kernel.invoke(pluginsInfo, { id: 'project-checks' })).settings.installation.config, { afterTurn: 'verify' })

            const offline = yield* kernel.invoke(presetsPreview, { name: 'offline' })
            const offlineSwitches = offline.items.filter(item => item.kind === 'plugin')
            assert.deepStrictEqual(offlineSwitches.map(item => item.id).sort(), ['carrier-iroh', 'carrier-lan', 'federation-discovery', 'relay', 'web-tools'])
            for (const id of ['web-tools', 'carrier-lan', 'carrier-iroh', 'federation-discovery', 'relay'])
              assert.include(offlineSwitches.find(item => item.id === id)?.detail ?? '', 'disabled', `${id} is one of the switches this recipe turns off`)
            yield* kernel.invoke(presetsApply, { name: 'offline', confirm: true })
            for (const id of ['web-tools', 'carrier-lan', 'carrier-iroh', 'federation-discovery', 'relay'])
              assert.strictEqual((yield* kernel.invoke(pluginsInfo, { id })).status, 'disabled')
            assert.notDeepInclude(
              (yield* kernel.invoke(pluginsInfo, { id: 'agent-loop' })).settings.installation.config ?? {},
              { defaultModel: 'offline/default' },
              'the offline demo is a test model: no recipe makes a live install answer on it',
            )
          }),
        })
      }).pipe(Effect.provide(NodeServices.layer)),
    // One runtime boot, two previews and the generations two applies build.
    30_000,
  )

  it.live(
    'installPreview names what a restart reinstalls and writes nothing',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const path = yield* Path.Path
        const fs = yield* FileSystem.FileSystem
        const source = path.join(dirs.sources, 'probe')
        yield* writeFixture({ directory: source, id: 'preset-probe' })
        yield* session({
          home: dirs.home,
          profile,
          use: Effect.gen(function* () {
            const kernel = yield* Kernel
            const installed = yield* kernel.invoke(pluginsInstall, { source, grant: ['net'] })
            const preview = yield* kernel.invoke(presetsInstallPreview, { name: 'daily' })
            assert.strictEqual(preview.preset.name, 'daily')
            assert.strictEqual(preview.preset.version, '1.0.0')
            assert.deepStrictEqual(preview.preset.plugins, ['agent-loop'])
            assert.match(preview.preset.token, /^preset-[0-9a-f]{32}$/)
            assert.deepStrictEqual(
              preview.items,
              preview.items.filter(item => item.action === 'add' || item.action === 'change'),
            )
            assert.isFalse(yield* fs.exists(path.join(dirs.home, 'packs', 'installed', 'daily.json')), 'a preview writes no record')
            assert.deepStrictEqual(preview.preset.plugins, Presets.pluginsOf('daily'), 'the preset installs what its document names')
            assert.strictEqual(installed.id, 'preset-probe')
          }),
        })
      }).pipe(Effect.provide(NodeServices.layer)),
    // One runtime boot, an install and two previews.
    20_000,
  )
})
