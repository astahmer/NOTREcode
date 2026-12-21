import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { type ChangeRow, ConfigHistoryNoDeps, HistoryMessage, historyUrl, LoadHistory, Revert } from '../src/ui/history.ts'
import Island, { ConfigHistory } from '../src/ui/history.ts'
import * as configUi from '../src/ui-metadata.ts'

/**
 * Settings › History (owner 2026-12-07): the remembered settings changes, newest first and grouped by day, each with its
 * key, layer, before and after, who made it, and Revert as a new change. Fixed data here; the store is proved in
 * `config.test.ts`.
 */

const now = Date.UTC(2026, 11, 7, 15, 0)

const change = (id: string, over: Partial<ChangeRow> = {}): ChangeRow => ({
  id,
  key: 'server.port',
  scope: 'installation',
  before: 8080,
  after: 9090,
  at: Date.UTC(2026, 11, 7, 14, 2),
  by: { kind: 'human', id: 'mine' },
  via: 'set',
  revertedBy: null,
  revertable: true,
  ...over,
})

const changes: ReadonlyArray<ChangeRow> = [
  change('c3', { key: 'agent.model', scope: 'profile', profile: 'work', before: 'sonnet', after: 'opus', by: { kind: 'agent', id: 'agent:tuner' } }),
  {
    id: 'c2',
    key: 'backlog.enabled',
    scope: 'project',
    after: true,
    at: Date.UTC(2026, 11, 7, 13, 40),
    by: { kind: 'human', id: 'mine' },
    via: 'set',
    revertedBy: 'c4',
    revertable: false,
  },
  change('c1', { at: Date.UTC(2026, 11, 6, 9, 30) }),
]

const opened = HtmlScene.make(ConfigHistoryNoDeps, {}).pipe(
  Effect.map(s =>
    s
      .resolve(historyUrl.reading, historyUrl.defaults)
      .expectExact(LoadHistory.make({ key: '', layer: null }))
      .resolve(LoadHistory, HistoryMessage.Loaded({ changes: [...changes], now })),
  ),
)

describe('Settings › History', () => {
  it.effect('scene: changes group by day with their layer, before and after and who; Revert is a new change and the list reads again', () =>
    Effect.gen(function* () {
      const s = yield* opened
      s.expect(Locator.attr('data-history-day', '2026-12-07'))
        .toHaveText(/^Today/u)
        .expect(Locator.attr('data-history-day', '2026-12-06'))
        .toHaveText(/^Yesterday/u)
        .expect(Locator.inside(Locator.attr('data-change', 'c3'), Locator.attr('data-change-layer', 'profile')))
        .toHaveText('profile work')
        .expect(Locator.inside(Locator.attr('data-change', 'c3'), Locator.attr('data-value', 'before')))
        .toHaveText('sonnet')
        .expect(Locator.inside(Locator.attr('data-change', 'c3'), Locator.text('14:02:00 · agent agent:tuner')))
        .toExist()
        .expect(Locator.inside(Locator.attr('data-change', 'c2'), Locator.attr('data-value', 'before')))
        .toHaveText('not set')
        .expect(Locator.inside(Locator.attr('data-change', 'c2'), Locator.attr('data-change-state', 'reverted')))
        .toHaveText('Reverted')
        .click(Locator.inside(Locator.attr('data-change', 'c1'), HtmlLocator.role('button', { name: 'Revert server.port to 8080' })))
        .expectExact(Revert.make({ id: 'c1' }))
        .resolve(Revert, HistoryMessage.Reverted({ hint: 'Reverted server.port to 8080 (installation).' }))
        .expect(Locator.text('✓ Reverted server.port to 8080 (installation).'))
        .toExist()
        .expectExact(LoadHistory.make({ key: '', layer: null }))
        .resolve(LoadHistory, HistoryMessage.Loaded({ changes: [...changes], now }))
    }),
  )

  it.effect('scene: a layer filter is URL state and reads the history again; no match says so', () =>
    Effect.gen(function* () {
      const s = yield* opened
      s.click(HtmlLocator.role('button', { name: 'project' }))
        .resolve(historyUrl.writing, undefined)
        .expectExact(LoadHistory.make({ key: '', layer: 'project' }))
        .resolve(LoadHistory, HistoryMessage.Loaded({ changes: [], now }))
        .expect(Locator.text('No change matches these filters.'))
        .toExist()
        .click(HtmlLocator.role('button', { name: 'Clear filters' }))
        .resolve(historyUrl.writing, undefined)
        .expectExact(LoadHistory.make({ key: '', layer: null }))
        .resolve(LoadHistory, HistoryMessage.Loaded({ changes: [...changes], now }))
    }),
  )

  it.effect('scene: a failed revert names why and changes nothing on the list', () =>
    Effect.gen(function* () {
      const s = yield* opened
      s.click(Locator.inside(Locator.attr('data-change', 'c1'), HtmlLocator.role('button', { name: 'Revert server.port to 8080' })))
        .resolve(Revert, HistoryMessage.Failed({ message: 'server.port changed in config.json since that change, so it is left alone' }))
        .expect(HtmlLocator.role('alert'))
        .toHaveText('server.port changed in config.json since that change, so it is left alone')
        .expect(Locator.attr('data-change', 'c1'))
        .toExist()
    }),
  )

  it('is listed by the plugin as a rail panel drawn by its island, and is no Settings section any more', () => {
    assert.deepInclude(configUi.historyPanel, { _tag: 'PanelKind', plugin: 'config', id: 'history', title: 'History', rail: true, opensIn: 'main' })
    assert.deepStrictEqual(configUi.historyPanel.source, { _tag: 'Island', module: '@notrecode/config/ui/history' })
    assert.notProperty(configUi, 'historySettingsSection')
    assert.strictEqual(Island.component, ConfigHistory)
  })

  it.effect('draws the shared panel page: the History header above the changes', () =>
    Effect.gen(function* () {
      const s = yield* opened
      s.expect(Locator.attr('data-panel-header', ''))
        .toExist()
        .expect(Locator.inside(Locator.attr('data-panel-header', ''), Locator.text('History')))
        .toExist()
        .expect(Locator.attr('data-change', 'c1'))
        .toExist()
    }),
  )

  // Writing-plugins rule 7: the Settings dialog and a Settings tab are two instances; each keeps its own read.
  it.effect('two instances keep their own state: a failed read in one leaves the other’s list alone', () =>
    Effect.gen(function* () {
      const first = yield* HtmlScene.make(ConfigHistoryNoDeps, {}).pipe(Effect.map(s => s.resolve(historyUrl.reading, historyUrl.defaults)))
      const second = yield* opened
      first.resolve(LoadHistory, HistoryMessage.Failed({ message: 'boom' }))
      first.expect(HtmlLocator.role('alert')).toExist().expect(Locator.attr('data-change', 'c1')).toBeAbsent()
      second.expect(Locator.attr('data-change', 'c1')).toExist().expect(HtmlLocator.role('alert')).toBeAbsent()
    }),
  )
})
