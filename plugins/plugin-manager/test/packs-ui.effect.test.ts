import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Locator, Story } from '@effect/ui/testing'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { uiContributions } from '@notrecode/runtime-contracts/ui-contribution'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { Effect } from 'effect'
import { toasts } from '@notrecode/web-plugin/toast'
import { type PackPlan, PackSummary } from '../src/contracts.ts'
import { AskRemove, Export, Install, LoadPacks, PacksMessage, PacksNoDeps, Preview, Remove, Update } from '../src/ui/packs.ts'
import { scratch, session } from './harness.ts'

/**
 * The Packs panel (`VISION.md` line 380, `COMPARISON.md` "Shareable packs"): the packs this installation knows
 * (`packs.list`), one pack's item-by-item diff before anything is written (`packs.preview`), the install a person
 * confirms (`packs.install`), and the current setup as a shareable document (`packs.export`). Nothing here installs
 * without the confirmation step.
 *
 * The panel is a plugin-owned Effect UI island (`ui-metadata.ts`): the layout lists its kind and the page fetches
 * `@notrecode/plugin-manager/ui/packs` when it is drawn.
 */

/** Booting the runtime loads every built-in and writes a fresh home; the default 10 s is for a unit of code, not a boot. */
const boots = 30_000

const pack = (name: string, over: Partial<PackSummary> = {}): PackSummary => ({
  name,
  description: `${name} in one line.`,
  version: '1.0.0',
  plugins: [{ id: 'models' }],
  contents: { plugins: ['models'], agents: [], skills: [], triggers: [], mcpServers: [], prompts: [] },
  origin: 'builtin',
  applied: false,
  installed: null,
  readme: null,
  ...over,
})

const planItem = (over: Partial<PackPlan['items'][number]> & Pick<PackPlan['items'][number], 'kind' | 'id' | 'action'>): PackPlan['items'][number] => ({
  detail: `${over.id} as the pack carries it`,
  operation: 'plugins.enable',
  reason: null,
  ...over,
})

const plan = (name: string, items: ReadonlyArray<PackPlan['items'][number]>, over: Partial<PackPlan> = {}): PackPlan => ({
  pack: name,
  version: '1.0.0',
  description: `${name} in one line.`,
  origin: 'notrecode',
  source: null,
  installed: false,
  fingerprint: 'fp-1',
  items: [...items],
  unmapped: [],
  warnings: [],
  readme: null,
  ...over,
})

const codingDefault = pack('coding-default', { description: 'A coding agent on this machine.' })
const multiplayer = pack('multiplayer-server', { description: 'A shared server.', origin: 'installation', applied: true })

/** The two packs the scene starts from, and the plan Preview answers with. */
const loaded = (packs: ReadonlyArray<PackSummary>) => PacksMessage.Loaded({ packs: [...packs] })

const item = Locator.attr('data-plan-item', 'plugin models')

/** The string `packs.export` answers with, as the textarea shows it: the document a person copies or saves. */
const shareString = JSON.stringify(
  { format: 'notrecode.pack', schema: 2, name: 'my-setup', description: 'This installation', plugins: [{ id: 'models' }] },
  null,
  2,
)

describe('Packs panel', () => {
  it.effect(
    'ui.contributions lists the packs panel for plugin-manager, as a bundled island',
    () =>
      Effect.gen(function* () {
        const { home } = yield* scratch
        const panels = yield* session({
          home,
          use: Effect.gen(function* () {
            const kernel = yield* Kernel
            const entries = yield* kernel.invoke(uiContributions, {})

            return entries.flatMap(entry => (entry._tag === 'PanelKind' ? [entry] : []))
          }),
        })
        const packs = panels.find(entry => entry.id === 'packs')
        assert.isDefined(packs, 'the plugin manager offers a Packs panel: pack browsing has no view without it')
        assert.strictEqual(packs.plugin, 'plugin-manager')
        assert.strictEqual(packs.title, 'Packs')
        assert.deepStrictEqual(packs.source, { _tag: 'Island', module: '@notrecode/plugin-manager/ui/packs' })
      }).pipe(Effect.provide(NodeServices.layer)),
    boots,
  )

  it.effect('scene: a copied pack document reports through the page toast, not a line in the panel', () =>
    Effect.gen(function* () {
      const heard: Array<string> = []
      const stop = toasts.subscribe(input => heard.push(input.message))
      const s = yield* Story.make(PacksNoDeps, {})
      s.resolve(LoadPacks, loaded([codingDefault, multiplayer])).send(PacksMessage.Copied())
      assert.strictEqual(s.model.notice, '')
      assert.deepStrictEqual(heard, ['Copied the pack document.'])
      stop()
    }),
  )

  it.effect('scene: the list names every known pack with where it comes from and what it holds', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(PacksNoDeps, {})
      s.resolve(LoadPacks, loaded([codingDefault, multiplayer]))
        .expect(Locator.attr('data-pack', 'coding-default'))
        .toExist()
        .expect(Locator.attr('data-pack', 'multiplayer-server'))
        .toExist()
        // Where it comes from and whether this installation has it, on one line under the name.
        .expect(Locator.text('builtin · v1.0.0 · not applied · 1 plugins'))
        .toExist()
        .expect(Locator.text('A coding agent on this machine.'))
        .toExist()
    }),
  )

  it.effect('scene: Preview draws the item diff and installs nothing', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(PacksNoDeps, {})
      s.resolve(LoadPacks, loaded([codingDefault, multiplayer]))
        .click(Locator.inside(Locator.attr('data-pack', 'coding-default'), HtmlLocator.role('button', { name: 'Preview' })))
        .expectExact(Preview.make({ name: 'coding-default' }))
        .resolve(
          Preview,
          PacksMessage.Previewed({
            plan: plan('coding-default', [
              planItem({ kind: 'plugin', id: 'models', action: 'add' }),
              planItem({ kind: 'plugin', id: 'memory', action: 'unchanged' }),
            ]),
          }),
        )
        .expect(Locator.attr('data-plan', 'coding-default'))
        .toExist()
        .expect(item)
        .toHaveText('add plugin models — models as the pack carries it')
        .expect(Locator.attr('data-plan-action', 'unchanged'))
        .toHaveText('unchanged plugin memory — memory as the pack carries it')
        // A diff is all it drew: nothing is pending, so no install was dispatched to show it.
        .expectNone()
    }),
  )

  it.effect('scene: Install asks once, then invokes packs.install with the fingerprint it previewed', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(PacksNoDeps, {})
      s.resolve(LoadPacks, loaded([codingDefault]))
        .click(Locator.inside(Locator.attr('data-pack', 'coding-default'), HtmlLocator.role('button', { name: 'Preview' })))
        .expectExact(Preview.make({ name: 'coding-default' }))
        .resolve(Preview, PacksMessage.Previewed({ plan: plan('coding-default', [planItem({ kind: 'plugin', id: 'models', action: 'add' })]) }))
        .click(Locator.inside(Locator.attr('data-pack', 'coding-default'), HtmlLocator.role('button', { name: 'Install' })))
        // The confirmation step, not the install: nothing runs until the person presses Install now.
        .expectNone()
        .expect(Locator.attr('data-confirm', 'coding-default'))
        .toExist()
        .click(HtmlLocator.role('button', { name: 'Install now' }))
        .expectExact(Install.make({ name: 'coding-default', expect: 'fp-1' }))
        .resolve(Install, PacksMessage.Installed({ pack: 'coding-default', summary: '7 added, 7 enabled, 1 configured' }))
        .expect(Locator.text('Installed coding-default (7 added, 7 enabled, 1 configured).'))
        .toExist()
        // The list is read again, and the confirm step is gone.
        .expectExact(LoadPacks)
        .resolve(LoadPacks, loaded([pack('coding-default', { applied: true })]))
        .expect(Locator.attr('data-confirm', 'coding-default'))
        .toBeAbsent()
    }),
  )

  it.effect('scene: Cancelling the confirmation leaves nothing to install', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(PacksNoDeps, {})
      s.resolve(LoadPacks, loaded([multiplayer]))
        .click(Locator.inside(Locator.attr('data-pack', 'multiplayer-server'), HtmlLocator.role('button', { name: 'Install' })))
        .expectNone()
        .click(HtmlLocator.role('button', { name: 'Cancel' }))
        .expectNone()
        .expect(Locator.attr('data-confirm', 'multiplayer-server'))
        .toBeAbsent()
    }),
  )

  it.effect('scene: Export hands back the pack document to copy or save', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(PacksNoDeps, {})
      // The button stays disabled until the pack has a name.
      s.resolve(LoadPacks, loaded([codingDefault]))
        .expect(HtmlLocator.role('button', { name: 'Export' }))
        .toBeDisabled()
        .type(HtmlLocator.label('Pack name'), 'my-setup')
        .expect(HtmlLocator.role('button', { name: 'Export' }))
        .toBeDisabled(false)
        .click(HtmlLocator.role('button', { name: 'Export' }))
        .expectExact(Export.make({ name: 'my-setup' }))
        .resolve(Export, PacksMessage.Exported({ document: shareString }))
        .expect(Locator.text('Save it as <home>/packs/my-setup.json, or copy the string and send it.'))
        .toExist()
        .expect(Locator.attr('id', 'packs-export-text'))
        .toHaveValue(shareString)
    }),
  )

  it.effect('scene: two instances keep their own preview and their own export name', () =>
    Effect.gen(function* () {
      const one = yield* HtmlScene.make(PacksNoDeps, {})
      const two = yield* HtmlScene.make(PacksNoDeps, {})
      two.resolve(LoadPacks, loaded([codingDefault, multiplayer]))
      one
        .resolve(LoadPacks, loaded([codingDefault, multiplayer]))
        .click(Locator.inside(Locator.attr('data-pack', 'coding-default'), HtmlLocator.role('button', { name: 'Preview' })))
        .expectExact(Preview.make({ name: 'coding-default' }))
        .resolve(Preview, PacksMessage.Previewed({ plan: plan('coding-default', [planItem({ kind: 'plugin', id: 'models', action: 'add' })]) }))
        .type(HtmlLocator.label('Pack name'), 'my-setup')
        .expect(Locator.attr('data-plan', 'coding-default'))
        .toExist()
      // The second instance drew neither the diff nor the typed name (rule 7: each panel keeps its own presentation state).
      two.expect(Locator.attr('data-plan', 'coding-default')).toBeAbsent().expect(HtmlLocator.label('Pack name')).toHaveValue('')
    }),
  )

  it.effect('scene: an installed pack updates after its diff and one confirmation', () =>
    Effect.gen(function* () {
      const installed = pack('coding-default', { installed: { at: 0, source: null, items: 1 } })
      const s = yield* HtmlScene.make(PacksNoDeps, {})
      s.resolve(LoadPacks, loaded([installed]))
        .expect(Locator.inside(Locator.attr('data-pack', 'coding-default'), Locator.attr('data-pack-action', 'install')))
        .toBeAbsent()
        .click(Locator.attr('data-pack-action', 'update'))
        .expectExact(Preview.make({ name: 'coding-default' }))
        .resolve(
          Preview,
          PacksMessage.Previewed({ plan: plan('coding-default', [planItem({ kind: 'plugin', id: 'models', action: 'change' })], { installed: true }) }),
        )
        .expect(Locator.attr('data-confirm', 'coding-default'))
        .toExist()
        .click(HtmlLocator.role('button', { name: 'Update now' }))
        .expectExact(Update.make({ name: 'coding-default' }))
        .resolve(Update, PacksMessage.Installed({ pack: 'coding-default', summary: '1 items updated' }))
        .expectExact(LoadPacks)
        .resolve(LoadPacks, loaded([installed]))
        .expect(Locator.attr('data-confirm', 'coding-default'))
        .toBeAbsent()
    }),
  )

  it.effect('scene: an installed pack removes only on a yes in the page dialog', () =>
    Effect.gen(function* () {
      const installed = pack('coding-default', { installed: { at: 0, source: null, items: 1 } })
      const s = yield* HtmlScene.make(PacksNoDeps, {})
      s.resolve(LoadPacks, loaded([installed]))
        .click(Locator.attr('data-pack-action', 'remove'))
        .expectExact(AskRemove.make({ name: 'coding-default' }))
        .resolve(AskRemove, PacksMessage.Declined())
        .expectNone()
        .click(Locator.attr('data-pack-action', 'remove'))
        .resolve(AskRemove, PacksMessage.RemoveConfirmed({ name: 'coding-default' }))
        .expectExact(Remove.make({ name: 'coding-default' }))
        .resolve(Remove, PacksMessage.Removed({ pack: 'coding-default', items: 1 }))
        .expect(Locator.attr('id', 'packs-notice'))
        .toHaveText('Removed coding-default (1 items reverted).')
        .expectExact(LoadPacks)
        .resolve(LoadPacks, loaded([codingDefault]))
        .expect(Locator.attr('data-pack-action', 'remove'))
        .toBeAbsent()
    }),
  )

  it.effect('scene: a typed source previews its pack and installs from that source with the fingerprint', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(PacksNoDeps, {})
      s.resolve(LoadPacks, loaded([codingDefault]))
        .type(HtmlLocator.label('Pack source'), 'github:pat/pack')
        .click(Locator.attr('data-action', 'preview-source'))
        .expectExact(Preview.make({ name: '', source: 'github:pat/pack' }))
        .resolve(Preview, PacksMessage.Previewed({ plan: plan('pat-pack', [planItem({ kind: 'plugin', id: 'models', action: 'add' })]) }))
        .expect(Locator.inside(Locator.attr('data-pack-source', ''), Locator.attr('data-plan', 'pat-pack')))
        .toExist()
        .click(Locator.attr('data-action', 'install-source'))
        .expectNone()
        .click(HtmlLocator.role('button', { name: 'Install now' }))
        .expectExact(Install.make({ name: 'pat-pack', expect: 'fp-1', source: 'github:pat/pack' }))
        .resolve(Install, PacksMessage.Installed({ pack: 'pat-pack', summary: '1 items added' }))
        .expectExact(LoadPacks)
        .resolve(LoadPacks, loaded([codingDefault, pack('pat-pack', { installed: { at: 0, source: 'github:pat/pack', items: 1 } })]))
    }),
  )

  it.effect('scene: a failed read shows why, and no empty state claims there is no pack', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(PacksNoDeps, {})
      s.resolve(LoadPacks, PacksMessage.Failed({ message: 'PluginOperationFailed: <home>/packs is not readable — check its permissions' }))
        .expect(HtmlLocator.role('alert'))
        .toHaveText('PluginOperationFailed: <home>/packs is not readable — check its permissions')
        .expect(Locator.text('No pack here yet'))
        .toBeAbsent()
    }),
  )
})
