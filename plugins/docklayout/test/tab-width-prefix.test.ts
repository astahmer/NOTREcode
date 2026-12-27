// @vitest-environment happy-dom
import { Html } from '@effect/ui/html'
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { describe, it } from '@effect/vitest'
import type { IslandParams } from '@notrecode/web-plugin'
import { Effect } from 'effect'
import { documentVersion, emptyLayout, type Layout, type Panel, Layouts } from '@notrecode/runtime-contracts/layout'
import { createRegistry } from '../src/ui/body.ts'
import { LayoutMessage, LayoutModel } from '../src/ui/model.ts'
import { TabLooksChunk } from '../src/ui/tab-looks-chunk.ts'
import { LoadLayout, makeLayoutPart } from '../src/ui/update.ts'
import { makeLayoutView } from '../src/ui/view.ts'
import { emptyDocument, registerDemoKinds } from './ui-host.ts'

/**
 * The owner's tab requests (`ask00058`): one width for every tab of a strip (`web.tabWidth: fixed`, as Chrome's and VS
 * Code's tabs hold one size), its long titles cut with the whole title in the tooltip and all of them shrinking together
 * to a minimum before the strip scrolls; and a thread tab naming its project before its title (`web.tabProject`), only
 * while the strip's tabs come from more than one project. Both reach the layout as the shell's messages, so both change
 * without a reload, and each strip decides its own.
 */

/**
 * What a fixed strip's every tab carries: one basis and width, the floor the whole strip shrinks to before scrolling, and
 * the container its own contents answer to (`@container`, so the project prefix can step out at the floor). The numbers
 * are the tab's own box: `box-sizing: border-box`, here and not on a tab, makes 180 the tab a person sees and leaves a
 * fitted tab the size it always had.
 */
const fixedStyle = 'flex:0 1 180px;width:180px;min-width:104px;box-sizing:border-box;container-type:inline-size'

/**
 * What an adaptive tab carries: it takes the width its title needs (no basis, no floor), up to the cap, and the fitter
 * (`tab-fit.ts`) writes a width only once the tabs stop fitting.
 */
const adaptiveStyle = 'flex:0 0 auto;max-width:240px;box-sizing:border-box'

/** What a tab's project takes: at most three tenths of the tab, cut with an ellipsis, so the title keeps the larger part. */
const projectStyle = 'flex:0 0 auto;max-width:30%;min-width:0px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap'

/**
 * Two strips side by side: `g1` holds three thread tabs (`t0`, `t1`, `t2`), `g3` at the right edge holds one (`t3`).
 * Their panel ids come from the layout (`p0`, `p2`, `p3`, `p4`), never from the order a test guesses.
 */
const twoStrips = (): Layout => {
  const left = ['t0', 't1', 't2'].reduce(
    (layout: Layout, threadId) => Layouts.openPanel(layout, { kind: 'thread', params: { threadId } }),
    Layouts.openPanel(emptyLayout, { kind: 'thread', params: { threadId: 't0' } }),
  )
  return Layouts.openPanel(left, { kind: 'thread', params: { threadId: 't3' }, to: { _tag: 'Root', edge: 'right' } })
}

const panelOf = (layout: Layout, thread: string): string => Object.values(layout.panels).find(panel => panel.params['threadId'] === thread)?.id ?? ''

/** The group whose strip holds that thread's tab: the layout's own ids, never a test's guess. */
const groupOf = (layout: Layout, thread: string): string => {
  const panel = panelOf(layout, thread)
  return Object.values(layout.groups).find(group => group.panels.includes(panel))?.id ?? ''
}

/** The projects the demo threads are in: `g1` spans two, `g3` one. */
const projects = new Map([
  ['t0', 'notrecode'],
  ['t1', 'notrecode'],
  ['t2', 'dshfiles'],
  ['t3', 'dshfiles'],
])

/**
 * The layout part with its view, drawn from the Model the given messages leave (`SetTabLook`: what the
 * shell sends when the setting or the page changes). `projectOf` is the host's read of a tab's project.
 */
const host = (options: { readonly messages?: ReadonlyArray<LayoutMessage>; readonly projectOf?: (panel: Panel) => string | undefined } = {}) => {
  const registry = createRegistry<IslandParams>()
  registerDemoKinds(registry)
  const part = makeLayoutPart({ registry, defaultDocument: emptyDocument })
  const view = makeLayoutView(registry)
  return Html.component({ name: 'TabWidthHost', model: LayoutModel, message: LayoutMessage }).make({
    init: $ => {
      const started = part.layoutInit()
      const model = (options.messages ?? []).reduce((current, message) => part.layoutUpdate(current, message).model, started.model)
      return $.set(model).run(...started.commands)
    },
    update: ($, message) => {
      const next = part.layoutUpdate($.model, message)
      return $.set(next.model).run(...next.commands)
    },
    view: (h, model) => view(h, model, { wrap: message => message, ...(options.projectOf === undefined ? {} : { tabProject: options.projectOf }) }),
  })
}

const restored = (layout: Layout) => LayoutMessage.Restored({ document: { version: documentVersion, layout, states: {} }, notice: '' })

/** The three tab settings as the shell sends them: the defaults, with what a case changes. */
const look = (changed: Partial<LayoutModel['tabLook']>) => LayoutMessage.SetTabLook({ look: { width: 'adaptive', cap: 240, project: 'off', ...changed } })

/** What the page's subscription sends once the late code behind a tab's project is there. */
const looksLoaded = Effect.as(Effect.promise(TabLooksChunk.fetch), LayoutMessage.LoadedBody({ key: TabLooksChunk.key }))

const strip = (group: string) => Locator.attr('data-wb-tabs', group)
const tab = (panel: string) => Locator.attr('data-wb-tab', panel)

describe('tab width', () => {
  it.effect('gives every tab of every strip one width and one floor to shrink to, and leaves a tab its title’s own width by default', () =>
    Effect.gen(function* () {
      const arranged = twoStrips()
      const fixed = yield* HtmlScene.make(host({ messages: [look({ width: 'fixed' })] }), {})
      fixed.resolve(LoadLayout, restored(arranged))
      // Both strips side by side: each of a strip's tabs the same width, and the same minimum before the row scrolls.
      for (const thread of ['t0', 't1', 't2', 't3']) fixed.expect(tab(panelOf(arranged, thread))).toHaveAttribute('style', fixedStyle)
      // A long title is cut, and the whole one stays in the tab's hovercard.
      fixed.expect(tab(panelOf(arranged, 't0'))).toHaveAttribute('data-tip-when', 'cut')

      // A fixed strip names no cap, so the fitter leaves it alone: its width is its own number, not the adaptive one's.
      for (const thread of ['t0', 't3']) fixed.expect(strip(groupOf(arranged, thread))).toHaveAttribute('data-wb-tab-cap', false)

      const adaptive = yield* HtmlScene.make(host(), {})
      adaptive.resolve(LoadLayout, restored(arranged))
      // Adaptive is what a page draws before anyone chooses: each tab takes what its title needs, up to the cap, and the
      // strip names the cap the fitter measures against.
      adaptive.expect(strip(groupOf(arranged, 't0'))).toHaveAttribute('data-wb-tab-cap', '240')
      for (const thread of ['t0', 't1', 't2', 't3']) adaptive.expect(tab(panelOf(arranged, thread))).toHaveAttribute('style', adaptiveStyle)

      // The cap is its own setting, and the page follows it: 240 px by default, 160 px here.
      const capped = yield* HtmlScene.make(host({ messages: [look({ cap: 160 })] }), {})
      capped.resolve(LoadLayout, restored(arranged))
      capped.expect(strip(groupOf(arranged, 't0'))).toHaveAttribute('data-wb-tab-cap', '160')
      capped.expect(tab(panelOf(arranged, 't0'))).toHaveAttribute('style', 'flex:0 0 auto;max-width:160px;box-sizing:border-box')
    }),
  )
})

describe('a pinned tab in a fixed strip', () => {
  // A pinned tab is the strip's small mark (VS Code's, Chrome's): it keeps the width its own title gives it, where the
  // other tabs of a fixed strip take the one width. Pinned first, so its style is read where the layout put it.
  it.effect('keeps its own width, while the tabs around it take the strip’s one width', () =>
    Effect.gen(function* () {
      const base = twoStrips()
      const arranged = Layouts.pinPanel(base, { panel: panelOf(base, 't1'), pinned: true })
      const scene = yield* HtmlScene.make(host({ messages: [look({ width: 'fixed' })] }), {})
      scene.resolve(LoadLayout, restored(arranged))
      scene.expect(tab(panelOf(arranged, 't1'))).toHaveAttribute('data-wb-pinned', '')
      scene.expect(tab(panelOf(arranged, 't1'))).toHaveAttribute('style', false)
      scene.expect(tab(panelOf(arranged, 't0'))).toHaveAttribute('style', fixedStyle)
      scene.expect(tab(panelOf(arranged, 't2'))).toHaveAttribute('style', fixedStyle)
    }),
  )
})

describe('project prefix on a thread tab', () => {
  it.effect('names a tab’s project only in a strip whose tabs come from more than one project, and only with the setting on', () =>
    Effect.gen(function* () {
      const loaded = yield* looksLoaded
      const arranged = twoStrips()
      const projectOf = (panel: Panel) => projects.get(String(panel.params['threadId']))
      const on = yield* HtmlScene.make(host({ messages: [loaded, look({ project: 'full' })], projectOf }), {})
      on.resolve(LoadLayout, restored(arranged))
      // Before that code is there the tabs draw all the same, without their project.
      const early = yield* HtmlScene.make(host({ messages: [look({ project: 'full' })], projectOf }), {})
      early.resolve(LoadLayout, restored(arranged))
      early.expect(tab(panelOf(arranged, 't0'))).toExist()
      early.expect(Locator.attr('data-wb-tab-project')).toBeAbsent()
      // `g1` holds two projects: each of its tabs says its own before its title; `g3` holds one, and says nothing.
      on.expect(Locator.inside(strip(groupOf(arranged, 't0')), Locator.attr('data-wb-tab-project')))
        .toHaveCount(3)
        .expect(Locator.attr('data-wb-tab-project', panelOf(arranged, 't2')))
        .toHaveText('dshfiles')
        .expect(Locator.attr('data-wb-tab-project', panelOf(arranged, 't0')))
        .toHaveText('notrecode')
      // The dot is its own span, outside the cut: inside the name, the ellipsis took it with the letters.
      on.expect(Locator.inside(strip(groupOf(arranged, 't0')), Locator.attr('data-wb-tab-project-dot')))
        .toHaveCount(3)
        .expect(Locator.inside(strip(groupOf(arranged, 't3')), Locator.attr('data-wb-tab-project')))
        .toBeAbsent()

      // Off (the default), a strip spanning two projects names none either.
      const off = yield* HtmlScene.make(host({ messages: [loaded], projectOf }), {})
      off.resolve(LoadLayout, restored(arranged))
      off.expect(Locator.attr('data-wb-tab-project')).toBeAbsent()

      // On, with every tab of the strip in one project: the word would be the same three times, so nothing shows.
      const one = yield* HtmlScene.make(host({ messages: [loaded, look({ project: 'full' })], projectOf: () => 'notrecode' }), {})
      one.resolve(LoadLayout, restored(arranged))
      one.expect(Locator.attr('data-wb-tab-project')).toBeAbsent()
    }),
  )

  // The owner's own question (27 Dec): a project's name before a title is one thing, but its mark or two letters may say
  // enough. Four values, and the whole name is in the tab's card in every case.
  it.effect('draws a project as its mark, its first two letters or its folder name, and nothing when it is off', () =>
    Effect.gen(function* () {
      const loaded = yield* looksLoaded
      const arranged = twoStrips()
      const projectOf = (panel: Panel) => projects.get(String(panel.params['threadId']))
      const made = (show: 'off' | 'icon' | 'short' | 'full') => HtmlScene.make(host({ messages: [loaded, look({ project: show })], projectOf }), {})

      const icon = yield* made('icon')
      icon.resolve(LoadLayout, restored(arranged))
      // The mark wears the two letters the thread list's own square falls back to, one per tab, and only where the strip
      // spans two projects. Two letters are never "cut", so the card cannot wait for a cut: it always names the project.
      icon
        .expect(Locator.attr('data-wb-tab-project-mark', panelOf(arranged, 't0')))
        .toHaveText('NO')
        .expect(Locator.attr('data-wb-tab-project-mark', panelOf(arranged, 't2')))
        .toHaveText('DS')
        .expect(Locator.attr('data-wb-tab-project', panelOf(arranged, 't3')))
        .toBeAbsent()
      icon.expect(tab(panelOf(arranged, 't0'))).toHaveAttribute('data-tip-when', false)

      const short = yield* made('short')
      short.resolve(LoadLayout, restored(arranged))
      short
        .expect(Locator.attr('data-wb-tab-project', panelOf(arranged, 't0')))
        .toHaveText('NO')
        .expect(Locator.attr('data-wb-tab-project-dot'))
        .toBeAbsent()
        .expect(Locator.attr('data-wb-tab-project-mark'))
        .toBeAbsent()
      short.expect(tab(panelOf(arranged, 't0'))).toHaveAttribute('data-tip-when', false)

      const full = yield* made('full')
      full.resolve(LoadLayout, restored(arranged))
      full
        .expect(Locator.attr('data-wb-tab-project', panelOf(arranged, 't0')))
        .toHaveText('notrecode')
        .expect(Locator.attr('data-wb-tab-project-dot', panelOf(arranged, 't0')))
        .toHaveText('·')
        .expect(Locator.attr('data-wb-tab-project-mark'))
        .toBeAbsent()
      // The folder name is cut where it meets the title, so its card waits for a cut, as a title's does.
      full.expect(tab(panelOf(arranged, 't0'))).toHaveAttribute('data-tip-when', 'cut')

      const off = yield* made('off')
      off.resolve(LoadLayout, restored(arranged))
      off.expect(Locator.attr('data-wb-tab-project')).toBeAbsent()
    }),
  )

  // A folder name can be as long as the tab it sits in: cut at three tenths of the tab, its ellipsis keeps the title the
  // larger part of the room they share, at the strip's 104 px floor too.
  it.effect('cuts a long project at three tenths of the tab, so the title keeps the larger part of it', () =>
    Effect.gen(function* () {
      const loaded = yield* looksLoaded
      const arranged = twoStrips()
      const longName = 'a-workspace-folder-with-a-long-name'
      const projectOf = (panel: Panel) => (panel.params['threadId'] === 't2' ? longName : 'notrecode')
      const scene = yield* HtmlScene.make(host({ messages: [loaded, look({ project: 'full' })], projectOf }), {})
      scene.resolve(LoadLayout, restored(arranged))
      scene.expect(Locator.attr('data-wb-tab-project', panelOf(arranged, 't2'))).toHaveAttribute('style', projectStyle)
      scene.expect(Locator.attr('data-wb-tab-project', panelOf(arranged, 't2'))).toHaveText(longName)
      // Cut or whole, the name keeps its dot: it sits in a span of its own, which never shrinks.
      scene.expect(Locator.attr('data-wb-tab-project-dot', panelOf(arranged, 't2'))).toHaveText('·')
    }),
  )
})
