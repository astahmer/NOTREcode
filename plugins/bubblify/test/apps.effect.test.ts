// @vitest-environment happy-dom
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { afterEach, assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { definePlugin } from '@notrecode/kernel/plugin'
import { uiContributions } from '@notrecode/runtime-contracts/ui-contribution'
import { IslandEvents } from '@notrecode/web-plugin'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { layoutAppsAttribute, scopedProjectAttribute, scopedTabProjectAttribute } from '@notrecode/web-plugin/page-focus'
import { Effect } from 'effect'
import { bubblifyPlugin } from '../src/index.ts'
import { appDrag, AppsMessage, AppsNoDeps, LoadAppsProjects, LoadAppsViews } from '../src/ui/apps.ts'
import { ChipMessage, ChipNoDeps, LoadChipProjects } from '../src/ui/chip.ts'

/**
 * The project's apps (VP8 column 2, desktop only since VP20) and the phone's project chip (VP11, VP12): both read the
 * page's scoped project the bubbles write, so each draws only while project scope is on, and neither writes it.
 */

const root = () => document.documentElement

const page = (options: { readonly scoped?: string; readonly tab?: string }) => {
  if (options.scoped === undefined) root().removeAttribute(scopedProjectAttribute)
  else root().setAttribute(scopedProjectAttribute, options.scoped)
  if (options.tab === undefined) root().removeAttribute(scopedTabProjectAttribute)
  else root().setAttribute(scopedTabProjectAttribute, options.tab)
}

afterEach(() => {
  page({})
  root().removeAttribute(layoutAppsAttribute)
})

const app = { path: '/home/me/app', name: 'app', position: null }
const lib = { path: '/home/me/lib', name: 'lib', position: null }
// As the page lists them (`pagePanels`): each kind's icon is the mask class its registration resolved.
const views = [
  { kind: 'threads', title: 'Threads', icon: iconMasks.threads },
  { kind: 'vcs-history', title: 'VCS', icon: iconMasks.graph },
]

const column = Locator.attr('data-project-apps')

/** A class attribute that holds `mask` (an icon's mask: several atomic class names, letters and digits only). */
const wears = (mask: string) => new RegExp(`(^| )${mask}( |$)`)

const mountedApps = (options: Parameters<typeof page>[0]) =>
  Effect.gen(function* () {
    page(options)
    const s = yield* HtmlScene.make(AppsNoDeps, {})
    s.resolve(LoadAppsProjects, AppsMessage.LoadedProjects({ projects: [app, lib] }))
    s.resolve(LoadAppsViews, AppsMessage.LoadedViews({ views }))

    return s
  })

const layoutBase = definePlugin({
  id: 'layout',
  version: '1.0.0',
  operations: [uiContributions],
  setup: Effect.succeed([contribute(uiContributions).impl({ name: 'base', strength: 'default', run: () => Effect.succeed([]) })]),
})

describe('the bubblify plugin’s other parts', () => {
  it.effect('contributes the apps beside the rail (shell.rail-project-apps) and the chip to the phone’s lead (shell.phone-lead)', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([layoutBase, bubblifyPlugin()], {})
      const apps = (yield* kernel.invoke(uiContributions, { slot: 'shell.rail-project-apps' })).find(entry => entry.id === 'bubblify.apps')
      assert.deepInclude(apps, { _tag: 'SlotItem', plugin: 'bubblify', slot: 'shell.rail-project-apps', requires: ['projects.list'] })
      const chip = (yield* kernel.invoke(uiContributions, { slot: 'shell.phone-lead' })).find(entry => entry.id === 'bubblify.chip')
      assert.deepInclude(chip, { _tag: 'SlotItem', plugin: 'bubblify', slot: 'shell.phone-lead', requires: ['projects.list'] })
    }).pipe(Effect.scoped),
  )
})

describe('the project’s apps', () => {
  it.effect('draw nothing while the page scopes no project (scope off, the plugin’s bubbles not drawn)', () =>
    Effect.gen(function* () {
      const s = yield* mountedApps({})
      s.expect(column).toBeAbsent()
      s.subscription('scope', AppsMessage.ScopeChanged({ project: app.path }))
      s.expect(column).toHaveAttribute('data-project-apps', app.path)
      s.subscription('scope', AppsMessage.ScopeChanged({ project: null }))
      s.expect(column).toBeAbsent()
    }),
  )

  it.effect('beside the rail: a column on the project’s tint, only the views that follow the project, its name in its label', () =>
    Effect.gen(function* () {
      const s = yield* mountedApps({ scoped: lib.path, tab: lib.path })
      s.expect(column).toHaveAttribute('data-placement', 'rail')
      // The bubble beside the column names the project: the column shows no name of its own (owner, 2026-12-18).
      s.expect(Locator.attr('data-part', 'apps-name')).toBeAbsent()
      s.expect(column).toHaveAttribute('aria-label', 'lib: its panels')
      s.expect(Locator.attr('data-project-app')).toHaveCount(2)
      s.click(Locator.attr('data-project-app', 'threads')).emitted(IslandEvents.OpenPanel({ kind: 'threads', params: {} }))
      // With All its label says so.
      s.subscription('scope', AppsMessage.ScopeChanged({ project: '' }))
      s.expect(column).toHaveAttribute('aria-label', 'All: its panels')
      s.expect(Locator.attr('data-part', 'apps-name')).toBeAbsent()
    }),
  )

  it.effect('draws each view under its kind’s own icon, named by its title, and an undeclared one under the generic view mark', () =>
    Effect.gen(function* () {
      const s = yield* mountedApps({ scoped: app.path, tab: app.path })
      const glyph = (kind: string) => Locator.inside(Locator.attr('data-project-app', kind), Locator.attr('aria-hidden', 'true'))
      s.expect(glyph('threads')).toHaveAttribute('class', wears(iconMasks.threads))
      s.expect(glyph('vcs-history')).toHaveAttribute('class', wears(iconMasks.graph))
      // Each wears its title under its glyph, as column 1's launchers do (the tip names it whole).
      s.expect(Locator.inside(Locator.attr('data-project-app', 'threads'), Locator.attr('data-part', 'app-label'))).toHaveText('Threads')
      s.expect(Locator.inside(Locator.attr('data-project-app', 'vcs-history'), Locator.attr('data-part', 'app-label'))).toHaveText('VCS')
      s.expect(Locator.attr('data-project-app', 'threads')).toHaveAttribute('data-tip', 'Threads')
      // A kind that declares no icon wears the mark a view without one wears elsewhere (Organize rail), not a keyboard key.
      s.subscription('registry', AppsMessage.RegistryChanged())
      s.resolve(LoadAppsViews, AppsMessage.LoadedViews({ views: [{ kind: 'notes', title: 'Notes' }] }))
      s.expect(glyph('notes')).toHaveAttribute('class', wears(iconMasks.tab))
    }),
  )

  it.effect('VP8: the app whose view is on screen is filled and aria-current, the others not', () =>
    Effect.gen(function* () {
      const s = yield* mountedApps({ scoped: app.path, tab: app.path })
      s.expect(Locator.attr('data-project-app', 'threads')).toHaveAttribute('aria-current', false)
      s.subscription('shown', AppsMessage.ShownChanged({ kinds: ['thread', 'threads'] }))
      s.expect(Locator.attr('data-project-app', 'threads')).toHaveAttribute('aria-current', 'true')
      s.expect(Locator.attr('data-project-app', 'vcs-history')).toHaveAttribute('aria-current', false)
      s.subscription('shown', AppsMessage.ShownChanged({ kinds: ['vcs-history'] }))
      s.expect(Locator.attr('data-project-app', 'threads')).toHaveAttribute('aria-current', false)
      s.expect(Locator.attr('data-project-app', 'vcs-history')).toHaveAttribute('aria-current', 'true')
    }),
  )

  it.effect('VP10: another project scoped than the active tab’s adds no line to the column (the bubbles’ ring says it)', () =>
    Effect.gen(function* () {
      const rail = yield* mountedApps({ scoped: lib.path, tab: app.path })
      rail.expect(column).toHaveAttribute('data-project-apps', lib.path)
      rail.expect(Locator.attr('data-part', 'active-tab')).toBeAbsent()
      rail.expect(Locator.attr('data-project-back')).toBeAbsent()
    }),
  )

  it.effect('orders the apps by the layout’s apps list, then the registry’s order, skipping kinds it no longer registers', () =>
    Effect.gen(function* () {
      page({ scoped: app.path, tab: app.path })
      root().setAttribute(layoutAppsAttribute, JSON.stringify(['vcs-history', 'gone']))
      const s = yield* HtmlScene.make(AppsNoDeps, {})
      s.resolve(LoadAppsProjects, AppsMessage.LoadedProjects({ projects: [app, lib] }))
      s.resolve(LoadAppsViews, AppsMessage.LoadedViews({ views: [...views, { kind: 'notes', title: 'Notes' }] }))
      const drawn = () => s.current.all(Locator.attr('data-project-app')).map(node => node.attrs?.['data-project-app'])
      assert.deepStrictEqual(drawn(), ['vcs-history', 'threads', 'notes'], 'the named app first, then the rest in registry order')
      // Another layout applied: its own order.
      s.subscription('order', AppsMessage.OrderChanged({ apps: ['notes'] }))
      assert.deepStrictEqual(drawn(), ['notes', 'threads', 'vcs-history'])
      // A layout that names none: the registry’s order.
      s.subscription('order', AppsMessage.OrderChanged({ apps: null }))
      assert.deepStrictEqual(drawn(), ['threads', 'vcs-history', 'notes'])
    }),
  )

  it.effect('dropping an app on another’s upper half puts it before, the lower half after, kept through layout.apps', () =>
    Effect.gen(function* () {
      const s = yield* mountedApps({ scoped: app.path, tab: app.path })
      const appOf = (kind: string) => Locator.attr('data-project-app', kind)
      const drawn = () => s.current.all(Locator.attr('data-project-app')).map(node => node.attrs?.['data-project-app'])
      s.drop(appOf('threads'), { data: { [appDrag]: 'vcs-history' }, y: 4, height: 30 }).emitted(
        IslandEvents.RunCommand({ command: 'layout.apps', input: { apps: ['vcs-history', 'threads'] } }),
      )
      assert.deepStrictEqual(drawn(), ['vcs-history', 'threads'], 'drawn in the new order at once')
      // Now vcs-history is first: dropping it on the lower half of threads puts it after.
      s.drop(appOf('threads'), { data: { [appDrag]: 'vcs-history' }, y: 26, height: 30 }).emitted(
        IslandEvents.RunCommand({ command: 'layout.apps', input: { apps: ['threads', 'vcs-history'] } }),
      )
      assert.deepStrictEqual(drawn(), ['threads', 'vcs-history'])
      // Dropped where it already is: no command.
      s.drop(appOf('threads'), { data: { [appDrag]: 'threads' }, y: 4, height: 30 }).check(current => assert.lengthOf(current.emitted, 0))
    }),
  )

  it.effect('Alt with an arrow on a focused app moves it one place through layout.apps', () =>
    Effect.gen(function* () {
      const s = yield* mountedApps({ scoped: app.path, tab: app.path })
      const appOf = (kind: string) => Locator.attr('data-project-app', kind)
      const drawn = () => s.current.all(Locator.attr('data-project-app')).map(node => node.attrs?.['data-project-app'])
      s.keydown(appOf('threads'), 'ArrowDown', { alt: true }).emitted(
        IslandEvents.RunCommand({ command: 'layout.apps', input: { apps: ['vcs-history', 'threads'] } }),
      )
      assert.deepStrictEqual(drawn(), ['vcs-history', 'threads'])
      s.keydown(appOf('threads'), 'ArrowUp', { alt: true }).emitted(
        IslandEvents.RunCommand({ command: 'layout.apps', input: { apps: ['threads', 'vcs-history'] } }),
      )
      assert.deepStrictEqual(drawn(), ['threads', 'vcs-history'])
      // Already first: nothing to do. Without Alt the arrow is the page’s.
      s.keydown(appOf('threads'), 'ArrowUp', { alt: true }).check(current => assert.lengthOf(current.emitted, 0))
      s.keydown(appOf('threads'), 'ArrowDown').expectIgnored()
    }),
  )
})

const chip = Locator.attr('data-scope-chip')

describe('the phone’s project chip', () => {
  it.effect('draws nothing while the page scopes no project', () =>
    Effect.gen(function* () {
      page({})
      const s = yield* HtmlScene.make(ChipNoDeps, {})
      s.resolve(LoadChipProjects, ChipMessage.LoadedProjects({ projects: [app, lib] }))
      s.expect(chip).toBeAbsent()
    }),
  )

  it.effect('names the scoped project beside its mini bubble, All beside All’s (VP12), and opens the menu', () =>
    Effect.gen(function* () {
      page({ scoped: lib.path })
      const s = yield* HtmlScene.make(ChipNoDeps, {})
      s.resolve(LoadChipProjects, ChipMessage.LoadedProjects({ projects: [app, lib] }))
      s.expect(chip).toHaveAttribute('data-scope-chip', lib.path)
      s.expect(Locator.attr('data-part', 'chip-name')).toHaveText('lib')
      s.expect(Locator.attr('data-part', 'chip-bubble')).toHaveText('LI')
      s.click(chip).emitted(IslandEvents.RunCommand({ command: 'palette.open', input: {} }))
      s.subscription('scope', ChipMessage.ScopeChanged({ project: '' }))
      // M1: All is a mini bubble and a name too, never a bare bubble.
      s.expect(Locator.attr('data-part', 'chip-bubble')).toExist()
      s.expect(Locator.attr('data-part', 'chip-name')).toHaveText('All')
      s.expect(chip).toHaveAttribute('aria-label', 'Project: All projects. Open the menu')
    }),
  )
})
