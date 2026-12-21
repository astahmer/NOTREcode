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
import { LoadLayout, makeLayoutPart } from '../src/ui/update.ts'
import { type BadgeCount, makeLayoutView } from '../src/ui/view.ts'
import { emptyDocument, registerDemoKinds } from './ui-host.ts'

/**
 * DSH's Inbox pill (owner round 9): a panel the host gives a count wears it on its rail item and its tab, `99+` past 99,
 * in its tone; a count of 0 or none draws nothing.
 */

/** The host's counts, by thread id: what the shell reads from each kind's badge query. */
const host = (counts: Readonly<Record<string, BadgeCount>>) => {
  const registry = createRegistry<IslandParams>()
  registerDemoKinds(registry)
  const part = makeLayoutPart({ registry, defaultDocument: emptyDocument })
  const view = makeLayoutView(registry)
  return Html.component({ name: 'BadgeHost', model: LayoutModel, message: LayoutMessage }).make({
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

/** Threads t1 and t2 as tabs of the main group, t3 and t4 as items of the left rail. */
const layout = (): Layout => {
  const opened = [{ threadId: 't1' }, { threadId: 't2' }].reduce(
    (current: Layout, params) => Layouts.openPanel(current, { kind: 'thread', params }),
    emptyLayout,
  )
  const railed = Layouts.openPanel(opened, { kind: 'thread', params: { threadId: 't3' }, to: { _tag: 'Dock', side: 'left', index: 0 } })
  return Layouts.openPanel(railed, { kind: 'thread', params: { threadId: 't4' }, to: { _tag: 'Dock', side: 'left', index: 1 } })
}

describe('count badges', () => {
  it.effect('draws the count on a rail item and a tab, 99+ past 99, in its tone, and nothing at 0', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(
        host({
          t1: { count: 3, tone: 'accent' },
          t2: { count: 0, tone: 'accent' },
          t3: { count: 140, tone: 'danger' },
          t4: { count: 7, tone: 'accent' },
        }),
        {},
      )
      const arranged = layout()
      const panelOf = (thread: string) => Object.values(arranged.panels).find(panel => panel.params['threadId'] === thread)?.id ?? ''
      s.resolve(LoadLayout, LayoutMessage.Restored({ document: { version: documentVersion, layout: arranged, states: {} }, notice: '' }))
      const pill = (thread: string) => Locator.attr('data-wb-badge', panelOf(thread))
      const tab = (thread: string) => Locator.attr('data-wb-tab', panelOf(thread))
      const railItem = (thread: string) => Locator.attr('data-wb-rail-item', panelOf(thread))
      s.expect(Locator.inside(tab('t1'), pill('t1'))).toHaveText('3')
      s.expect(pill('t2')).toBeAbsent()
      s.expect(Locator.inside(railItem('t3'), pill('t3'))).toHaveText('99+')
      s.expect(pill('t3')).toHaveAttribute('data-tone', 'danger')
      s.expect(Locator.inside(railItem('t4'), pill('t4'))).toHaveText('7')
    }),
  )
})

/**
 * A folder's badge (owner round 31, r31-img4; macOS Dock folders, iOS home-screen folders): one notifying view lends the
 * folder its own pill and tone; several draw one mixed pill, a dot per view in its tone before the total.
 */
describe('folder badges', () => {
  const folded = () => {
    const railed = layout()
    const withT5 = Layouts.openPanel(railed, { kind: 'thread', params: { threadId: 't5' }, to: { _tag: 'Dock', side: 'left', index: 2 } })
    const members = Object.values(withT5.panels).flatMap(panel => (['t3', 't4', 't5'].includes(String(panel.params['threadId'])) ? [panel.id] : []))
    return Rails.apply(withT5, { _tag: 'CreateFolder', side: 'left', name: 'Work', panels: members })
  }
  const scene = (counts: Readonly<Record<string, BadgeCount>>) =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(host(counts), {})

      const arranged = folded()
      s.resolve(LoadLayout, LayoutMessage.Restored({ document: { version: documentVersion, layout: arranged, states: {} }, notice: '' }))
      const folder = Layouts.docksOf(arranged).left.folders?.[0]?.id ?? ''
      return { s, pill: Locator.inside(Locator.attr('data-wb-rail-folder', folder), Locator.attr('data-wb-badge', folder)) }
    })

  it.effect("one notifying view: the folder wears that view's count and tone", () =>
    Effect.gen(function* () {
      const { s, pill } = yield* scene({ t4: { count: 5, tone: 'danger' } })
      s.expect(pill).toHaveText('5')
      s.expect(pill).toHaveAttribute('data-tone', 'danger')
      s.expect(Locator.inside(pill, Locator.attr('data-wb-badge-dot'))).toBeAbsent()
    }),
  )

  it.effect('several notifying views: one mixed pill, a dot per view in its tone, the total', () =>
    Effect.gen(function* () {
      const { s, pill } = yield* scene({ t3: { count: 2, tone: 'danger' }, t4: { count: 0, tone: 'accent' }, t5: { count: 4, tone: 'accent' } })
      s.expect(pill).toHaveAttribute('data-mixed', '')
      s.expect(pill).toHaveText('6')
      s.expect(Locator.inside(pill, Locator.attr('data-wb-badge-dot', 'danger'))).toExist()
      s.expect(Locator.inside(pill, Locator.attr('data-wb-badge-dot', 'accent'))).toExist()
    }),
  )
})
