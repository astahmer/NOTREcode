import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { click, fill, liveTimeout, openSession, platform, press, pressKey, seeGone, seeText, seeVisible, type Viewport } from '@notrecode/web-plugin/testing'

/**
 * The notification center (owner round 11; Linear's and Notion's inbox popovers): the rail foot's bell opens the inbox in
 * place, in three tabs (multiplayer M10: For you, Needs action, Agents), grouped by day, with Mark all read and "Open in
 * a tab" for the full panel; Escape and an outside press close it. A finished turn waits in Agents and counts in its tab
 * alone: the pill draws what waits on the person (`inbox.badge`, owner 2026-12-22), never the agents' runs. The phone's
 * bottom bar opens the full page. Where the popover sits is `apps/web/test/menu-boxes.system.test.ts`'s.
 */
const desktop: Viewport = { name: 'desktop', width: 1280, height: 800, colorScheme: 'light' }
const phone: Viewport = { name: 'phone', width: 390, height: 844, colorScheme: 'light', touch: true }

describe('web: the notification center', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'the bell opens the inbox as a popover in tabs grouped by day, finished turns wait in Agents and stay off the pill, Open in a tab opens the panel; a phone gets a sheet',
      () =>
        Effect.gen(function* () {
          const { open, paths, pageErrors, invoke } = yield* openSession(JSON.stringify([{ text: ['First answer.'] }, { text: ['Second answer.'] }]), {
            artifacts: new URL('../artifacts', import.meta.url).pathname,
          })
          const page = yield* open(desktop)
          for (const [question, answer] of [
            ['Draft the release notes', 'First answer.'],
            ['Check the login page', 'Second answer.'],
          ] as const) {
            yield* Effect.promise(() => page.locator('#sidebar-new-thread').click())
            yield* fill(page, '#message-draft', question)
            yield* press(page, '#message-draft', 'Enter')
            yield* seeText(page, '#messages', answer)
          }
          yield* Effect.promise(() => page.locator('[data-rail-foot] #open-notifications').click())
          // Two finished turns: nothing sits in For you, both wait unread in Agents, and the pill stays off.
          yield* seeText(page, '[data-inbox-popover]', 'You’re all caught up.')
          yield* seeText(page, '[data-inbox-popover] [data-inbox-filter="agents"]', 'Agents2')
          yield* seeGone(page, '[data-rail-foot] [data-badge="open-notifications"]')
          yield* Effect.promise(() => page.locator('[data-inbox-popover] [data-inbox-filter="agents"]').click())
          yield* Effect.promise(() => page.locator('[data-inbox-popover] [data-inbox-row]').first().waitFor({ state: 'visible', timeout: 15_000 }))
          yield* seeVisible(page, '[data-inbox-popover] [data-inbox-day="Today"]')
          const rows = yield* Effect.promise(() => page.locator('[data-inbox-popover] [data-inbox-row]').count())
          assert.isAtLeast(rows, 2, 'each finished turn is a row')
          yield* paths.shoot(page, 'chrome/inbox-01-popover-desktop.png')

          yield* pressKey(page, 'Escape')
          yield* Effect.promise(() => page.locator('[data-inbox-popover]').waitFor({ state: 'hidden', timeout: 5_000 }))
          yield* Effect.promise(() => page.locator('[data-rail-foot] #open-notifications').click())
          yield* seeVisible(page, '[data-inbox-popover] [data-inbox-open-tab]', 15_000)
          yield* click(page, 'button', 'Mark all read')
          yield* Effect.promise(() => page.locator('[data-inbox-popover] [data-inbox-read-all]').waitFor({ state: 'detached', timeout: 15_000 }))
          yield* Effect.promise(() => page.locator('[data-inbox-popover] [data-inbox-open-tab]').click())
          yield* seeVisible(page, '#notification-inbox', 30_000)
          yield* Effect.promise(() => page.locator('#notification-inbox [data-inbox-view="agents"]').click())
          yield* Effect.promise(() => page.locator('#notification-inbox [data-inbox-item]').nth(1).waitFor({ state: 'visible' }))
          yield* paths.shoot(page, 'chrome/inbox-02-desktop-rows.png')

          const small = yield* open(phone)
          // A phone has no bell: the bottom bar's Inbox opens the Notifications page itself (phone-nav.system covers the bar).
          yield* Effect.promise(() => small.locator('#phone-nav-inbox').click())
          yield* seeVisible(small, '#notification-inbox', 30_000)
          assert.strictEqual(yield* Effect.promise(() => small.locator('#phone-nav-inbox').getAttribute('aria-current')), 'page')
          yield* paths.shoot(small, 'chrome/inbox-01-popover-phone.png')

          // One hand: the tabs sit right over the bar, the newest row is the lowest under its day, and New covers none of it.
          yield* Effect.promise(() => small.locator('#notification-inbox [data-inbox-view="agents"]').tap())
          yield* Effect.promise(() => small.locator('#notification-inbox [data-inbox-item]').nth(1).waitFor({ state: 'visible', timeout: 15_000 }))
          const reach = (height: number) =>
            Effect.promise(async () => {
              await small.setViewportSize({ width: 390, height })
              return small.evaluate(() => {
                const box = (element: Element | null) => {
                  const { top, bottom, left, right, height } = element?.getBoundingClientRect() ?? new DOMRect()
                  return { top, bottom, left, right, height }
                }
                return {
                  rows: [...document.querySelectorAll('#notification-inbox [data-inbox-item]')].map(each => ({ ...box(each), text: each.textContent })),
                  day: box(document.querySelector('#notification-inbox [data-inbox-day="Today"]')),
                  tabs: [...document.querySelectorAll('#notification-inbox [data-inbox-view]')].map(box),
                  fab: box(document.querySelector('#phone-nav-new')),
                  nav: box(document.querySelector('#phone-nav')),
                }
              })
            })
          const held = Effect.fnUntraced(function* (height: number, afloat: boolean) {
            const at = yield* reach(height)
            const seen = `${height}, afloat ${afloat}: ${JSON.stringify(at)}`
            const [next, newest] = at.rows
            if (newest === undefined || next === undefined) throw new Error(seen)
            assert.include(newest.text, 'Check the login page', seen)
            assert.isTrue(at.day.bottom <= next.top + 1 && next.bottom <= newest.top + 1, seen)
            assert.strictEqual(at.fab.bottom <= at.nav.top, afloat, seen)
            assert.lengthOf(at.tabs, 3, seen)
            for (const each of at.tabs)
              assert.isTrue(each.height >= 44 && each.top >= newest.bottom && each.bottom <= at.nav.top && (!afloat || each.right <= at.fab.left), seen)
          })
          yield* held(480, true)
          yield* held(844, true)
          yield* paths.shoot(small, 'chrome/inbox-02-phone-rows.png')
          const targets = small.locator('#notification-inbox [data-inbox-row-focus]')
          yield* Effect.promise(() => targets.first().press('ArrowDown'))
          assert.isTrue(yield* Effect.promise(() => targets.nth(1).evaluate(node => document.activeElement === node)))
          yield* invoke('config.set', { key: 'web.newestAtBottom', value: false })
          yield* seeText(small, '#notification-inbox [data-inbox-item]:first-child', 'Check the login page')
          const [first, second] = (yield* reach(844)).rows
          assert.isTrue(first !== undefined && second !== undefined && first.bottom <= second.top + 1)
          yield* paths.shoot(small, 'chrome/inbox-phone-newest-top.png')
          yield* invoke('config.unset', { key: 'web.newestAtBottom' })
          yield* seeText(small, '#notification-inbox [data-inbox-item]:last-child', 'Check the login page')
          yield* invoke('config.set', { key: 'web.phoneBar', value: { places: ['threads', 'inbox', 'search'] } })
          yield* seeVisible(small, '#phone-nav[data-phone-bar-set]')
          yield* held(480, true)
          yield* held(844, true)
          yield* paths.shoot(small, 'chrome/inbox-03-phone-new-afloat.png')
          yield* invoke('config.set', { key: 'web.phoneBar', value: { places: ['threads', 'new', 'inbox', 'search'] } })
          yield* seeVisible(small, '#phone-nav-new[data-phone-nav-item]')
          yield* held(480, false)
          yield* held(844, false)
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      liveTimeout,
    )
  })
})
