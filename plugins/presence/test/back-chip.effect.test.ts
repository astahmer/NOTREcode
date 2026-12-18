// @vitest-environment happy-dom
import { Subscription } from '@effect/ui'
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { IslandEvents } from '@notrecode/web-plugin'
import { Effect, Fiber, Stream } from 'effect'
import { TestClock } from 'effect/testing'
import { backChip } from '../src/ui-metadata.ts'
import { BackChipMessage, BackChipNoDeps, Close, Configure, RestoreScroll } from '../src/ui/back-chip.ts'
import { type BackHeard, type BackMemory, type BackPlace, FollowBack } from '../src/ui/follow-back.ts'

/**
 * Back to where I was (M22): when a follow stops, whatever stopped it, the thread view it left the page on offers
 * "← Back to where I was" for 10 s; a press goes back to the thread and message the follower was at before following
 * (Here now's jump), a press anywhere else or the 10 s take it down. The memory is the page's own: never sent.
 */

const here: BackPlace = { thread: 't1', messageId: 'm-4', scrollTop: 640 }
const bare: BackPlace = { thread: 't1', messageId: null, scrollTop: 320 }

/** The memory after each of `heard`, from a page that follows no one. */
const after = (...heard: ReadonlyArray<BackHeard>): BackMemory => heard.reduce(FollowBack.next, FollowBack.empty)
const pressed = (place: BackPlace | null, at = 0): BackHeard => ({ _tag: 'Pressed', place, at })
const following = (who: string, focused: string, place: BackPlace | null = null, at = 100): BackHeard => ({ _tag: 'Following', who, place, focused, at })

describe('back to where I was: what the page remembers', () => {
  it('a follow started from an avatar remembers the place read at the press, and its stop offers it where the page is', () => {
    // Here now opens Ada's thread before following her: by then the page is on t2, so the press's place is the one kept.
    const memory = after(pressed(here), following('ada', 't2', { thread: 't2', messageId: 'm-9', scrollTop: 0 }))
    assert.deepStrictEqual(memory.saved, here)
    const stopped = FollowBack.next(memory, following('', 't2'))
    assert.deepStrictEqual(stopped.offer, { place: here, shownIn: 't2', id: 1 })
    assert.isNull(stopped.saved, 'one offer per follow')
  })

  it('a follow begun with no fresh press (a palette, a stale press) remembers the place as the follow begins', () => {
    assert.deepStrictEqual(after(following('ada', 't1', bare)).saved, bare)
    const stale = after(pressed(here, 0), following('ada', 't1', bare, FollowBack.pressMillis + 1))
    assert.deepStrictEqual(stale.saved, bare)
  })

  it('following someone else instead keeps the first place: the way back is to where the follower was', () => {
    const memory = after(pressed(here), following('ada', 't2'), following('bea', 't3', { thread: 't3', messageId: 'm-1', scrollTop: 0 }), following('', 't3'))
    assert.deepStrictEqual(memory.offer?.place, here)
    assert.strictEqual(memory.offer?.shownIn, 't3')
  })

  it('offers nothing when no place was saved, or the follow left the page on no thread', () => {
    assert.isNull(after(following('ada', 't2'), following('', 't2')).offer, 'no thread was in sight as the follow began')
    assert.isNull(after(pressed(here), following('ada', 't2'), following('', '')).offer, 'no thread view to draw it in')
    assert.isNull(after(following('', 't2')).offer, 'no follow, no stop')
  })

  it('a new follow takes the offer down; a close takes down only the offer it names', () => {
    const offered = after(pressed(here), following('ada', 't2'), following('', 't2'))
    assert.isNull(FollowBack.next(offered, following('bea', 't2')).offer)
    assert.isNotNull(FollowBack.next(offered, { _tag: 'Closed', id: 99 }).offer, 'an older offer’s close')
    assert.isNull(FollowBack.next(offered, { _tag: 'Closed', id: 1 }).offer)
  })

  it.effect('the offer stays up 10 s on the clock, and not a moment less', () =>
    Effect.gen(function* () {
      assert.strictEqual(FollowBack.offerMillis, 10_000)
      const timer = yield* Stream.runHead(FollowBack.expiry).pipe(Effect.forkChild)
      yield* TestClock.adjust('9999 millis')
      assert.isUndefined(timer.pollUnsafe(), 'still up at 9.999 s')
      yield* TestClock.adjust('1 millis')
      yield* Effect.yieldNow
      assert.isDefined(timer.pollUnsafe(), 'down at 10 s')
      yield* Fiber.interrupt(timer)
    }),
  )

  it('a press on the chip is the chip’s; a press anywhere else takes it down', () => {
    const chip = document.createElement('div')
    chip.setAttribute('data-presence', 'back-chip')
    const button = document.createElement('button')
    chip.append(button)
    const elsewhere = document.createElement('div')
    document.body.append(chip, elsewhere)
    try {
      assert.isFalse(FollowBack.outside(button))
      assert.isTrue(FollowBack.outside(elsewhere))
      assert.isTrue(FollowBack.outside(null))
    } finally {
      chip.remove()
      elsewhere.remove()
    }
  })
})

const anchor = Locator.attr('data-presence', 'back-chip')
const chip = Locator.attr('data-part', 'back-chip')

/** The thread view of `threadId`, hearing the page's `offer`. */
const view = (threadId: string, offer: { readonly place: BackPlace; readonly shownIn: string; readonly id: number } | null) =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(BackChipNoDeps, {})
    s.resolve(Configure, BackChipMessage.Configured({ threadId }))
    s.subscription(Subscription.keyOf('back-offers', threadId), BackChipMessage.Offered({ offer }))

    return s
  })

describe('back to where I was: the chip', () => {
  it('floats in the conversation’s row under the header, beside Present’s bar, so never over the composer', () => {
    assert.strictEqual(backChip.slot, 'thread.rail')
    assert.deepStrictEqual(backChip.before, ['core:rail'])
    assert.strictEqual(backChip.source.module, '@notrecode/presence/ui/back-chip')
  })

  it.effect('shows "← Back to where I was" in the thread view the follow stopped on, once a place was saved', () =>
    Effect.gen(function* () {
      const s = yield* view('t2', { place: here, shownIn: 't2', id: 1 })
      s.expect(chip).toHaveText('←Back to where I was')
      s.expect(chip).toHaveAttribute('aria-label', 'Back to where I was before following')
      s.expect(anchor).toHaveAttribute('role', 'status')
      // Another thread's view draws nothing: the offer is the page's, drawn where the page is.
      const other = yield* view('t9', { place: here, shownIn: 't2', id: 1 })
      other.expect(chip).toBeAbsent()
    }),
  )

  it.effect('is not shown when no place was saved', () =>
    Effect.gen(function* () {
      const s = yield* view('t2', null)
      s.expect(anchor).toHaveAttribute('hidden', '')
      s.expect(chip).toBeAbsent()
    }),
  )

  it.effect('a press returns to the thread and message the follower was at, and takes the offer down everywhere', () =>
    Effect.gen(function* () {
      const s = yield* view('t2', { place: here, shownIn: 't2', id: 1 })
      s.click(chip).emitted(
        IslandEvents.RunCommand({ command: 'thread.open', input: { threadId: 't1' } }),
        IslandEvents.RunCommand({ command: 'timeline.message.reveal', input: { messageId: 'm-4' } }),
      )
      s.expectHas(Close.make({ id: 1 })).resolve(Close, BackChipMessage.Closed())
      s.expect(chip).toBeAbsent()
    }),
  )

  it.effect('a thread with no message to name gets its scroll back instead', () =>
    Effect.gen(function* () {
      const s = yield* view('t2', { place: bare, shownIn: 't2', id: 2 })
      s.click(chip).emitted(IslandEvents.RunCommand({ command: 'thread.open', input: { threadId: 't1' } }))
      s.expectHas(RestoreScroll.make({ place: bare })).resolve(RestoreScroll, BackChipMessage.Closed())
      s.expectHas(Close.make({ id: 2 })).resolve(Close, BackChipMessage.Closed())
    }),
  )

  it.effect('the 10 s take it down', () =>
    Effect.gen(function* () {
      const s = yield* view('t2', { place: here, shownIn: 't2', id: 3 })
      s.subscription(Subscription.keyOf('back-expiry', 3), BackChipMessage.Expired())
      s.expect(chip).toBeAbsent()
      s.expectHas(Close.make({ id: 3 })).resolve(Close, BackChipMessage.Closed())
    }),
  )

  it.effect('a press anywhere else takes it down, and so does a new offer of none', () =>
    Effect.gen(function* () {
      const s = yield* view('t2', { place: here, shownIn: 't2', id: 4 })
      s.subscription(Subscription.keyOf('back-elsewhere', 4), BackChipMessage.PressedElsewhere())
      s.expect(chip).toBeAbsent()
      s.expectHas(Close.make({ id: 4 })).resolve(Close, BackChipMessage.Closed())
      const next = yield* view('t2', { place: here, shownIn: 't2', id: 5 })
      next.subscription(Subscription.keyOf('back-offers', 't2'), BackChipMessage.Offered({ offer: null }))
      next.expect(chip).toBeAbsent()
    }),
  )

  it.effect('at phone width the chip itself grows to a thumb’s 44 px', () =>
    Effect.gen(function* () {
      const s = yield* view('t2', { place: here, shownIn: 't2', id: 6 })
      const classOf = () => s.get(chip).attrs?.['class']
      const wide = classOf()
      s.mediaQuery('(max-width: 767px)', true)
      assert.notStrictEqual(classOf(), wide)
    }),
  )
})
