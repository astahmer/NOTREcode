// @vitest-environment happy-dom
import { Html } from '@effect/ui/html'
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { describe, it } from '@effect/vitest'
import type { IslandParams } from '@notrecode/web-plugin'
import { Effect } from 'effect'
import { documentVersion, emptyLayout, type Layout, Layouts, Rails } from '@notrecode/runtime-contracts/layout'
import { createRegistry } from '../src/ui/body.ts'
import { LayoutMessage, LayoutModel } from '../src/ui/model.ts'
import { FocusSelector, LoadLayout, makeLayoutPart } from '../src/ui/update.ts'
import { type BadgeCount, makeLayoutView, RailPopoversChunk } from '../src/ui/view.ts'
import { emptyDocument, registerDemoKinds } from './ui-host.ts'

/**
 * Rail folders (owner round 11, iOS's home screen): a folder's tile stacks its views' icons and sums their counts, a
 * click opens it in place with its name as a field, a view in it shows on click, Ungroup puts its views back on the
 * rail; the rail's + lists the views it can add, recent first, with New folder and Organize rail at its foot.
 */

const host = (counts: Readonly<Record<string, BadgeCount>>) => {
  const registry = createRegistry<IslandParams>()
  registerDemoKinds(registry)
  // A view the shell draws itself (no body to load), as Usage is; it opens wide (`opensIn: 'main'`) yet asks for a rail tab.
  registry.registerKind({ id: 'usage', title: 'Usage', multiple: false, rail: true, opensIn: 'main', keywords: 'tokens cost' })
  const part = makeLayoutPart({ registry, defaultDocument: emptyDocument })
  const view = makeLayoutView(registry)
  return Html.component({ name: 'RailFolderHost', model: LayoutModel, message: LayoutMessage }).make({
    init: $ => {
      const started = part.layoutInit()
      return $.set(started.model).run(...started.commands)
    },
    update: ($, message) => {
      const next = part.layoutUpdate($.model, message)
      return $.set(next.model).run(...next.commands)
    },
    view: (h, model) =>
      view(h, model, {
        wrap: message => message,
        badge: panel => {
          const thread = panel.params['threadId']
          return typeof thread === 'string' ? counts[thread] : undefined
        },
      }),
  })
}

/** A main thread tab, then t1, t2 and t3 on the left rail, t1 and t2 in a folder (`f<seq>`). */
const folded = () => {
  const main = Layouts.openPanel(emptyLayout, { kind: 'thread', params: { threadId: 'main' } })
  const railed = ['t1', 't2', 't3'].reduce(
    (current: Layout, threadId, index) => Layouts.openPanel(current, { kind: 'thread', params: { threadId }, to: { _tag: 'Dock', side: 'left', index } }),
    main,
  )
  const panelOf = (thread: string) => Object.values(railed.panels).find(panel => panel.params['threadId'] === thread)?.id ?? ''
  const folder = `f${railed.seq}`
  return { layout: Rails.apply(railed, { _tag: 'Fold', panel: panelOf('t2'), onto: panelOf('t1') }), folder, panelOf }
}

const restore = (layout: Layout) => LayoutMessage.Restored({ document: { version: documentVersion, layout, states: {} }, notice: '' })

describe('rail folders', () => {
  it.effect('draws a folder tile named after its first view with its views’ counts as one mixed pill, and opens it in place', () =>
    Effect.gen(function* () {
      yield* Effect.promise(RailPopoversChunk.fetch)
      const { layout, folder, panelOf } = folded()
      const s = yield* HtmlScene.make(host({ t1: { count: 2, tone: 'accent' }, t2: { count: 3, tone: 'danger' }, t3: { count: 1, tone: 'accent' } }), {})
      const tile = Locator.attr('data-wb-rail-folder', folder)
      s.resolve(LoadLayout, restore(layout))
        .expect(Locator.attr('data-wb-rail-item', panelOf('t1')))
        .toBeAbsent()
        .expect(Locator.attr('data-wb-rail-item', panelOf('t3')))
        .toExist()
        .expect(Locator.attr('data-wb-folder-label', folder))
        .toHaveText('Thread')
        .expect(Locator.inside(tile, Locator.attr('data-wb-badge', folder)))
        .toHaveText('5')
        .expect(Locator.inside(tile, Locator.attr('data-wb-badge-dot', 'danger')))
        .toExist()
        .click(tile)
        .mounted(RailPopoversChunk.mount, LayoutMessage.LoadedBody({ key: RailPopoversChunk.key }))
        .expect(tile)
        .toHaveAttribute('aria-expanded', 'true')
        .expect(Locator.attr('data-wb-folder-view'))
        .toHaveCount(2)
        .type(Locator.attr('data-wb-folder-name', folder), 'Reviews')
        .keydown(Locator.attr('data-wb-folder-name', folder), 'Enter')
        .expect(Locator.attr('data-wb-folder-label', folder))
        .toHaveText('Reviews')
        // t2 is shown (it was the last moved); a click shows t1, and the tile stays selected while one of its views shows.
        .click(Locator.attr('data-wb-folder-view', panelOf('t1')))
        .expect(tile)
        .toHaveAttribute('aria-expanded', 'false')
        .expect(tile)
        .toHaveAttribute('aria-selected', 'true')
    }),
  )

  it.effect('F2 opens the folder with its name field focused; Ungroup puts its views back on the rail', () =>
    Effect.gen(function* () {
      yield* Effect.promise(RailPopoversChunk.fetch)
      const { layout, folder, panelOf } = folded()
      const s = yield* HtmlScene.make(host({}), {})
      s.resolve(LoadLayout, restore(layout))
        .keydown(Locator.attr('data-wb-rail-folder', folder), 'F2')
        .mounted(RailPopoversChunk.mount, LayoutMessage.LoadedBody({ key: RailPopoversChunk.key }))
        .resolve(FocusSelector, LayoutMessage.FocusedElement())
        .expect(Locator.attr('data-wb-folder-name', folder))
        .toHaveValue('')
        .click(Locator.attr('data-wb-folder-ungroup', folder))
        .expect(Locator.attr('data-wb-rail-folder'))
        .toBeAbsent()
        .expect(Locator.attr('data-wb-rail-item', panelOf('t1')))
        .toExist()
        .expect(Locator.attr('data-wb-rail-item', panelOf('t2')))
        .toExist()
    }),
  )

  it.effect('the rail + lists the views it can add and opens one as the rail’s last item; New folder waits at the end', () =>
    Effect.gen(function* () {
      yield* Effect.promise(RailPopoversChunk.fetch)
      const { layout } = folded()
      const s = yield* HtmlScene.make(host({}), {})
      const rail = Locator.attr('data-wb-rail-item')
      s.resolve(LoadLayout, restore(layout))
        .expect(rail)
        .toHaveCount(2)
        .click(Locator.attr('data-wb-rail-add', 'left'))
        .mounted(RailPopoversChunk.mount, LayoutMessage.LoadedBody({ key: RailPopoversChunk.key }))
        // Notes, Counter and Usage open without params; a thread needs its id, so it is not offered.
        .expect(Locator.attr('data-wb-rail-add-kind'))
        .toHaveCount(3)
        .type(Locator.attr('data-wb-rail-add-search', 'left'), 'usa')
        .expect(Locator.attr('data-wb-rail-add-kind'))
        .toHaveCount(1)
        .click(Locator.attr('data-wb-rail-add-kind', 'usage'))
        .resolve(FocusSelector, LayoutMessage.FocusedElement())
        .expect(rail)
        .toHaveCount(3)
        .click(Locator.attr('data-wb-rail-add', 'left'))
        .click(Locator.attr('data-wb-rail-new-folder', 'left'))
        .resolve(FocusSelector, LayoutMessage.FocusedElement())
        .expect(rail)
        .toHaveCount(4)
        .expect(Locator.attr('data-wb-rail-folder'))
        .toHaveCount(2)
        // An empty folder is named "Folder" until a view is dropped in or it is renamed.
        .expect(Locator.inside(Locator.attr('data-wb-rail-folder', 'f8'), Locator.attr('data-wb-folder-label')))
        .toHaveText('Folder')
    }),
  )

  // Dogfood 2026-12-05 d-phone #12: New folder made a silent "Folder" and left the + open. It opens the new folder with
  // its name field focused, as Finder and iOS name a new folder at once.
  it.effect('New folder opens the new folder to be named', () =>
    Effect.gen(function* () {
      yield* Effect.promise(RailPopoversChunk.fetch)
      const s = yield* HtmlScene.make(host({}), {})
      s.resolve(LoadLayout, restore(folded().layout))
        .click(Locator.attr('data-wb-rail-add', 'left'))
        .mounted(RailPopoversChunk.mount, LayoutMessage.LoadedBody({ key: RailPopoversChunk.key }))
        .click(Locator.attr('data-wb-rail-new-folder', 'left'))
        .expectExact(FocusSelector.make({ selector: '#wb-folder-name-f7' }))
        .resolve(FocusSelector, LayoutMessage.FocusedElement())
        .expect(Locator.attr('data-wb-rail-add-popover', 'left'))
        .toBeAbsent()
        .expect(Locator.attr('data-wb-folder-name', 'f7'))
        .toHaveValue('')
    }),
  )

  it.effect('the rail + search matches the words a kind declares, not only its title (dogfood 2026-12-04 #10)', () =>
    Effect.gen(function* () {
      yield* Effect.promise(RailPopoversChunk.fetch)
      const s = yield* HtmlScene.make(host({}), {})
      s.resolve(LoadLayout, restore(folded().layout))
        .click(Locator.attr('data-wb-rail-add', 'left'))
        .mounted(RailPopoversChunk.mount, LayoutMessage.LoadedBody({ key: RailPopoversChunk.key }))
        .type(Locator.attr('data-wb-rail-add-search', 'left'), 'cost')
        .expect(Locator.attr('data-wb-rail-add-kind'))
        .toHaveCount(1)
        .expect(Locator.attr('data-wb-rail-add-kind', 'usage'))
        .toExist()
    }),
  )
})
