import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { Message, Mount, SetGuests, ThreadCardNoDeps } from '../src/ui/thread-card.ts'

/**
 * The thread's Discord card under the composer (multiplayer M45, D116): with Discord guests off — the default — it draws
 * nothing for someone who may not change them, exactly as before; once the owner let guests in, it says what they may
 * do. M50: who may share the thread gets the switch itself — Off, Comment, Ask the agent — in every state.
 */
describe('the Discord thread card', () => {
  it.effect('stays hidden on a mirrored thread whose guests are off', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ThreadCardNoDeps, {})
      s.resolve(Mount, Message.Mounted({ thread: 't1' }))
      s.subscription('bridge-state:"t1"', Message.Loaded({ state: { pause: null, offer: null, guests: 'off' } }))
      s.expect(Locator.attr('data-chat-guests', 'queue')).toBeAbsent()
      s.expect(Locator.attr('data-chat-bridge', 'guests')).toBeAbsent()
    }),
  )

  it.effect('says Discord guests can ask the agent, and Off stops admitting them in one call', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ThreadCardNoDeps, {})
      s.resolve(Mount, Message.Mounted({ thread: 't1' }))
      s.subscription('bridge-state:"t1"', Message.Loaded({ state: { pause: null, offer: null, guests: 'queue', guestsSwitch: true } }))
      s.expect(Locator.attr('data-chat-guests', 'queue')).toHaveText(/ask the agent here as guests/u)
      s.expect(Locator.attr('data-chat-guests-pick', 'queue')).toHaveAttribute('aria-checked', 'true')
      s.click(Locator.attr('data-chat-guests-pick', 'off'))
      s.expectExact(SetGuests.make({ thread: 't1', rights: 'off' }))
      s.resolve(SetGuests, Message.GuestsSet({ rights: 'off' }))
      s.expect(Locator.attr('data-chat-guests', 'queue')).toBeAbsent()
      s.expect(Locator.attr('data-chat-guests', 'off')).toHaveText(/Discord guests are off/u)
    }),
  )

  it.effect('offers the sharer the switch while guests are off, and Ask the agent turns them on in one call', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ThreadCardNoDeps, {})
      s.resolve(Mount, Message.Mounted({ thread: 't1' }))
      s.subscription('bridge-state:"t1"', Message.Loaded({ state: { pause: null, offer: null, guests: 'off', guestsSwitch: true } }))
      s.expect(Locator.attr('data-chat-bridge', 'guests')).toExist()
      s.expect(Locator.attr('data-chat-guests-pick', 'off')).toHaveAttribute('aria-checked', 'true')
      s.expect(Locator.attr('data-chat-guests-pick', 'comment')).toHaveAttribute('data-tip', /comment on the latest message/u)
      s.click(Locator.attr('data-chat-guests-pick', 'queue'))
      s.expectExact(SetGuests.make({ thread: 't1', rights: 'queue' }))
      s.resolve(SetGuests, Message.GuestsSet({ rights: 'queue' }))
      s.expect(Locator.attr('data-chat-guests', 'queue')).toHaveText(/ask the agent here as guests/u)
    }),
  )

  it.effect('shows someone who may not share only what guests may do, with no switch to press', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ThreadCardNoDeps, {})
      s.resolve(Mount, Message.Mounted({ thread: 't1' }))
      s.subscription('bridge-state:"t1"', Message.Loaded({ state: { pause: null, offer: null, guests: 'comment', guestsSwitch: false } }))
      s.expect(Locator.attr('data-chat-guests', 'comment')).toHaveText(/comment here as guests/u)
      s.expect(Locator.attr('data-chat-guests-pick', 'off')).toBeAbsent()
    }),
  )

  it.effect('keeps a catch-up offer and the guests line together', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ThreadCardNoDeps, {})
      s.resolve(Mount, Message.Mounted({ thread: 't1' }))
      s.subscription('bridge-state:"t1"', Message.Loaded({ state: { pause: null, offer: { through: 'm3', count: 2 }, guests: 'comment' } }))
      s.expect(Locator.attr('data-chat-bridge', 'offer')).toExist()
      s.expect(Locator.attr('data-chat-guests', 'comment')).toHaveText(/comment here as guests/u)
    }),
  )
})
