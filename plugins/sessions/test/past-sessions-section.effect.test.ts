import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import Island, { PastSessions, PastSessionsMessage, PastSessionsNoDeps, pastSessionsUrl, SearchSessions } from '../src/ui/past-sessions.ts'
import * as sessionsUi from '../src/ui-metadata.ts'

/**
 * Settings › Past sessions is the sessions plugin's own section (audit finding 3): listed while the plugin is on, drawn
 * by its `./ui/past-sessions` island. No address bar here, so two instances share nothing but the code.
 */

describe('the Past sessions panel is the sessions plugin’s own panel, and Settings keeps only its configuration', () => {
  it('is listed by the plugin as a rail panel drawn by its island, and contributes no Settings section of its own', () => {
    assert.deepInclude(sessionsUi.pastSessionsPanel, {
      _tag: 'PanelKind',
      plugin: 'sessions',
      id: 'past-sessions',
      title: 'Past sessions',
      rail: true,
      opensIn: 'main',
    })
    assert.deepStrictEqual(sessionsUi.pastSessionsPanel.source, { _tag: 'Island', module: '@notrecode/sessions/ui/past-sessions' })
    assert.notProperty(sessionsUi, 'pastSessionsSettingsSection')
    assert.strictEqual(Island.component, PastSessions)
  })

  it.effect('draws the shared panel page: the Past sessions header above the search', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(PastSessionsNoDeps, {}).pipe(Effect.map(s => s.resolve(pastSessionsUrl.reading, pastSessionsUrl.defaults)))
      s.expect(Locator.attr('data-panel-header', ''))
        .toExist()
        .expect(Locator.inside(Locator.attr('data-panel-header', ''), Locator.text('Past sessions')))
        .toExist()
        .expect(Locator.attr('id', 'past-sessions-search'))
        .toExist()
    }),
  )

  // Writing-plugins rule 7: the Settings dialog and a Settings tab are two instances; each keeps its own search.
  it.effect('two instances keep their own state: a failed search in one leaves the other’s empty page alone', () =>
    Effect.gen(function* () {
      const first = yield* HtmlScene.make(PastSessionsNoDeps, {}).pipe(Effect.map(s => s.resolve(pastSessionsUrl.reading, pastSessionsUrl.defaults)))
      const second = yield* HtmlScene.make(PastSessionsNoDeps, {}).pipe(Effect.map(s => s.resolve(pastSessionsUrl.reading, pastSessionsUrl.defaults)))
      first
        .type(Locator.attr('id', 'past-sessions-search'), 'checkout')
        .resolve(pastSessionsUrl.writing, undefined)
        .click(Locator.attr('data-action', 'search'))
        .resolve(SearchSessions, PastSessionsMessage.Failed({ message: 'boom' }))
      first.expect(HtmlLocator.role('alert')).toExist().expect(Locator.attr('id', 'past-sessions-empty')).toBeAbsent()
      second.expect(Locator.attr('id', 'past-sessions-empty')).toExist().expect(HtmlLocator.role('alert')).toBeAbsent()
    }),
  )
})
