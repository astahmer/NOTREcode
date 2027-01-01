// @vitest-environment happy-dom
import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { LoadSession, SessionMessage, SessionNoDeps } from '../src/ui/sign-out-timer.ts'

/**
 * Settings › Session while its read is pending. `LoadSession` reads the stored session and this browser's own row of
 * `web.sessions`, so there is a moment between the panel opening and the answer. In it the section must say it is
 * reading, not tell a signed-in person how to sign in again; and the extension note must name the server's longest
 * session instead of a number this page made up.
 */

const button = (name: string) => HtmlLocator.role('button', { name })

const note =
  'Keeps this browser signed in. Past the Sign-out timer setting, a person on the server approves it first; an ended session cannot be extended.'

describe('Session on Effect UI while its read is pending', () => {
  it.effect('scene: while the stored session is read, no sign-in instructions show', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(SessionNoDeps, {})
      s.expect(Locator.attr('id', 'session-unknown')).toBeAbsent()
      s.expect(Locator.attr('id', 'session-reading')).toHaveAttribute('aria-label', 'Reading this browser’s session…')
      s.resolve(LoadSession, SessionMessage.Loaded({ id: 'mws-session', who: 'alice', expiresAt: Date.UTC(2026, 10, 30, 9, 0) }))
      s.expect(Locator.attr('id', 'session-reading')).toBeAbsent()
      s.expect(button('Extend by 1 day')).toExist()
      s.expect(button('Extend by 7 days')).toExist()
    }),
  )

  it.effect('the extension note names no fixed number of days', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(SessionNoDeps, {})
      s.resolve(LoadSession, SessionMessage.Loaded({ id: 'mws-session', who: 'alice', expiresAt: Date.UTC(2026, 10, 30, 9, 0) }))
      s.expect(Locator.attr('id', 'session-note')).toHaveText(note)
    }),
  )

  it.effect('a failed read says why, and nothing still says the session is being read', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(SessionNoDeps, {})
      s.resolve(LoadSession, SessionMessage.Failed({ message: 'boom' }))
      s.expect(HtmlLocator.role('alert')).toHaveText(/^Couldn’t read this browser’s session\. Nothing was changed\.\s*Boom\.\s*Retry$/u)
      s.expect(Locator.attr('id', 'session-reading')).toBeAbsent()
      s.expect(Locator.attr('id', 'session-unknown')).toBeAbsent()
      s.click(HtmlLocator.role('button', { name: 'Retry' })).expectExact(LoadSession.make({}))
      s.expect(Locator.attr('id', 'session-reading')).toExist()
      s.resolve(LoadSession, SessionMessage.Failed({ message: 'boom' }))
    }),
  )
})
