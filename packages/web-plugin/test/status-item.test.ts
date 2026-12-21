// @vitest-environment happy-dom
import { HtmlScene } from '@effect/ui/html/testing'
import { Subscription } from '@effect/ui'
import { Locator } from '@effect/ui/testing'
import { describe, it } from '@effect/vitest'
import type { StatusItem } from '@notrecode/runtime-contracts/ui'
import { Effect } from 'effect'
import { hoverIntent } from '../src/hover-intent.ts'
import { IslandEvents } from '../src/island.ts'
import { StatusItemMessage, statusItemComponent } from '../src/status-item.ts'

/** A plugin's status item on the web status bar (additions A7): its text from its query, a press its page command. */

const item: StatusItem = {
  _tag: 'StatusItem',
  plugin: 'watchtower',
  id: 'new',
  title: 'Watchtower',
  query: { operation: 'watchtower.diff', field: 'newCommits' },
  label: ['Watchtower · {count} new'],
  command: { command: 'page.panel.open', input: { kind: 'watchtower' } },
}

describe('a status item on the web status bar', () => {
  it.effect('draws nothing until its query answers a text, then the text, and a press runs its page command', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(statusItemComponent(item), {})
      s.expect(Locator.attr('data-status-item'))
        .toBeAbsent()
        .subscription('answers', StatusItemMessage.Answered({ text: 'Watchtower · 3 new', rows: [] }))
        .expect(Locator.attr('data-status-item', 'watchtower.new'))
        .toHaveText('Watchtower · 3 new')
        .click(Locator.attr('data-status-item', 'watchtower.new'))
        .emitted(IslandEvents.RunCommand({ command: 'panel.open', input: { kind: 'watchtower' } }))
        .subscription('answers', StatusItemMessage.Answered({ text: null, rows: [] }))
        .expect(Locator.attr('data-status-item'))
        .toBeAbsent()
    }),
  )

  it.effect('is plain text, not a button, when it runs nothing, and carries its tone', () =>
    Effect.gen(function* () {
      const { command: _command, ...silent } = item
      const s = yield* HtmlScene.make(statusItemComponent({ ...silent, tone: 'warning' }), {})
      s.subscription('answers', StatusItemMessage.Answered({ text: '⎇ main', rows: [] }))
        .expect(Locator.tag('button'))
        .toBeAbsent()
        .expect(Locator.attr('data-status-item', 'watchtower.new'))
        .toHaveAttribute('data-tone', 'warning')
    }),
  )

  it.effect('opens a hover card listing the rows its answer names, once the pointer rests on it', () =>
    Effect.gen(function* () {
      yield* hoverIntent.loadPreviewCard
      const s = yield* HtmlScene.make(statusItemComponent({ ...item, lines: 'lines' }), {})
      s.subscription('answers', StatusItemMessage.Answered({ text: '2 at work', rows: ['thread “Fix rail” running · 2m', 'thread “Docs” waiting · 5m'] }))
        .fire(Locator.attr('data-status-item', 'watchtower.new'), 'mouseenter')
        .expect(Locator.attr('data-status-card'))
        .toBeAbsent()
        .subscription(Subscription.keyOf('status-card-rest', 'card'), StatusItemMessage.Rested())
        .expect(Locator.attr('data-status-card', 'watchtower.new'))
        .toExist()
        .expect(Locator.attr('data-status-card-row'))
        .toHaveCount(2)
        .fire(Locator.attr('data-status-item', 'watchtower.new'), 'mouseleave')
        .subscription(Subscription.keyOf('status-card-linger', 'card'), StatusItemMessage.ClosedCard())
        .expect(Locator.attr('data-status-card'))
        .toBeAbsent()
    }),
  )
})
