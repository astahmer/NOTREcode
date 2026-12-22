// @vitest-environment happy-dom
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { defaultFilters, type UsageFilters } from '../src/ui/usage-model.ts'
import { LoadRequests, ReadInstance, UsageMessage, UsageNoDeps, UsageUrl, usageUrl } from '../src/ui/usage.ts'

/**
 * Two Usage panels, one in the sidebar and one in the main area (AGENTS.md, writing plugins rule 7). The kit's selects
 * find their trigger by DOM id, so a fixed `usage-purpose` in both made the main panel's "All purposes" open the
 * sidebar's list. Each panel suffixes its control ids with its own layout id, and keeps its own filters.
 */

const requestFilters = { outcome: '', search: '' } as const

/** A panel opened on its Requests tab with the window its own URL names. */
const opened = (scope: string, filters: UsageFilters = defaultFilters) =>
  Effect.map(HtmlScene.make(UsageNoDeps, {}), s =>
    s
      .resolve(ReadInstance, UsageMessage.Placed({ scope }))
      .resolve(usageUrl.reading, { ...usageUrl.defaults, ...filters, tab: 'requests' })
      .resolve(
        LoadRequests,
        UsageMessage.LoadedRequests({
          key: UsageUrl.requestsKey(filters, requestFilters, 0),
          requests: [],
          total: 0,
          outcomes: { succeeded: 0, failed: 0, aborted: 0 },
          titles: {},
          append: false,
          now: 0,
        }),
      ),
  )

describe('two Usage panels', () => {
  it.effect('each owns its control ids and its own window: the main panel changing its range leaves the sidebar on its own', () =>
    Effect.gen(function* () {
      const sidebar = yield* opened('p1')
      const main = yield* opened('p2', { ...defaultFilters, range: 'custom', from: '2026-12-01', to: '2026-12-05' })
      // The tabs and the body they control carry their own panel's id, never the other's.
      sidebar.expect(Locator.attr('id', 'usage-tab-requests--p1')).toHaveAttribute('aria-controls', 'usage-body--p1')
      sidebar.expect(Locator.attr('id', 'usage-body--p1')).toExist().expect(Locator.attr('id', 'usage-body')).toBeAbsent()
      main.expect(Locator.attr('id', 'usage-tab-requests--p2')).toHaveAttribute('aria-controls', 'usage-body--p2')
      // The main panel's custom window draws its own day fields; the sidebar keeps its seven days and draws none.
      main.expect(Locator.attr('data-usage-range', 'custom')).toHaveAttribute('aria-pressed', 'true')
      main.expect(Locator.attr('id', 'usage-from--p2')).toExist().expect(Locator.attr('id', 'usage-from')).toBeAbsent()
      sidebar.expect(Locator.attr('data-usage-range', '7d')).toHaveAttribute('aria-pressed', 'true')
      sidebar.expect(Locator.attr('id', 'usage-from--p1')).toBeAbsent()
    }),
  )

  it.effect('outside a panel the ids stay bare, so a link or a scene outside the layout keeps them', () =>
    Effect.gen(function* () {
      const s = yield* opened('')
      s.expect(Locator.attr('id', 'usage-tab-requests')).toHaveAttribute('aria-controls', 'usage-body').expect(Locator.attr('id', 'usage-body')).toExist()
    }),
  )
})
