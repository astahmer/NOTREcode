// @vitest-environment happy-dom
import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import type { SourceStatus } from '../src/contracts.ts'
import { Effect } from 'effect'
import { pastSessionsPanel } from '../src/ui-metadata.ts'
import { EnableSource, IndexSource, LoadSources, SessionSourcesMessage, SessionSourcesNoDeps } from '../src/ui/session-sources.ts'

/** Past sessions' sources (owner r17-img11): one line per source with its switch, not a nested form per source. */

const status = (source: SourceStatus['source'], over: Partial<SourceStatus> = {}): SourceStatus => ({
  source,
  enabled: false,
  roots: [`/home/me/.${source}`],
  sessions: 0,
  lastIndexedAt: null,
  hint: '',
  ...over,
})

const row = (source: string) => Locator.attr('data-session-source-row', source)

describe('Past sessions › Sources', () => {
  it.effect('scene: one row per source with its switch; a switch enables it and the list reads again', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(SessionSourcesNoDeps, {})
      s.resolve(
        LoadSources,
        SessionSourcesMessage.Loaded({
          sources: [status('claude', { enabled: true, sessions: 42, lastIndexedAt: Date.UTC(2026, 11, 4, 18, 2) }), status('codex')],
        }),
      )
        .expect(Locator.attr('data-session-source-row'))
        .toHaveCount(2)
        .expect(Locator.inside(row('claude'), Locator.text('42 sessions · indexed 2026-12-04 18:02')))
        .toExist()
        .expect(Locator.inside(row('codex'), Locator.text('Off')))
        .toExist()
        // No nested form: no text field and no directory list inline.
        .expect(Locator.tag('input'))
        .toHaveCount(0)
        .expect(Locator.attr('data-source-switch', 'codex'))
        .toHaveAttribute('aria-checked', 'false')
        .click(Locator.attr('data-source-switch', 'codex'))
        .expectExact(EnableSource.make({ source: 'codex', enabled: true }))
        .resolve(EnableSource, SessionSourcesMessage.Changed())
        .expectExact(LoadSources)
        .resolve(LoadSources, SessionSourcesMessage.Loaded({ sources: [status('claude', { enabled: true }), status('codex', { enabled: true })] }))
        .expect(Locator.attr('data-source-switch', 'codex'))
        .toHaveAttribute('aria-checked', 'true')
        // An enabled source indexes from here, not from a terminal.
        .click(Locator.attr('data-source-index', 'codex'))
        .expectExact(IndexSource.make({ source: 'codex' }))
        .resolve(IndexSource, SessionSourcesMessage.Failed({ message: 'SessionsStorageFailure: the index is locked — retry' }))
        .expect(HtmlLocator.role('alert'))
        .toHaveText('SessionsStorageFailure: the index is locked — retry')
    }),
  )

  it('the panel takes no setting away from Settings, so Settings › Sessions still draws the sources in its form', () => {
    assert.notProperty(pastSessionsPanel, 'draws')
  })
})
