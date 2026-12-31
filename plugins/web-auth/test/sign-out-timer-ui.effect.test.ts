// @vitest-environment happy-dom
import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { ExtendSession, LoadSession, SessionMessage, SessionNoDeps } from '../src/ui/sign-out-timer.ts'

/**
 * Settings › Session (tracker O13): when the browser in front of the page signs out, and two ways to push that out
 * (`web.extend`). The page's own stored session is the data here; the server's answer to an extension is the fixture, so
 * the case pins the words a person reads and the command each button runs.
 */

const button = (name: string) => HtmlLocator.role('button', { name })
const day = 24 * 60 * 60 * 1000
const start = Date.UTC(2026, 10, 29, 9, 0)
/** The same formatting the panel uses: one moment, in UTC, whatever the reader's timezone. */
const moment = (at: number) => new Date(at).toISOString().slice(0, 16).replace('T', ' ')
const loaded = (id: string, who: string, expiresAt: number) => SessionMessage.Loaded({ id, who, expiresAt })
const signsOutAt = (at: number) => Locator.text(`This browser signs out at ${moment(at)} UTC.`)

describe('Session on Effect UI', () => {
  it.effect('scene: the section says when this browser signs out, and a button extends it by a day', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(SessionNoDeps, {})
      s.resolve(LoadSession, loaded('mws-session', 'alice', start + day))
        .expect(Locator.text(`Signed in as alice. This browser signs out at ${moment(start + day)} UTC.`))
        .toExist()
        .expect(button('Extend by 7 days'))
        .toExist()
        .click(button('Extend by 1 day'))
        .expectExact(ExtendSession.make({ id: 'mws-session', days: 1 }))
        .resolve(ExtendSession, SessionMessage.Extended({ expiresAt: start + 2 * day }))
        .expect(signsOutAt(start + 2 * day))
        .toExist()
        .expect(Locator.text(`This browser now signs out at ${moment(start + 2 * day)} UTC.`))
        .toExist()
        .expect(button('Extend by 1 day'))
        .toExist()
    }),
  )

  it.effect('scene: a session stored before the page kept its id cannot be extended, and says how to fix that', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(SessionNoDeps, {})
      s.resolve(LoadSession, loaded('', '', 0))
        .expect(Locator.text('notre web sign-in', { exact: false }))
        .toExist()
        .expect(button('Extend by 1 day'))
        .toBeAbsent()
        .expect(button('Extend by 7 days'))
        .toBeAbsent()
    }),
  )

  it.effect('scene: a refused extension is an alert with the server’s own words, and the expiry it knew stays', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(SessionNoDeps, {})
      s.resolve(LoadSession, loaded('mws-session', 'alice', start + day))
        .click(button('Extend by 7 days'))
        .resolve(
          ExtendSession,
          SessionMessage.Failed({
            message:
              'WebFailure: extending a browser session to 7 days from now is past plugins.builtin.web-auth.config.sessionMaxDays (30 days); a person must approve',
          }),
        )
        .expect(HtmlLocator.role('alert'))
        .toHaveText(
          'WebFailure: extending a browser session to 7 days from now is past plugins.builtin.web-auth.config.sessionMaxDays (30 days); a person must approve',
        )
        .expect(signsOutAt(start + day))
        .toExist()
    }),
  )
})
