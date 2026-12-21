import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import BrowsersIsland, { LoadSessions, Sessions, SessionsMessage, SessionsNoDeps } from '../src/ui/browsers.ts'
import TimerIsland, { LoadSession, Session, SessionMessage, SessionNoDeps } from '../src/ui/sign-out-timer.ts'
import { browsersSettingsSection, signOutTimerSettingsSection } from '../src/ui-metadata.ts'

/**
 * Settings › Sign-out timer and Settings › Signed-in browsers are web-auth's own sections (audit finding 3): the server
 * that signs a browser in also says when it signs out and which browsers are in, so the page carries neither view.
 */

describe('web-auth’s Settings sections', () => {
  it('are listed by web-auth and drawn by its islands, under the ids links already name', () => {
    assert.deepInclude(signOutTimerSettingsSection, { plugin: 'web-auth', id: 'session', category: 'people' })
    assert.deepStrictEqual(signOutTimerSettingsSection.source, { _tag: 'Island', module: '@notrecode/web-auth/ui/sign-out-timer' })
    assert.strictEqual(TimerIsland.component, Session)
    assert.deepInclude(browsersSettingsSection, { plugin: 'web-auth', id: 'sessions', category: 'people' })
    assert.deepStrictEqual(browsersSettingsSection.source, { _tag: 'Island', module: '@notrecode/web-auth/ui/browsers' })
    assert.strictEqual(BrowsersIsland.component, Sessions)
  })

  // Writing-plugins rule 7: the Settings dialog and a Settings tab are two instances; each keeps its own read.
  it.effect('two Signed-in browsers instances keep their own state: a failed read in one leaves the other’s list alone', () =>
    Effect.gen(function* () {
      const first = yield* HtmlScene.make(SessionsNoDeps, {})
      const second = yield* HtmlScene.make(SessionsNoDeps, {})
      first.resolve(LoadSessions, SessionsMessage.Failed({ message: 'boom' }))
      second.resolve(LoadSessions, SessionsMessage.Loaded({ sessions: [], current: null, elsewhere: [] }))
      first.expect(HtmlLocator.role('alert')).toExist().expect(Locator.attr('id', 'sessions-none')).toBeAbsent()
      second.expect(Locator.attr('id', 'sessions-none')).toExist().expect(HtmlLocator.role('alert')).toBeAbsent()
    }),
  )

  it.effect('two Sign-out timer instances keep their own state: one that knows no session leaves the other’s date alone', () =>
    Effect.gen(function* () {
      const first = yield* HtmlScene.make(SessionNoDeps, {})
      const second = yield* HtmlScene.make(SessionNoDeps, {})
      first.resolve(LoadSession, SessionMessage.Loaded({ id: '', who: '', expiresAt: 0 }))
      second.resolve(LoadSession, SessionMessage.Loaded({ id: 'mws-session', who: 'alice', expiresAt: Date.UTC(2026, 10, 30, 9, 0) }))
      first.expect(Locator.attr('id', 'session-unknown')).toExist()
      second.expect(Locator.attr('id', 'session-unknown')).toBeAbsent()
    }),
  )
})
