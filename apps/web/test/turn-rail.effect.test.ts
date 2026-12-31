// @vitest-environment happy-dom
import { Menu, MenuEvents } from '@effect/ui-kit'
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import type { TurnSummary } from '@notrecode/threads/contracts'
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
  work: null,
  ...summary,
})

const turns: ReadonlyArray<TurnSummary> = [turn('a', 1, { failed: true }), turn('b', 2, { state: 'edited' }), turn('c', 3, { question: true })]

const railOf = (scope: 'all' | 'edits' | 'errors' | 'questions' | 'users') => ({
  threadId: 't1',
  panel: 'p1',
  turnScope: scope,
  turns,
  failedLatest: false,
  rowSuffix: '',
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
      s.click(Locator.attr('data-part', 'turn-previous')).emitted({ _tag: 'Reached' }).emitted({ _tag: 'Pressed', seq: 3 })
      const fresh = yield* HtmlScene.make(TurnRail, railOf('all'))
      fresh.expectMount(WatchTurns({}))
      fresh.expectMount(PlaceCard({}))
      fresh.click(Locator.attr('data-part', 'turn-next')).emitted({ _tag: 'Reached' }).emitted({ _tag: 'Pressed', seq: 1 })
      // Each mark says which day it falls on, and the rail draws a rule where the day changes.
      s.expect(Locator.attr('data-turn-day', RailTurns.dayKey(turns[0]?.at ?? 0))).toExist()
    }),
  )

  it.effect('a card says how long the agent worked on its own, what it did and its last words, not only that a call failed', () =>
    Effect.gen(function* () {
      const night = turn('n', 1, { failed: true, state: 'edited', preview: 'I start with the mails' })
      const work = { id: 'end', seq: 9, until: night.at + 10 * 3_600_000, messages: 300, failures: 5, edits: 30, last: 'The night is done' }
      const cardOf = function* (scope: 'all' | 'users', failedLatest: boolean) {
        const s = yield* HtmlScene.make(TurnRail, { ...railOf(scope), turns: [{ ...night, work }], failedLatest })
        s.expectMount(WatchTurns({}))
        s.expectMount(PlaceCard({}))

        return s.expect(Locator.inside(Locator.attr('data-turn-seq', '1'), Locator.attr('data-part', 'turn-card')))
      }
      // The first mark of the thread also names its day, in the machine's language.
      // The message and its answer first, then the work: how long, from when to when, what it did.
      const after = String.raw`\D*\d+\D*Ask nI start with the mails`
      const did = String.raw`\d+:\d\d.* – \d+:\d\d.*30 file edits · 5 failed tool callsThe night is done$`
      ;(yield* cardOf('all', false)).toHaveText(new RegExp(`^User message${after}Agent worked 10 hours${did}`, 'u'))
      ;(yield* cardOf('all', true)).toHaveText(new RegExp(`^User message${after}Error after 10 hours${did}`, 'u'))
      ;(yield* cardOf('users', false)).toHaveText(/^User message\D*\d+\D*Ask n$/u)
    }),
  )

  it.effect('the filter’s last row opens the list of the person’s messages', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(TurnRail, railOf('all'))
      s.expectMount(WatchTurns({}))
      s.expectMount(PlaceCard({}))
      // A hand on the rail asks once for the words its cards show.
      s.click(Locator.attr('data-part', 'turn-scopes')).emitted({ _tag: 'Reached' })
      s.expect(Locator.attr('data-part', 'turn-messages')).toHaveText(/^Your messages…/u)
      s.childEmit(Menu, 'turn-scopes', MenuEvents.Picked({ value: 'messages' })).emitted({ _tag: 'OpenedMessages' })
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
        s.click(Locator.attr('data-part', 'turn-next')).emitted({ _tag: 'Reached' }).emitted({ _tag: 'Pressed', seq })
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
      assertAtMost(RailTurns.groupsOf(many).length, 40)
      // A second panel of the same thread names its rows apart, and its marks point at its own.
      const s = yield* HtmlScene.make(TurnRail, { ...railOf('all'), turns: many, rowSuffix: '--p2' })
      s.expectMount(WatchTurns({}))
      s.expectMount(PlaceCard({}))
      // One mark for the thread's first slot, named with its first turn, and its card counts what it holds.
      s.expect(Locator.inside(Locator.attr('data-turn-mark', 'turn-0--p2'), Locator.attr('data-part', 'turn-card'))).toHaveText(/turns[\s\S]*Ask t0/u)
    }),
  )

  // Owner, 2026-12-27: quick presses met the turn they had just asked for, since the turn in view is read a scroll later.
  it.effect('each press of ↑ goes one turn further, also before the scroll is read', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(TurnRail, railOf('all'))
      s.expectMount(WatchTurns({}))
      s.expectMount(PlaceCard({}))
      const previous = Locator.attr('data-part', 'turn-previous')
      s.click(previous).emitted({ _tag: 'Reached' }).emitted({ _tag: 'Pressed', seq: 3 })
      s.click(previous).emitted({ _tag: 'Pressed', seq: 2 })
      s.click(previous).emitted({ _tag: 'Pressed', seq: 1 })
    }),
  )

  it.effect('older turns that arrive while a hand is in the rail change no mark, and the marks regroup once it is gone', () =>
    Effect.gen(function* () {
      const start = Date.UTC(2026, 11, 21, 9)
      // Three hundred turns two minutes apart, of which the page first has the newest sixty: finer marks than the whole draws.
      const whole = Array.from({ length: 300 }, (_, index) => turn(`t${String(index)}`, index + 1, { at: start + index * 2 * 60_000 }))
      const late = whole.slice(240)
      const s = yield* HtmlScene.make(TurnRail, { ...railOf('all'), turns: late })
      s.expectMount(WatchTurns({}))
      s.expectMount(PlaceCard({}))
      const drawn = RailTurns.groupsOf(late).map(group => group.first)
      const marks = Locator.attr('data-part', 'turn-card')
      const mark = drawn[5]
      if (mark === undefined) throw new Error('the late turns draw six marks')

      s.mounted(WatchTurns, { _tag: 'Held' }).emitted({ _tag: 'Reached' })
      s.props(props => ({ ...props, turns: [...whole, turn('new', 301, { at: start + 301 * 2 * 60_000 })] }))
      s.expect(marks).toHaveCount(drawn.length)
      for (const first of drawn) s.expect(Locator.attr('data-turn-seq', String(first.seq))).toExist()
      s.expect(Locator.inside(Locator.attr('data-turn-seq', String(mark.seq)), marks)).toHaveText(new RegExp(mark.label, 'u'))
      s.click(Locator.attr('data-turn-seq', String(mark.seq))).emitted({ _tag: 'Pressed', seq: mark.seq })
      // The arrows step over the marks drawn, not over those to come.
      s.click(Locator.attr('data-part', 'turn-next')).emitted({ _tag: 'Pressed', seq: 241 })

      // Another scope is the person's own choice: its marks are the whole thread's.
      s.props(props => ({ ...props, turnScope: 'users' }))
      s.expect(Locator.attr('data-turn-seq', '1')).toExist()
      s.props(props => ({ ...props, turnScope: 'all' }))
      s.expect(Locator.attr('data-turn-seq', '1')).toBeAbsent()

      s.mounted(WatchTurns, { _tag: 'Released' })
      s.expect(Locator.attr('data-turn-seq', '1')).toExist()
    }),
  )
})

const assertAtMost = (value: number, most: number) => {
  if (value > most) throw new Error(`${String(value)} marks for a thread of sixty turns`)
}
