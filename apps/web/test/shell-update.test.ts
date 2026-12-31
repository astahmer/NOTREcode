import { IslandEvents } from '@notrecode/web-plugin'
import { Component } from '@effect/ui'
import { makeDialogHost } from '@notrecode/ui-control/dialog'
import { Story } from '@effect/ui/testing'
import { afterEach, assert, describe, it, vi } from '@effect/vitest'
import { browserStore, LayoutStore } from '@notrecode/docklayout'
import { createRegistry } from '@notrecode/docklayout/ui/body'
import { LayoutMessage } from '@notrecode/docklayout/ui/model'
import { Effect, Layer, Option, Record, Stream } from 'effect'
import type { SceneReply } from '@notrecode/web-testing/scenes/contracts'
import { SceneKernel } from '@notrecode/web-testing/scenes/kernel'
import { KernelClient } from '../src/web/kernel-client.ts'
import { newThreadRouteKey, readNewThreadRoute } from '@notrecode/threads/web/new-thread-route'
import { ThreadPanelMessage } from '@notrecode/threads/web/thread-panel-part'
import { ThreadViewMessage } from '@notrecode/threads/web/thread-view-part'
import { lastThreadPanelKey } from '../src/web/shell/last-thread.ts'
import { PanelPlacesStore } from '../src/web/shell/panel-places.ts'
import { railOfferedKey } from '@notrecode/web-plugin/rail-offers'
import { SettingsSectionsMessage } from '@notrecode/web-plugin/settings-sections-part'
import '@notrecode/config/web/settings-sections-part'
import { pageRegistry } from '../src/web/shell/page-registry.ts'
import { type ShellBodyRequirements, ShellLayout } from '../src/web/shell/shell-layout.ts'
import { ShellMessage, type ShellModel } from '../src/web/shell/shell-model.ts'
import { ShellRead } from '../src/web/shell/shell-read.ts'
import { OpenSideChat, sideChatColumnKey, SideChatColumnStore, SideChatKey } from '../src/web/shell/side-chat-state.ts'
import { makePlaceWriter } from '../src/web/shell/shell-subscriptions.ts'
import { makeShellActions, makeShellUpdate, shellCommands } from '../src/web/shell/shell-update.ts'
import { pageActions } from '../src/web/shell-actions.ts'
import { PageUrl } from '../src/web/url-state.ts'
import { applyThreadUrl } from '../src/web/layout-url.ts'
import { DrawnLayout } from '../src/web/shell/drawn-layout.ts'
import { documentVersion, emptyLayout, type LayoutDocument, Layouts } from '@notrecode/runtime-contracts/layout'
import { LoadThreadsPage, ReadClock, SearchThreads, ThreadListMessage, ThreadListNoDeps } from '@notrecode/threads/ui/thread-list'
// @vitest-environment happy-dom

/**
 * The URL half of the shell's update: the page writes one history entry per
 * place the person opens, closes or switches to, and follows the entry the browser lands on. The update, the Commands it
 * issues (run through their real layers over a browser layout store), and the place writer the subscription calls are
 * the real ones; only the thread panels' first read of the kernel (`LoadContext`) is left out.
 */

const layoutKey = 'notrecode.layout.shell-update-test'
const store = Layer.succeed(LayoutStore, browserStore({ key: layoutKey, storage: globalThis.localStorage }))

const registry = createRegistry<ShellBodyRequirements>()
ShellLayout.registerKinds(registry)
// Usage and Traces are plugin kinds asking for the rail: once the page's plugin UI loads they join it as p5 and p6.
registry.registerKind({ id: 'usage', title: 'Usage', multiple: false, rail: true })
registry.registerKind({ id: 'traces', title: 'Traces', multiple: false, rail: true })
registry.registerKind({ id: 'test.shell', title: 'Shell', multiple: true })
// The page's actions read the kinds from the page's own registry.
pageRegistry.registerKind({ id: 'test.shell', title: 'Shell', multiple: true })
const shellActions = makeShellActions(Effect.succeed(pageActions))
const shell = makeShellUpdate({ registry, shellActions, dialogs: makeDialogHost() })

const search = (): string => globalThis.location.search
const entries = (): number => globalThis.history.length

const fresh = (): void => {
  globalThis.history.go(-(entries() - 1))
  globalThis.history.replaceState(null, '', '/')
  globalThis.localStorage.removeItem(layoutKey)
  globalThis.localStorage.removeItem(railOfferedKey)
  globalThis.localStorage.removeItem(lastThreadPanelKey)
  globalThis.localStorage.removeItem(newThreadRouteKey)
}

/** The page's place writer and the layers its Commands run with, for one case. */
const harnessWith = Effect.fn('shell update harness')(function* (call?: (operation: string) => SceneReply | undefined) {
  const scene = yield* SceneKernel.make({ scene: 'shell-update', fixtures: [], call })
  const layer = shellCommands.pipe(Layer.provideMerge(Layer.mergeAll(store, Layer.succeed(KernelClient, KernelClient.of(scene.client)))))
  const write = makePlaceWriter()

  /** One Message and everything the update does with it: each Command's own Effect, and the Messages those produce. */
  const settle = (model: ShellModel, message: ShellMessage) =>
    Effect.gen(function* () {
      let current = model
      const pending: Array<ShellMessage> = [message]
      for (const next of pending) {
        const applied = shell.update(current, next)
        current = applied.model
        for (const command of applied.commands) {
          if (command._tag !== 'Effect' || command.name === 'LoadContext') continue
          const produced = yield* Effect.provide(command.effect, layer)
          if (!Component.isNoop(produced)) pending.push(produced)
        }
      }

      return current
    })

  const step = (model: ShellModel, message: ShellMessage) =>
    settle(model, message).pipe(
      Effect.tap(next =>
        Effect.sync(() =>
          write(ShellRead.placeOf(next), next.followed, {
            awaitingLayout: next.awaitingLayout,
            owners: ShellRead.scopedOwners(registry),
            showing: ShellRead.showingOf(next),
          }),
        ),
      ),
    )

  const pressBack = (model: ShellModel) =>
    Effect.suspend(() => {
      globalThis.history.back()
      return step(model, ShellMessage.ChangedUrl({ search: search() }))
    })

  const pressForward = (model: ShellModel) =>
    Effect.suspend(() => {
      globalThis.history.forward()
      return step(model, ShellMessage.ChangedUrl({ search: search() }))
    })

  /** The page a phone boots: connected, its saved layout restored (there is none), phone-sized. */
  const booted = settle(shell.init('').model, ShellMessage.ReceivedStatus({ status: 'connected' })).pipe(
    Effect.flatMap(model => settle(model, ShellMessage.GotPanelsMessage({ message: LayoutMessage.Restored({ document: null, notice: '' }) }))),
    Effect.flatMap(model => settle(model, ShellMessage.LoadedPluginUi({ entries: 2, enabled: ['usage', 'tracing'] }))),
    Effect.flatMap(model => settle(model, ShellMessage.GotPanelsMessage({ message: LayoutMessage.ChangedViewport({ phone: true }) }))),
    Effect.tap(model => Effect.sync(() => write(ShellRead.placeOf(model), model.followed))),
  )

  const withThreadA = booted.pipe(
    Effect.flatMap(model => step(model, ShellMessage.RequestedThreadPanel({ request: { threadId: 'tA', title: 'A', newTab: false, panel: 'p1' } }))),
    Effect.flatMap(model => step(model, ShellMessage.SyncedThreadPanels())),
  )

  const openSecondThread = (model: ShellModel) =>
    step(model, ShellMessage.RequestedThreadPanel({ request: { threadId: 'tB', title: 'B', newTab: true, panel: '' } })).pipe(
      Effect.flatMap(next => step(next, ShellMessage.SyncedThreadPanels())),
    )

  return { step, pressBack, pressForward, booted, withThreadA, openSecondThread }
})

const harness = harnessWith()

const shownPanel = (model: ShellModel) => {
  const group = model.panels.layout.groups[model.panels.layout.active ?? '']
  return group === undefined ? undefined : model.panels.layout.panels[group.active]
}

const shownThread = (model: ShellModel) => {
  const panel = shownPanel(model)
  return panel === undefined ? '' : (model.threads[panel.id]?.threadView.threadId ?? '') || ShellLayout.threadOf(panel)
}

describe('the Effect UI shell writes one entry per place, and Back returns to it', () => {
  it.effect('opening a thread from another writes one entry naming it, and Back shows the thread before it', () =>
    Effect.gen(function* () {
      fresh()
      const page = yield* harness
      const first = yield* page.withThreadA
      assert.strictEqual(search(), '?panel=p1&view=thread&thread=tA')
      const mark = entries()

      const second = yield* page.openSecondThread(first)
      assert.strictEqual(entries(), mark + 1, 'a second thread is exactly one more entry')
      assert.include(search(), 'thread=tB')
      const panelB = shownPanel(second)?.id
      assert.isDefined(panelB)

      const back = yield* page.pressBack(second)
      assert.strictEqual(shownThread(back), 'tA', 'Back shows the thread that was open before it')
      assert.strictEqual(shownPanel(back)?.id, 'p1')

      const forward = yield* page.pressForward(back)
      assert.strictEqual(shownThread(forward), 'tB')
      assert.strictEqual(shownPanel(forward)?.id, panelB)
    }).pipe(Effect.scoped),
  )

  it.effect('a link drawn from the browser copy keeps its tab when the store answers, and Back and Forward still reach it', () =>
    Effect.gen(function* () {
      fresh()
      yield* Effect.addFinalizer(() => Effect.sync(() => void (DrawnLayout.atBoot.document = null)))
      const url = { ...PageUrl.initial, thread: 'tL' }
      const layout = Layouts.openPanel(emptyLayout, { kind: 'thread', params: { threadId: 'tA' } })
      const stored: LayoutDocument = { version: documentVersion, layout, states: {} }
      const ahead = { ...stored, layout: Layouts.openPanel(layout, { kind: 'thread', params: { threadId: 'tC' } }) }
      const drawn = applyThreadUrl(ahead, url)
      DrawnLayout.atBoot.document = drawn
      globalThis.history.replaceState(null, '', '/?thread=tL')
      const page = yield* harness
      const painted = yield* page.step(shell.init('thread=tL').model, ShellMessage.ReceivedStatus({ status: 'connected' }))
      const panel = shownPanel(painted)?.id
      assert.isDefined(panel)
      const answer = LayoutMessage.Restored({ document: applyThreadUrl(stored, url, { drawn }), notice: '' })
      const answered = yield* page.step(painted, ShellMessage.GotPanelsMessage({ message: answer }))
      assert.strictEqual(shownPanel(answered)?.id, panel, 'the answer keeps the tab on screen')

      const second = yield* page.openSecondThread(yield* page.step(answered, ShellMessage.SyncedThreadPanels()))
      assert.strictEqual(shownThread(second), 'tB')
      const back = yield* page.pressBack(second)
      assert.strictEqual(shownThread(back), 'tL')
      assert.strictEqual(shownPanel(back)?.id, panel)
      const forward = yield* page.pressForward(back)
      assert.strictEqual(shownThread(forward), 'tB')
    }).pipe(Effect.scoped),
  )

  it.effect('a delayed restore moves the same thread from p15 to stored p1 without adding a Back step', () =>
    Effect.gen(function* () {
      fresh()
      yield* Effect.addFinalizer(() => Effect.sync(() => void (DrawnLayout.atBoot.document = null)))
      const thread = (threadId: string) => ({ kind: 'thread', params: { threadId } })
      const first = Layouts.openPanel({ ...emptyLayout, seq: 1 }, thread('tB'))
      const stored: LayoutDocument = { version: documentVersion, layout: Layouts.openPanel(first, thread('tA')), states: {} }
      const previous = Layouts.activePanel(stored.layout)
      assert.isDefined(previous)
      globalThis.history.replaceState(null, '', `/?thread=tA&panel=${previous.id}&view=thread`)
      globalThis.history.pushState(null, '', '/?thread=tB&panel=p15&view=thread')
      const mark = entries()
      const url = PageUrl.read()
      const copy = Layouts.openPanel(emptyLayout, thread('tA'))
      const drawn = applyThreadUrl({ ...stored, layout: { ...copy, seq: 15 } }, url)
      DrawnLayout.atBoot.document = drawn
      const page = yield* harness
      const painted = yield* page.step(shell.init(search()).model, ShellMessage.ReceivedStatus({ status: 'connected' }))
      assert.strictEqual(shownPanel(painted)?.id, 'p15')
      assert.strictEqual(shownThread(painted), 'tB')

      const answer = LayoutMessage.Restored({ document: applyThreadUrl(stored, url, { drawn }), notice: '' })
      const restored = yield* page.step(painted, ShellMessage.GotPanelsMessage({ message: answer }))
      const synced = yield* page.step(restored, ShellMessage.SyncedThreadPanels())
      assert.strictEqual(shownPanel(synced)?.id, 'p1')
      assert.strictEqual(shownThread(synced), 'tB')
      assert.deepStrictEqual(synced.panels.layout.groups[stored.layout.active ?? '']?.panels, ['p1', previous.id])
      assert.strictEqual(PageUrl.read().panel, 'p1')
      assert.strictEqual(entries(), mark)
      const back = yield* page.pressBack(synced)
      assert.strictEqual(shownPanel(back)?.id, previous.id)
      assert.strictEqual(shownThread(back), 'tA')
    }).pipe(Effect.scoped),
  )

  it.effect('two quick Backs: the page lands where the browser did and keeps the entries it walked past', () =>
    Effect.gen(function* () {
      fresh()
      const page = yield* harness
      const first = yield* page.withThreadA
      const a = search()
      const second = yield* page.openSecondThread(first)
      const b = search()
      const third = yield* page.step(second, ShellMessage.RequestedThreadPanel({ request: { threadId: 'tC', title: 'C', newTab: true, panel: '' } }))
      const shownC = yield* page.step(third, ShellMessage.SyncedThreadPanels())
      const mark = entries()

      // Both steps land before the page follows the first: its popstate carries B while the address bar already says A.
      globalThis.history.back()
      const landedOnB = search()
      globalThis.history.back()
      assert.strictEqual(search(), a)
      const followedB = yield* page.step(shownC, ShellMessage.ChangedUrl({ search: landedOnB }))
      assert.strictEqual(search(), a, 'following the first step does not write its place over the entry the browser is on')
      const followedA = yield* page.step(followedB, ShellMessage.ChangedUrl({ search: search() }))
      assert.strictEqual(shownThread(followedA), 'tA', 'the page shows where the browser landed')
      assert.strictEqual(search(), a)
      assert.strictEqual(entries(), mark, 'the walk wrote no entry of its own')

      const forward = yield* page.pressForward(followedA)
      assert.strictEqual(search(), b, 'Forward still reaches B')
      assert.strictEqual(shownThread(forward), 'tB')
    }).pipe(Effect.scoped),
  )

  it.effect('Back and a quick Forward: the page returns to the thread the browser is on, and Back still works', () =>
    Effect.gen(function* () {
      fresh()
      const page = yield* harness
      const first = yield* page.withThreadA
      const a = search()
      const second = yield* page.openSecondThread(first)
      const b = search()
      const mark = entries()

      // Forward lands before the page wrote the place Back showed: the address bar says B again, as if nobody had moved.
      globalThis.history.back()
      const landedOnA = search()
      globalThis.history.forward()
      assert.strictEqual(search(), b)
      const followedA = yield* page.step(second, ShellMessage.ChangedUrl({ search: landedOnA }))
      assert.strictEqual(search(), b, 'following Back does not write its place over the entry Forward reached')
      assert.strictEqual(entries(), mark, 'nor as an entry of its own')
      const followedB = yield* page.step(followedA, ShellMessage.ChangedUrl({ search: search() }))
      assert.strictEqual(shownThread(followedB), 'tB')

      const back = yield* page.pressBack(followedB)
      assert.strictEqual(search(), a, 'Back still reaches A')
      assert.strictEqual(shownThread(back), 'tA')
      const opened = yield* page.step(back, ShellMessage.GotPanelsMessage({ message: LayoutMessage.ActivatedTab({ panel: 'p5' }) }))
      assert.strictEqual(shownPanel(opened)?.id, 'p5')
      assert.include(search(), 'panel=p5', 'a move of the person after the walk is written as before')

      // The same quick walk again, onto the address the page followed last: it is a new step all the same.
      const usage = search()
      globalThis.history.back()
      globalThis.history.forward()
      yield* page.step(opened, ShellMessage.ChangedUrl({ search: a }))
      assert.strictEqual(search(), usage)
    }).pipe(Effect.scoped),
  )

  it.effect('closing the shown tab writes one entry naming the tab shown next, and Back shows the closed tab again', () =>
    Effect.gen(function* () {
      fresh()
      const page = yield* harness
      const opened = yield* page.openSecondThread(yield* page.withThreadA)
      const panelB = shownPanel(opened)?.id ?? ''
      const mark = entries()

      const closed = yield* page.step(opened, ShellMessage.GotPanelsMessage({ message: LayoutMessage.ClosedTab({ panel: panelB }) }))
      assert.isUndefined(closed.panels.layout.panels[panelB])
      assert.strictEqual(entries(), mark + 1)
      assert.strictEqual(search(), '?panel=p1&view=thread&thread=tA')

      const back = yield* page.pressBack(closed)
      assert.strictEqual(shownThread(back), 'tB')
    }).pipe(Effect.scoped),
  )

  it.effect('a tab that is not a thread, and a Settings section, are one entry each', () =>
    Effect.gen(function* () {
      fresh()
      const page = yield* harness
      const thread = yield* page.withThreadA
      let mark = entries()

      const usage = yield* page.step(thread, ShellMessage.GotPanelsMessage({ message: LayoutMessage.ActivatedTab({ panel: 'p5' }) }))
      assert.strictEqual(search(), '?panel=p5&view=usage')
      assert.strictEqual(entries(), mark + 1)

      mark = entries()
      const traces = yield* page.step(usage, ShellMessage.GotPanelsMessage({ message: LayoutMessage.ActivatedTab({ panel: 'p6' }) }))
      assert.strictEqual(entries(), mark + 1)

      const back = yield* page.pressBack(traces)
      assert.strictEqual(shownPanel(back)?.id, 'p5')
      const forward = yield* page.pressForward(back)
      assert.strictEqual(shownPanel(forward)?.id, 'p6')

      mark = entries()
      const settings = yield* page.step(forward, ShellMessage.OpenedSettingsTab())
      assert.strictEqual(entries(), mark + 1, 'opening the Settings tab is exactly one entry')
      assert.include(search(), 'settings=general')

      mark = entries()
      const section = yield* page.step(
        settings,
        ShellMessage.GotSettingsSectionsMessage({ message: SettingsSectionsMessage.Opened({ value: 'plugin:usage', push: true }) }),
      )
      assert.strictEqual(section.settingsTab, 'plugin:usage')
      assert.strictEqual(entries(), mark + 1, 'a Settings section is exactly one entry')
      assert.include(search(), 'settings=plugin%3Ausage')

      const sectionBack = yield* page.pressBack(section)
      assert.strictEqual(sectionBack.settingsTab, 'general')
    }).pipe(Effect.scoped),
  )

  it.effect('leaving the Settings tab for another takes its parameters out of the address bar, and they come back with it', () =>
    Effect.gen(function* () {
      fresh()
      const page = yield* harness
      const settings = yield* page.step(yield* page.withThreadA, ShellMessage.OpenedSettingsTab())
      const section = yield* page.step(
        settings,
        ShellMessage.GotSettingsSectionsMessage({ message: SettingsSectionsMessage.Opened({ value: 'plugins', push: true }) }),
      )
      globalThis.history.replaceState(null, '', `${search()}&configQ=git&p.usage.range=7d`)
      const settingsPanel = shownPanel(section)?.id ?? ''

      const thread = yield* page.step(section, ShellMessage.GotPanelsMessage({ message: LayoutMessage.ActivatedTab({ panel: 'p1' }) }))
      assert.strictEqual(search(), '?panel=p1&view=thread&thread=tA', 'Settings is still a tab behind the thread, so none of its parameters stay')

      const usage = yield* page.step(thread, ShellMessage.GotPanelsMessage({ message: LayoutMessage.ActivatedTab({ panel: 'p5' }) }))
      assert.strictEqual(search(), '?panel=p5&view=usage&p.usage.range=7d', 'the usage panel’s range comes back with it')

      yield* page.step(usage, ShellMessage.GotPanelsMessage({ message: LayoutMessage.ActivatedTab({ panel: settingsPanel }) }))
      assert.include(search(), 'settings=plugins')
      assert.include(search(), 'configQ=git', 'the search the person left Settings with is back')
    }).pipe(Effect.scoped),
  )

  it.effect('Settings opens as a tab by default, and as the dialog over the page when web.settingsOpensIn is overlay', () =>
    Effect.gen(function* () {
      fresh()
      const page = yield* harness
      const thread = yield* page.withThreadA
      const asTab = yield* page.step(thread, ShellMessage.OpenedSettings())
      assert.isTrue(
        Object.values(asTab.panels.layout.panels).some(panel => panel.kind === 'settings'),
        'the default opens Settings as a tab',
      )
      assert.isFalse(asTab.settings.isOpen, 'no dialog over the page')

      fresh()
      const overlay = yield* harness
      const placed = yield* overlay.step(yield* overlay.withThreadA, ShellMessage.ReceivedSettingsPlacement({ opensIn: 'overlay' }))
      const asDialog = yield* overlay.step(placed, ShellMessage.OpenedSettings())
      assert.isTrue(asDialog.settingsShown, 'the dialog frame mounts')
      assert.isFalse(Object.values(asDialog.panels.layout.panels).some(panel => panel.kind === 'settings'))
    }).pipe(Effect.scoped),
  )

  it.effect('a Settings row that shows a panel closes the dialog over it, and one that shows none leaves it open', () =>
    Effect.gen(function* () {
      fresh()
      const page = yield* harness
      const placed = yield* page.step(yield* page.withThreadA, ShellMessage.ReceivedSettingsPlacement({ opensIn: 'overlay' }))
      const opened = yield* page.step(placed, ShellMessage.OpenedSettings())
      const dialog: ShellModel = { ...opened, settings: { ...opened.settings, isOpen: true } }

      // Usage in the section list, as Traces, Agents and Secrets: the row is a link to the plugin's panel.
      const usage = yield* page.step(dialog, ShellMessage.PickedSettingsRow({ message: LayoutMessage.OpenedPanel({ kind: 'usage', params: {} }) }))
      assert.strictEqual(shownPanel(usage)?.kind, 'usage')
      assert.isFalse(usage.settings.isOpen, 'the panel is in reach')

      // The `Open …` row a section ends with.
      const view = (background: boolean) =>
        page.step(
          dialog,
          ShellMessage.GotSettingsSectionsMessage({
            message: SettingsSectionsMessage.OpenedView({ kind: 'traces', params: {}, section: 'plugin:tracing', ...(background ? { background } : {}) }),
          }),
        )
      const traces = yield* view(false)
      assert.strictEqual(shownPanel(traces)?.kind, 'traces')
      assert.isFalse(traces.settings.isOpen, 'the view is in reach')

      assert.isTrue((yield* view(true)).settings.isOpen, 'a view opened in the background leaves the person in Settings')
      const kept = yield* page.step(
        dialog,
        ShellMessage.PickedSettingsRow({ message: LayoutMessage.OpenedPanel({ kind: 'usage', params: {}, to: { _tag: 'Dock', side: 'left', index: 0 } }) }),
      )
      assert.isTrue(kept.settings.isOpen, 'keeping a page in the sidebar leaves the person in Settings')
      const byAgent = yield* page.step(dialog, ShellMessage.GotPanelsMessage({ message: LayoutMessage.OpenedPanel({ kind: 'usage', params: {} }) }))
      assert.isTrue(byAgent.settings.isOpen, 'a panel something else opened does not take Settings away')

      // Dragged out instead of pressed: the drop zones are under the dialog too. Only a wide page has them.
      const wide = yield* page.step(dialog, ShellMessage.GotPanelsMessage({ message: LayoutMessage.ChangedViewport({ phone: false }) }))
      const source = { kind: 'usage', params: {}, title: 'Usage' }
      const pressed = yield* page.step(wide, ShellMessage.PickedSettingsRow({ message: LayoutMessage.PressedSource({ source, x: 40, y: 200 }) }))
      assert.isTrue(pressed.settings.isOpen, 'a press alone closes nothing')
      const dragged = yield* page.step(
        pressed,
        ShellMessage.GotPanelsMessage({ message: LayoutMessage.PointerMoved({ x: 900, y: 300, target: null, extent: 0, width: 1000, height: 800 }) }),
      )
      assert.isFalse(dragged.settings.isOpen, 'the drop zones are in reach')
    }).pipe(Effect.scoped),
  )

  it('a boot address naming a Settings section opens it where web.settingsOpensIn says, once that is read', () => {
    const names = (commands: ReadonlyArray<{ readonly name: string }>) => commands.map(command => command.name)
    const booted = shell.init('settings=usage')
    assert.notInclude(names(booted.commands), 'OpenSettingsPanel', 'no tab before the placement is known')
    const placed = shell.update(booted.model, ShellMessage.ReceivedSettingsPlacement({ opensIn: 'overlay' }))
    assert.isTrue(placed.model.settingsShown, 'the dialog frame mounts')
    assert.include(names(placed.commands), 'OpenSettingsFrame')
    assert.notInclude(names(placed.commands), 'OpenSettingsPanel', 'an overlay installation gets no Settings tab')
    const again = shell.update(placed.model, ShellMessage.ReceivedSettingsPlacement({ opensIn: 'overlay' }))
    assert.notInclude(names(again.commands), 'OpenSettingsFrame', 'a later read opens nothing again')
  })

  it.effect('Back onto a tab this device has since closed refines that entry to the tab it shows instead', () =>
    Effect.gen(function* () {
      fresh()
      const page = yield* harness
      const opened = yield* page.openSecondThread(yield* page.withThreadA)
      const panelB = shownPanel(opened)?.id ?? ''
      const closed = yield* page.step(opened, ShellMessage.GotPanelsMessage({ message: LayoutMessage.ClosedTab({ panel: panelB }) }))

      const back = yield* page.pressBack(closed)
      assert.strictEqual(shownThread(back), 'tB')
      assert.include(search(), 'thread=tB')
      assert.notInclude(search(), `panel=${panelB}`)
    }).pipe(Effect.scoped),
  )

  it.effect('a link from another device lands on the kind of panel it names, since that device minted the id', () =>
    Effect.gen(function* () {
      fresh()
      const page = yield* harness
      const booted = yield* page.booted
      const mark = entries()
      globalThis.history.replaceState(null, '', '/?panel=p9&view=usage')
      const landed = yield* page.step(booted, ShellMessage.ChangedUrl({ search: '?panel=p9&view=usage' }))
      assert.strictEqual(shownPanel(landed)?.kind, 'usage')
      assert.strictEqual(shownPanel(landed)?.id, 'p5')
      assert.include(search(), 'panel=p5')
      assert.strictEqual(entries(), mark, 'a link is not a step of its own: the entry it landed on is refined')

      const elsewhere = yield* page.booted
      globalThis.history.replaceState(null, '', '/?panel=p9&view=nope')
      const unchanged = yield* page.step(elsewhere, ShellMessage.ChangedUrl({ search: '?panel=p9&view=nope' }))
      assert.strictEqual(shownPanel(unchanged)?.id, shownPanel(elsewhere)?.id)
    }).pipe(Effect.scoped),
  )
})

afterEach(() => vi.useRealTimers())

describe('the thread list: a keystroke refines the entry it types into, a sort is a place', () => {
  it.effect('typing the search adds no entry, and a sort toggle adds one', () =>
    Effect.gen(function* () {
      fresh()
      const list = (yield* Story.make(ThreadListNoDeps, {})).emitted(IslandEvents.TitleChanged({ title: '' }))
      list.resolve(LoadThreadsPage, ThreadListMessage.ReceivedPage({ threads: [], next: null, append: false, empty: [] }))
      list.resolve(ReadClock, ThreadListMessage.Ticked({ now: 0 }))
      list.resolve(ReadClock, ThreadListMessage.Ticked({ now: 0 }))
      const mark = entries()

      // A keystroke is not a place: it refines the entry the page is on, so a search does not fill the history with its
      // own letters and Back still leaves the list in one step.
      vi.useFakeTimers()
      list.send(ThreadListMessage.TypedQuery({ value: 'release notes' }))
      vi.advanceTimersByTime(400)
      list.resolve(SearchThreads, ThreadListMessage.FoundHits({ hits: [] }))
      assert.include(search(), 'p.threads.q=release+notes', 'the search is in the address bar')
      assert.strictEqual(entries(), mark, 'and typing added no entry')

      // A sort is a view of the list the person chose: `VISION.md` §10.22 promises sort and filter walk with Back and
      // Forward, and `url-restore.system.test.ts` drives that in a browser, so a sort toggle is one entry.
      list.send(ThreadListMessage.ChoseSort({ sort: 'title' }))
      assert.include(search(), 'p.threads.sort=title', 'the sort is in the address bar')
      assert.strictEqual(entries(), mark + 1, 'and the sort is one entry')
    }),
  )
})

describe('a panel kind takes the name the person gives it (owner round 28 #4)', () => {
  it.effect('a sidebar item’s Rename edits its title in place, and Enter names the kind; the plugin’s own name comes back when cleared', () =>
    Effect.gen(function* () {
      fresh()
      const page = yield* harness
      const thread = yield* page.withThreadA
      const shown = yield* page.step(thread, ShellMessage.GotPanelsMessage({ message: LayoutMessage.ActivatedTab({ panel: 'p5' }) }))
      yield* shellActions.load
      const loaded = yield* page.step(shown, ShellMessage.LoadedShellActions())
      const editing = yield* page.step(loaded, ShellMessage.PaletteCommandRan({ command: { id: 'page.tab.rename', input: { panel: 'p5' } } }))
      assert.deepStrictEqual(editing.tabTitle, { panel: 'p5', value: 'Usage' }, 'a sidebar panel’s title becomes a field holding its name')
      const typed = yield* page.step(editing, ShellMessage.TypedTabTitle({ value: 'Spend ' }))
      const named = yield* page.step(typed, ShellMessage.CommittedTabTitle())
      assert.deepStrictEqual(named.panelNames, { usage: 'Spend' })
      assert.isNull(named.tabTitle)

      const cleared = yield* page.step(named, ShellMessage.RenamedPanel({ kind: 'usage', title: '' }))
      assert.deepStrictEqual(cleared.panelNames, {}, 'an empty name gives back the plugin’s')
      const same = yield* page.step(named, ShellMessage.RenamedPanel({ kind: 'usage', title: 'Usage' }))
      assert.deepStrictEqual(same.panelNames, {}, 'the plugin’s own name stores nothing')
    }).pipe(Effect.scoped),
  )

  it.effect('a page command that opens a panel leaves the focus to the layout, not back on the message box', () =>
    Effect.gen(function* () {
      fresh()
      const page = yield* harness
      yield* shellActions.load
      const wide = yield* page.step(yield* page.withThreadA, ShellMessage.GotPanelsMessage({ message: LayoutMessage.ChangedViewport({ phone: false }) }))
      const loaded = yield* page.step(wide, ShellMessage.LoadedShellActions())
      const ran = shell.update(loaded, ShellMessage.PaletteCommandRan({ command: { id: 'page.panel.open', input: { kind: 'test.shell' } } }))
      const focusCommands = ran.commands
        .map(command => command.name)
        .filter(name => name === 'MoveFocus' || name === 'FocusSelector' || name === 'FocusOnceDrawn')
      assert.deepStrictEqual(focusCommands, ['FocusSelector'], `the opened panel keeps the focus (${ran.commands.map(command => command.name).join(', ')})`)
    }).pipe(Effect.scoped),
  )

  it.effect('a rail item’s menu Rename leaves the caret to the field: nothing hands it to the rail item after, which would close it', () =>
    Effect.gen(function* () {
      fresh()
      const page = yield* harness
      yield* shellActions.load
      const loaded = yield* page.step(yield* page.withThreadA, ShellMessage.LoadedShellActions())
      const ran = shell.update(loaded, ShellMessage.RanTabMenu({ panel: 'p5', command: { id: 'page.tab.rename', input: { panel: 'p5' } } }))
      assert.deepStrictEqual(ran.model.tabTitle, { panel: 'p5', value: 'Usage' })
      const moves = ran.commands.map(command => command.name).filter(name => name === 'MoveFocus' || name === 'FocusSelector')
      assert.deepStrictEqual(moves, [], 'the field’s own mount focuses it')
    }).pipe(Effect.scoped),
  )
})

describe("a thread tab's menu acts on its own thread", () => {
  const picks = [
    { row: 'Find in thread', command: { id: 'page.thread.find', input: {} }, asked: 'FindOpened' },
    { row: 'Jump to a turn', command: { id: 'page.thread.messages', input: { open: true } }, asked: 'messages' },
  ] as const

  for (const { row, command, asked } of picks)
    it.effect(`${row} on a tab behind another shows that tab first and opens there`, () =>
      Effect.gen(function* () {
        fresh()
        const page = yield* harness
        yield* shellActions.load
        const opened = yield* page.step(yield* page.openSecondThread(yield* page.withThreadA), ShellMessage.LoadedShellActions())
        const behind = Object.keys(opened.threads).find(key => opened.threads[key]?.threadView.threadId === 'tA') ?? ''
        assert.strictEqual(ShellRead.currentThreadId(opened), 'tB')
        const turn = { id: 'm1', seq: 1, at: 0, label: 'Hello', preview: '', state: 'answered', failed: false, question: false } as const
        const read: ShellModel = {
          ...opened,
          threads: Record.map(opened.threads, item => ({ ...item, threadView: { ...item.threadView, turns: [turn] } })),
        }

        const ran = shell.update(read, ShellMessage.RanTabMenu({ panel: behind, command }))
        assert.strictEqual(ShellRead.focusedPanel(ran.model.panels.layout)?.id, behind, 'the tab comes to the front')
        assert.strictEqual(ShellRead.currentThreadId(ran.model), 'tA')
        const other = Object.keys(ran.model.threads).find(key => key !== behind) ?? ''
        if (asked === 'messages') assert.deepStrictEqual([ran.model.threads[behind]?.messages.open, ran.model.threads[other]?.messages.open], [true, false])
        // The find bar's code loads with its first use, so the ask is a command of the thread it opens in.
        else assert.include(ran.commands.map(each => each.name).join(), 'LoadFind')
        assert.notInclude(
          ran.commands.map(each => each.name),
          'MoveFocus',
          'the field that opens takes the caret: nothing hands it back to the tab after',
        )
      }).pipe(Effect.scoped),
    )

  it.effect('any other entry leaves the tab in front where it was', () =>
    Effect.gen(function* () {
      fresh()
      const page = yield* harness
      yield* shellActions.load
      const opened = yield* page.step(yield* page.openSecondThread(yield* page.withThreadA), ShellMessage.LoadedShellActions())
      const behind = Object.keys(opened.threads).find(key => opened.threads[key]?.threadView.threadId === 'tA') ?? ''
      const ran = shell.update(opened, ShellMessage.RanTabMenu({ panel: behind, command: { id: 'page.tab.pin', input: { panel: behind, pinned: true } } }))
      assert.strictEqual(ShellRead.currentThreadId(ran.model), 'tB')
    }).pipe(Effect.scoped),
  )
})

describe('a plugin panel offered to the left rail', () => {
  const loaded = ShellMessage.LoadedPluginUi({ entries: 2, enabled: ['usage', 'tracing'] })
  const restored = (layout: ShellModel['panels']['layout']) =>
    ShellMessage.GotPanelsMessage({ message: LayoutMessage.Restored({ document: { version: 2, layout, states: {} }, notice: '' }) })

  for (const order of ['before', 'after'] as const)
    it.effect(`a reload that beat this device's record of the offer writes it, when the plugins load ${order} the saved layout`, () =>
      Effect.gen(function* () {
        fresh()
        const page = yield* harness
        const booted = yield* page.booted
        const offered = yield* page.step(booted, ShellMessage.GotPanelsMessage({ message: LayoutMessage.SaveDue({ revision: booted.panels.revision }) }))
        assert.deepStrictEqual(JSON.parse(globalThis.localStorage.getItem(railOfferedKey) ?? '[]'), ['usage', 'traces'])

        // The layout with the two tabs was saved; the page went before it wrote that it had offered them.
        globalThis.localStorage.removeItem(railOfferedKey)
        const messages = order === 'before' ? [loaded, restored(offered.panels.layout)] : [restored(offered.panels.layout), loaded]
        let again = shell.init('').model
        for (const message of messages) again = yield* page.step(again, message)
        assert.deepStrictEqual(again.panels.layout.panels, offered.panels.layout.panels, 'no second tab')
        assert.deepStrictEqual(JSON.parse(globalThis.localStorage.getItem(railOfferedKey) ?? '[]'), ['usage', 'traces'])
      }).pipe(Effect.scoped),
    )
})

describe('a reload keeps the thread you used last', () => {
  it.effect('with a non-thread tab focused, the chrome acts on the last thread tab you used, not the first', () =>
    Effect.gen(function* () {
      fresh()
      const page = yield* harness
      const opened = yield* page.openSecondThread(yield* page.withThreadA)
      assert.strictEqual(ShellRead.currentThreadId(opened), 'tB')
      const usage = yield* page.step(opened, ShellMessage.GotPanelsMessage({ message: LayoutMessage.ActivatedTab({ panel: 'p5' }) }))
      assert.strictEqual(ShellRead.currentThreadId(usage), 'tB')

      assert.strictEqual(ShellRead.threadOnScreen(usage)?.threadView.threadId, 'tB', 'the usage panel sits in the dock: the thread still shows')
      const settings = yield* page.step(usage, ShellMessage.OpenedSettingsTab())
      assert.strictEqual(ShellRead.currentThreadId(settings), 'tB', 'the panels that follow a thread still follow the last one')
      assert.isUndefined(ShellRead.threadOnScreen(settings), 'Settings covers the thread: no thread is on screen for the palette to act on')

      const reloaded = yield* page.step(
        shell.init('').model,
        ShellMessage.GotPanelsMessage({ message: LayoutMessage.Restored({ document: { version: 2, layout: usage.panels.layout, states: {} }, notice: '' }) }),
      )
      const synced = yield* page.step(reloaded, ShellMessage.SyncedThreadPanels())
      assert.strictEqual(ShellRead.focusedPanel(synced.panels.layout)?.id, 'p5', 'the usage tab is still the focused one')
      assert.strictEqual(ShellRead.currentThreadId(synced), 'tB', 'and the thread is the one used last, not the first thread tab')
    }).pipe(Effect.scoped),
  )
})

describe('a thread opened in another tab for one of its messages shows that message', () => {
  /** What `page.thread.open` answers with for a message in another tab (`shell-actions.test.ts` proves the two agree). */
  const openAt = (input: { readonly threadId: string; readonly message: string; readonly beside?: boolean }): ShellMessage =>
    ShellMessage.OpenedTabAt({
      threadId: input.threadId,
      message: input.message,
      open: LayoutMessage.OpenedPanel({
        kind: 'thread',
        params: { threadId: input.threadId },
        ...(input.beside === true ? { beside: true } : { background: true }),
      }),
    })
  const tabOf = (model: ShellModel, thread: string): string =>
    ShellRead.threadPanelsOf(model.panels.layout).find(panel => ShellLayout.threadOf(panel) === thread)?.id ?? ''

  it.effect('a background tab keeps its message until it is looked at, then shows it once', () =>
    Effect.gen(function* () {
      fresh()
      const page = yield* harness
      const opened = yield* page.step(yield* page.withThreadA, openAt({ threadId: 'tC', message: 'm7' }))
      const behind = yield* page.step(opened, ShellMessage.SyncedThreadPanels())
      const tab = tabOf(behind, 'tC')
      assert.deepStrictEqual(behind.landings, { [tab]: 'm7' })
      assert.strictEqual(ShellRead.landingDue(behind), '', 'thread A is still the one looked at')
      const shown = yield* page.step(behind, ShellMessage.GotPanelsMessage({ message: LayoutMessage.ActivatedTab({ panel: tab }) }))
      const synced = yield* page.step(shown, ShellMessage.SyncedThreadPanels())
      assert.strictEqual(ShellRead.landingDue(synced), 'm7')
      const landed = shell.update(synced, ShellMessage.LandedTab())
      assert.deepStrictEqual(landed.model.landings, {}, 'it lands once')
      assert.strictEqual(ShellRead.landingDue(landed.model), '')
      assert.strictEqual(landed.model.threads[tab]?.threadView.seek?.messageId, 'm7', 'its own tab looks for the message')
    }).pipe(Effect.scoped),
  )

  it.effect('beside, the message is due at once; a tab closed before it is looked at forgets it', () =>
    Effect.gen(function* () {
      fresh()
      const page = yield* harness
      const start = yield* page.withThreadA
      const beside = yield* page.step(yield* page.step(start, openAt({ threadId: 'tC', beside: true, message: 'm7' })), ShellMessage.SyncedThreadPanels())
      assert.strictEqual(ShellRead.landingDue(beside), 'm7')
      const behind = yield* page.step(start, openAt({ threadId: 'tD', message: 'm8' }))
      const closed = yield* page.step(behind, ShellMessage.GotPanelsMessage({ message: LayoutMessage.ClosedTab({ panel: tabOf(behind, 'tD') }) }))
      assert.deepStrictEqual((yield* page.step(closed, ShellMessage.SyncedThreadPanels())).landings, {})
    }).pipe(Effect.scoped),
  )
})

describe('a side chat is one more live thread, drawn beside the thread it belongs to', () => {
  /** The server's answer to `threads.side.open`: a side chat of the asked thread, made after its fourth message. */
  const opens =
    (threadId: string, leftOut = false) =>
    (operation: string) =>
      operation === 'threads.side.open'
        ? {
            ok: true as const,
            output: {
              sideChat: { threadId, parentThreadId: 'tA', title: 'A question', created: true, parentSeq: 4, createdAt: 1_796_490_000_000 },
              messages: [],
              leftOut,
            },
          }
        : undefined
  const ask = (more: Partial<{ side: string; fresh: boolean; draft: string; send: boolean }> = {}) =>
    ShellMessage.AskedSideChat({ main: 'tA', side: '', fresh: false, draft: '', send: false, ...more })
  const clean = () => {
    fresh()
    globalThis.localStorage.removeItem(sideChatColumnKey)
  }
  const typed = (key: string, value: string) =>
    ShellMessage.GotThreadsMessage({ key, message: ThreadPanelMessage.GotThreadViewMessage({ message: ThreadViewMessage.UpdatedDraft({ value }) }) })
  const enabled = (model: ShellModel): ShellModel => ({ ...model, enabledPlugins: [...model.enabledPlugins, 'side-chat'] })

  it.effect('opens under what it shares, takes the cursor, and leaves its thread and the address as they were', () =>
    Effect.gen(function* () {
      clean()
      const page = yield* harnessWith(opens('s1', true))
      const start = enabled(yield* page.withThreadA)
      const before = search()
      const open = yield* page.step(start, ask())
      const key = SideChatKey.of('p1')
      assert.strictEqual(open.threads[key]?.threadView.threadId, 's1')
      assert.strictEqual(open.threads[key]?.threadView.after, 4, 'it starts under the four messages it shares')
      assert.strictEqual(open.threads['p1']?.threadView.threadId, 'tA')
      assert.strictEqual(open.currentPanel, key)
      assert.strictEqual(ShellRead.sideOf(open, 'p1')?.leftOut, true)
      assert.strictEqual(ShellRead.tabThreadId(open), 'tA', 'the thread list and the views that follow the focus stay on its thread')
      assert.strictEqual(search(), before, 'a side chat is no place of its own')
      assert.strictEqual(ShellRead.threadSyncDue(open), '')
      assert.strictEqual(SideChatColumnStore.openOf(SideChatColumnStore.read(), 'tA')?.threadId, 's1', 'this device keeps it open')
    }).pipe(Effect.scoped),
  )

  it.effect('closing it gives the cursor back to its thread; with the plugin off it is not drawn, and it comes back with it', () =>
    Effect.gen(function* () {
      clean()
      const page = yield* harnessWith(opens('s1'))
      const open = yield* page.step(enabled(yield* page.withThreadA), ask())
      const off = yield* page.step({ ...open, enabledPlugins: ['usage'] }, ShellMessage.SyncedThreadPanels())
      assert.isUndefined(off.threads[SideChatKey.of('p1')])
      assert.strictEqual(off.currentPanel, 'p1')
      const on = yield* page.step(enabled(off), ShellMessage.SyncedThreadPanels())
      assert.strictEqual(on.threads[SideChatKey.of('p1')]?.threadView.threadId, 's1')

      const stale = yield* page.step(open, ShellMessage.ClosedSideChat({ main: 'tA', side: 'another' }))
      assert.isDefined(ShellRead.sideOf(stale, 'p1'), 'a late answer about another side chat closes nothing')
      const closed = yield* page.step(open, ShellMessage.ClosedSideChat({ main: 'tA', side: 's1' }))
      assert.isUndefined(closed.threads[SideChatKey.of('p1')])
      assert.strictEqual(closed.currentPanel, 'p1')
      assert.isUndefined(SideChatColumnStore.openOf(SideChatColumnStore.read(), 'tA'))
    }).pipe(Effect.scoped),
  )

  it.effect('one opened again at once reads its messages anew, not on from where its last view stopped', () =>
    Effect.gen(function* () {
      clean()
      const page = yield* harnessWith(opens('s1'))
      const key = SideChatKey.of('p1')
      const open = yield* page.step(enabled(yield* page.withThreadA), ask())
      const closed = yield* page.step(open, ShellMessage.ClosedSideChat({ main: 'tA', side: 's1' }))
      const again = yield* page.step(closed, ask())
      assert.strictEqual(again.threads[key]?.threadView.threadId, 's1')
      // `opened` names the message stream, which outlives its view by some seconds and hands the next one only what is new.
      assert.isAbove(again.threads[key]?.threadView.opened ?? 0, open.threads[key]?.threadView.opened ?? 0)
    }).pipe(Effect.scoped),
  )

  it.effect('a new one takes the draft along, out of the message box it was typed in', () =>
    Effect.gen(function* () {
      clean()
      const page = yield* harnessWith(opens('s2'))
      const key = SideChatKey.of('p1')
      const first = OpenSideChat.make({ main: 'tA', threadId: 's1', after: 2, at: 1, leftOut: false, title: 'First' })
      const open = yield* page.step(enabled(yield* page.withThreadA), ShellMessage.OpenedSideChat({ chat: first, draft: '', send: false }))
      const drafted = yield* page.step(open, typed(key, 'And why?'))
      const next = yield* page.step(drafted, ask({ fresh: true, draft: 'And why?' }))
      assert.strictEqual(next.threads[key]?.threadView.threadId, 's2')
      assert.strictEqual(next.threads[key]?.threadView.after, 4)
      assert.strictEqual(next.threads[key]?.threadView.draft, 'And why?')
      const back = yield* page.step(next, ShellMessage.OpenedSideChat({ chat: first, draft: '', send: false }))
      assert.strictEqual(back.threads[key]?.threadView.draft, '', 'the first one no longer holds it')
    }).pipe(Effect.scoped),
  )

  it.effect('two threads each keep their own side chat: a draft and the shared messages of one never touch the other', () =>
    Effect.gen(function* () {
      clean()
      const page = yield* harnessWith(opens('s1'))
      const one = yield* page.step(enabled(yield* page.withThreadA), ask())
      const second = yield* page.openSecondThread(one)
      const tabB = ShellRead.threadPanelsOf(second.panels.layout).find(panel => ShellLayout.threadOf(panel) === 'tB')?.id ?? ''
      const chatB = OpenSideChat.make({ main: 'tB', threadId: 's9', after: 7, at: 2, leftOut: false, title: 'Other' })
      const both = yield* page.step(second, ShellMessage.OpenedSideChat({ chat: chatB, draft: '', send: false }))
      const keyA = SideChatKey.of('p1')
      const keyB = SideChatKey.of(tabB)
      assert.strictEqual(both.currentPanel, keyB)
      const drafted = yield* page.step(both, typed(keyB, 'Only here'))
      const shared = yield* page.step(
        drafted,
        ShellMessage.GotThreadsMessage({
          key: keyB,
          message: ThreadPanelMessage.GotThreadViewMessage({ message: ThreadViewMessage.SharedHistory({ after: 0 }) }),
        }),
      )
      assert.deepInclude(shared.threads[keyB]?.threadView, { threadId: 's9', draft: 'Only here', after: 0 })
      assert.deepInclude(shared.threads[keyA]?.threadView, { threadId: 's1', draft: '', after: 4 })
    }).pipe(Effect.scoped),
  )

  it.effect('the key between them moves the cursor there and back, and closing its tab ends its live view', () =>
    Effect.gen(function* () {
      clean()
      const page = yield* harnessWith(opens('s1'))
      const open = yield* page.step(enabled(yield* page.withThreadA), ask())
      const key = SideChatKey.of('p1')
      const main = yield* page.step(open, ShellMessage.MovedToThreadView({ key: 'p1' }))
      assert.strictEqual(main.currentPanel, 'p1')
      assert.strictEqual((yield* page.step(main, ShellMessage.MovedToThreadView({ key }))).currentPanel, key)
      assert.strictEqual((yield* page.step(main, ShellMessage.FocusedThreadView({ key }))).currentPanel, key, 'a click into it does the same')
      const second = yield* page.openSecondThread(open)
      const gone = yield* page.step(second, ShellMessage.GotPanelsMessage({ message: LayoutMessage.ClosedTab({ panel: 'p1' }) }))
      assert.isUndefined((yield* page.step(gone, ShellMessage.SyncedThreadPanels())).threads[key])
    }).pipe(Effect.scoped),
  )
})

describe('the model seat keeps its pick in the page, never through a page command named after it', () => {
  /** A pick the composer's model seat kept, as the panel's own item event hands it over (`picker.applied`). */
  const pickOpus = (key: string) =>
    ShellMessage.GotThreadsMessage({
      key,
      message: {
        _tag: 'GotThreadViewMessage',
        message: ThreadViewMessage.RoutePicked({
          agent: 'claude-code',
          model: 'claude-code/opus',
          account: 'claude-work',
          accountName: 'Claude Work',
          effort: 'high',
        }),
      },
    })
  const newThreadView = (model: ShellModel) => {
    const panel = shownPanel(model)
    assert.strictEqual(panel === undefined ? undefined : ShellLayout.threadOf(panel), '', 'the shown tab is the new-thread page')
    const view = panel === undefined ? undefined : model.threads[panel.id]?.threadView
    if (view === undefined) throw new Error('the new-thread page has no panel')
    return view
  }

  it('names the picker in no page command: the shell learns nothing from it by name', () => {
    const names = pageActions().map(action => action.name)
    assert.notInclude(names, 'picker.applied', 'no command carries the model pick to the shell')
    assert.notInclude(names, 'picker.newthreads', 'the route setting tells the page what new threads start on')
    assert.include(names, 'picker.agent', "the agent select's command keeps its public id")
  })

  it.effect('a pick shows on the thread it was kept for, and leaves an open composer popover open', () =>
    Effect.gen(function* () {
      fresh()
      const page = yield* harness
      const open = yield* page.step(yield* page.withThreadA, ShellMessage.OpenedComposerPopover({ item: 'mcp.servers' }))
      const panel = shownPanel(open)
      if (panel === undefined) throw new Error('no thread tab')
      const picked = yield* page.step(open, pickOpus(panel.id))
      const view = picked.threads[panel.id]?.threadView
      assert.strictEqual(view?.route?.model, 'claude-code/opus', 'the thread runs the pick')
      assert.strictEqual(view?.route?.account, 'claude-work')
      assert.strictEqual(view?.route?.effort, 'high')
      assert.strictEqual(view?.agent.id, 'claude-code', 'the runtime that answers is the one the pick named')
      assert.strictEqual(view?.accountName, 'Claude Work')
      assert.isTrue(view?.agentPicked)
      assert.strictEqual(picked.composerPopover, 'mcp.servers', 'a pick changes no popover of the card it was made on')
    }).pipe(Effect.scoped),
  )

  it.effect('a pick in a new thread starts the next New thread page on it, also after a reload (owner, 2026-12-13)', () =>
    Effect.gen(function* () {
      fresh()
      const page = yield* harness
      const fresh0 = yield* page.step(
        yield* page.withThreadA,
        ShellMessage.RequestedThreadPanel({ request: { threadId: '', title: '', newTab: true, panel: '' } }),
      )
      const empty = yield* page.step(fresh0, ShellMessage.SyncedThreadPanels())
      const draft = shownPanel(empty)
      if (draft === undefined) throw new Error('no new-thread tab')
      const picked = yield* page.step(empty, pickOpus(draft.id))
      const view = picked.threads[draft.id]?.threadView
      assert.strictEqual(view?.route?.model, 'claude-code/opus', 'the draft thread starts on the pick')
      assert.isTrue(view?.agentPicked, 'and not on the installation route')
      assert.strictEqual(readNewThreadRoute()?.model, 'claude-code/opus', 'this browser keeps the pick for its next new thread')

      const again = yield* page.step(picked, ShellMessage.RequestedThreadPanel({ request: { threadId: '', title: '', newTab: true, panel: '' } }))
      const started = newThreadView(yield* page.step(again, ShellMessage.SyncedThreadPanels()))
      assert.strictEqual(started.route?.model, 'claude-code/opus', 'a new New thread page starts on the pick, with no command telling it')
      assert.strictEqual(started.agent.id, 'claude-code')
    }).pipe(Effect.scoped),
  )

  it.effect('a pick is what the next New thread page starts on, also after a reload, until Use for new threads', () =>
    Effect.gen(function* () {
      fresh()
      const page = yield* harness
      const first = yield* page.step(yield* page.withThreadA, pickOpus((shownPanel(yield* page.withThreadA) ?? { id: '' }).id))
      assert.strictEqual(readNewThreadRoute()?.model, 'claude-code/opus', 'the pick is what this browser keeps')
      const picked = shownPanel(first)
      if (picked === undefined) throw new Error('no thread tab')
      // Use for new threads saved: the seat says so, the panel keeps it (`ForgotNewThreadRoute`), the shell is not told.
      const forgotten = yield* page.step(
        first,
        ShellMessage.GotThreadsMessage({ key: picked.id, message: { _tag: 'GotThreadViewMessage', message: ThreadViewMessage.ForgotNewThreadRoute() } }),
      )
      assert.isNull(readNewThreadRoute(), 'Use for new threads names what new threads start on')
      const next = yield* page.step(forgotten, ShellMessage.RequestedThreadPanel({ request: { threadId: '', title: '', newTab: true, panel: '' } }))
      const started = newThreadView(yield* page.step(next, ShellMessage.SyncedThreadPanels()))
      assert.isFalse(started.agentPicked, 'the new page starts on the installation route again, not on the pick')
      assert.isNull(started.route)
    }).pipe(Effect.scoped),
  )

  it.effect('Use for new threads reaches the page through the setting change, not a picker command', () =>
    Effect.gen(function* () {
      fresh()
      const page = yield* harness
      const command = shell.update(yield* page.withThreadA, ShellMessage.InstallationRouteChanged())
      assert.deepStrictEqual(
        command.commands.map(each => each.name),
        ['ReadInstallationRoute'],
        'what new threads start on is read again when the route setting changes',
      )
      const read = yield* page.step(yield* page.withThreadA, ShellMessage.InstallationRouteChanged())
      assert.isNull(read.installationRoute, 'the read decides: no route is set in this scene')
      // Every thread's own pick writes the same setting: a change to it must not take the kept pick back, only the button does.
      globalThis.localStorage.setItem(
        'notrecode.newThread.model',
        JSON.stringify({ agent: 'codex', model: 'codex/gpt-6-sol', effort: '', account: '', accountName: '' }),
      )
      yield* page.step(yield* page.withThreadA, ShellMessage.InstallationRouteChanged())
      assert.strictEqual(readNewThreadRoute()?.model, 'codex/gpt-6-sol', 'a change of the route setting leaves the kept pick alone')
      globalThis.localStorage.removeItem('notrecode.newThread.model')
    }).pipe(Effect.scoped),
  )
})

describe('a view shown again reads what the address bar gets back', () => {
  it.effect('the stash putting Discover’s filters back is a URL change its view hears, as it hears Back (owner round 34 item 6)', () =>
    Effect.gen(function* () {
      fresh()
      globalThis.history.replaceState(null, '', '/?panel=p1&view=discover&p.discover.q=collaboration&p.discover.layout=list')
      const write = makePlaceWriter()
      const owners = ['discover', 'settings']
      const discover = { thread: '', panel: 'p1', view: 'discover', settings: '' }
      const followed = { search: '', step: 0 }
      write(discover, followed, { owners, showing: ['discover'] })
      write({ thread: 'tA', panel: 'p2', view: 'thread', settings: '' }, followed, { owners, showing: [] })
      assert.notInclude(search(), 'p.discover.q=collaboration', 'a hidden view’s needle leaves the address bar')
      let heard = 0
      yield* Effect.forkScoped(Stream.runForEach(PageUrl.changes, () => Effect.sync(() => heard++)))
      yield* Effect.yieldNow
      write(discover, followed, { owners, showing: ['discover'] })
      yield* Effect.yieldNow
      assert.include(search(), 'p.discover.q=collaboration&p.discover.layout=list')
      assert.strictEqual(heard, 1, 'the view that was drawn before the filters came back reads them now')
      write(discover, followed, { owners, showing: ['discover'] })
      yield* Effect.yieldNow
      assert.strictEqual(heard, 1, 'a write that puts nothing back says nothing')
    }).pipe(Effect.scoped),
  )
})

describe('the model seat’s picker is the seat’s own', () => {
  it.effect('the page reports it open, and dismissing the overlays asks the seat to close it', () =>
    Effect.gen(function* () {
      fresh()
      const page = yield* harness
      const thread = yield* page.withThreadA
      const opened = shell.update(thread, ShellMessage.ChangedSeatPopover({ anchor: 'composer-card' }))
      assert.strictEqual(opened.model.seatPopover, 'composer-card')
      assert.deepStrictEqual(
        shell.update(opened.model, ShellMessage.DismissedOverlays()).commands.map(command => command.name),
        ['AskSeat'],
      )
      const closed = shell.update(opened.model, ShellMessage.ChangedSeatPopover({ anchor: '' }))
      assert.deepStrictEqual(shell.update(closed.model, ShellMessage.DismissedOverlays()).commands, [])
    }).pipe(Effect.scoped),
  )
})

describe('a composer popover hands the caret back once', () => {
  it.effect('one Escape closes it twice (the popover’s close command, then the shell’s DismissedOverlays) and moves the focus once', () =>
    Effect.gen(function* () {
      fresh()
      const page = yield* harness
      const opened = yield* page.step(yield* page.withThreadA, ShellMessage.OpenedComposerPopover({ item: 'mcp.servers' }))
      assert.strictEqual(opened.composerPopover, 'mcp.servers')

      // The caret goes back to the draft on a wide page. The page boots phone-sized, where closing moves nothing on
      // purpose: a phone's keyboard would rise unasked over the thread (dogfood 2026-12-05 d-phone #5).
      const close = ShellMessage.OpenedComposerPopover({ item: '' })
      assert.deepStrictEqual(shell.update(opened, close).commands, [], 'a phone keeps its keyboard down')
      const wide = yield* page.step(opened, ShellMessage.GotPanelsMessage({ message: LayoutMessage.ChangedViewport({ phone: false }) }))
      const closed = shell.update(wide, close)
      assert.strictEqual(closed.model.composerPopover, '')
      assert.deepStrictEqual(
        closed.commands.map(command => command.name),
        ['MoveFocus'],
        'the close that found it open gives the focus back to the draft',
      )

      // The second close finds nothing to close, so it moves nothing: its command lands a task later, after the person
      // has typed in the composer, and pulls the caret back (the redesign walk lost its second message so).
      assert.deepStrictEqual(shell.update(closed.model, close).commands, [])
      assert.deepStrictEqual(shell.update(closed.model, ShellMessage.DismissedOverlays()).commands, [])
    }).pipe(Effect.scoped),
  )
})

describe('a tab whose thread is older than the newest page of titles', () => {
  // Owner 2026-12-19: the shell's title feed holds only the newest threads, so an old tab's thread may not be in it.
  it.effect('keeps the title its thread was opened with, and the phone landing still has threads to draw', () =>
    Effect.gen(function* () {
      fresh()
      const page = yield* harness
      const opened = yield* page.withThreadA
      const newest = Array.from({ length: 25 }, (_, index) => ({ threadId: `t${index}`, title: `Newer ${index}` }))
      const listed = yield* page.step(opened, ShellMessage.ReceivedThreadTitles({ threads: newest }))
      const panel = shownPanel(listed)
      assert.isDefined(panel)
      if (panel === undefined) return
      assert.strictEqual(ShellRead.panelTitle(listed, panel), 'A')
      assert.isTrue(listed.threadTitles.length > 0, 'the phone landing draws from the newest titles')
    }).pipe(Effect.scoped),
  )
})

// Run in terminal: the operation answers which terminal took the code, and the page shows that one.
describe('a command that opens the panel an operation names', () => {
  const pressOf = (text: string) => JSON.stringify(['test.shell.run', { text }])
  const ran = (text: string, extra: { readonly fresh?: Readonly<Record<string, string>>; readonly open?: string; readonly press?: string } = {}) =>
    ShellMessage.PaletteRan({
      action: {
        _tag: 'OpenAnswered',
        operation: 'test.shell.run',
        input: { text },
        kind: 'test.shell',
        params: { thread: 't1' },
        answered: { key: 'key' },
        press: extra.press ?? pressOf(text),
        fresh: extra.fresh ?? {},
        ...(extra.open === undefined ? {} : { open: extra.open }),
      },
    })
  const shells = (model: ShellModel) => Object.values(model.panels.layout.panels).filter(panel => panel.kind === 'test.shell')
  const answeredCommands = (commands: ReadonlyArray<{ readonly name: string }>) => commands.filter(command => command.name === 'OpenAnswered')

  it.effect('the panel is on screen before the operation answers', () =>
    Effect.gen(function* () {
      fresh()
      yield* shellActions.load
      const page = yield* harnessWith(operation => (operation === 'test.shell.run' ? { ok: true, output: { key: 'run-id' } } : undefined))
      const ready = yield* page.withThreadA
      const pressed = shell.update(ready, ran('ls', { fresh: { key: 'run-id' } }))
      assert.deepStrictEqual(
        shells(pressed.model).map(panel => panel.params),
        [{ thread: 't1', key: 'run-id' }],
      )
      assert.strictEqual(shownPanel(pressed.model)?.kind, 'test.shell')
      assert.strictEqual(shownPanel(pressed.model)?.params['key'], 'run-id')
      assert.lengthOf(answeredCommands(pressed.commands), 1)
      assert.deepStrictEqual(
        pressed.model.opening.map(entry => ({ press: entry.press, params: entry.params })),
        [{ press: pressOf('ls'), params: { thread: 't1', key: 'run-id' } }],
      )
    }),
  )

  it.effect('the same press again while the first is unanswered only shows its panel', () =>
    Effect.gen(function* () {
      fresh()
      yield* shellActions.load
      const page = yield* harnessWith(operation => (operation === 'test.shell.run' ? { ok: true, output: { key: 'run-id' } } : undefined))
      const ready = yield* page.withThreadA
      const first = shell.update(ready, ran('ls', { fresh: { key: 'run-id' } }))
      const elsewhere = shell.update(first.model, ShellMessage.GotPanelsMessage({ message: LayoutMessage.OpenedPanel({ kind: 'usage', params: {} }) })).model
      assert.strictEqual(shownPanel(elsewhere)?.kind, 'usage')
      const again = shell.update(elsewhere, ran('ls', { fresh: { key: 'run-other' } }))
      assert.lengthOf(answeredCommands(again.commands), 0)
      assert.lengthOf(shells(again.model), 1)
      assert.strictEqual(shownPanel(again.model)?.params['key'], 'run-id')
      assert.lengthOf(again.model.opening, 1)
    }),
  )

  it.effect('an open panel is shown at once, and the answer may name another', () =>
    Effect.gen(function* () {
      fresh()
      yield* shellActions.load
      const page = yield* harnessWith(operation => (operation === 'test.shell.run' ? { ok: true, output: { key: 'b' } } : undefined))
      const ready = yield* page.withThreadA
      const opened = shell.update(
        ready,
        ShellMessage.GotPanelsMessage({ message: LayoutMessage.OpenedPanel({ kind: 'test.shell', params: { thread: 't1', key: 'a' } }) }),
      )
      const existing = shells(opened.model)[0]
      assert.isDefined(existing)
      if (existing === undefined) return
      const used = shell.update(opened.model, ShellMessage.GotPanelsMessage({ message: LayoutMessage.OpenedPanel({ kind: 'usage', params: {} }) })).model
      assert.strictEqual(shownPanel(used)?.kind, 'usage')
      const pressed = shell.update(used, ran('ls', { fresh: { key: 'run-new' }, open: existing.id }))
      assert.lengthOf(shells(pressed.model), 1)
      assert.strictEqual(shownPanel(pressed.model)?.id, existing.id)
      assert.lengthOf(answeredCommands(pressed.commands), 1)
      const answered = shell.update(pressed.model, ShellMessage.AnsweredPanel({ press: pressOf('ls'), kind: 'test.shell', params: { thread: 't1', key: 'b' } }))
      assert.deepStrictEqual(
        shells(answered.model)
          .map(panel => panel.params['key'])
          .sort(),
        ['a', 'b'],
      )
      assert.strictEqual(shownPanel(answered.model)?.params['key'], 'b')
    }),
  )

  it.effect('a command that asks for a new panel opens one beside the open one at once', () =>
    Effect.gen(function* () {
      fresh()
      yield* shellActions.load
      const page = yield* harnessWith(operation => (operation === 'test.shell.run' ? { ok: true, output: { key: 'run-new' } } : undefined))
      const ready = yield* page.withThreadA
      const opened = shell.update(
        ready,
        ShellMessage.GotPanelsMessage({ message: LayoutMessage.OpenedPanel({ kind: 'test.shell', params: { thread: 't1', key: 'a' } }) }),
      )
      const pressed = shell.update(opened.model, ran('ls', { fresh: { key: 'run-new' } }))
      assert.deepStrictEqual(
        shells(pressed.model)
          .map(panel => panel.params['key'])
          .sort(),
        ['a', 'run-new'],
      )
      assert.strictEqual(shownPanel(pressed.model)?.params['key'], 'run-new')
      assert.lengthOf(answeredCommands(pressed.commands), 1)
    }),
  )

  it.effect('a refusal ends the press, keeps the panel and says why', () =>
    Effect.gen(function* () {
      fresh()
      yield* shellActions.load
      const page = yield* harnessWith(operation => (operation === 'test.shell.run' ? { ok: false, error: 'no terminal here' } : undefined))
      const ready = yield* page.withThreadA
      const refused = yield* page.step(ready, ran('ls', { fresh: { key: 'run-id' } }))
      assert.deepStrictEqual(
        shells(refused).map(panel => panel.params),
        [{ thread: 't1', key: 'run-id' }],
      )
      assert.lengthOf(refused.opening, 0)
      assert.include(JSON.stringify(refused.palette), 'no terminal here')
      const again = shell.update(refused, ran('ls', { fresh: { key: 'run-id-2' } }))
      assert.lengthOf(answeredCommands(again.commands), 1)
      assert.lengthOf(again.model.opening, 1)
    }),
  )

  it.effect('a press for a new panel opens it where the person last put the kind', () =>
    Effect.gen(function* () {
      fresh()
      yield* shellActions.load
      PanelPlacesStore.remember({ kind: 'test.shell', place: 'right' })
      const page = yield* harnessWith(operation => (operation === 'test.shell.run' ? { ok: true, output: { key: 'run-id' } } : undefined))
      const ready = yield* page.withThreadA
      const pressed = shell.update(ready, ran('ls', { fresh: { key: 'run-id' } }))
      const placed = shells(pressed.model)[0]
      assert.isDefined(placed)
      if (placed === undefined) return
      const group = Layouts.groupOf(pressed.model.panels.layout, placed.id)
      assert.strictEqual(group === undefined ? undefined : Layouts.dockOf(pressed.model.panels.layout, group.id), 'right')
      assert.strictEqual(shownPanel(pressed.model)?.id, placed.id)
    }).pipe(Effect.ensuring(Effect.sync(() => PanelPlacesStore.forget('test.shell')))),
  )

  it.effect('opens it once, then shows that panel as it is, and opens another when the answer names another', () =>
    Effect.gen(function* () {
      fresh()
      const answer = { key: 'a' }
      const page = yield* harnessWith(operation => (operation === 'test.shell.run' ? { ok: true, output: { key: answer.key } } : undefined))
      const first = yield* page.step(yield* page.withThreadA, ran('ls'))
      assert.deepStrictEqual(
        shells(first).map(panel => panel.params),
        [{ thread: 't1', key: 'a' }],
      )

      // Another tab of its group covers it: the answer shows it again.
      const elsewhere = yield* page.step(first, ShellMessage.GotPanelsMessage({ message: LayoutMessage.ActivatedTab({ panel: 'p1' }) }))
      assert.strictEqual(shownPanel(elsewhere)?.id, 'p1')
      const again = yield* page.step(elsewhere, ran('ls'))
      assert.strictEqual(shownPanel(again)?.id, shells(first)[0]?.id, 'the open one is shown')
      assert.deepStrictEqual(shells(again), shells(first), 'its params are untouched, so its body is not mounted again')

      answer.key = 'b'
      const other = yield* page.step(again, ran('ls'))
      assert.deepStrictEqual(
        shells(other).map(panel => panel.params['key']),
        ['a', 'b'],
      )
    }),
  )

  it.effect('opens nothing when the operation refuses, and says why', () =>
    Effect.gen(function* () {
      fresh()
      const page = yield* harnessWith(operation => (operation === 'test.shell.run' ? { ok: false, error: 'no terminal here' } : undefined))
      const refused = yield* page.step(yield* page.withThreadA, ran('ls'))
      assert.deepStrictEqual(shells(refused), [])
      assert.include(JSON.stringify(refused.palette), 'no terminal here')
    }),
  )

  const focusArgs = (commands: ReadonlyArray<{ readonly name: string }>) =>
    commands.flatMap(command => (command.name === 'FocusSelector' && 'args' in command ? [JSON.stringify(command.args)] : []))

  it.effect('a press naming a panel already shown still focuses its tab and field once', () =>
    Effect.gen(function* () {
      fresh()
      const page = yield* harnessWith(operation => (operation === 'test.shell.run' ? { ok: true, output: { key: 'a' } } : undefined))
      const ready = yield* page.withThreadA
      const opened = shell.update(
        ready,
        ShellMessage.GotPanelsMessage({ message: LayoutMessage.OpenedPanel({ kind: 'test.shell', params: { thread: 't1', key: 'a' } }) }),
      )
      const existing = shells(opened.model)[0]
      assert.isDefined(existing)
      if (existing === undefined) return
      assert.strictEqual(shownPanel(opened.model)?.id, existing.id)
      const pressed = shell.update(opened.model, ran('ls', { fresh: { key: 'run-other' }, open: existing.id }))
      assert.lengthOf(focusArgs(pressed.commands), 1)
    }).pipe(Effect.scoped),
  )

  it.effect('an answer never pulls focus from another field while its panel is on screen', () =>
    Effect.gen(function* () {
      fresh()
      yield* shellActions.load
      PanelPlacesStore.remember({ kind: 'test.shell', place: 'bottom' })
      const page = yield* harnessWith(operation => (operation === 'test.shell.run' ? { ok: true, output: { key: 'run-id' } } : undefined))
      const wide = shell.update(yield* page.withThreadA, ShellMessage.GotPanelsMessage({ message: LayoutMessage.ChangedViewport({ phone: false }) })).model
      const pressed = shell.update(wide, ran('ls', { fresh: { key: 'run-id' } }))
      const placed = shells(pressed.model)[0]
      assert.isDefined(placed)
      if (placed === undefined) return
      const threadPanel = Object.values(pressed.model.panels.layout.panels).find(panel => panel.kind === 'thread')
      assert.isDefined(threadPanel)
      if (threadPanel === undefined) return
      const focused = shell.update(pressed.model, ShellMessage.GotPanelsMessage({ message: LayoutMessage.ActivatedTab({ panel: threadPanel.id }) }))
      assert.isFalse(ShellRead.panelCovered(focused.model.panels.layout, placed.id), 'the panel stays on screen in the bottom area')
      assert.isUndefined(Layouts.dockOf(focused.model.panels.layout, focused.model.panels.layout.active ?? ''), 'the main area has the focus')
      const active = focused.model.panels.layout.active
      const answered = shell.update(
        focused.model,
        ShellMessage.AnsweredPanel({ press: pressOf('ls'), kind: 'test.shell', params: { thread: 't1', key: 'run-id' } }),
      )
      assert.deepStrictEqual(focusArgs(answered.commands), [])
      assert.strictEqual(answered.model.panels.layout.active, active)
      assert.lengthOf(answered.model.opening, 0)
    }).pipe(Effect.ensuring(Effect.sync(() => PanelPlacesStore.forget('test.shell')))),
  )

  it.effect('an answer for an open desktop panel focuses its tab and the view’s field', () =>
    Effect.gen(function* () {
      fresh()
      const page = yield* harnessWith(operation => (operation === 'test.shell.run' ? { ok: true, output: { key: 'a' } } : undefined))
      const wide = yield* page.step(yield* page.withThreadA, ShellMessage.GotPanelsMessage({ message: LayoutMessage.ChangedViewport({ phone: false }) }))
      const opened = yield* page.step(wide, ran('ls'))
      const elsewhere = yield* page.step(opened, ShellMessage.GotPanelsMessage({ message: LayoutMessage.ActivatedTab({ panel: 'p1' }) }))
      const shown = shell.update(elsewhere, ShellMessage.AnsweredPanel({ press: pressOf('ls'), kind: 'test.shell', params: { thread: 't1', key: 'a' } }))
      const id = shells(shown.model)[0]?.id ?? ''
      assert.strictEqual(shownPanel(shown.model)?.id, id, 'the open shell is shown')
      assert.deepStrictEqual(
        focusArgs(shown.commands).filter(args => args.includes('"opened"')),
        [JSON.stringify({ selector: `[data-wb-tab="${id}"]`, opened: id })],
      )
    }).pipe(Effect.scoped),
  )

  it.effect('on a phone a reused panel focuses its body, never its field', () =>
    Effect.gen(function* () {
      fresh()
      const page = yield* harnessWith(operation => (operation === 'test.shell.run' ? { ok: true, output: { key: 'a' } } : undefined))
      const opened = yield* page.step(yield* page.withThreadA, ran('ls'))
      const elsewhere = yield* page.step(opened, ShellMessage.GotPanelsMessage({ message: LayoutMessage.ActivatedTab({ panel: 'p1' }) }))
      const id = shells(elsewhere)[0]?.id ?? ''
      const shown = shell.update(elsewhere, ShellMessage.AnsweredPanel({ press: pressOf('ls'), kind: 'test.shell', params: { thread: 't1', key: 'a' } }))
      assert.deepStrictEqual(focusArgs(shown.commands), [JSON.stringify({ selector: `[data-wb-body="${id}"]` })], 'the body shows, never its field')
    }).pipe(Effect.scoped),
  )
})

it.effect('warns when a closed New thread draft exceeds two MiB and still reopens it in this window', () =>
  Effect.gen(function* () {
    fresh()
    const page = yield* harness
    const opened = yield* page.step(
      yield* page.withThreadA,
      ShellMessage.RequestedThreadPanel({ request: { threadId: '', title: '', newTab: true, panel: '' } }),
    )
    const synced = yield* page.step(opened, ShellMessage.SyncedThreadPanels())
    const draft = 'x'.repeat(2 * 1024 * 1024)
    const drafted = shell.update(synced, ShellMessage.WroteDraft({ text: draft })).model
    const closed = shell.update(drafted, ShellMessage.GotPanelsMessage({ message: LayoutMessage.Pressed({ command: 'closeTab' }) })).model
    assert.include(closed.panels.notice, 'Reopen unsent drafts')
    const reopened = shell.update(closed, ShellMessage.GotPanelsMessage({ message: LayoutMessage.Pressed({ command: 'reopenTab' }) })).model
    const back = shell.update(reopened, ShellMessage.SyncedThreadPanels()).model
    assert.strictEqual(back.threads[back.currentPanel]?.threadView.draft.length, draft.length)
    shell.update(back, ShellMessage.WroteDraft({ text: '' }))
  }).pipe(Effect.scoped),
)

it.effect('a draft written into a box that holds unsent text follows that text, and sends nothing', () =>
  Effect.gen(function* () {
    fresh()
    const page = yield* harness
    const opened = yield* page.step(
      yield* page.withThreadA,
      ShellMessage.RequestedThreadPanel({ request: { threadId: '', title: '', newTab: true, panel: '' } }),
    )
    const synced = yield* page.step(opened, ShellMessage.SyncedThreadPanels())
    const draftOf = (model: ShellModel) => model.threads[model.currentPanel]?.threadView.draft
    const first = shell.update(synced, ShellMessage.WroteDraft({ text: 'My own words' })).model
    const second = shell.update(first, ShellMessage.WroteDraft({ text: 'Review pull request #12' })).model
    assert.strictEqual(draftOf(second), 'My own words\n\nReview pull request #12')
    assert.isNull(second.threads[second.currentPanel]?.threadView.sending, 'nothing was sent')
    const cleared = shell.update(second, ShellMessage.WroteDraft({ text: '' })).model
    assert.strictEqual(draftOf(cleared), '')
  }).pipe(Effect.scoped),
)

it.effect('recovers a closed New thread draft when this window reloads', () =>
  Effect.gen(function* () {
    fresh()
    const page = yield* harness
    const opened = yield* page.step(
      yield* page.withThreadA,
      ShellMessage.RequestedThreadPanel({ request: { threadId: '', title: '', newTab: true, panel: '' } }),
    )
    const synced = yield* page.step(opened, ShellMessage.SyncedThreadPanels())
    const drafted = shell.update(synced, ShellMessage.WroteDraft({ text: 'Keep after reload' })).model
    const press = (model: ShellModel, command: 'closeTab' | 'reopenTab') =>
      shell.update(model, ShellMessage.GotPanelsMessage({ message: LayoutMessage.Pressed({ command }) })).model
    const closed = press(drafted, 'closeTab')
    assert.isUndefined(closed.panels.layout.panels[drafted.currentPanel])
    const loaded = shell.init('').model
    assert.strictEqual(loaded.panels.closed.at(-1)?.panel.id, drafted.currentPanel)
    const reopened = press({ ...loaded, panels: { ...loaded.panels, layout: closed.panels.layout, restored: true } }, 'reopenTab')
    const back = shell.update(reopened, ShellMessage.SyncedThreadPanels()).model
    assert.strictEqual(back.threads[drafted.currentPanel]?.threadView.draft, 'Keep after reload')
    shell.update(back, ShellMessage.WroteDraft({ text: '' }))
  }).pipe(Effect.scoped),
)

/**
 * A stored layout holds thread A on its panel; the address the browser lands on names thread B on that same panel (a
 * reload on a link, Back to another thread). The layout takes B in one update, so the panel's own model must follow in
 * that same update: a draw in between is the empty `aria-busy` box `panelView` paints, which unmounts the panel and
 * starts every island inside it over — a composer's `⋯` menu shuts itself and the keyboard's focus goes to the body
 * (`plans/work/web-load-and-fetch.md`, finding 14). The row that menus offer must act on B, so the panel's own thread is
 * B before any draw; and nothing of A — its draft — may show under the new address.
 */
describe('a thread panel retargeted by the address follows it in one update', () => {
  it.effect('takes the address’s thread in the update that moves the layout, so no draw sees the two disagree', () =>
    Effect.gen(function* () {
      fresh()
      const page = yield* harness
      const stored = yield* page.withThreadA
      assert.strictEqual(shownThread(stored), 'tA', 'the stored layout shows thread A')
      const typed = yield* page.step(stored, ShellMessage.WroteDraft({ text: 'still about A' }))
      assert.strictEqual(typed.threads['p1']?.threadView.draft, 'still about A', 'A holds a draft')

      const landed = yield* page.step(typed, ShellMessage.ChangedUrl({ search: '?panel=p1&view=thread&thread=tB' }))
      assert.strictEqual(shownThread(landed), 'tB', 'the panel has taken the address’s thread')
      assert.strictEqual(landed.threads['p1']?.threadView.threadId, 'tB', 'and the panel shows it in the same update: its rows act on B')
      assert.strictEqual(ShellRead.threadSyncDue(landed), '', 'so no draw paints the empty busy panel in between')
      assert.notStrictEqual(landed.threads['p1']?.threadView.draft, 'still about A', 'and the new address shows its own draft, never A’s')
      shell.update(landed, ShellMessage.WroteDraft({ text: '' }))
    }).pipe(Effect.scoped),
  )
})

describe('web.floatingPhoneLook in the shell model', () => {
  it('starts off, and ReceivedPhoneLook turns the dock on and off again', () => {
    const initial = shell.init('').model
    assert.isFalse(initial.phoneLook)
    const on = shell.update(initial, ShellMessage.ReceivedPhoneLook({ on: true })).model
    assert.isTrue(on.phoneLook)
    assert.isFalse(shell.update(on, ShellMessage.ReceivedPhoneLook({ on: false })).model.phoneLook)
  })
})

describe('web.phoneBar and web.search in the shell model', () => {
  it('start unset (today’s bar, the search screen) and ReceivedPhoneBar stores both values', () => {
    const initial = shell.init('').model
    assert.isTrue(Option.isNone(initial.phoneBar))
    assert.strictEqual(initial.search, 'screen')
    const phoneBar = {
      places: ['threads', 'new', 'projects', 'search'],
      badges: { threads: { operation: 'threads.counts', field: 'needsYou', watch: 'threads.countsWatch' } },
      current: { threads: ['thread'] },
      hides: 'scroll',
    } as const
    const updated = shell.update(initial, ShellMessage.ReceivedPhoneBar({ phoneBar: Option.some(phoneBar), search: 'screen' })).model
    assert.deepStrictEqual(updated.phoneBar, Option.some(phoneBar))
    assert.strictEqual(updated.search, 'screen')
    const reset = shell.update(updated, ShellMessage.ReceivedPhoneBar({ phoneBar: Option.none(), search: 'palette' })).model
    assert.isTrue(Option.isNone(reset.phoneBar))
    assert.strictEqual(reset.search, 'palette')
  })
})
