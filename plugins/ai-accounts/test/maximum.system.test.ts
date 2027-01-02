import { it } from '@effect/vitest'
import { Effect } from 'effect'
import { notreCli, openLiveSession, platform, liveTimeout, seeText } from '@notrecode/web-plugin/testing'
import { addAccounts, readLimits } from './panel-accounts.ts'
const artifacts = new URL('../artifacts', import.meta.url).pathname
it.layer(platform, { excludeTestServices: true })(it => {
  it.effect(
    'account maximum on the card and in settings',
    () =>
      Effect.gen(function* () {
        const session = yield* openLiveSession(JSON.stringify([{ text: ['Hi.'] }]), { artifacts, env: { NOTRECODE_WEB_OWNER: '1' } })
        yield* addAccounts(session)
        yield* notreCli(session.home, ['accounts', 'update', 'claude-work', '--maximum-window', 'weekly', '--maximum-percent', '40'])
        for (const touch of [false, true])
          for (const colorScheme of ['light', 'dark'] as const) {
            const name = (touch ? 'phone' : 'desktop') + '-' + colorScheme
            const page = yield* session.open({ name, width: touch ? 390 : 1440, height: touch ? 844 : 900, touch, colorScheme })
            yield* readLimits(session)
            yield* Effect.promise(async () => {
              await page.reload()
              if (touch) await page.locator('#phone-nav-search').first().click()
              await page.locator('[data-account-chip="claude-work"]').click()
            })
            yield* seeText(page, '[data-account-card="claude-work"]', 'Up to 40%')
            yield* session.paths.shoot(page, `maximum/after-card-${name}.png`)
            yield* Effect.promise(async () => {
              await page.locator('[data-part="account-settings"]').click()
              await page.locator('[data-account-open="claude-work"]').first().click()
              await page.locator('[data-tab="settings"]').click()
              await page.locator('[data-maximum="weekly"]').scrollIntoViewIfNeeded()
            })
            yield* session.paths.shoot(page, `maximum/after-settings-${name}.png`)
            if (name === 'phone-dark') {
              yield* Effect.promise(async () => {
                const weekly = page.locator('[data-maximum="weekly"]')
                await weekly.fill('35')
                await page.locator('[data-save-maximum="weekly"]').click()
                await page.locator('[data-tab="usage"]').click()
              })
              yield* seeText(page, '[data-tab-panel="usage"]', 'Up to 35%')
            }
          }
      }),
    liveTimeout,
  )
})
