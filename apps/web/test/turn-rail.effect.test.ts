// @vitest-environment happy-dom
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import type { TurnSummary } from '@notrecode/threads/contracts'
import { railCountsOf, railMarksOf } from '@notrecode/threads/web/rail-marks'
import { PlaceCard, TurnRail, WatchTurns } from '@notrecode/threads/web/turn-rail-component'
import { RailTurns } from '@notrecode/threads/web/rail-buckets'

/**
 * DSH's minimap (owner round 3, r3-img14) over the whole thread (owner, 2026-12-22): the cards, the filter and the arrows,
 * without a browser. The marks come from `threads.turns` — one light row per turn — grouped by time; a scope keeps the
 * turns it matches.
 */

const turn = (name: string, index: number, summary: Partial<TurnSummary> = {}): TurnSummary => ({
  seq: index,
  at: 1_796_000_000_000 + index * 60_000,
  label: `Ask ${name}`,
  preview: `Answer ${name}`,
  state: 'answered',
  failed: false,
  question: false,
  ...summary,
})

const turns: ReadonlyArray<TurnSummary> = [turn('a', 1, { failed: true }), turn('b', 2, { state: 'edited' }), turn('c', 3, { question: true })]

const railOf = (scope: 'all' | 'edits' | 'errors' | 'questions' | 'users') => ({
  threadId: 't1',
  panel: 'p1',
  turnScope: scope,
  marks: railMarksOf({ turns, scope, failedLatest: false }),
  counts: railCountsOf(turns),
})

describe('the turn rail', () => {
  it.effect('one scope menu filters the rail, and the same rail can step through file edits', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(TurnRail, railOf('all'))
      s.expectMount(WatchTurns({}))
      s.expectMount(PlaceCard({}))
      s.expect(Locator.attr('data-turn-mark', 'turn-undefined')).toBeAbsent()
      s.expect(Locator.attr('data-turn-seq', '2')).toHaveAttribute('aria-label', 'Edited files: Ask b')
      s.expect(Locator.inside(Locator.attr('data-turn-seq', '2'), Locator.attr('data-part', 'turn-card'))).toHaveText('Edited filesAsk bAnswer b')
      // One filter control: the scope menu, wearing the filter icon (owner 2026-12-14), no separate toggle beside it.
      s.expect(Locator.attr('data-part', 'turn-filter')).toBeAbsent()
      s.expect(Locator.attr('data-part', 'turn-scopes')).toHaveText('All turns')
      // The filter icon alone, no chevron under it (owner 2026-12-19: "this icon doesnt need the down arrow").
      s.expect(Locator.inside(Locator.attr('data-part', 'turn-scopes'), Locator.attr('aria-hidden', 'true'))).toHaveCount(1)
      s.expect(Locator.attr('data-turn-seq', '2')).toHaveAttribute('aria-description', /2026/u)
      // One Tab stop for the rail: the mark in view carries it, every other mark is stepped to with the arrows.
      s.expect(Locator.attr('data-turn-seq', '1')).toHaveAttribute('tabindex', '0')
      s.expect(Locator.attr('data-turn-seq', '2')).toHaveAttribute('tabindex', '-1')
      // No turn in view yet: ↑ goes to the last, ↓ to the first.
      s.click(Locator.attr('data-part', 'turn-previous')).emitted({ _tag: 'Pressed', seq: 3 })
      s.click(Locator.attr('data-part', 'turn-next')).emitted({ _tag: 'Pressed', seq: 1 })
      // Each mark says which day it falls on, and the rail draws a rule where the day changes.
      s.expect(Locator.attr('data-turn-day', RailTurns.dayKey(turns[0]?.at ?? 0))).toExist()
    }),
  )

  it.effect('scope-specific arrows and cards use only matching turns', () =>
    Effect.gen(function* () {
      for (const [turnScope, seq] of [
        ['errors', 1],
        ['edits', 2],
        ['questions', 3],
      ] as const) {
        const s = yield* HtmlScene.make(TurnRail, railOf(turnScope))
        s.expectMount(WatchTurns({}))
        s.expectMount(PlaceCard({}))
        for (const item of turns) {
          const mark = s.expect(Locator.attr('data-turn-mark', `turn-${String(item.seq)}`))
          if (item.seq === seq) mark.toExist()
          else mark.toBeAbsent()
        }
        s.click(Locator.attr('data-part', 'turn-next')).emitted({ _tag: 'Pressed', seq })
      }
      const users = yield* HtmlScene.make(TurnRail, railOf('users'))
      users.expectMount(WatchTurns({}))
      users.expectMount(PlaceCard({}))
      users.expect(Locator.attr('data-part', 'turn-scopes')).toHaveText('User/Agent messages')
      users.expect(Locator.inside(Locator.attr('data-turn-seq', '2'), Locator.attr('data-part', 'turn-card'))).toHaveText('User messageAsk b')
    }),
  )

  it.effect('groups a long thread by time, and says how many turns a mark holds', () =>
    Effect.gen(function* () {
      // Forty turns across two days, one every half hour: over the rail's forty marks, so the finest slot that fits is a day.
      const many = Array.from({ length: 60 }, (_, index) => turn(`t${String(index)}`, index, { at: Date.UTC(2026, 11, 21, 9) + index * 20 * 60_000 }))
      const marks = railMarksOf({ turns: many, scope: 'all', failedLatest: false })
      assertAtMost(marks.length, 40)
      const s = yield* HtmlScene.make(TurnRail, { threadId: 't1', panel: 'p1', turnScope: 'all', marks, counts: railCountsOf(many) })
      s.expectMount(WatchTurns({}))
      s.expectMount(PlaceCard({}))
      // One mark for the thread's first slot, named with its first turn, and its card counts what it holds.
      s.expect(Locator.inside(Locator.attr('data-turn-mark', 'turn-0'), Locator.attr('data-part', 'turn-card'))).toHaveText(/turns[\s\S]*Ask t0/u)
    }),
  )
})

const assertAtMost = (value: number, most: number) => {
  if (value > most) throw new Error(`${String(value)} marks for a thread of sixty turns`)
}
