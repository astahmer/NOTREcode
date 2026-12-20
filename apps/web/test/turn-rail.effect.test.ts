// @vitest-environment happy-dom
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { PlaceCard, TurnRail, WatchTurns } from '@notrecode/threads/web/turn-rail-component'

/** DSH's minimap (owner round 3, r3-img14): the cards, the filter and the arrows, without a browser. */

const turn = (id: string, kind: string, changed: boolean) => ({
  elementId: id,
  title: `Ask ${id}`,
  preview: `Answer ${id}`,
  kind,
  changed,
  question: id === 'c',
  failed: id === 'a',
  at: 1,
})

describe('the turn rail', () => {
  it.effect('one scope menu filters the rail, and the same rail can step through file edits', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(TurnRail, {
        threadId: 't1',
        panel: 'p1',
        turnScope: 'all',
        turns: [turn('a', 'Answered', false), turn('b', 'Edited files', true), turn('c', 'Ran commands', false)],
      })
      s.expectMount(WatchTurns({}))
      s.expectMount(PlaceCard({}))
      s.expect(Locator.attr('data-turn-mark', 'b')).toHaveAttribute('aria-label', 'Edited files: Ask b')
      s.expect(Locator.inside(Locator.attr('data-turn-mark', 'b'), Locator.attr('data-part', 'turn-card'))).toHaveText('Edited filesAsk bAnswer b')
      // One filter control: the scope menu, wearing the filter icon (owner 2026-12-14), no separate toggle beside it.
      s.expect(Locator.attr('data-part', 'turn-filter')).toBeAbsent()
      s.expect(Locator.attr('data-part', 'turn-scopes')).toHaveText('All turns')
      // The filter icon alone, no chevron under it (owner 2026-12-19: "this icon doesnt need the down arrow").
      s.expect(Locator.inside(Locator.attr('data-part', 'turn-scopes'), Locator.attr('aria-hidden', 'true'))).toHaveCount(1)
      s.expect(Locator.attr('data-turn-mark', 'b')).toHaveAttribute('aria-description', /1970/u)
      // No turn in view yet: ↑ goes to the last, ↓ to the first.
      s.click(Locator.attr('data-part', 'turn-previous')).emitted({ _tag: 'Pressed', elementId: 'c' })
      s.click(Locator.attr('data-part', 'turn-next')).emitted({ _tag: 'Pressed', elementId: 'a' })
    }),
  )

  it.effect('scope-specific arrows and cards use only matching turns', () =>
    Effect.gen(function* () {
      const turns = [turn('a', 'Error', false), turn('b', 'Edited files', true), turn('c', 'Asked a question', false)]
      for (const [turnScope, expected] of [
        ['errors', 'a'],
        ['edits', 'b'],
        ['questions', 'c'],
      ] as const) {
        const s = yield* HtmlScene.make(TurnRail, { threadId: 't1', panel: 'p1', turnScope, turns })
        s.expectMount(WatchTurns({}))
        s.expectMount(PlaceCard({}))
        for (const item of turns) {
          const mark = s.expect(Locator.attr('data-turn-mark', item.elementId))
          if (item.elementId === expected) mark.toExist()
          else mark.toBeAbsent()
        }
        s.click(Locator.attr('data-part', 'turn-next')).emitted({ _tag: 'Pressed', elementId: expected })
      }
      const users = yield* HtmlScene.make(TurnRail, { threadId: 't1', panel: 'p1', turnScope: 'users', turns })
      users.expectMount(WatchTurns({}))
      users.expectMount(PlaceCard({}))
      users.expect(Locator.attr('data-part', 'turn-scopes')).toHaveText('User/Agent messages')
      users.expect(Locator.inside(Locator.attr('data-turn-mark', 'b'), Locator.attr('data-part', 'turn-card'))).toHaveText('User messageAsk b')
    }),
  )
})
