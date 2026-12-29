// @vitest-environment happy-dom
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator, Story } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { LoadDashboard, LoadForecast, LoadQuota, ReadInstance, UsageMessage, UsageNoDeps, usageUrl } from '../src/ui/usage.ts'
import type { QuotaForecast } from '../src/usage-forecast-contracts.ts'
import { severalAccounts, singleAccounts } from '../ui/forecast-fixture.ts'

/**
 * Usage › Quota's Forecast view, which dshfiles had and NOTREcode's Usage page did not (owner, 2026-12-27; drawn again
 * from the question it answers, 2026-12-28). The forecasts are the model's own answers over a month of readings. The
 * view prints a moment in the zone, the language and the format of the machine it runs on, so `soon` expects it the same way.
 */

const hourly = new Intl.DateTimeFormat(undefined, { weekday: 'short', hour: 'numeric' })
const exact = new Intl.DateTimeFormat(undefined, { weekday: 'short', hour: 'numeric', minute: '2-digit' })

/** The moment that many hours after the forecast, as a pattern. Its minutes may show in a zone off the whole hour. */
const soon = (hours: number) => {
  const at = severalAccounts.now + hours * 3_600_000
  const [bare, minutes] = [hourly, exact].map(format => RegExp.escape(format.format(at).replaceAll(/\s/g, ' ')))

  return `(?:${bare}|${minutes})`
}

const settled = UsageMessage.FailedLoad({ part: 'dashboard', key: 'settled', message: '' })

const opened = (query: string, forecast: QuotaForecast) =>
  Effect.gen(function* () {
    globalThis.history.replaceState(null, '', `/?p.usage.tab=quota${query}`)
    const s = yield* HtmlScene.make(UsageNoDeps, {})
    s.resolve(ReadInstance, UsageMessage.Placed({ scope: '' }))
      .resolve(usageUrl.reading, Effect.runSync(usageUrl.read))
      .resolve(LoadForecast, UsageMessage.LoadedForecast({ forecast }))
    globalThis.history.replaceState(null, '', '/')

    return s
  })

describe('the quota forecast', () => {
  it.effect('answers per service: how long it lasts, its accounts as one pool of 100% each, and which to use now and next', () =>
    Effect.gen(function* () {
      const s = yield* opened('&p.usage.quotaView=forecast', severalAccounts)
      s.expect(Locator.attr('data-forecast-service', 'claude'))
        .toHaveText(
          new RegExp(
            `Claude lasts until ${soon(30)}, then is out for 32h and 25h later on.*3 accounts together: 190% of 300% used, at about 86% a day\\..*Use Claude Home now, then Claude Work from ${soon(9)}`,
          ),
        )
        .expect(Locator.attr('data-forecast-dry', String(severalAccounts.now + 30 * 3_600_000)))
        .toExist()
        .expect(Locator.attr('data-forecast-account', 'claude-home'))
        .toHaveText(/Claude HomeUse now.*27% a day; 12% would last to the reset/)
        .expect(Locator.attr('data-forecast-account', 'claude-work'))
        .toHaveText(new RegExp(`75% usedResets ${soon(100)}.*On its ownRuns out around ${soon(20)}`))
    }),
  )

  it.effect('says of a service that lasts only that, and names the accounts it could not count', () =>
    Effect.gen(function* () {
      const s = yield* opened('&p.usage.quotaView=forecast', severalAccounts)
      s.expect(Locator.attr('data-forecast-service', 'codex'))
        .toHaveText(/Codex lasts the next 7 days37% used, at about 11% a day.*No quota reading, so not counted: Codex Spare/)
        .expect(Locator.attr('data-forecast-account', 'codex-main'))
        .toHaveText(/37% used.*On its own55% by its reset/)
        .expect(Locator.attr('id', 'usage-quota-forecast'))
        .toHaveText(/No quota reported by its CLI, so not forecast: OpenCode Go/)
    }),
  )

  it.effect('with one account of a service, says until when it lasts and gives no advice where there is no choice', () =>
    Effect.gen(function* () {
      const s = yield* opened('&p.usage.quotaView=forecast', singleAccounts)
      s.expect(Locator.attr('data-forecast-service', 'claude')).toHaveText(new RegExp(`Claude lasts until ${soon(20)}, then is out for 3d 8h(?!.*Use Claude)`))
    }),
  )

  it.effect('when nothing is left now, names the first account to come back', () =>
    Effect.gen(function* () {
      const { now, services } = severalAccounts
      const dry = services.map(plan =>
        plan.kind === 'claude'
          ? { ...plan, segments: plan.segments.slice(3).map((segment, index) => (index === 0 ? { ...segment, start: now } : segment)) }
          : plan,
      )
      const s = yield* opened('&p.usage.quotaView=forecast', { ...severalAccounts, services: dry })
      s.expect(Locator.attr('data-forecast-service', 'claude')).toHaveText(
        new RegExp(`Claude is out until ${soon(62)}.*Claude Home is the first to come back, ${soon(62)}`),
      )
    }),
  )

  it.effect('says that the pace is unknown, instead of a service that lasts', () =>
    Effect.gen(function* () {
      const services = severalAccounts.services.map(plan => (plan.kind === 'codex' ? { ...plan, pacePerHour: null } : plan))
      const s = yield* opened('&p.usage.quotaView=forecast', { ...severalAccounts, services })
      s.expect(Locator.attr('data-forecast-service', 'codex')).toHaveText(/Codex has no known pace yet37% used\./)
    }),
  )

  it.effect('says when no account has a reading, and where to look', () =>
    Effect.gen(function* () {
      const accounts = (severalAccounts.accounts ?? []).filter(account => account.window === null)
      const services = severalAccounts.services.flatMap(plan => (plan.unread.length > 0 ? [{ ...plan, accounts: [], segments: [] }] : []))
      const s = yield* opened('&p.usage.quotaView=forecast', { ...severalAccounts, accounts, services })
      s.expect(Locator.text('No quota reading yet')).toExist().expect(Locator.text('Open AI accounts')).toExist()
    }),
  )

  it.effect('without the accounts plugin it says so, instead of showing no accounts', () =>
    Effect.gen(function* () {
      const s = yield* opened('&p.usage.quotaView=forecast', { ...severalAccounts, accounts: null, services: [] })
      s.expect(Locator.text('The AI accounts plugin does not answer; turn it on in Settings › Plugins to see a forecast.')).toExist()
    }),
  )

  it.effect('switching the view reads the forecast and keeps the view in the URL, in one panel only', () =>
    Effect.gen(function* () {
      globalThis.history.replaceState(null, '', '/?p.usage.tab=quota')
      const open = Effect.gen(function* () {
        const s = yield* Story.make(UsageNoDeps, {})
        s.resolve(ReadInstance, UsageMessage.Placed({ scope: '' })).resolve(usageUrl.reading, Effect.runSync(usageUrl.read))
        s.resolve(LoadQuota, UsageMessage.LoadedQuota({ accounts: [] })).resolve(LoadDashboard, settled)

        return s
      })
      const first = yield* open
      const second = yield* open
      first.send(UsageMessage.ChoseQuotaView({ view: 'forecast' }))
      assert.strictEqual(first.model.filters.quotaView, 'forecast')
      assert.strictEqual(second.model.filters.quotaView, 'accounts')
      first.resolve(usageUrl.writing, undefined).resolve(LoadForecast, UsageMessage.LoadedForecast({ forecast: severalAccounts }))
      assert.strictEqual(first.model.forecast?.accounts?.length, 6)
      globalThis.history.replaceState(null, '', '/')
    }),
  )
})
