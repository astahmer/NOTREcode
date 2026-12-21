// @vitest-environment happy-dom
import { Html } from '@effect/ui/html'
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { describe, it } from '@effect/vitest'
import type { IslandParams } from '@notrecode/web-plugin'
import { Effect } from 'effect'
import { documentVersion, emptyLayout, Layouts } from '@notrecode/runtime-contracts/layout'
import { createRegistry } from '../src/ui/body.ts'
import { LayoutMessage, LayoutModel } from '../src/ui/model.ts'
import { LoadLayout, makeLayoutPart } from '../src/ui/update.ts'
import { makeLayoutView } from '../src/ui/view.ts'
import { emptyDocument, registerDemoKinds } from './ui-host.ts'

/**
 * DSH's working tab (owner round 12, r12-img3; owner 2026-12-16: no spinner anywhere): a panel the host calls busy keeps
 * its icon and wears a still accent ring at its corner, and the layout knows nothing of what made it busy.
 */

const host = (busy: ReadonlySet<string>, waiting: ReadonlySet<string> = new Set()) => {
  const registry = createRegistry<IslandParams>()
  registerDemoKinds(registry)
  registry.registerKind({ id: 'chat', title: 'Chat', icon: 'demo-chat-icon', instanceKey: 'threadId' })
  const part = makeLayoutPart({ registry, defaultDocument: emptyDocument })
  const view = makeLayoutView(registry)
  return Html.component({ name: 'BusyHost', model: LayoutModel, message: LayoutMessage }).make({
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
        busy: panel => busy.has(String(panel.params['threadId'])),
        waiting: panel => (waiting.has(String(panel.params['threadId'])) ? 'Needs your answer' : undefined),
      }),
  })
}

describe('busy tabs', () => {
  it.effect('draws a still ring on a busy tab and no ring on an idle one', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(host(new Set(['t1'])), {})
      const arranged = [{ threadId: 't1' }, { threadId: 't2' }].reduce((current, params) => Layouts.openPanel(current, { kind: 'thread', params }), emptyLayout)
      const panelOf = (thread: string) => Object.values(arranged.panels).find(panel => panel.params['threadId'] === thread)?.id ?? ''
      s.resolve(LoadLayout, LayoutMessage.Restored({ document: { version: documentVersion, layout: arranged, states: {} }, notice: '' }))
      const tab = (thread: string) => Locator.attr('data-wb-tab', panelOf(thread))
      s.expect(Locator.inside(tab('t1'), Locator.attr('data-wb-busy', panelOf('t1')))).toHaveAttribute('aria-label', 'Working')
      s.expect(Locator.attr('data-wb-busy', panelOf('t2'))).toBeAbsent()
      s.expect(tab('t2')).toExist()
      s.expect(Locator.inside(Locator.attr('data-wb-busy', panelOf('t1')), Locator.attr('data-wb-busy-ring'))).toExist()
    }),
  )

  it.effect('a busy tab keeps its own icon beside the ring', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(host(new Set(['t1'])), {})
      const arranged = Layouts.openPanel(emptyLayout, { kind: 'chat', params: { threadId: 't1' } })
      const panel = Object.values(arranged.panels)[0]?.id ?? ''
      s.resolve(LoadLayout, LayoutMessage.Restored({ document: { version: documentVersion, layout: arranged, states: {} }, notice: '' }))
      const busy = Locator.attr('data-wb-busy', panel)
      s.expect(Locator.inside(busy, Locator.attr('class', 'demo-chat-icon'))).toExist()
      s.expect(Locator.inside(busy, Locator.attr('data-wb-busy-ring'))).toExist()
    }),
  )

  it.effect('a tab waiting on the person draws the still waiting mark, never the busy ring, even while its turn is busy', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(host(new Set(['t1']), new Set(['t1'])), {})
      const arranged = Layouts.openPanel(emptyLayout, { kind: 'thread', params: { threadId: 't1' } })
      const panel = Object.values(arranged.panels)[0]?.id ?? ''
      s.resolve(LoadLayout, LayoutMessage.Restored({ document: { version: documentVersion, layout: arranged, states: {} }, notice: '' }))
      s.expect(Locator.inside(Locator.attr('data-wb-tab', panel), Locator.attr('data-wb-waiting', panel))).toHaveAttribute('aria-label', 'Needs your answer')
      s.expect(Locator.attr('data-wb-busy', panel)).toBeAbsent()
    }),
  )
})
