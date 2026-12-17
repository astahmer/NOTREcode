// @vitest-environment happy-dom
import { Component } from '@effect/ui'
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { afterEach, assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { definePlugin } from '@notrecode/kernel/plugin'
import { uiContributions } from '@notrecode/runtime-contracts/ui'
import { IslandEvents } from '@notrecode/web-plugin'
import { scopedProjectAttribute, scopedTabProjectAttribute } from '@notrecode/web-plugin/page-focus'
import { Effect } from 'effect'
import { projectScopePlugin } from '../src/index.ts'
import { AppsMessage, AppsNoDeps, LoadAppsProjects, LoadAppsViews, WriteBack } from '../src/ui/apps.ts'
import { ChipMessage, ChipNoDeps, LoadChipProjects } from '../src/ui/chip.ts'

/**
 * The project's apps (VP8 column 2, VP11 the drawer's apps) and the phone's project chip (VP11, VP12): both read the
 * page's scoped project the bubbles write, so each draws only while project scope is on, and neither writes it except
 * the apps' Back, which hands the side views back to the active tab's project.
 */

const root = () => document.documentElement

const page = (options: { readonly scoped?: string; readonly tab?: string }) => {
  if (options.scoped === undefined) root().removeAttribute(scopedProjectAttribute)
  else root().setAttribute(scopedProjectAttribute, options.scoped)
  if (options.tab === undefined) root().removeAttribute(scopedTabProjectAttribute)
  else root().setAttribute(scopedTabProjectAttribute, options.tab)
}

afterEach(() => page({}))

const app = { path: '/home/me/app', name: 'app', position: null }
const lib = { path: '/home/me/lib', name: 'lib', position: null }
const views = [
  { kind: 'threads', title: 'Threads', icon: 'threads' },
  { kind: 'vcs-history', title: 'VCS', icon: 'graph' },
]

const column = Locator.attr('data-project-apps')

const mountedApps = (options: Parameters<typeof page>[0] & { readonly compact: boolean }) =>
  Effect.gen(function* () {
    page(options)
    const s = yield* HtmlScene.make(AppsNoDeps, {})
    s.subscription('placement', AppsMessage.Configured({ compact: options.compact }))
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

describe('the project-scope plugin’s other parts', () => {
  it.effect('contributes the apps beside the rail (shell.rail-project-apps) and the chip to the phone’s lead (shell.phone-lead)', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([layoutBase, projectScopePlugin()], {})
      const apps = (yield* kernel.invoke(uiContributions, { slot: 'shell.rail-project-apps' })).find(entry => entry.id === 'project-scope.apps')
      assert.deepInclude(apps, { _tag: 'SlotItem', plugin: 'project-scope', slot: 'shell.rail-project-apps', requires: ['projects.list'] })
      const chip = (yield* kernel.invoke(uiContributions, { slot: 'shell.phone-lead' })).find(entry => entry.id === 'project-scope.chip')
      assert.deepInclude(chip, { _tag: 'SlotItem', plugin: 'project-scope', slot: 'shell.phone-lead', requires: ['projects.list'] })
    }).pipe(Effect.scoped),
  )
})

describe('the project’s apps', () => {
  it.effect('draw nothing while the page scopes no project (scope off, the plugin’s bubbles not drawn)', () =>
    Effect.gen(function* () {
      const s = yield* mountedApps({ compact: true })
      s.expect(column).toBeAbsent()
      s.subscription('scope', AppsMessage.ScopeChanged({ project: app.path }))
      s.expect(column).toHaveAttribute('data-project-apps', app.path)
      s.subscription('scope', AppsMessage.ScopeChanged({ project: null }))
      s.expect(column).toBeAbsent()
    }),
  )

  it.effect('beside the rail: a column on the project’s tint, its name on top, then the views that follow the project', () =>
    Effect.gen(function* () {
      const s = yield* mountedApps({ compact: true, scoped: lib.path, tab: lib.path })
      s.expect(column).toHaveAttribute('data-placement', 'rail')
      s.expect(Locator.attr('data-part', 'apps-name')).toHaveText('lib')
      s.expect(Locator.attr('data-project-app')).toHaveCount(2)
      s.click(Locator.attr('data-project-app', 'threads')).emitted(IslandEvents.OpenPanel({ kind: 'threads', params: {} }))
      // With All the column says so.
      s.subscription('scope', AppsMessage.ScopeChanged({ project: '' }))
      s.expect(Locator.attr('data-part', 'apps-name')).toHaveText('All')
    }),
  )

  it.effect('in the drawer: a row of labelled apps under the project’s name', () =>
    Effect.gen(function* () {
      const s = yield* mountedApps({ compact: false, scoped: app.path, tab: app.path })
      s.expect(column).toHaveAttribute('data-placement', 'drawer')
      s.expect(Locator.attr('data-project-app', 'vcs-history')).toHaveText('VCS')
      s.expect(Locator.attr('data-part', 'apps-name')).toHaveText('app')
    }),
  )

  it.effect('VP10: another project scoped than the active tab’s says so, and Back hands the side views back to the tab’s', () =>
    Effect.gen(function* () {
      const s = yield* mountedApps({ compact: true, scoped: lib.path, tab: app.path })
      s.expect(Locator.attr('data-part', 'active-tab')).toHaveText('Active tab: appBack')
      s.click(Locator.attr('data-project-back', ''))
      s.expectHas(WriteBack.make({ project: app.path })).resolve(WriteBack, Component.noop)
      s.subscription('scope', AppsMessage.ScopeChanged({ project: app.path }))
      s.expect(Locator.attr('data-part', 'active-tab')).toBeAbsent()
      // The tab's project moving with the bubbles realigns too.
      s.subscription('tab', AppsMessage.TabChanged({ project: null }))
      s.expect(Locator.attr('data-part', 'active-tab')).toBeAbsent()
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

  it.effect('names the scoped project beside its mini bubble, says All for All (VP12), and opens the menu', () =>
    Effect.gen(function* () {
      page({ scoped: lib.path })
      const s = yield* HtmlScene.make(ChipNoDeps, {})
      s.resolve(LoadChipProjects, ChipMessage.LoadedProjects({ projects: [app, lib] }))
      s.expect(chip).toHaveAttribute('data-scope-chip', lib.path)
      s.expect(Locator.attr('data-part', 'chip-name')).toHaveText('lib')
      s.expect(Locator.attr('data-part', 'chip-bubble')).toHaveText('LI')
      s.click(chip).emitted(IslandEvents.RunCommand({ command: 'menu.toggle', input: {} }))
      s.subscription('scope', ChipMessage.ScopeChanged({ project: '' }))
      s.expect(Locator.attr('data-part', 'chip-bubble')).toHaveText('All')
      s.expect(Locator.attr('data-part', 'chip-name')).toBeAbsent()
      s.expect(chip).toHaveAttribute('aria-label', 'Project: All projects. Open the menu')
    }),
  )
})
