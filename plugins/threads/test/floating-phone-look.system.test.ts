import { assert, describe, it } from '@effect/vitest'
import { Clock, Effect } from 'effect'
import type { Page } from '@playwright/test'
import { notreCli, openSession, openSettings, platform, seeGone, seeVisible, settingsTab, type Viewport } from '@notrecode/web-plugin/testing'

const phone: Viewport = { name: 'phone', width: 390, height: 844, colorScheme: 'dark', touch: true }
const desktop: Viewport = { name: 'desktop', width: 1280, height: 800, colorScheme: 'dark' }
const artifacts = `${import.meta.dirname}/../artifacts`
const setting = 'web.floatingPhoneLook'

/** How every element a computer's page shows is drawn, once two reads in a row agree. */
const drawn = (page: Page) =>
  Effect.promise(async () => {
    const read = () =>
      page.evaluate(() =>
        [...document.body.querySelectorAll('*')].flatMap(node => {
          const box = node.getBoundingClientRect()
          if (box.width === 0 || box.height === 0) return []
          const style = getComputedStyle(node)
          const rules = [
            style.color,
            style.backgroundColor,
            style.font,
            style.padding,
            style.border,
            style.borderRadius,
            style.boxShadow,
            style.overflow,
            style.textTransform,
          ]
          return [`${node.tagName}#${node.id} ${[box.x, box.y, box.width, box.height].map(Math.round).join(' ')} ${rules.join(' | ')}`]
        }),
      )
    let last = await read()
    await page.waitForLoadState('networkidle', { timeout: 10_000 }).catch(() => undefined)
    for (let turn = 0; turn < 20; turn += 1) {
      await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))))
      const next = await read()
      if (next.join() === last.join()) return next
      last = next
    }
    return last
  })

/** The owner's choice for #153: today's phone stays the default, and Settings › General › Appearance switches the new look on. */
describe('web: the floating phone look is a choice', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'loads nothing while off, follows the switch on the open page, and leaves a set bar its own places',
      () =>
        Effect.gen(function* () {
          const { open, invoke, pageErrors, paths } = yield* openSession(JSON.stringify([{ text: ['Hi.'] }]), { artifacts })
          const page = yield* open(phone)
          yield* seeVisible(page, '#phone-nav-threads', 20_000)
          const loaded = () =>
            Effect.promise(() =>
              page.evaluate(() => ({
                marked: 'phoneLook' in document.documentElement.dataset,
                rules: document.getElementById('notre-phone-look') !== null,
                code: performance.getEntriesByType('resource').some(entry => entry.name.includes('phone-look-parts')),
              })),
            )
          assert.deepStrictEqual(yield* loaded(), { marked: false, rules: false, code: false }, 'off: none of the look is fetched or painted')
          yield* seeGone(page, '[data-phone-dock]')
          // A reload would lose this mark.
          yield* Effect.promise(() => page.evaluate(() => void (document.body.dataset['sameLoad'] = 'yes')))

          yield* invoke('config.set', { key: setting, value: true })
          yield* seeVisible(page, 'body[data-same-load] [data-phone-dock] [data-phone-dock-places]', 10_000)
          assert.deepStrictEqual(yield* loaded(), { marked: true, rules: true, code: true })
          yield* invoke('config.set', { key: setting, value: false })
          yield* seeGone(page, '[data-phone-dock]')
          yield* seeVisible(page, 'body[data-same-load] #phone-nav-threads', 10_000)
          assert.isFalse((yield* loaded()).marked)

          // Its row stands with the page's other looks, on a phone and on a desktop.
          for (const viewport of [phone, desktop]) {
            const settings = yield* open(viewport)
            yield* openSettings(settings, viewport)
            // A phone lists the sections first.
            if (viewport === phone) yield* settingsTab(settings, 'General')
            const row = `[role="dialog"] li[data-key="${setting}"]`
            yield* seeVisible(settings, row, 20_000)
            yield* Effect.promise(() =>
              settings
                .locator(row)
                .first()
                .evaluate(node => node.scrollIntoView({ block: 'center' })),
            )
            yield* paths.shoot(settings, `floating-phone-look/${viewport.width}-appearance.png`)
            yield* Effect.promise(() => settings.close())
          }

          // A set bar and the look together: the set bar's places, the look's sheets.
          yield* invoke('config.set', { key: setting, value: true })
          yield* invoke('config.set', { key: 'web.phoneBar', value: { places: ['threads', 'new', 'projects', 'search'] } })
          yield* seeVisible(page, 'html[data-phone-look] #phone-nav[data-phone-bar-set]', 20_000)
          yield* seeGone(page, '[data-phone-dock]')
          yield* paths.shoot(page, 'floating-phone-look/390-with-set-bar.png')
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      // Justified: one served page, four openings and a set bar, on a loaded fleet host.
      90_000,
    )

    it.effect(
      'draws a computer’s page the same with it on and off: Search and Quota change only at phone width',
      () =>
        Effect.gen(function* () {
          const { open, invoke, home, pageErrors } = yield* openSession(JSON.stringify([{ text: ['Hi.'] }]), { artifacts })
          yield* invoke('accounts.add', { id: 'claude-work', kind: 'claude', displayName: 'Claude Work' })
          const resetsAt = (yield* Clock.currentTimeMillis) + 5 * 86_400_000
          yield* notreCli(home, [
            'ops',
            'run',
            'accounts.observeRateLimits',
            JSON.stringify({ account: 'claude-work', windows: [{ id: 'seven_day', usedPercent: 38, resetsAt, status: 'allowed' }] }),
          ])
          const page = yield* open(desktop)
          yield* seeVisible(page, '#message-draft', 20_000)
          yield* Effect.promise(() => page.locator('[data-wb-rail="left"] [data-wb-rail-item][data-tip="Usage"]').click({ timeout: 10_000 }))
          yield* Effect.promise(() => page.locator('#usage').getByRole('tab', { name: 'Quota', exact: true }).click({ timeout: 15_000 }))
          const bar = '#usage-quota [data-tone="accent"][data-brand="claude"]'
          yield* seeVisible(page, bar, 15_000)
          const colour = Effect.promise(() =>
            page
              .locator(bar)
              .first()
              .evaluate(node => getComputedStyle(node).backgroundColor),
          )
          const today = yield* colour

          const sameEitherWay = (what: string) =>
            Effect.gen(function* () {
              const off = yield* drawn(page)
              yield* invoke('config.set', { key: setting, value: true })
              yield* seeVisible(page, 'html[data-phone-look]', 10_000)
              assert.deepStrictEqual(yield* drawn(page), off, `${what} at 1280 px`)
            })
          yield* sameEitherWay('Quota')
          // The same page made narrow takes the look, so the comparison above looked at bars the look can reach.
          yield* Effect.promise(() => page.setViewportSize({ width: 390, height: 844 }))
          assert.notStrictEqual(yield* colour, today, 'a phone’s bar wears its provider’s color')
          yield* Effect.promise(() => page.setViewportSize({ width: desktop.width, height: desktop.height }))
          yield* invoke('config.set', { key: setting, value: false })
          yield* seeVisible(page, 'html:not([data-phone-look])', 10_000)

          yield* Effect.promise(() => page.keyboard.press('ControlOrMeta+k'))
          yield* seeVisible(page, '[data-palette-list] [data-palette-section]', 10_000)
          yield* sameEitherWay('Search')
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      // Justified: a served page, an account seeded over the CLI and four whole-page readings, on a loaded fleet host.
      90_000,
    )
  })
})
