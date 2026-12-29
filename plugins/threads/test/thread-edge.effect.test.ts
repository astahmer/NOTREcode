// @vitest-environment happy-dom
import { type Component, Subscription } from '@effect/ui'
import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { describe, it } from '@effect/vitest'
import { TextKit } from '@notrecode/runtime-contracts/text'
import type { ThreadBandView } from '@notrecode/runtime-contracts/thread-bands'
import { Effect } from 'effect'
import { lineCards, lineViews } from '../src/ui/line-views.ts'
import { ThreadEdge, ThreadEdgeEvents, ThreadEdgeMessage } from '../src/ui/thread-edge.ts'

/**
 * The buttons on the composer's top edge (plans/work/web-thread-ux.md RM-6): the way back to the newest message, which
 * counts the messages below, and what failed or needs the person by its name.
 */

const edge = Locator.attr('data-part', 'thread-edge')
const urgent = Locator.attr('id', 'urgent')
/** What a button shows: its whole words where the row has room, its short word on a phone and in a small pane. */
const shown = (button: Locator.Locator, word: 'long' | 'short') => Locator.inside(button, Locator.attr('data-word', word))
const said = (key: string) => Locator.attr('data-announced', key)
const band = (id: string, state: ThreadBandView['state'], text: string): ThreadBandView => ({ id, title: id, state, text })
const quiet = band('goals.goal', 'quiet', '1 goal paused')
const live = band('processes.processes', 'live', '1 process running')
const failed = band('checks.checks', 'failed', 'Checks failed')

/** Each case is its own thread: the page keeps what a thread's bands said last. */
const scene = (threadId: string, views: ReadonlyArray<ThreadBandView>, props: Partial<Component.Props<typeof ThreadEdge>> = {}) => {
  lineViews.of(threadId).publish(views)
  return HtmlScene.make(ThreadEdge, {
    threadId,
    away: true,
    fresh: 0,
    scroller: threadId,
    partial: false,
    own: false,
    going: '',
    working: '',
    open: false,
    bottomId: 'bottom',
    urgentId: 'urgent',
    bandId: 'band',
    edgeBands: [],
    controls: 'status',
    messages: null,
    back: null,
    ...props,
  })
}

describe("the composer's edge", () => {
  it.effect('back in the messages, one button goes to the newest and says how many are new to a screen reader', () =>
    Effect.gen(function* () {
      const s = yield* scene('e-new', [quiet, live], { fresh: 2, working: 'Working' })

      s.expect(edge).toHaveAttribute('data-away', '')
      // A row with room and a phone each draw their own words: here they are the same.
      s.expect(shown(Locator.attr('id', 'bottom'), 'long')).toHaveText('Newest')
      s.expect(shown(Locator.attr('id', 'bottom'), 'short')).toHaveText('Newest')
      s.expect(urgent).toBeAbsent()
      s.click(HtmlLocator.role('button', { name: 'Newest, 2 new since you scrolled up: back to the newest message' })).emitted(ThreadEdgeEvents.Returned())
    }),
  )

  it.effect('back in the messages, one press goes to the own last message; at the newest one it is away', () =>
    Effect.gen(function* () {
      const s = yield* scene('e-own', [], { own: true })
      const own = Locator.attr('data-part', 'thread-own')

      s.expect(shown(own, 'long')).toHaveText('Your last message')
      s.expect(shown(own, 'short')).toHaveText('Last sent')
      s.expect(own).toHaveAttribute('aria-label', 'Last sent: go to your last message')
      s.click(own).emitted(ThreadEdgeEvents.WentToOwn())
      s.props(current => ({ ...current, away: false }))
      s.expect(own).toBeAbsent()
      s.props(current => ({ ...current, away: true, own: false }))
      s.expect(own).toBeAbsent()
    }),
  )

  it.effect('a button the keyboard is on stays when the reader is back at the newest message, and goes once the focus leaves', () =>
    Effect.gen(function* () {
      const s = yield* scene('e-held', [], { own: true })
      const own = Locator.attr('data-part', 'thread-own')
      const bottom = Locator.attr('id', 'bottom')

      // Tab reaches the button; the reader's place then moves on to the newest message, which takes both buttons away.
      s.fire(own, 'focus', { focusVisible: true })
      s.props(current => ({ ...current, away: false }))
      s.expect(own).toExist()
      s.expect(bottom).toExist()
      s.expect(edge).toHaveAttribute('data-away', '')
      // The focus leaves the row: the draw follows the reader's place again.
      s.fire(edge, 'focusout', { within: false, disabled: false })
      s.expect(own).toBeAbsent()
      s.expect(bottom).toBeAbsent()
    }),
  )

  it.effect("a press's focus is not the keyboard's: a button pressed and done with goes with the reader's place", () =>
    Effect.gen(function* () {
      const s = yield* scene('e-pressed', [], { own: true })

      s.fire(Locator.attr('id', 'bottom'), 'focus', { focusVisible: false }).expectIgnored()
      s.props(current => ({ ...current, away: false }))
      s.expect(Locator.attr('id', 'bottom')).toBeAbsent()
      s.expect(Locator.attr('data-part', 'thread-own')).toBeAbsent()
    }),
  )

  it.effect('a jump under way says what it waits for, also when asked for at the newest message, and can be ended', () =>
    Effect.gen(function* () {
      const s = yield* scene('e-going', [], { own: true, away: false, going: 'Going to the message: waiting for the server' })

      s.expect(edge).toHaveAttribute('data-away', '')
      s.expect(Locator.attr('data-part', 'thread-going')).toHaveText('Going to the message: waiting for the server')
      s.expect(said('going')).toHaveText('Going to the message: waiting for the server')
      s.click(Locator.attr('id', 'bottom')).emitted(ThreadEdgeEvents.Returned())
    }),
  )

  it.effect('with nothing to count the button says Newest, and what the run does where nothing else shows it', () =>
    Effect.gen(function* () {
      const bottom = Locator.attr('id', 'bottom')
      const s = yield* scene('e-quiet', [])
      s.expect(shown(bottom, 'long')).toHaveText('Newest')
      s.expect(shown(bottom, 'short')).toHaveText('Newest')
      s.expect(bottom).toHaveAttribute('aria-label', 'Newest: back to the newest message')
      s.props(current => ({ ...current, working: 'Working' }))
      s.expect(shown(bottom, 'long')).toHaveText('Newest')
      s.expect(shown(bottom, 'short')).toHaveText('Working')
      s.expect(bottom).toHaveAttribute('aria-label', 'Working: back to the newest message')
      s.subscription(Subscription.keyOf('below', 'e-quiet'), ThreadEdgeMessage.Counted({ below: 3 }))
      s.expect(shown(bottom, 'short')).toHaveText('Newest')
      s.expect(bottom).toHaveAttribute('aria-label', 'Newest, 3 messages below: back to the newest message')
    }),
  )

  it.effect('what failed is named beside it and opens Status; what runs or is quiet is not', () =>
    Effect.gen(function* () {
      const s = yield* scene('e-failed', [quiet, live, failed])

      s.expect(shown(urgent, 'long')).toHaveText('Checks failed')
      s.expect(shown(urgent, 'short')).toHaveText('Failed')
      s.expect(urgent).toHaveAttribute('aria-label', 'Failed: Checks failed')
      s.expect(urgent).toHaveAttribute('aria-expanded', 'false')
      s.expect(urgent).toHaveAttribute('aria-controls', 'status')
      s.click(urgent).emitted(ThreadEdgeEvents.PressedStatus())
      s.keydown(urgent, 'Escape').expectIgnored()
    }),
  )

  it.effect('says how many need the person by the number of the thread’s line, and no number for one', () =>
    Effect.gen(function* () {
      const asks = (count: number): ThreadBandView => ({
        ...band('agent-loop.questions', 'needs', `${String(count)} ${count === 1 ? 'question' : 'questions'} to answer`),
        count,
      })
      const number = Locator.inside(urgent, Locator.attr('data-part', 'needs-count'))
      const seven = yield* scene('e-seven', [asks(7), quiet])
      seven.expect(number).toHaveText('7')
      seven.expect(shown(urgent, 'long')).toHaveText('7 questions to answer')
      seven.expect(shown(urgent, 'short')).toHaveText('Needs you')
      seven.expect(urgent).toHaveAttribute('aria-label', 'Needs you: 7 questions to answer')
      seven.subscription(Subscription.keyOf('said', 'e-seven'), ThreadEdgeMessage.Said({ views: [asks(6), quiet] }))
      seven.expect(number).toHaveText('6')
      seven.expect(urgent).toHaveAttribute('aria-label', 'Needs you: 6 questions to answer')

      const one = yield* scene('e-one', [asks(1)])
      one.expect(shown(urgent, 'short')).toHaveText('Needs you')
      one.expect(number).toBeAbsent()
      one.subscription(Subscription.keyOf('said', 'e-one'), ThreadEdgeMessage.Said({ views: [] }))
      one.expect(urgent).toBeAbsent()
    }),
  )

  it.effect('a listed live band stands as a static button at the newest message and away, with its icon, number, word and strip', () =>
    Effect.gen(function* () {
      const chip = (running: number): ThreadBandView => ({
        id: 'delegation.subagents',
        title: 'Subagents',
        state: 'live',
        text: `${String(running)} ${running === 1 ? 'subagent' : 'subagents'} running`,
        edge: { icon: 'users', text: `${String(running)} ${running === 1 ? 'subagent' : 'subagents'}`, strip: 'subagents' },
      })
      const atNewest = yield* scene('e-chip-new', [chip(3)], { away: false, edgeBands: ['delegation.subagents'] })
      atNewest.expect(edge).toHaveAttribute('data-chip', '')
      const button = Locator.attr('data-part', 'thread-band')
      atNewest.expect(button).toHaveAttribute('aria-label', '3 subagents running, open Status')
      atNewest.expect(shown(button, 'long')).toHaveText('3 subagents')
      atNewest.expect(shown(button, 'short')).toHaveText('subagents')
      atNewest.expect(Locator.inside(button, Locator.attr('data-part', 'band-count'))).toHaveText('3')
      atNewest.click(button).emitted(ThreadEdgeEvents.PressedBand({ opener: 'band-delegation.subagents', strip: 'subagents' }))
      atNewest.props(current => ({ ...current, away: true }))
      atNewest.expect(button).toExist()

      const one = yield* scene('e-chip-one', [chip(1)], { edgeBands: ['delegation.subagents'] })
      one.expect(shown(Locator.attr('data-part', 'thread-band'), 'long')).toHaveText('1 subagent')
      one.expect(shown(Locator.attr('data-part', 'thread-band'), 'short')).toHaveText('subagent')
      one.expect(Locator.attr('data-part', 'thread-band')).toHaveAttribute('aria-label', '1 subagent running, open Status')
    }),
  )

  it.effect('no band button when the band is unlisted, when none runs, or when only waiting', () =>
    Effect.gen(function* () {
      const chip = (running: number): ThreadBandView => ({
        id: 'delegation.subagents',
        title: 'Subagents',
        state: 'live',
        text: `${String(running)} running`,
        ...(running > 0 ? { edge: { icon: 'users', text: `${String(running)} subagents`, strip: 'subagents' } } : {}),
      })
      const unlisted = yield* scene('e-chip-unlisted', [chip(3)], { edgeBands: [] })
      unlisted.expect(Locator.attr('data-part', 'thread-band')).toBeAbsent()
      const waiting = yield* scene('e-chip-waiting', [chip(0)], { edgeBands: ['delegation.subagents'] })
      waiting.expect(Locator.attr('data-part', 'thread-band')).toBeAbsent()
    }),
  )

  it.effect('when what needs the person is up on a phone it takes the band button’s place and the chip yields', () =>
    Effect.gen(function* () {
      const subagents: ThreadBandView = {
        id: 'delegation.subagents',
        title: 'Subagents',
        state: 'live',
        text: '3 subagents running',
        edge: { icon: 'users', text: '3 subagents', strip: 'subagents' },
      }
      const s = yield* scene('e-chip-urgent', [failed, subagents], { edgeBands: ['delegation.subagents'] })
      s.expect(edge).toHaveAttribute('data-urgent', '')
      s.expect(Locator.attr('id', 'urgent')).toExist()
      s.expect(Locator.attr('data-part', 'thread-band')).toExist()
    }),
  )

  it.effect('each is announced once: that messages are new without the count, and what needs the person', () =>
    Effect.gen(function* () {
      const s = yield* scene('e-said', [failed], { fresh: 2 })

      s.expect(said('new')).toHaveText('New messages below')
      s.expect(said('urgent')).toHaveText('Checks failed')
      s.props(current => ({ ...current, fresh: 3 }))
      s.expect(said('new')).toHaveText('New messages below')
    }),
  )

  it.effect('at the newest message there is no way back to draw, and what failed stays for Focus panel only', () =>
    Effect.gen(function* () {
      const s = yield* scene('e-newest', [failed], { away: false })

      s.expect(Locator.attr('id', 'bottom')).toBeAbsent()
      s.expect(shown(urgent, 'long')).toHaveText('Checks failed')
      s.expect(said('new')).toHaveText('')
    }),
  )

  it.effect('Your messages stands there only where it is asked for, and Back names in its hint the message it returns to', () =>
    Effect.gen(function* () {
      const messages = Locator.attr('data-part', 'messages-open')
      const back = Locator.attr('data-part', 'jump-back')
      const s = yield* scene('e-jumps', [], { away: false })
      s.expect(messages).toBeAbsent()
      s.expect(back).toBeAbsent()

      const at = new Date(2026, 10, 20, 9, 41).getTime()
      s.props(current => ({ ...current, messages: { id: 'open', open: true, count: 14 }, back: { at, now: at + 60_000 } }))
      s.expect(messages).toHaveAttribute('aria-expanded', 'true')
      s.expect(shown(messages, 'long')).toHaveText('Your messages · 14')
      s.expect(shown(messages, 'short')).toHaveText('Sent')
      s.expect(messages).toHaveAttribute('aria-label', 'Sent: your messages, 14')
      s.click(messages).emitted(ThreadEdgeEvents.PressedMessages())
      s.expect(shown(back, 'long')).toHaveText('Back to where you were')
      s.expect(shown(back, 'short')).toHaveText('Go back')
      s.expect(back).toHaveAttribute('aria-label', 'Go back to where you were')
      s.expect(back).toHaveAttribute('data-tip', `The message of ${TextKit.time({ at })}`)
      s.click(back).emitted(ThreadEdgeEvents.PressedBack())
      s.props(current => ({ ...current, back: { at, now: at + 86_400_000 } }))
      s.expect(back).toHaveAttribute('data-tip', `The message of yesterday, ${TextKit.time({ at })}`)
    }),
  )

  it.effect('the count is short on screen and says since when to a screen reader', () =>
    Effect.gen(function* () {
      const bottom = Locator.attr('id', 'bottom')
      const s = yield* scene('e-full', [], { fresh: 160, partial: true })
      s.subscription(Subscription.keyOf('below', 'e-full'), ThreadEdgeMessage.Counted({ below: 182 }))
      s.expect(shown(bottom, 'long')).toHaveText('Newest')
      s.expect(bottom).toHaveAttribute('data-tip', 'Newest, at least 182 messages below, 160 new since you scrolled up: back to the newest message')
      s.expect(bottom).toHaveAttribute('aria-label', 'Newest, at least 182 messages below, 160 new since you scrolled up: back to the newest message')
      s.props(current => ({ ...current, partial: false }))
      s.subscription(Subscription.keyOf('below', 'e-full'), ThreadEdgeMessage.Counted({ below: 1 }))
      s.expect(bottom).toHaveAttribute('aria-label', 'Newest, 1 message below, 160 new since you scrolled up: back to the newest message')
      s.expect(said('new')).toHaveText('New messages below')
    }),
  )

  it.effect('a page not loaded is never counted as nothing, and no count is drawn at the newest message', () =>
    Effect.gen(function* () {
      const bottom = Locator.attr('id', 'bottom')
      const s = yield* scene('e-gap', [], { partial: true })
      s.expect(bottom).toHaveAttribute('aria-label', 'Newest, at least 1 message below: back to the newest message')
      s.expect(said('new')).toHaveText('')
      s.props(current => ({ ...current, away: false }))
      s.expect(bottom).toBeAbsent()
    }),
  )
})

describe("the composer's edge names a card's need beside a live band", () => {
  // A live band comes first in the line; the edge still names the card that needs the person, not nothing.
  it.effect('one live band and one card need: the edge shows the card need', () =>
    Effect.gen(function* () {
      const checksNeed: ThreadBandView = { id: 'other.checks', title: 'Checks', state: 'needs', text: 'Checks: 2 red' }
      lineCards.of('e-card-need').publish([checksNeed])
      const s = yield* scene('e-card-need', [live])
      s.expect(urgent).toHaveAttribute('aria-label', 'Needs you: Checks: 2 red')
    }),
  )
})
