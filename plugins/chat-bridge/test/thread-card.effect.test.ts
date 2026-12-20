import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { CloseGuests, Message, Mount, ThreadCardNoDeps } from '../src/ui/thread-card.ts'

/**
 * The thread's Discord card under the composer (multiplayer M45, D116): with Discord guests off — the default — it draws
 * nothing, exactly as before; once the owner let guests in, it says what they may do and offers one way to stop.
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

  it.effect('says Discord guests can ask the agent, and Turn off stops admitting them in one call', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ThreadCardNoDeps, {})
      s.resolve(Mount, Message.Mounted({ thread: 't1' }))
      s.subscription('bridge-state:"t1"', Message.Loaded({ state: { pause: null, offer: null, guests: 'queue' } }))
      s.expect(Locator.attr('data-chat-guests', 'queue')).toHaveText(/ask the agent here as guests/u)
      s.expect(Locator.attr('data-chat-action', 'guests-off')).toHaveAttribute('data-tip', 'Stop admitting new Discord guests; revoke one in Share')
      s.click(Locator.attr('data-chat-action', 'guests-off'))
      s.expectExact(CloseGuests.make({ thread: 't1' }))
      s.resolve(CloseGuests, Message.GuestsClosed())
      s.expect(Locator.attr('data-chat-guests', 'queue')).toBeAbsent()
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
