// @vitest-environment happy-dom
import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { AccessEndedMessage, AccessEndedNoDeps, ReloadPage } from '../src/web/access-ended.ts'

/**
 * A phone the installation no longer lets in (revoked, its invitation revoked or expired, or its own lifetime over) used
 * to reload to a blank page: the first dial is refused and nothing drew. This is the page it shows instead, and the one a
 * phone not let in yet shows, which must not read as an ending.
 */

describe('the page a refused relay device shows', () => {
  it.effect('an invitation guest reads that its access to the thread ended, and who to ask', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(AccessEndedNoDeps, { thread: 'th-1' })
      s.expect(HtmlLocator.role('heading', { name: 'Your access to this thread ended' })).toExist()
      s.expect(Locator.text('Ask the person who shared it for a new invitation')).toExist()
      s.expect(Locator.attr('id', 'access-ended')).toHaveAttribute('data-guest', 'true')
      s.expect(Locator.attr('data-access-action', 'reload')).toBeAbsent()
    }),
  )

  it.effect('the owner’s own device reads that it must pair again, with the command', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(AccessEndedNoDeps, {})
      s.expect(HtmlLocator.role('heading', { name: 'This device’s access ended' })).toExist()
      s.expect(Locator.text('notre pair')).toExist()
      s.expect(Locator.text('Your access to this thread ended')).toBeAbsent()
    }),
  )

  it.effect('a guest phone not approved yet is told to wait and reload, not that its access ended', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(AccessEndedNoDeps, { thread: 'th-1', waiting: true })
      s.expect(HtmlLocator.role('heading', { name: 'Waiting to be let in' })).toExist()
      s.expect(Locator.text('Your access to this thread ended')).toBeAbsent()
      s.expect(Locator.attr('id', 'access-ended')).toHaveAttribute('data-access', 'waiting')
      s.click(Locator.attr('data-access-action', 'reload'))
      s.expectExact(ReloadPage.make({}))
      s.resolve(ReloadPage, AccessEndedMessage.Reloading())
    }),
  )
})
