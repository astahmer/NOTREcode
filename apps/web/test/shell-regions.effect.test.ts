// @vitest-environment happy-dom
import { UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { assert, describe, it } from '@effect/vitest'
import { boardLauncher, boardPanel } from '@notrecode/backlog/ui-metadata'
import { LayoutMessage } from '@notrecode/docklayout'
import { PluginUi } from '@notrecode/docklayout/sources'
import { pairLauncher } from '@notrecode/webmcp/ui-metadata'
import { folderGit } from '@notrecode/workspace/ui-metadata'
import { projectApps, projectBubbles, projectChip } from '@notrecode/bubblify/ui-metadata'
import type { Body } from '@notrecode/docklayout/ui/body'
import { IslandEvents } from '@notrecode/web-plugin'
import { FocusedThread } from '@notrecode/web-plugin/focused-thread'
import { layoutProjectsAttribute, layoutProjectScopeAttribute, phoneNavAttribute } from '@notrecode/web-plugin/page-focus'
import { pageSettings } from '@notrecode/web-plugin/page-settings'
import { Deferred, Effect, Schema } from 'effect'
import { SceneKernel } from '@notrecode/web-testing/scenes/kernel'
import { iconMasks, isMask } from '@notrecode/web-plugin/icons'
import { coreRegionItems, ShellRegions, Regions } from '../src/web/shell/regions.ts'
import { StatusItems } from '../src/web/shell/status-items.ts'
import { ThreadRegions } from '@notrecode/threads/web/thread-regions'
import { threadListPanel } from '@notrecode/threads/ui-metadata'
import type { ShellBodyRequirements } from '../src/web/shell/shell-layout.ts'
import { ShellMessage } from '../src/web/shell/shell-model.ts'
import { appeared } from '@notrecode/web-testing/appeared'
import { pageRegistry } from '../src/web/shell/page-registry.ts'
import { bootShell, commandMessages, shellRegistry, until } from './fixtures/shell-root.ts'

/**
 * Every region of the shell is a named slot whose built-in content is a core item (golden rule 1, VISION 1.30 and
 * 10.56): the drawer, the scrim, the notices, the empty work area, the rail's foot, the phone's lead control, the
 * threads panel, the phone's landing list and the overlays are each resolved through `resolveSlot`, so a plugin reads
 * them as data (`ui.contributions`) and replaces or reorders any of them without a forked view.
 *
 * The shell's two elements that are not a region are the app grid itself and the work area `<main>`, which the dock
 * draws its own tree into: every element inside either is a region, and every element inside a region is an item.
 */

/** The regions, in the shell's own words: each region's built-in items, in the order they are drawn. */
const regions = {
  'shell.drawer': ['core:drawer'],
  'shell.scrim': ['core:scrim'],
  'shell.notices': ['core:connection', 'core:webmcp', 'core:rail-undo', 'core:follow'],
  'shell.empty-main': ['core:new-thread'],
  'shell.rail-foot': ['core:install', 'core:theme', 'core:settings', 'core:connection'],
  // The bubblify plugin's bubbles are its only item (its `ui-metadata.ts`, off by default); the shell has none there.
  'shell.rail-projects': [],
  // The threads plugin's list of what runs or needs the person is a folded rail's only item there (`ui-metadata.ts`).
  'shell.rail-threads': [],
  // The left area's top bar after its toggle; the NOTREt3 pack hides all three (t3code's head is the toggle alone).
  'shell.sidebar-top': ['core:name', 'core:history', 'core:new-thread', 'core:palette'],
  // The bubblify plugin's apps column (VP8): a second 60 px column beside the rail, its only item.
  'shell.rail-project-apps': [],
  // The bubblify plugin's chip (VP11) is the phone lead's only item; the shell has none of its own there.
  'shell.phone-lead': [],
  // The page's one toast sits in the bar's row, above the bar itself: a phone reads a notice over a page whose drawer is
  // closed, and a desktop draws it in the window's corner (`shell-toast.ts`).
  'shell.phone-nav': ['core:toast', 'core:phone-nav'],
  // The bar's own places; Settings is offered hidden, and the plugins' items stand between (`phone-bar.effect.test.ts`).
  'shell.phone-bar': ['core:threads', 'core:inbox', 'core:search', 'core:settings'],
  // The threads plugin's list is the landing's one item (its `ui-metadata.ts`); the shell has none of its own there.
  'shell.phone-landing': [],
  'shell.overlays': [
    'core:settings',
    'core:palette',
    'core:shortcuts',
    'core:tab-menu',
    'core:part-menu',
    'core:quick-actions-replace',
    'core:dialog',
    'core:tips',
    'core:walkthrough',
    'core:first-visit',
  ],
  'shell.statusbar': ['core:status-row'],
} as const

const names = Object.keys(regions)

/** The rail foot's core items leave ranks free for the plugins' launchers between them (Board 100, Notifications 300, Pair 400). */
const railFootRanks = [200, 500, 600, 700]
/** The bottom bar's own ranks: the toast is its first row and the bar itself the second (`coreRegionItems`). */
const phoneNavRanks = [50, 100]
/** The bar's places leave ranks free between Inbox and Search for the plugins' (Usage 400). */
const phoneBarRanks = [100, 200, 900, 950]
/** The overlays rank 100 apart, except the walkthrough (750) that sits between the tips (700) and the first visit (800). */
const overlayRanks = [100, 200, 300, 400, 410, 500, 600, 700, 750, 800]
/** The regions whose core items leave such gaps; every other one ranks its items 100 apart. */
const gapRanks = new Map<string, ReadonlyArray<number>>([
  [ShellRegions.railFoot, railFootRanks],
  [ShellRegions.phoneNav, phoneNavRanks],
  [ShellRegions.phoneBar, phoneBarRanks],
  [ShellRegions.overlays, overlayRanks],
])

/** Every region the page names: the shell's, then the thread tab's own (the panel's three, `thread-regions.ts`). */
const pageNames = [...names, ...Object.values(ThreadRegions)]

const items = (root: Element, name: string): ReadonlyArray<string | null> =>
  [...root.querySelectorAll(`[data-ui-region="${name}"] > [data-ui-item]`)].map(item => item.getAttribute('data-ui-item'))

const drawn = (root: Element) => [...root.querySelectorAll('[data-ui-region]')].map(region => region.getAttribute('data-ui-region'))

/** The conformance every state of the shell answers: regions inside the app and the work area, items inside a region. */
const conform = (root: Element) => {
  const app = root.querySelector('[data-sidebar]')
  const main = root.querySelector('main#thread-view')
  assert.isNotNull(app, 'the shell draws its app element')
  assert.isNotNull(main, 'the shell draws its work area')
  if (app === null || main === null) return
  for (const child of app.children) {
    if (child === main) continue
    assert.isTrue(child.hasAttribute('data-ui-region'), `every child of the app is a region: <${child.tagName.toLowerCase()}> is not`)
  }
  for (const child of main.children) {
    // The dock's own root is the layout's, not the shell's: everything the shell draws in there is a region.
    if (child.hasAttribute('data-wb-root')) continue
    assert.isTrue(child.hasAttribute('data-ui-region'), `every child of the work area is a region: <${child.tagName.toLowerCase()}> is not`)
  }
  for (const region of root.querySelectorAll('[data-ui-region]')) {
    const name = region.getAttribute('data-ui-region')
    assert.include(pageNames, name, `${String(name)} is a region the shell or a thread panel names`)
    // The meter line has no core item: its readings are the plugins' alone, and none may be loaded here.
    if (name !== ThreadRegions.composerMeter) assert.isAtLeast(region.children.length, 1, `the region ${String(name)} draws an item`)
    for (const item of region.children) {
      assert.isTrue(item.hasAttribute('data-ui-item'), `every child of ${String(name)} is an item: <${item.tagName.toLowerCase()}> is not`)
    }
  }
}

/** A fixture item's body: one paragraph, as a plugin's module draws. */
const DemoMessage = UiSchema.TaggedEnum({ Drew: {} })

const demoBody = (text: string): Body<ShellBodyRequirements> => ({
  component: Html.component({ name: 'Demo', model: Schema.Null, message: DemoMessage, events: IslandEvents }).make({
    init: () => null,
    update: { Drew: $ => $ },
    view: h => h.p.attr('data-demo', '').children(text),
  }),
  events: IslandEvents,
})

describe('the shell’s regions as slots', () => {
  it.effect('draws the wide page’s regions through slots, each built-in item a core item', () =>
    Effect.gen(function* () {
      const page = yield* bootShell()
      yield* appeared(page.element, '#thread-title')
      assert.isAtLeast(page.element.querySelectorAll('[data-ui-region]').length, 1, 'the shell draws its regions through slots')
      conform(page.element)
      assert.deepStrictEqual(items(page.element, 'shell.notices'), regions['shell.notices'])
      assert.deepStrictEqual(items(page.element, 'shell.rail-foot'), regions['shell.rail-foot'])
      assert.deepStrictEqual(items(page.element, 'shell.overlays'), regions['shell.overlays'])
      for (const name of Object.keys(regions)) assert.isAtMost(drawn(page.element).filter(region => region === name).length, 1, `${name} is drawn once`)
    }).pipe(Effect.scoped),
  )

  it.effect('keeps conforming with Settings, the palette and the shortcuts sheet open', () =>
    Effect.gen(function* () {
      const page = yield* bootShell()
      yield* appeared(page.element, '#thread-title')

      // `web.settingsOpensIn: overlay`: Settings is the dialog in the overlays slot (a tab is the default).
      page.root.send(ShellMessage.ReceivedSettingsPlacement({ opensIn: 'overlay' }))
      for (const message of commandMessages('settings.open')) page.root.send(message)
      yield* appeared(page.element, '[data-ui-item="core:settings"] dialog#settings')
      conform(page.element)
      page.root.send(ShellMessage.GotSettingsMessage({ message: { _tag: 'RequestedClose' } }))

      for (const message of commandMessages('palette.open')) page.root.send(message)
      yield* appeared(page.element, '[data-ui-item="core:palette"] #palette[role="dialog"]')
      conform(page.element)
      for (const message of commandMessages('overlays.dismiss')) page.root.send(message)
      yield* until(page.element, () => !page.model().palette.open)

      for (const message of commandMessages('shortcuts.open')) page.root.send(message)
      yield* appeared(page.element, '[data-ui-item="core:shortcuts"] #shortcuts-island')
      conform(page.element)
    }).pipe(Effect.scoped),
  )

  it.effect('offers a new thread through its own slot, and a replaced core item gives its place up', () =>
    Effect.gen(function* () {
      const registry = shellRegistry()
      const unregister = registry.registerSlotItem({
        slot: 'shell.empty-main',
        id: 'demo',
        replace: 'core:new-thread',
        body: () => Promise.resolve(demoBody('Replaced')),
      })
      const page = yield* bootShell({ registry })
      yield* appeared(page.element, '#thread-title')
      assert.isAtLeast(page.element.querySelectorAll('[data-ui-region]').length, 1, 'the shell draws its regions through slots')
      // Closing the work area's only tab leaves it empty: it offers a new thread, which a plugin has replaced here.
      page.root.send(ShellMessage.GotPanelsMessage({ message: LayoutMessage.ClosedTab({ panel: 'p1' }) }))
      yield* appeared(page.element, '[data-ui-region="shell.empty-main"] [data-ui-item="demo"] [data-demo]', 'Replaced')
      assert.isNull(page.element.querySelector('#main-new-thread'), 'the replaced built-in button is not drawn')
      assert.deepStrictEqual(items(page.element, 'shell.empty-main'), ['demo'])
      conform(page.element)

      // Unregistering puts the shell's own item back, and it still does what it did.
      unregister()
      yield* appeared(page.element, '[data-ui-region="shell.empty-main"] [data-ui-item="core:new-thread"] #main-new-thread')
      const button = yield* appeared(page.element, '#main-new-thread')
      assert.deepStrictEqual(items(page.element, 'shell.empty-main'), ['core:new-thread'])
      if (button instanceof HTMLElement) button.click()
      yield* appeared(page.element, '[data-thread-panel]')
    }).pipe(Effect.scoped),
  )

  it.effect('draws what a plugin fills over a folded rail, above its views, and nothing while the sidebar keeps its list', () =>
    Effect.gen(function* () {
      const registry = shellRegistry()
      registry.registerSlotItem({ slot: 'shell.rail-threads', id: 'demo-rail', body: () => Promise.resolve(demoBody('Runs')) })
      const page = yield* bootShell({ registry })
      yield* appeared(page.element, '#thread-title')
      // Open, the thread list is the place that says what runs: the rail draws no section.
      assert.isNull(page.element.querySelector('[data-wb-rail-below]'))
      page.root.send(ShellMessage.GotPanelsMessage({ message: LayoutMessage.ToggledDock({ side: 'left' }) }))
      const drawn = yield* appeared(page.element, '[data-wb-rail="left"] [data-wb-rail-below="left"] [data-ui-item="demo-rail"] [data-demo]')
      assert.strictEqual(drawn.textContent, 'Runs')
      // Above the rail's views, where the layout puts the host's section.
      const below = page.element.querySelector('[data-wb-rail-below="left"]')
      const views = page.element.querySelector('[data-wb-rail-scroll="left"]')
      assert.isTrue(
        below !== null && views !== null && below.compareDocumentPosition(views) === Node.DOCUMENT_POSITION_FOLLOWING,
        'the section stands over the rail’s views',
      )
      conform(page.element)
    }).pipe(Effect.scoped),
  )

  it.effect('orders a plugin’s item before a core item it names', () =>
    Effect.gen(function* () {
      const registry = shellRegistry()
      registry.registerSlotItem({ slot: 'shell.notices', id: 'demo-notice', before: ['core:connection'], body: () => Promise.resolve(demoBody('First')) })
      const page = yield* bootShell({ registry })
      yield* appeared(page.element, '#thread-title')
      assert.isAtLeast(page.element.querySelectorAll('[data-ui-region]').length, 1, 'the shell draws its regions through slots')
      yield* appeared(page.element, '[data-ui-region="shell.notices"] [data-ui-item="demo-notice"] [data-demo]', 'First')
      assert.deepStrictEqual(items(page.element, 'shell.notices'), ['demo-notice', ...regions['shell.notices']])
      conform(page.element)
    }).pipe(Effect.scoped),
  )

  // Views-and-projects V2: with the bubblify plugin off (its default) the rail draws no projects region and the page
  // scopes no project, so every view keeps its own picker; on, its bubbles fill the region and scope the page's project
  // only while the layout turns project scope on (VP4).
  it.effect('draws no projects region with the bubblify plugin off, and its bubbles once it is on and the layout scopes', () =>
    Effect.gen(function* () {
      const root = document.documentElement
      const off = yield* bootShell()
      yield* appeared(off.element, '#thread-title')
      off.root.send(ShellMessage.LoadedPluginUi({ entries: 0, enabled: ['threads'] }))
      yield* until(off.element, () => off.element.querySelector('[data-rail-foot]') !== null)
      assert.isNull(off.element.querySelector('[data-ui-region="shell.rail-projects"]'), 'with the plugin off the rail has no projects region')
      assert.isFalse(root.hasAttribute('data-scoped-project'), 'and the page scopes no project')

      const registry = shellRegistry()
      registry.registerSlotItem({
        slot: 'shell.rail-projects',
        id: projectBubbles.id,
        plugin: projectBubbles.plugin,
        body: () => import('@notrecode/bubblify/ui/bubbles').then(module => module.default),
      })
      const on = yield* bootShell({ registry })
      yield* appeared(on.element, '#thread-title')
      on.root.send(ShellMessage.LoadedPluginUi({ entries: 1, enabled: ['threads', 'bubblify'] }))
      yield* until(on.element, () => on.element.querySelector('[data-rail-foot]') !== null)
      // Scope off in this layout: no bubbles are drawn, so the rail keeps today's order, launchers at the top (owner,
      // 2026-12-18), with no spacer pushing them down.
      assert.isNull(on.element.querySelector('[data-wb-rail="left"] [data-wb-rail-spacer]'), 'scope off: no spacer')
      assert.isNull(on.element.querySelector('[data-wb-rail="left"] [data-rail-projects]'), 'scope off: no projects head')
      assert.isNull(off.element.querySelector('[data-wb-rail-spacer]'), 'with the plugin off the rail has no spacer')
      assert.isFalse(root.hasAttribute('data-scoped-project'), 'a layout that keeps scope off scopes no project')

      for (const message of commandMessages('layout.projectscope', on.model(), { on: true })) on.root.send(message)
      yield* appeared(on.element, '[data-ui-item="bubblify.bubbles"] [data-project-bubble=""]', 'All')
      assert.deepStrictEqual(items(on.element, 'shell.rail-projects'), ['bubblify.bubbles'])
      // VP8 (B8): All and the projects head the rail, above its views, launchers and +; the global items stay in its foot.
      assert.strictEqual(
        on.element.querySelector('[data-wb-rail="left"]')?.firstElementChild?.getAttribute('data-rail-projects'),
        'rail',
        'the projects are the rail’s first child',
      )
      // The free room goes between the bubbles and the launchers: a flexible spacer follows the projects, so the views,
      // the launchers and the + sit at the bottom just above the foot. With the plugin off there is none (today's rail).
      const rail = on.element.querySelector('[data-wb-rail="left"]')
      assert.isTrue(rail?.children[1]?.hasAttribute('data-wb-rail-spacer'), 'a spacer follows the projects')
      const spacer = rail?.querySelector('[data-wb-rail-spacer]')
      const launchers = rail?.querySelector('[role="tablist"]')
      assert.isTrue(
        spacer !== null &&
          spacer !== undefined &&
          launchers !== null &&
          launchers !== undefined &&
          (spacer.compareDocumentPosition(launchers) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0,
        'the launchers come after the spacer',
      )
      assert.isTrue(on.model().panels.layout.projectScope, 'the layout carries project scope')
      yield* until(root, () => root.getAttribute('data-scoped-project') === '')
      conform(on.element)

      for (const message of commandMessages('layout.projectscope', on.model(), {})) on.root.send(message)
      yield* until(root, () => !root.hasAttribute('data-scoped-project'))
      assert.notProperty(on.model().panels.layout, 'projectScope', 'off is absent, as a layout that never had it')
    }).pipe(Effect.scoped),
  )

  // VP18: the layout carries its bubbles' projects; the shell names them on the page in the pass that writes the layout's
  // scope, only while the bubbles show, so a layout applied changes the scope and its bubbles together.
  it.effect('names the layout’s bubble projects on the page with its scope, and page.layout.projects keeps them in the layout', () =>
    Effect.gen(function* () {
      const root = document.documentElement
      const registry = shellRegistry()
      registry.registerSlotItem({
        slot: 'shell.rail-projects',
        id: projectBubbles.id,
        plugin: projectBubbles.plugin,
        body: () => Promise.resolve(demoBody('Bubbles')),
      })
      const page = yield* bootShell({ registry })
      yield* appeared(page.element, '#thread-title')
      page.root.send(ShellMessage.LoadedPluginUi({ entries: 1, enabled: ['threads', 'bubblify'] }))
      yield* until(page.element, () => page.element.querySelector('[data-rail-foot]') !== null)
      for (const message of commandMessages('layout.projectscope', page.model(), { on: true })) page.root.send(message)
      yield* until(root, () => root.hasAttribute(layoutProjectScopeAttribute))
      assert.isFalse(root.hasAttribute(layoutProjectsAttribute), 'a layout that names none: every project shows')

      for (const message of commandMessages('layout.projects', page.model(), { projects: ['/b', '/a', '/b'] })) page.root.send(message)
      yield* until(root, () => root.hasAttribute(layoutProjectsAttribute))
      assert.deepStrictEqual(page.model().panels.layout.projects, ['/b', '/a'], 'kept in the layout, each project once')
      assert.strictEqual(root.getAttribute(layoutProjectsAttribute), JSON.stringify(['/b', '/a']))

      /** The page's scope and bubble projects as each reader would see them, once per batch of changes. */
      const seen: Array<{ readonly scope: boolean; readonly projects: string | null }> = []
      const observer = new MutationObserver(() =>
        seen.push({ scope: root.hasAttribute(layoutProjectScopeAttribute), projects: root.getAttribute(layoutProjectsAttribute) }),
      )
      observer.observe(root, { attributes: true, attributeFilter: [layoutProjectScopeAttribute, layoutProjectsAttribute] })
      yield* Effect.addFinalizer(() => Effect.sync(() => observer.disconnect()))

      // A saved layout applied that keeps scope off: the bubbles go, and their projects with them in the same pass.
      const { projectScope: _scope, projects: _projects, ...plain } = page.model().panels.layout
      page.root.send(ShellMessage.GotPanelsMessage({ message: LayoutMessage.AppliedDocument({ document: { version: 2, layout: plain, states: {} } }) }))
      yield* until(root, () => !root.hasAttribute(layoutProjectScopeAttribute))
      assert.isFalse(root.hasAttribute(layoutProjectsAttribute))
      yield* Effect.yieldNow
      assert.notDeepInclude(seen, { scope: false, projects: JSON.stringify(['/b', '/a']) }, 'never the old bubbles without their layout')

      // One that scopes and names its own bubbles: both come back together.
      page.root.send(
        ShellMessage.GotPanelsMessage({
          message: LayoutMessage.AppliedDocument({ document: { version: 2, layout: { ...plain, projectScope: true, projects: ['/c'] }, states: {} } }),
        }),
      )
      yield* until(root, () => root.hasAttribute(layoutProjectScopeAttribute))
      assert.strictEqual(root.getAttribute(layoutProjectsAttribute), JSON.stringify(['/c']))

      // Left out, the list goes: every project shows again.
      for (const message of commandMessages('layout.projects', page.model(), {})) page.root.send(message)
      yield* until(root, () => !root.hasAttribute(layoutProjectsAttribute))
      assert.notProperty(page.model().panels.layout, 'projects')
      for (const message of commandMessages('layout.projectscope', page.model(), { on: false })) page.root.send(message)
      yield* until(root, () => !root.hasAttribute(layoutProjectScopeAttribute))
    }).pipe(Effect.scoped),
  )

  // VP8: the project's apps are a second 60 px column beside the rail (`shell.rail-project-apps`), drawn by the
  // bubblify plugin only while the layout turns project scope on; with the plugin off the rail is today's.
  it.effect('draws the project’s apps as a second column beside the rail, only while project scope is on (VP8)', () =>
    Effect.gen(function* () {
      // The page with the plugin off is gone before the next one boots: each shell writes the page's scope attributes.
      yield* Effect.scoped(
        Effect.gen(function* () {
          const off = yield* bootShell()
          yield* appeared(off.element, '#thread-title')
          off.root.send(ShellMessage.LoadedPluginUi({ entries: 0, enabled: ['threads'] }))
          yield* until(off.element, () => off.element.querySelector('[data-rail-foot]') !== null)
          assert.isNull(off.element.querySelector('[data-ui-region="shell.rail-project-apps"]'), 'with the plugin off nothing sits beside the rail')
        }),
      )

      const registry = shellRegistry()
      // The thread list as its plugin declares it: it follows the project, so column 2 offers it while scope is on.
      registry.registerKind({
        id: threadListPanel.id,
        title: threadListPanel.title,
        plugin: threadListPanel.plugin,
        multiple: false,
        project: threadListPanel.project,
        body: () => import('@notrecode/threads/ui/thread-list').then(module => module.default),
      })
      registry.registerSlotItem({
        slot: 'shell.rail-projects',
        id: projectBubbles.id,
        plugin: projectBubbles.plugin,
        body: () => import('@notrecode/bubblify/ui/bubbles').then(module => module.default),
      })
      registry.registerSlotItem({
        slot: 'shell.rail-project-apps',
        id: projectApps.id,
        plugin: projectApps.plugin,
        body: () => import('@notrecode/bubblify/ui/apps').then(module => module.default),
      })
      // The apps column lists the page's views (`pagePanels`, the page's registry), registered as `ui.contributions` would.
      const scene = yield* SceneKernel.make({ scene: 'project-apps', fixtures: [] })
      yield* Effect.acquireRelease(
        Effect.sync(() =>
          PluginUi.registerContributions({
            registry: pageRegistry,
            entries: [threadListPanel],
            invoke: scene.client.invoke,
            icons: name => (isMask(name) ? iconMasks[name] : undefined),
          }),
        ),
        dispose => Effect.sync(dispose),
      )
      const on = yield* bootShell({ registry })
      /** The left rail's first column's items, by kind. */
      const railKinds = () =>
        [...on.element.querySelectorAll('[data-wb-rail="left"] [data-wb-rail-item]')].map(item => {
          const panel = on.model().panels.layout.panels[item.getAttribute('data-wb-rail-item') ?? '']
          return panel?.kind
        })
      yield* appeared(on.element, '#thread-title')
      on.root.send(ShellMessage.LoadedPluginUi({ entries: 2, enabled: ['threads', 'bubblify'] }))
      yield* until(on.element, () => on.element.querySelector('[data-ui-region="shell.rail-project-apps"]') !== null)
      const region = on.element.querySelector('[data-ui-region="shell.rail-project-apps"]')
      const rail = on.element.querySelector('[data-wb-rail="left"]')
      assert.strictEqual(rail?.nextElementSibling, region, 'the column sits right after the rail, before the list')
      assert.isNull(on.element.querySelector('[data-project-apps]'), 'a layout that keeps scope off draws no second column')
      assert.include(railKinds(), threadListPanel.id, 'with scope off Threads keeps its place on the rail')

      for (const message of commandMessages('layout.projectscope', on.model(), { on: true })) on.root.send(message)
      yield* appeared(on.element, '[data-ui-item="bubblify.apps"] [data-project-apps=""]')
      assert.isNull(on.element.querySelector('[data-project-apps] [data-part="apps-name"]'), 'column 2 shows no name: the bubble beside it does')
      assert.strictEqual(on.element.querySelector('[data-project-apps]')?.getAttribute('data-placement'), 'rail')
      assert.isNull(on.element.querySelector('[data-rail-projects] [data-project-apps]'), 'the apps are no longer stacked under the bubbles')
      // A view that follows the project leaves column 1 for column 2; it stays open in the layout, only off the rail.
      assert.notInclude(railKinds(), threadListPanel.id, 'with scope on Threads is column 2’s, not the rail’s')
      // Column 2 draws each view under its kind's own icon, as the rail did, never a generic mark.
      yield* appeared(on.element, `[data-project-app="${threadListPanel.id}"]`)
      const glyph = on.element.querySelector(`[data-project-app="${threadListPanel.id}"] [aria-hidden="true"]`)
      assert.include(glyph?.className ?? '', iconMasks.threads, 'Threads wears its own icon in column 2')
      assert.notInclude(glyph?.className ?? '', iconMasks.command)
      // The list the left dock shows is the one column 2 marks: the shell names the shown kinds, the apps fill theirs.
      assert.include(document.documentElement.getAttribute('data-shown-panel-kinds')?.split(' ') ?? [], threadListPanel.id)
      yield* until(on.element, () => on.element.querySelector(`[data-project-app="${threadListPanel.id}"]`)?.getAttribute('aria-current') === 'true')
      assert.isTrue(
        Object.values(on.model().panels.layout.panels).some(panel => panel.kind === threadListPanel.id),
        'the thread list stays open in the layout',
      )
      conform(on.element)

      for (const message of commandMessages('layout.projectscope', on.model(), {})) on.root.send(message)
      yield* until(on.element, () => on.element.querySelector('[data-project-apps]') === null)
      assert.include(railKinds(), threadListPanel.id, 'scope off brings Threads back to the rail')
    }).pipe(Effect.scoped),
  )

  it.effect('keeps the active thread for status bar items while the phone shows only the thread list', () =>
    Effect.gen(function* () {
      const focused = yield* FocusedThread
      const page = yield* bootShell()
      yield* appeared(page.element, '#thread-title')
      assert.strictEqual(focused.current(), '')
      page.root.send(ShellMessage.RequestedThreadPanel({ request: { threadId: 'tA', title: 'Fix login', newTab: false, panel: '' } }))
      yield* appeared(page.element, '[data-thread-panel="tA"]')
      assert.strictEqual(focused.current(), 'tA')
      page.root.send(ShellMessage.GotPanelsMessage({ message: LayoutMessage.ChangedViewport({ phone: true }) }))
      yield* appeared(page.element, '#phone-nav-threads')
      page.root.send(ShellMessage.GotPanelsMessage({ message: LayoutMessage.OpenedPanel({ kind: 'threads', params: {} }) }))
      yield* appeared(page.element, '#phone-nav-threads[aria-current="page"]')
      assert.strictEqual(document.documentElement.getAttribute('data-shown-panel-kinds'), 'threads')
      assert.strictEqual(focused.current(), 'tA')
    }).pipe(Effect.provide(FocusedThread.layer)),
  )

  // The blur behind a phone's open menu keys on this attribute, so it must say what the bar does.
  it.effect('says on the page itself whether the phone bottom bar shows', () =>
    Effect.gen(function* () {
      const root = document.documentElement
      const page = yield* bootShell({ registry: shellRegistry() })
      yield* appeared(page.element, '#thread-title')
      assert.isFalse(root.hasAttribute(phoneNavAttribute), 'a desktop has no bottom bar')
      const resize = (phone: boolean) => page.root.send(ShellMessage.GotPanelsMessage({ message: LayoutMessage.ChangedViewport({ phone }) }))
      resize(true)
      yield* until(root, () => root.hasAttribute(phoneNavAttribute) && page.element.querySelector('#phone-nav') !== null)
      resize(false)
      yield* until(root, () => !root.hasAttribute(phoneNavAttribute) && page.element.querySelector('#phone-nav') === null)
    }),
  )

  // VP11, VP20: the phone's More sheet leads with the bubbles' row, then its own rows; the part is the bubblify plugin's,
  // so with it off the sheet is today's. The project's apps are the desktop's second column: a phone draws them nowhere,
  // neither beside the panel nor in the sheet, even while a plugin fills their slot.
  it.effect('draws the phone More sheet’s bubbles from the plugin filling them, with it on and off, and never the project’s apps (VP11, VP20)', () =>
    Effect.gen(function* () {
      for (const combination of [{ scope: false }, { scope: true }]) {
        const registry = shellRegistry()
        if (combination.scope) {
          registry.registerSlotItem({ slot: 'shell.rail-projects', id: projectBubbles.id, body: () => Promise.resolve(demoBody('Bubbles')) })
          registry.registerSlotItem({ slot: 'shell.rail-project-apps', id: projectApps.id, body: () => Promise.resolve(demoBody('Apps')) })
        }
        const page = yield* bootShell({ registry })
        yield* appeared(page.element, '#thread-title')
        page.root.send(ShellMessage.LoadedPluginUi({ entries: 3, enabled: ['threads'] }))
        page.root.send(ShellMessage.GotPanelsMessage({ message: LayoutMessage.ChangedViewport({ phone: true }) }))
        yield* appeared(page.element, '#sidebar [data-sheet-group="app"]')
        if (combination.scope) yield* appeared(page.element, '#sidebar [data-drawer-part="projects"] [data-demo]', 'Bubbles')
        const parts = [...page.element.querySelectorAll('#sidebar [data-drawer-part]')].map(part => part.getAttribute('data-drawer-part'))
        assert.deepStrictEqual(parts, combination.scope ? ['projects'] : [], `project scope ${String(combination.scope)}`)
        assert.isNull(page.element.querySelector('[data-ui-region="shell.rail-project-apps"]'), 'a phone draws no project apps region')
        assert.notInclude(page.element.textContent ?? '', 'Apps', 'nor the apps item anywhere on the page')
        conform(page.element)
      }
    }).pipe(Effect.scoped),
  )

  // VP11: on a phone a strip over the shown panel draws what plugins put in the phone's lead (the project chip); a wide
  // page draws none.
  it.effect('draws the plugins’ phone lead items over the shown panel on a phone only', () =>
    Effect.gen(function* () {
      const registry = shellRegistry()
      registry.registerSlotItem({ slot: 'shell.phone-lead', id: projectChip.id, rank: projectChip.rank, body: () => Promise.resolve(demoBody('Chip')) })
      const page = yield* bootShell({ registry })
      yield* appeared(page.element, '#thread-title')
      assert.isNull(page.element.querySelector('[data-ui-item="bubblify.chip"]'), 'a wide page draws no phone lead item')
      page.root.send(ShellMessage.GotPanelsMessage({ message: LayoutMessage.ChangedViewport({ phone: true }) }))
      yield* appeared(page.element, '[data-ui-region="shell.phone-lead"] [data-ui-item="bubblify.chip"] [data-demo]', 'Chip')
      const lead = page.element.querySelector('[data-ui-region="shell.phone-lead"]')
      assert.deepStrictEqual(
        [...(lead?.children ?? [])].map(item => item.getAttribute('data-ui-item')),
        ['bubblify.chip'],
      )
      conform(page.element)
    }).pipe(Effect.scoped),
  )

  // Audit row 14: hiding or moving a core item takes a setting, not a plugin.
  it.effect('hides and reorders a region’s items as `web.regions` says, and draws the slot’s own order again once it is cleared', () =>
    Effect.gen(function* () {
      const page = yield* bootShell()
      yield* appeared(page.element, '#thread-title')
      page.root.send(
        ShellMessage.ReceivedRegionLayout({
          layout: {
            'shell.rail-foot': { hidden: ['core:install', 'core:gone'], order: ['core:settings', 'core:theme'] },
            'shell.notices': { hidden: ['core:webmcp'] },
          },
        }),
      )
      yield* until(page.element, () => items(page.element, 'shell.rail-foot')[0] === 'core:settings')
      assert.deepStrictEqual(items(page.element, 'shell.rail-foot'), ['core:settings', 'core:theme', 'core:connection'])
      assert.deepStrictEqual(items(page.element, 'shell.notices'), ['core:connection', 'core:rail-undo', 'core:follow'])
      conform(page.element)
      page.root.send(ShellMessage.ReceivedRegionLayout({ layout: {} }))
      yield* until(page.element, () => items(page.element, 'shell.rail-foot')[0] === 'core:install')
      assert.deepStrictEqual(items(page.element, 'shell.rail-foot'), regions['shell.rail-foot'])
    }).pipe(Effect.scoped),
  )

  it.effect('draws the plugins’ rail foot launchers between the shell’s own items, by rank, on the rail and in the phone’s menu', () =>
    Effect.gen(function* () {
      const registry = shellRegistry()
      // The plugins' own command entries, registered the way the page registers what `ui.contributions` lists. The
      // inbox's bell is an island with a popover of its own (`plugins/inbox/test/inbox-popover.system.test.ts`).
      const scene = yield* SceneKernel.make({ scene: 'rail-foot', fixtures: [] })
      PluginUi.registerContributions({
        registry,
        entries: [pairLauncher, boardPanel, boardLauncher],
        invoke: scene.client.invoke,
        icons: name => (isMask(name) ? iconMasks[name] : undefined),
      })
      const page = yield* bootShell({ registry })
      yield* appeared(page.element, '#thread-title')
      const foot = ['open-board', 'core:install', 'pair-webmcp', 'core:theme', 'core:settings', 'core:connection']
      yield* appeared(page.element, '[data-rail-foot] #open-board')
      assert.deepStrictEqual(items(page.element, 'shell.rail-foot'), foot, 'Board, Install, Pair WebMCP, theme, Settings, connection')
      conform(page.element)
      const board = page.element.querySelector('[data-rail-foot] #open-board')
      assert.strictEqual(board?.getAttribute('data-tip'), 'Board', 'its title is its tip')
      assert.strictEqual(board?.getAttribute('data-tip-side'), 'right', 'the tip sits beside the rail')
      assert.strictEqual(board?.getAttribute('aria-label'), 'Board')
      assert.strictEqual(board?.querySelector('[aria-hidden="true"] > span')?.className, iconMasks.kanban, 'its icon is the mask its contribution names')
      // A press runs the command the item names, as the palette's row does: the backlog's board opens as a panel. The
      // page actions read the page's own registry, so the kind is registered there as `ui.contributions` would.
      yield* Effect.acquireRelease(
        Effect.sync(() => pageRegistry.registerKind({ id: boardPanel.id, title: boardPanel.title, plugin: boardPanel.plugin, multiple: false })),
        remove => Effect.sync(remove),
      )
      if (board instanceof HTMLElement) board.click()
      yield* until(page.element, () => Object.values(page.model().panels.layout.panels).some(panel => panel.kind === boardPanel.id))

      // A phone draws no rail: the same items are its More sheet's rows, in the same order.
      page.root.send(ShellMessage.GotPanelsMessage({ message: LayoutMessage.ChangedViewport({ phone: true }) }))
      page.root.send(ShellMessage.ToggledSidebar())
      yield* appeared(page.element, '#sidebar #pair-webmcp')
      const menu = [...page.element.querySelectorAll('#sidebar [data-ui-region="shell.rail-foot"] > [data-ui-item]')].map(item =>
        item.getAttribute('data-ui-item'),
      )
      assert.deepStrictEqual(menu, foot)
      const row = page.element.querySelector('#sidebar #pair-webmcp')
      assert.isNull(row?.getAttribute('data-tip'), 'a menu row says its words instead of a tip')
      assert.isNull(row?.getAttribute('title'), 'nor a native title')
      assert.include(row?.textContent ?? '', 'Pair WebMCP', 'a row says its words')
      if (row instanceof HTMLElement) row.click()
      yield* until(page.element, () => page.model().webmcpRequested)
      assert.isFalse(page.model().sidebarOpen, 'the menu makes way for what its row opened')
    }).pipe(Effect.scoped),
  )

  it.effect('draws a phone’s More sheet, scrim, bottom bar and landing list through their slots', () =>
    Effect.gen(function* () {
      const page = yield* bootShell()
      yield* appeared(page.element, '#thread-title')
      assert.isAtLeast(page.element.querySelectorAll('[data-ui-region]').length, 1, 'the shell draws its regions through slots')
      // The drawer's threads and the landing list are the phone's, and the lead control belongs to a panel that has none.
      page.root.send(ShellMessage.ReceivedThreadTitles({ threads: [{ threadId: 't1', title: 'Fix login' }] }))
      page.root.send(ShellMessage.GotPanelsMessage({ message: LayoutMessage.ChangedViewport({ phone: true }) }))
      yield* appeared(page.element, '[data-wb-root][data-phone]')

      yield* appeared(page.element, '[data-ui-region="shell.drawer"] [data-ui-item="core:drawer"] #sidebar')
      yield* appeared(page.element, '[data-ui-region="shell.scrim"] [data-ui-item="core:scrim"]')
      yield* appeared(page.element, '[data-ui-region="shell.phone-landing"] [data-ui-item="threads:landing"] #thread-list-island')
      assert.deepStrictEqual(items(page.element, 'shell.drawer'), regions['shell.drawer'])
      assert.deepStrictEqual(items(page.element, 'shell.scrim'), regions['shell.scrim'])
      assert.deepStrictEqual(items(page.element, 'shell.phone-landing'), ['threads:landing'])
      conform(page.element)

      // The phone's bottom bar, through its slot: More opens the sheet the drawer region draws.
      yield* appeared(page.element, '[data-ui-region="shell.phone-nav"] [data-ui-item="core:phone-nav"] #open-sidebar')
      assert.deepStrictEqual(items(page.element, 'shell.phone-nav'), regions['shell.phone-nav'])
      assert.deepStrictEqual(items(page.element, 'shell.phone-bar'), ['core:threads', 'core:inbox', 'core:search'])
      conform(page.element)
    }).pipe(Effect.scoped),
  )
})

describe('the shell’s region items as data', () => {
  it('lists each core item as a sourceless slot item the region draws by id, in the shell’s own order', () => {
    assert.deepStrictEqual(Object.values(ShellRegions).toSorted(), names.toSorted(), 'the shell names every region it draws and no other')
    const slots = coreRegionItems.map(entry => {
      assert.strictEqual(entry._tag, 'SlotItem')
      assert.strictEqual(entry.plugin, 'core')
      assert.notProperty(entry, 'source', 'the shell draws a core item itself: it loads nothing')
      return { slot: entry.slot, id: entry.id, rank: entry.rank }
    })
    const summary = (items: ReadonlyArray<{ readonly slot: string; readonly id: string; readonly rank?: number | undefined }>) =>
      items.map(item => `${item.slot} ${item.id} ${String(item.rank)}`).sort()
    // The rank is the order the shell drew them in: lowest first, one core item per step, or the gaps a region leaves.
    const expected = [
      ...Object.entries(regions).flatMap(([slot, ids]) =>
        ids.map((id, index) => ({
          slot,
          id,
          rank: gapRanks.get(slot)?.[index] ?? 100 * (index + 1),
        })),
      ),
      // The status bar's items are of its own slot, not of a `shell.*` region: the bar's hot item ends them, so nothing
      // sits to its right and a state that grows or shrinks moves nothing.
      { slot: StatusItems.slot, id: 'core:hot', rank: 900 },
    ]
    assert.deepStrictEqual(summary(slots), summary(expected))
  })
})

it.effect('hiding a folder follows its phone placement without changing order or neighboring controls', () =>
  Effect.sync(() => {
    const registry = shellRegistry()
    const slot = ThreadRegions.composerMeter
    const start = ThreadRegions.composerStart
    const input = { slot, item: 'core:folder', hidden: true }
    const before = { [slot]: { order: ['core:quota'] } }
    const hidden = Regions.visibility(registry, before, input)
    assert.deepStrictEqual(hidden, { [slot]: { order: ['core:quota'], hidden: ['core:folder'] }, [start]: { hidden: ['core:folder'] } })
    assert.deepStrictEqual(Regions.visibility(registry, hidden, { ...input, slot: start, hidden: false }), before)
    assert.strictEqual(Regions.visibility(registry, before, { slot: start, item: 'core:attach', hidden: true }), before)
  }),
)

it.effect('declared plugin parts can be restored while an undeclared sibling and another plugin stay untouched', () =>
  Effect.gen(function* () {
    const registry = shellRegistry()
    const slot = 'shell.notices'
    const item = 'demo'
    const body = () => Promise.resolve(demoBody('Demo'))
    const remove = registry.registerSlotItem({ slot, id: item, plugin: 'example', body, hideable: { peer: { slot: 'shell.rail-threads', id: 'other' } } })
    registry.registerSlotItem({ slot: 'shell.rail-threads', id: 'other', plugin: 'another', body, hideable: { peer: { slot, id: item } } })
    registry.registerSlotItem({ slot, id: 'fixed', body })
    const page = yield* bootShell({ registry })
    const selector = '[data-ui-item="demo"]'
    yield* appeared(page.element, selector)
    assert.isTrue(page.element.querySelector(selector)?.hasAttribute('data-press-menu'))
    assert.isFalse(page.element.querySelector('[data-ui-item="fixed"]')?.hasAttribute('data-press-menu'))
    const open = (id: string) => {
      for (const message of commandMessages('ui.part.menu', page.model(), { slot, item: id, x: 120, y: 180 })) page.root.send(message)
    }
    open('fixed')
    assert.isNull(page.model().partMenu)
    open(item)
    yield* until(page.element, () => page.model().partMenu?.item === item)
    assert.deepStrictEqual(commandMessages('ui.part.hide', page.model(), { slot, item, hidden: true }), [ShellMessage.HidPart({ slot, item, hidden: true })])
    page.root.send(ShellMessage.ClosedPartMenu())
    const before = page.model().regionLayout
    const layout = Regions.visibility(registry, before, { slot, item, hidden: true })
    assert.deepStrictEqual(layout, { ...before, [slot]: { hidden: [item] } })
    page.root.send(ShellMessage.ReceivedRegionLayout({ layout }))
    yield* until(page.element, () => page.element.querySelector(selector) === null)
    assert.deepStrictEqual(Regions.visibility(registry, layout, { slot, item, hidden: false }), before)
    remove()
    assert.strictEqual(Regions.visibility(registry, layout, { slot, item, hidden: false }), layout)
  }).pipe(Effect.scoped),
)

it.effect('a declared destination moves the same plugin body and reset restores its original place', () =>
  Effect.gen(function* () {
    const registry = shellRegistry()
    const slot = 'shell.notices'
    const item = 'movable'
    const destination = 'shell.overlays'
    registry.registerSlotItem({
      slot,
      id: item,
      plugin: 'example',
      body: () => Promise.resolve(demoBody('Moved')),
      destinations: [{ slot: destination, title: 'Overlays' }],
    })
    const page = yield* bootShell({ registry })
    const selector = (name: string) => `[data-ui-region="${name}"] > [data-ui-item="movable"] [data-demo]`
    yield* appeared(page.element, selector(slot))
    const initial = page.model().regionLayout
    assert.strictEqual(Regions.move(registry, initial, { slot, item, destination: 'shell.drawer' }), initial)
    const layout = Regions.move(registry, initial, { slot, item, destination })
    page.root.send(ShellMessage.ReceivedRegionLayout({ layout }))
    yield* appeared(page.element, selector(destination))
    assert.isNull(page.element.querySelector(selector(slot)))
    assert.deepStrictEqual(Regions.move(registry, layout, { slot, item, destination: slot }), initial)
  }).pipe(Effect.scoped),
)

it.effect('the built-in folder and retry use their paired placement and move back without changing visibility', () =>
  Effect.sync(() => {
    const registry = shellRegistry()
    const slot = 'thread.composer.meter'
    const destination = 'thread.composer.start'
    for (const item of ['core:quota', 'core:folder']) {
      const layout = Regions.move(registry, {}, { slot, item, destination })
      assert.deepStrictEqual(layout, { [slot]: { destinations: { [item]: destination } } })
      const placed = Regions.parts(registry, destination).find(part => part.id === item)
      assert.isDefined(placed)
      assert.strictEqual(placed && Regions.movedFrom(registry, layout, placed)?.slot, slot)
      assert.deepStrictEqual(Regions.move(registry, layout, { slot, item, destination: slot }), {})
    }
  }),
)

it.effect('a pack moves the folder git part to the thread header or the details card, shown in both slots', () =>
  Effect.sync(() => {
    const registry = shellRegistry()
    const { slot, id: item } = folderGit
    registry.registerSlotItem({ ...folderGit, body: () => Promise.resolve(demoBody('Folder git')) })
    const entry = Regions.parts(registry, slot).find(part => part.id === item)
    assert.isDefined(entry)
    if (!entry) return
    assert.deepStrictEqual(
      Regions.destinations(registry, entry).map(option => option.slot),
      ['thread.header', 'thread.context'],
    )
    for (const target of ['thread.header', 'thread.context']) {
      const layout = { [slot]: { shown: [item], destinations: { [item]: target } }, [target]: { shown: [item] } }
      assert.strictEqual(Regions.destination(registry, layout, entry), target)
      assert.deepStrictEqual(Regions.move(registry, layout, { slot, item, destination: slot })[slot], { shown: [item] })
    }
    assert.strictEqual(Regions.destination(registry, { [slot]: { destinations: { [item]: 'thread.rail' } } }, entry), slot, 'an undeclared slot keeps it home')
  }),
)

it.effect('a declared view survives a move and can be reset independently', () =>
  Effect.sync(() => {
    const registry = shellRegistry()
    const slot = 'shell.notices'
    const item = 'readout'
    const destination = 'shell.overlays'
    registry.registerSlotItem({
      slot,
      id: item,
      plugin: 'example',
      body: () => Promise.resolve(demoBody('Reading')),
      destinations: [{ slot: destination, title: 'Overlays' }],
      viewModes: [{ id: 'compact', title: 'Compact' }],
    })
    const moved = Regions.move(registry, {}, { slot, item, destination })
    assert.strictEqual(Regions.view(registry, moved, { slot, item, mode: 'missing' }), moved)
    const compact = Regions.view(registry, moved, { slot, item, mode: 'compact' })
    assert.deepStrictEqual(compact, { [slot]: { destinations: { [item]: destination }, views: { [item]: 'compact' } } })
    assert.deepStrictEqual(Regions.view(registry, compact, { slot, item, mode: '' }), moved)
  }),
)

it.effect('hiding, moving or changing a part view updates the UI before config.set returns and rolls back on error', () =>
  Effect.gen(function* () {
    const registry = shellRegistry()
    const slot = 'shell.notices'
    const destination = 'shell.overlays'
    const item = 'optimistic-part'
    registry.registerSlotItem({
      slot,
      id: item,
      plugin: 'example',
      body: () => Promise.resolve(demoBody('Part')),
      hideable: {},
      destinations: [{ slot: destination, title: 'Overlays' }],
      viewModes: [{ id: 'compact', title: 'Compact' }],
    })
    const gate = yield* Deferred.make<void>()
    let failNext = false
    const saves: Array<unknown> = []
    const previousSettings = pageSettings.of()
    yield* Effect.addFinalizer(() => Effect.sync(() => pageSettings.provide(previousSettings)))
    pageSettings.provide({
      ...previousSettings,
      setInstallation: ({ key, value }) => {
        saves.push({ key, value })
        if (failNext) return Effect.fail(new Error('save failed'))
        return Deferred.await(gate)
      },
    })
    const page = yield* bootShell({ registry })
    const selector = (name: string) => `[data-ui-region="${name}"] > [data-ui-item="${item}"] [data-demo]`
    yield* appeared(page.element, selector(slot))

    // Move while config.set is still in flight: the item moves to the destination immediately.
    page.root.send(ShellMessage.MovedPart({ slot, item, destination }))
    yield* appeared(page.element, selector(destination))
    assert.isNull(page.element.querySelector(selector(slot)))
    assert.strictEqual(page.model().regionLayout[slot]?.destinations?.[item], destination)

    // Change view while config.set is still in flight: regionLayout records the view mode immediately.
    page.root.send(ShellMessage.ChangedPartView({ slot, item, mode: 'compact' }))
    yield* until(page.element, () => page.model().regionLayout[slot]?.views?.[item] === 'compact')

    // Hide while config.set is still in flight: the item leaves the DOM immediately.
    page.root.send(ShellMessage.HidPart({ slot, item, hidden: true }))
    yield* until(page.element, () => page.element.querySelector(selector(destination)) === null)
    assert.isTrue(StatusItems.isHidden(page.model().regionLayout[slot], { id: item }))

    // Unblock the pending saves, then fail the next show and verify it shows optimistically then rolls back to hidden.
    yield* Deferred.succeed(gate, undefined)
    failNext = true
    const beforeError = page.model().regionLayout
    page.root.send(ShellMessage.HidPart({ slot, item, hidden: false }))
    yield* appeared(page.element, selector(destination))
    yield* until(page.element, () => page.model().regionLayout === beforeError && page.element.querySelector(selector(destination)) === null)
    assert.strictEqual(saves.length, 4)
  }).pipe(Effect.scoped),
)
