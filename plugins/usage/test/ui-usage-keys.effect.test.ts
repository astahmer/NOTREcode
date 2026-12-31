// @vitest-environment happy-dom
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { defaultFilters, type UsageFilters } from '../src/ui/usage-model.ts'
import { LoadDashboard, LoadQuota, LoadRequests, LoadRuns, ReadInstance, UsageMessage, UsageNoDeps, UsageUrl, usageUrl } from '../src/ui/usage.ts'
import { usageShowEvent } from '../src/ui-metadata.ts'

/**
 * The t3code keymap's usage chords run `page.usage.show`, a page event naming the focused panel: only the Usage page
 * drawn in that panel changes what it shows.
 */

const requestFilters = { outcome: '', search: '' } as const

const loadedRequests = (filters: UsageFilters) =>
  UsageMessage.LoadedRequests({
    key: UsageUrl.requestsKey(filters, requestFilters, 0),
    requests: [],
    total: 0,
    outcomes: { succeeded: 0, failed: 0, aborted: 0 },
    titles: {},
    append: false,
    now: 0,
  })

/** A panel opened on its Requests tab. */
const opened = (scope: string) =>
  Effect.map(HtmlScene.make(UsageNoDeps, {}), s =>
    s
      .resolve(ReadInstance, UsageMessage.Placed({ scope }))
      .resolve(usageUrl.reading, { ...usageUrl.defaults, tab: 'requests' })
      .resolve(LoadRequests, loadedRequests(defaultFilters)),
  )

describe('page.usage.show', () => {
  it.effect('limits shows the Quota tab of the named panel only', () =>
    Effect.gen(function* () {
      const named = yield* opened('p2')
      const other = yield* opened('p1')
      named.fireCustomEvent(usageShowEvent, { detail: { panel: 'p2', choice: 'limits' } })
      other.fireCustomEvent(usageShowEvent, { detail: { panel: 'p2', choice: 'limits' } })
      named
        .resolve(usageUrl.writing, undefined)
        .resolve(LoadQuota, UsageMessage.LoadedQuota({ accounts: [] }))
        .resolve(LoadDashboard, UsageMessage.FailedLoad({ part: 'dashboard', key: 'settled', message: '' }))
        .expect(Locator.attr('data-tab', 'quota'))
        .toExist()
      other.expectNone().expect(Locator.attr('data-tab', 'requests')).toExist()
    }),
  )

  it.effect('quarter picks the last 90 days, a window the range buttons offer too', () =>
    Effect.gen(function* () {
      const s = yield* opened('')
      s.fireCustomEvent(usageShowEvent, { detail: { panel: 'p9', choice: 'quarter' } })
        .resolve(usageUrl.writing, undefined)
        .resolve(LoadRequests, loadedRequests({ ...defaultFilters, range: '90d' }))
        .expect(Locator.attr('data-usage-range', '90d'))
        .toHaveAttribute('aria-pressed', 'true')
    }),
  )

  it.effect('tokens goes back to the overview measuring tokens', () =>
    Effect.gen(function* () {
      const s = yield* opened('p1')
      s.fireCustomEvent(usageShowEvent, { detail: { panel: 'p1', choice: 'tokens' } })
        .resolve(usageUrl.writing, undefined)
        .resolve(LoadDashboard, UsageMessage.FailedLoad({ part: 'dashboard', key: 'settled', message: '' }))
        .resolve(LoadRuns, UsageMessage.LoadedRuns({ key: UsageUrl.dashboardKey(defaultFilters), stats: { sampled: 0, rows: [] } }))
        .expect(Locator.attr('data-tab', 'overview'))
        .toExist()
    }),
  )
})
