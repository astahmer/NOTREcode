// @vitest-environment happy-dom
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { BellMessage, Configure, Count, InboxBellNoDeps, rememberCounts } from '@notrecode/inbox/ui/bell'

/**
 * Owner r70 #3: the bell's pill came 1–2 s after the bell, once `inbox.counts` answered. The bell draws the counts this
 * device last saw with its first frame, and the answer replaces them, for this load and the next.
 */
describe('the bell’s first frame', () => {
  it.effect('wears the last counts before inbox.counts answers, then the answer, which the next load starts from', () =>
    Effect.gen(function* () {
      globalThis.localStorage.setItem(
        'notrecode.inbox.bell-counts',
        JSON.stringify({ unread: 40, forYou: 30, needsAction: 1, agents: 9 }),
      )
      const s = yield* HtmlScene.make(InboxBellNoDeps, {})
      s.resolve(Configure, BellMessage.Configured({ compact: true }))
        .expect(Locator.attr('data-badge', 'open-notifications'))
        .toHaveText('40')
        .resolve(Count, BellMessage.Counted({ unread: 3, forYou: 2, needsAction: 0, agents: 1 }))
        .expect(Locator.attr('data-badge', 'open-notifications'))
        .toHaveText('3')
      // The Count command keeps each answer it reads for the next load.
      yield* rememberCounts({ unread: 3, forYou: 2, needsAction: 0, agents: 1 })
      const next = yield* HtmlScene.make(InboxBellNoDeps, {})
      next
        .resolve(Configure, BellMessage.Configured({ compact: true }))
        .expect(Locator.attr('data-badge', 'open-notifications'))
        .toHaveText('3')
        .resolve(Count, BellMessage.Counted({ unread: 3, forYou: 2, needsAction: 0, agents: 1 }))
      globalThis.localStorage.removeItem('notrecode.inbox.bell-counts')
    }),
  )
})
