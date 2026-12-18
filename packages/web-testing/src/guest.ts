import type { Page } from '@playwright/test'
import { Effect } from 'effect'

/**
 * A named person's link binds to the first browser that opens it, which waits for the sharer with two words (multiplayer
 * D66). The proofs that are about something else let that browser in the way the sharer does: read the two words the page
 * shows and hand them to `approve` (the owner's `invites.approve`, or a click on Share's row).
 */
export const letGuestIn = Effect.fn('guest let in')(function* <E, R>(page: Page, approve: (code: string) => Effect.Effect<unknown, E, R>) {
  const words = page.locator('#guest-waiting [data-access-match]').first()
  yield* Effect.promise(() => words.waitFor({ state: 'visible', timeout: 30_000 }))
  const code = (yield* Effect.promise(() => words.getAttribute('data-access-match'))) ?? ''
  yield* approve(code)
})
