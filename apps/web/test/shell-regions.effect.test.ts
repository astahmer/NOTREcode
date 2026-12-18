// @vitest-environment happy-dom
import { UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { assert, describe, it } from '@effect/vitest'
import { boardLauncher, boardPanel } from '@notrecode/backlog/ui-metadata'
import { LayoutMessage } from '@notrecode/docklayout'
import { PluginUi } from '@notrecode/docklayout/sources'
import { pairLauncher } from '@notrecode/webmcp/ui-metadata'
import { projectApps, projectBubbles, projectChip } from '@notrecode/project-scope/ui-metadata'
import type { Body } from '@notrecode/docklayout/ui/body'
import { IslandEvents } from '@notrecode/web-plugin'
import { layoutProjectScopeAttribute, nextViewProjectsAttribute, viewIdAttribute, viewProjectsAttribute } from '@notrecode/web-plugin/page-focus'
import { pageScope } from '@notrecode/web-plugin/scoped-project'
import { Effect, Schema } from 'effect'
import { SceneKernel } from '../../../tooling/ui-scenes/kernel.ts'
import { iconMasks, isMask } from '@notrecode/web-plugin/icons'
import { coreRegionItems, ShellRegions } from '../src/web/shell/regions.ts'
import { ThreadRegions } from '@notrecode/threads/web/thread-regions'
import { threadListPanel } from '@notrecode/threads/ui-metadata'
import type { ShellBodyRequirements } from '../src/web/shell/shell-layout.ts'
import { ShellMessage } from '../src/web/shell/shell-model.ts'
import { appeared } from './fixtures/appeared.ts'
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
  // The project-scope plugin's bubbles are its only item (its `ui-metadata.ts`, off by default); the shell has none there.
  'shell.rail-projects': [],
  // The project-scope plugin's apps column (VP8): a second 60 px column beside the rail, its only item.
  'shell.rail-project-apps': [],
  'shell.phone-lead': ['core:drawer-button'],
  // The threads plugin's list is the landing's one item (its `ui-metadata.ts`); the shell has none of its own there.
  'shell.phone-landing': [],
  'shell.overlays': ['core:settings', 'core:palette', 'core:shortcuts', 'core:tab-menu', 'core:dialog', 'core:tips'],
  'shell.statusbar': ['core:status-row'],
  // The views plugin's bar is its only item; the shell has none of its own there and draws no region while it is empty.
  'shell.view-bar': [],
} as const

const names = Object.keys(regions)

/** The rail foot's core items leave ranks free for the plugins' launchers between them (Board 100, Notifications 300, Pair 400). */
const railFootRanks = [200, 500, 600, 700]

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

  it.effect('draws no view bar while no plugin fills it, and the views bar first in the work area once one does', () =>
    Effect.gen(function* () {
      const plain = yield* bootShell()
      yield* appeared(plain.element, '#thread-title')
      assert.notInclude(drawn(plain.element), 'shell.view-bar', 'with the views plugin off the work area is today’s')
      conform(plain.element)

      const registry = shellRegistry()
      registry.registerSlotItem({ slot: 'shell.view-bar', id: 'views.bar', body: () => Promise.resolve(demoBody('Views')) })
      const page = yield* bootShell({ registry })
      yield* appeared(page.element, '[data-ui-region="shell.view-bar"] [data-ui-item="views.bar"] [data-demo]', 'Views')
      const main = page.element.querySelector('main#thread-view')
      assert.strictEqual(main?.firstElementChild?.getAttribute('data-ui-region'), 'shell.view-bar', 'the bar sits over the rail and the docks')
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

  // Views-and-projects V2: with the project-scope plugin off (its default) the rail draws no projects region and the page
  // scopes no project, so every view keeps its own picker; on, its bubbles fill the region and scope the page's project
  // only while the layout turns project scope on (VP4).
  it.effect('draws no projects region with the project-scope plugin off, and its bubbles once it is on and the layout scopes', () =>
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
        body: () => import('@notrecode/project-scope/ui/bubbles').then(module => module.default),
      })
      const on = yield* bootShell({ registry })
      yield* appeared(on.element, '#thread-title')
      on.root.send(ShellMessage.LoadedPluginUi({ entries: 1, enabled: ['threads', 'project-scope'] }))
      yield* until(on.element, () => on.element.querySelector('[data-rail-foot]') !== null)
      // Scope off in this layout: no bubbles are drawn, so the rail keeps today's order, launchers at the top (owner,
      // 2026-12-18), with no spacer pushing them down.
      assert.isNull(on.element.querySelector('[data-wb-rail="left"] [data-wb-rail-spacer]'), 'scope off: no spacer')
      assert.isNull(on.element.querySelector('[data-wb-rail="left"] [data-rail-projects]'), 'scope off: no projects head')
      assert.isNull(off.element.querySelector('[data-wb-rail-spacer]'), 'with the plugin off the rail has no spacer')
      assert.isFalse(root.hasAttribute('data-scoped-project'), 'a layout that keeps scope off scopes no project')

      for (const message of commandMessages('layout.projectscope', on.model(), { on: true })) on.root.send(message)
      yield* appeared(on.element, '[data-ui-item="project-scope.bubbles"] [data-project-bubble=""]', 'All')
      assert.deepStrictEqual(items(on.element, 'shell.rail-projects'), ['project-scope.bubbles'])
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

  // Owner, 2026-12-18: switching from a view whose layout scopes the project to one whose layout does not, the bubbles
  // redrew with the next view's projects over the old layout, then vanished with it. The view bar holds the next view's
  // projects (`data-view-projects-next`) and the shell names them in the pass that writes the reloaded layout's scope.
  it.effect('a view switch’s projects reach the page in the same pass as the layout it reloads, never before', () =>
    Effect.gen(function* () {
      const root = document.documentElement
      const registry = shellRegistry()
      registry.registerSlotItem({ slot: 'shell.view-bar', id: 'views.bar', plugin: 'views', body: () => Promise.resolve(demoBody('Views')) })
      registry.registerSlotItem({
        slot: 'shell.rail-projects',
        id: projectBubbles.id,
        plugin: projectBubbles.plugin,
        body: () => Promise.resolve(demoBody('Bubbles')),
      })
      const page = yield* bootShell({ registry })
      yield* appeared(page.element, '#thread-title')
      page.root.send(ShellMessage.LoadedPluginUi({ entries: 2, enabled: ['threads', 'views', 'project-scope'] }))
      yield* until(page.element, () => page.element.querySelector('[data-rail-foot]') !== null)
      for (const message of commandMessages('layout.projectscope', page.model(), { on: true })) page.root.send(message)
      yield* until(root, () => root.hasAttribute(layoutProjectScopeAttribute))
      // The view on screen (Pixl) names its projects; the bar held the next one's (Perso) for the layout it reloads.
      pageScope.setViewProjects(['/pixl/a', '/pixl/b'], 'pixl')
      pageScope.setViewProjects(['/perso/c'], 'perso', true)

      /** The page's scope and view projects as each reader would see them, once per batch of changes. */
      const seen: Array<{ readonly scope: boolean; readonly projects: string | null }> = []
      const observer = new MutationObserver(() =>
        seen.push({ scope: root.hasAttribute(layoutProjectScopeAttribute), projects: root.getAttribute(viewProjectsAttribute) }),
      )
      observer.observe(root, { attributes: true, attributeFilter: [layoutProjectScopeAttribute, viewProjectsAttribute] })
      yield* Effect.addFinalizer(() => Effect.sync(() => observer.disconnect()))

      // The store holds no layout here: the reload shows the default one, which keeps scope off, as Perso's does.
      for (const message of commandMessages('layout.reload', page.model(), {})) page.root.send(message)
      yield* until(root, () => !root.hasAttribute(layoutProjectScopeAttribute))
      assert.strictEqual(root.getAttribute(viewProjectsAttribute), JSON.stringify(['/perso/c']), 'Perso’s projects came with its layout')
      assert.strictEqual(root.getAttribute(viewIdAttribute), 'perso')
      assert.isFalse(root.hasAttribute(nextViewProjectsAttribute), 'and nothing stays held')
      yield* Effect.yieldNow
      assert.notDeepInclude(seen, { scope: true, projects: JSON.stringify(['/perso/c']) }, 'never Perso’s projects in Pixl’s scoped layout')
      pageScope.setViewProjects(undefined)
    }).pipe(Effect.scoped),
  )

  // VP8: the project's apps are a second 60 px column beside the rail (`shell.rail-project-apps`), drawn by the
  // project-scope plugin only while the layout turns project scope on; with the plugin off the rail is today's.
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
        body: () => import('@notrecode/project-scope/ui/bubbles').then(module => module.default),
      })
      registry.registerSlotItem({
        slot: 'shell.rail-project-apps',
        id: projectApps.id,
        plugin: projectApps.plugin,
        body: () => import('@notrecode/project-scope/ui/apps').then(module => module.default),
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
      on.root.send(ShellMessage.LoadedPluginUi({ entries: 2, enabled: ['threads', 'project-scope'] }))
      yield* until(on.element, () => on.element.querySelector('[data-ui-region="shell.rail-project-apps"]') !== null)
      const region = on.element.querySelector('[data-ui-region="shell.rail-project-apps"]')
      const rail = on.element.querySelector('[data-wb-rail="left"]')
      assert.strictEqual(rail?.nextElementSibling, region, 'the column sits right after the rail, before the list')
      assert.isNull(on.element.querySelector('[data-project-apps]'), 'a layout that keeps scope off draws no second column')
      assert.include(railKinds(), threadListPanel.id, 'with scope off Threads keeps its place on the rail')

      for (const message of commandMessages('layout.projectscope', on.model(), { on: true })) on.root.send(message)
      yield* appeared(on.element, '[data-ui-item="project-scope.apps"] [data-project-apps=""]')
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

  // VP11: the phone's drawer holds, top to bottom, the views, the bubbles' row, the project's apps, the list and the
  // global rows; each part is its plugin's, so with either plugin off the drawer is today's minus that part.
  it.effect('draws the phone drawer’s parts from the plugins filling them, for every combination of the two (VP1, VP11)', () =>
    Effect.gen(function* () {
      const combinations = [
        { views: false, scope: false },
        { views: true, scope: false },
        { views: false, scope: true },
        { views: true, scope: true },
      ]
      for (const combination of combinations) {
        const registry = shellRegistry()
        if (combination.views) registry.registerSlotItem({ slot: 'shell.view-bar', id: 'views.bar', body: () => Promise.resolve(demoBody('Views')) })
        if (combination.scope) {
          registry.registerSlotItem({ slot: 'shell.rail-projects', id: projectBubbles.id, body: () => Promise.resolve(demoBody('Bubbles')) })
          registry.registerSlotItem({ slot: 'shell.rail-project-apps', id: projectApps.id, body: () => Promise.resolve(demoBody('Apps')) })
        }
        const page = yield* bootShell({ registry })
        yield* appeared(page.element, '#thread-title')
        page.root.send(ShellMessage.LoadedPluginUi({ entries: 3, enabled: ['threads'] }))
        page.root.send(ShellMessage.GotPanelsMessage({ message: LayoutMessage.ChangedViewport({ phone: true }) }))
        yield* appeared(page.element, '#sidebar [data-drawer-foot]')
        if (combination.views) yield* appeared(page.element, '#sidebar [data-drawer-part="views"] [data-demo]', 'Views')
        if (combination.scope) yield* appeared(page.element, '#sidebar [data-drawer-part="apps"] [data-demo]', 'Apps')
        const parts = [...page.element.querySelectorAll('#sidebar [data-drawer-part]')].map(part => part.getAttribute('data-drawer-part'))
        const expected = [...(combination.views ? ['views'] : []), ...(combination.scope ? ['projects', 'apps'] : []), 'actions', 'list', 'foot']
        assert.deepStrictEqual(parts, expected, `views ${String(combination.views)}, project scope ${String(combination.scope)}`)
        if (combination.scope) assert.include(page.element.querySelector('#sidebar [data-drawer-part="projects"]')?.textContent, 'Bubbles')
        // The drawer's bubbles are a row now, not a headed Projects section.
        assert.isNull(page.element.querySelector('#sidebar [data-drawer-section="projects"]'))
        conform(page.element)
      }
    }).pipe(Effect.scoped),
  )

  // VP11: on a phone the thread's header leads with the drawer button, then what plugins put in the phone's lead (the
  // project chip); a wide page's thread header keeps the drawer button alone.
  it.effect('draws the plugins’ phone lead items beside a thread’s drawer button on a phone only', () =>
    Effect.gen(function* () {
      const registry = shellRegistry()
      registry.registerSlotItem({ slot: 'shell.phone-lead', id: projectChip.id, rank: projectChip.rank, body: () => Promise.resolve(demoBody('Chip')) })
      const page = yield* bootShell({ registry })
      yield* appeared(page.element, '#thread-title')
      assert.isNull(page.element.querySelector('[data-ui-item="project-scope.chip"]'), 'a wide page draws no phone lead item')
      page.root.send(ShellMessage.GotPanelsMessage({ message: LayoutMessage.ChangedViewport({ phone: true }) }))
      yield* appeared(page.element, '[data-ui-region="shell.phone-lead"] [data-ui-item="project-scope.chip"] [data-demo]', 'Chip')
      const lead = page.element.querySelector('[data-ui-region="shell.phone-lead"]')
      assert.deepStrictEqual(
        [...(lead?.children ?? [])].map(item => item.getAttribute('data-ui-item')),
        ['core:drawer-button', 'project-scope.chip'],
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
      // inbox's bell is an island with a popover of its own (`apps/web/test/inbox-popover.system.test.ts`).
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

      // A phone draws no rail: the same items are its menu's rows, the plugins' launchers under its Panels heading in the
      // same order, and the shell's own controls in its fixed foot, Settings first.
      page.root.send(ShellMessage.GotPanelsMessage({ message: LayoutMessage.ChangedViewport({ phone: true }) }))
      page.root.send(ShellMessage.ToggledSidebar())
      yield* appeared(page.element, '#sidebar #pair-webmcp')
      const menuItems = (part: string) =>
        [...page.element.querySelectorAll(`#sidebar ${part} [data-ui-region="shell.rail-foot"] > [data-ui-item]`)].map(item =>
          item.getAttribute('data-ui-item'),
        )
      assert.isNotNull(page.element.querySelector('#sidebar [data-drawer-section="panels"]'), 'the launchers sit under a Panels heading')
      assert.deepStrictEqual(menuItems('[data-drawer-body]'), ['open-board', 'pair-webmcp'])
      assert.deepStrictEqual(menuItems('[data-drawer-foot]'), ['core:settings', 'core:theme', 'core:install', 'core:connection'])
      const row = page.element.querySelector('#sidebar #pair-webmcp')
      assert.isNull(row?.getAttribute('data-tip'), 'a menu row says its words instead of a tip')
      assert.isNull(row?.getAttribute('title'), 'nor a native title')
      assert.include(row?.textContent ?? '', 'Pair WebMCP', 'a row says its words')
      if (row instanceof HTMLElement) row.click()
      yield* until(page.element, () => page.model().webmcpRequested)
      assert.isFalse(page.model().sidebarOpen, 'the menu makes way for what its row opened')
    }).pipe(Effect.scoped),
  )

  it.effect('draws a phone’s drawer, scrim, lead control and landing list through their slots', () =>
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

      // A panel with no header of its own gets the shell's way back to the drawer, through its slot.
      page.root.send(ShellMessage.GotPanelsMessage({ message: LayoutMessage.OpenedPanel({ kind: 'usage', params: {} }) }))
      yield* appeared(page.element, '[data-ui-region="shell.phone-lead"] [data-ui-item="core:drawer-button"] #open-sidebar')
      assert.deepStrictEqual(items(page.element, 'shell.phone-lead'), regions['shell.phone-lead'])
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
    const expected = Object.entries(regions).flatMap(([slot, ids]) =>
      ids.map((id, index) => ({ slot, id, rank: slot === ShellRegions.railFoot ? railFootRanks[index] : 100 * (index + 1) })),
    )
    assert.deepStrictEqual(summary(slots), summary(expected))
  })
})
