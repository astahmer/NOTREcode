import * as NodeServices from '@effect/platform-node/NodeServices'
import { UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { assert, describe, it } from '@effect/vitest'
import { LayoutMessage } from '@notrecode/docklayout'
import { contributeUi } from '@notrecode/runtime-contracts/ui'
import { uiContributions } from '@notrecode/runtime-contracts/ui-contribution'
import { uiHostPlugin } from '@notrecode/runtime-contracts/ui-host'
import { PluginUi } from '@notrecode/docklayout/sources'
import type { Body } from '@notrecode/docklayout/ui/body'
import { makeKernel } from '@notrecode/kernel/kernel'
import { definePlugin } from '@notrecode/kernel/plugin'
import { temporaryDatabase } from '@notrecode/web-testing/database'
import { IslandEvents } from '@notrecode/web-plugin'
import { composerSeat } from '@notrecode/web-plugin/composer-route'
import { Deferred, Effect, FileSystem, Layer, Path, Schema } from 'effect'
import { loadPluginModuleEffectUi } from '@notrecode/web-plugin/module'
import type { ShellBodyRequirements } from '../src/web/shell/shell-layout.ts'
import { ThreadPanelMessage } from '@notrecode/threads/web/thread-panel-part'
import { ThreadViewMessage } from '@notrecode/threads/web/thread-view-part'
import { ShellMessage } from '../src/web/shell/shell-model.ts'
import { appeared } from '@notrecode/web-testing/appeared'
import { bootShell, commandMessages, shellRegistry, until } from './fixtures/shell-root.ts'
// @vitest-environment happy-dom

/**
 * The shell as one Effect UI root (`plans/30-effect-ui.md` §6), booted on a scene kernel that answers nothing
 * and a layout store that holds nothing yet: the default layout draws the sidebar's thread list and an empty new-thread
 * panel, the palette opens from its own control, and the page commands of `shell-actions.ts` reach their branches.
 */

const booted = bootShell()

describe('the shell as an Effect UI root', () => {
  it.effect('boots on the default layout: the sidebar thread list, an empty new-thread panel and the app controls', () =>
    Effect.gen(function* () {
      const page = yield* booted
      yield* appeared(page.element, '#thread-list-island[data-threads-panel]')
      yield* appeared(page.element, '[data-thread-panel=""][data-thread-empty="true"]')
      assert.strictEqual((yield* appeared(page.element, '#thread-title')).textContent, '')
      yield* appeared(page.element, '[data-composer-island] #message-draft')
      yield* appeared(page.element, '[data-rail-foot] #open-settings')
      yield* appeared(page.element, '[data-rail-foot] #connection[data-status="connecting"]')
      assert.strictEqual(page.model().currentPanel, 'p1')
    }).pipe(Effect.scoped),
  )

  it.effect('opens the palette from ⌘K in the composer, with the palette body inside', () =>
    Effect.gen(function* () {
      const page = yield* booted
      const draft = yield* appeared(page.element, '#message-draft')
      draft.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', metaKey: true, bubbles: true, cancelable: true }))
      yield* appeared(page.element, '#palette[role="dialog"] #palette-island #palette-input')
      assert.isTrue(page.model().palette.open)
    }).pipe(Effect.scoped),
  )

  it.effect("answers shell-actions' page commands in their branches", () =>
    Effect.gen(function* () {
      const page = yield* booted
      yield* appeared(page.element, '#thread-title')

      // `web.settingsOpensIn: overlay`: Settings is the dialog over the page (a tab is the default).
      page.root.send(ShellMessage.ReceivedSettingsPlacement({ opensIn: 'overlay' }))
      for (const message of commandMessages('settings.open')) page.root.send(message)
      yield* appeared(page.element, 'dialog#settings')
      // The frame is a lazy child and its sections its slot: both arrive with the first open, inside the dialog.
      yield* appeared(page.element, 'dialog#settings #settings-sections-island [role="tab"]')
      assert.isTrue(page.model().settings.isOpen)
      page.root.send(ShellMessage.GotSettingsMessage({ message: { _tag: 'RequestedClose' } }))
      yield* until(page.element, () => !page.model().settings.isOpen)
      // The frame stays mounted once it has drawn: its focus trap hands the focus back to the control that opened it.
      assert.isTrue(page.model().settingsShown)
      assert.isNotNull(page.element.querySelector('[data-settings-dialog]'), 'the frame unmounted on close, taking the focus with it')

      // The picker is the models plugin's model seat's own: the command asks the focused thread's seat to open it.
      const asked = composerSeat.requests.current().count
      for (const message of commandMessages('picker.open')) page.root.send(message)
      yield* until(page.element, () => composerSeat.requests.current().count === asked + 1)
      assert.isTrue(composerSeat.requests.current().open)
      assert.strictEqual(page.model().composerPopover, '')

      page.root.send(ShellMessage.RequestedThreadPanel({ request: { threadId: 'tA', title: 'Fix login', newTab: false, panel: '' } }))
      yield* appeared(page.element, '[data-thread-panel="tA"]')
      for (const message of commandMessages('thread.new')) page.root.send(message)
      yield* appeared(page.element, '[data-thread-panel=""][data-thread-empty="true"]')
      assert.strictEqual(page.model().threads[page.model().currentPanel]?.threadView.threadId, '')
    }).pipe(Effect.scoped),
  )

  it.effect('says whether plugins.list answered, so a capture presses rows that are final', () =>
    Effect.gen(function* () {
      const page = yield* booted
      // Before the answer: `enabledPlugins` is empty because nothing is known, not because nothing is on.
      yield* appeared(page.element, '[data-plugins="pending"]')
      page.root.send(ShellMessage.LoadedPluginUi({ entries: 0, enabled: ['backlog'] }))
      yield* appeared(page.element, '[data-plugins="loaded"]')
      assert.deepStrictEqual(page.model().enabledPlugins, ['backlog'])
    }).pipe(Effect.scoped),
  )

  it.effect('says the connection on its root, so a layout without the rail is still known connected', () =>
    Effect.gen(function* () {
      const page = yield* booted
      yield* appeared(page.element, `[data-connection="${page.model().status}"]`)
    }).pipe(Effect.scoped),
  )

  it.effect('keeps two thread tabs’ drafts apart (Writing plugins 7)', () =>
    Effect.gen(function* () {
      const page = yield* booted
      yield* appeared(page.element, '#thread-title')
      page.root.send(ShellMessage.RequestedThreadPanel({ request: { threadId: '', title: '', newTab: true, panel: '' } }))
      yield* until(page.element, () => Object.keys(page.model().threads).length === 2)
      const tabs = Object.keys(page.model().threads)
      assert.lengthOf(tabs, 2, 'two thread tabs, each with its own live panel')
      const [first, second] = tabs
      assert.isDefined(first)
      assert.isDefined(second)
      if (first === undefined || second === undefined) return
      const typed = (panel: string, value: string) =>
        ShellMessage.GotThreadsMessage({ key: panel, message: ThreadPanelMessage.GotThreadViewMessage({ message: ThreadViewMessage.UpdatedDraft({ value }) }) })
      page.root.send(typed(first, 'first draft'))
      page.root.send(typed(second, 'second draft'))
      assert.strictEqual(page.model().threads[first]?.threadView.draft, 'first draft')
      assert.strictEqual(page.model().threads[second]?.threadView.draft, 'second draft')
      page.root.send(typed(first, 'first draft, edited'))
      assert.strictEqual(page.model().threads[second]?.threadView.draft, 'second draft', 'editing one tab leaves the other alone')
    }).pipe(Effect.scoped),
  )

  it.effect('a plugin reload keeps its panel drawn until the next body loaded, and keeps it when the next one fails', () =>
    Effect.gen(function* () {
      const registry = shellRegistry()
      registry.registerKind({ id: 'probe', title: 'Probe', body: () => Promise.resolve(labelBody('old')) })
      const page = yield* bootShell({ registry })
      yield* appeared(page.element, '#thread-title')
      page.root.send(ShellMessage.GotPanelsMessage({ message: LayoutMessage.OpenedPanel({ kind: 'probe', params: {} }) }))
      yield* appeared(page.element, '[data-probe]', 'old')

      // The plugin reloads: its kind is registered again with a next body that has not loaded yet.
      const next = Promise.withResolvers<Body<ShellBodyRequirements>>()
      const asked = yield* Deferred.make<void>()
      registry.registerKind({
        id: 'probe',
        title: 'Probe',
        body: () => {
          Deferred.doneUnsafe(asked, Effect.void)
          return next.promise
        },
      })
      yield* Deferred.await(asked)
      assert.strictEqual(page.element.querySelector('[data-probe]')?.textContent, 'old', 'the previous body stays while the next one loads')
      next.resolve(labelBody('new'))
      yield* appeared(page.element, '[data-probe]', 'new')

      registry.registerKind({ id: 'probe', title: 'Probe', body: () => Promise.reject(new Error('the build is broken')) })
      const failure = yield* appeared(page.element, '[data-wb-reload-failed="probe"]')
      assert.include(failure.textContent, 'the build is broken')
      assert.strictEqual(page.element.querySelector('[data-probe]')?.textContent, 'new', 'a next body that fails keeps the previous one')
    }).pipe(Effect.scoped),
  )

  it.effect('refuses a third-party module that does not answer { component, events } in its panel, naming the fix', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const folder = yield* fs.makeTempDirectoryScoped()
      yield* fs.makeDirectory(path.join(folder, 'ui'), { recursive: true })
      yield* fs.writeFileString(path.join(folder, 'ui', 'legacy.js'), legacyModule)
      const legacy = definePlugin({
        id: 'legacy',
        version: '1.0.0',
        setup: Effect.succeed([
          contributeUi({
            plugin: 'legacy',
            entries: [{ _tag: 'PanelKind', plugin: 'legacy', id: 'legacy.counter', title: 'Legacy', source: { _tag: 'Module', path: 'ui/legacy.js' } }],
          }),
        ]),
      })
      const kernel = yield* makeKernel([uiHostPlugin({ folders: { legacy: path.join(folder, 'ui') } }), legacy])
      const registry = shellRegistry()
      // What the page does with `ui.contributions` (`shell/plugin-contributions.ts`), with the page's own plugin UI half.
      PluginUi.registerContributions({
        registry,
        entries: yield* kernel.invoke(uiContributions, {}),
        invoke: kernel.invoke,
        effectUi: { load: loadPluginModuleEffectUi },
      })
      const page = yield* bootShell({ registry })
      yield* appeared(page.element, '#thread-title')
      page.root.send(ShellMessage.GotPanelsMessage({ message: LayoutMessage.OpenedPanel({ kind: 'legacy.counter', params: { topic: 'notes' } }) }))
      yield* appeared(
        page.element,
        '[role="alert"]',
        "This panel could not load (Error: The plugin legacy's UI module legacy/ui/legacy.js did not load: its default export must be a function that returns { component, events } (an Effect UI component and its events schema), see docs/guide/plugin-author.md §4b; then rebuild the plugin.). If Retry does not help, disable the plugin that provides it. Retry",
      )
      assert.isNull(page.element.querySelector('[data-legacy]'), 'the old body never draws')
    }).pipe(Effect.scoped, Effect.provide(Layer.provideMerge(temporaryDatabase('shell-root-old-module.db'), NodeServices.layer))),
  )
})

const ProbeMessage = UiSchema.TaggedEnum({ Drew: {} })

/** A panel body that draws one fixed text, as a plugin's module does. */
const labelBody = (text: string): Body<ShellBodyRequirements> => ({
  component: Html.component({ name: 'Probe', model: Schema.Null, message: ProbeMessage, events: IslandEvents }).make({
    init: () => null,
    update: { Drew: $ => $ },
    view: h => h.p.attr('data-probe', '').children(text),
  }),
  events: IslandEvents,
})

/** A module written for an old plugin UI API: it calls `api.defineView` and `api.hosted`, which the page does not offer. */
const legacyModule = `export default api => {
  const State = api.Schema.Struct({ count: api.Schema.Number })
  const Message = api.defineMessageUnion({ Pressed: {} })
  const Input = api.Schema.Struct({ topic: api.Schema.String })
  const view = api.defineView((state, input, h) => h.button([h.DataAttribute('legacy', ''), h.OnClick(Message.Pressed())], [input.topic + ' ' + state.count]))
  return api.hosted({
    State, Message, Input,
    init: () => ({ count: 0 }),
    update: state => ({ model: { count: state.count + 1 } }),
    render: o => o.h.submodel({ slotId: o.slotId, view, model: o.state, viewInputs: o.input, toParentMessage: o.wrap }),
  })
}
`
