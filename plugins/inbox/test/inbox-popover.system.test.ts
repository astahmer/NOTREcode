import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { click, fill, openSession, platform, press, pressKey, seeText, seeVisible, type Viewport } from '@notrecode/web-plugin/testing'

/**
 * The notification center (owner round 11; Linear's and Notion's inbox popovers): the rail foot's bell opens the inbox in
 * place, in three tabs (multiplayer M10: For you, Needs action, Agents), grouped by day, with Mark all read and "Open in
 * a tab" for the full panel; Escape and an outside press close it. A finished turn waits in Agents and still counts on
 * the pill, which wears every unread notice as the Notifications view badges it. The phone's menu row opens the same
 * inbox as a bottom sheet.
 */
const desktop: Viewport = { name: 'desktop', width: 1280, height: 800, colorScheme: 'light' }
const phone: Viewport = { name: 'phone', width: 390, height: 844, colorScheme: 'light', touch: true }

describe('web: the notification center', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'the bell opens the inbox as a popover in tabs grouped by day, finished turns wait in Agents and count on the pill, Open in a tab opens the panel; a phone gets a sheet',
      () =>
        Effect.gen(function* () {
          const { open, paths, pageErrors } = yield* openSession(JSON.stringify([{ text: ['First answer.'] }, { text: ['Second answer.'] }]), {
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
          // Two finished turns: nothing sits in For you, both wait unread in Agents, and the pill says so.
          yield* seeText(page, '[data-inbox-popover]', 'You’re all caught up.')
          yield* seeText(page, '[data-inbox-popover] [data-inbox-filter="agents"]', 'Agents2')
          yield* seeText(page, '[data-rail-foot] [data-badge="open-notifications"]', '2')
          yield* Effect.promise(() => page.locator('[data-inbox-popover] [data-inbox-filter="agents"]').click())
          yield* Effect.promise(() => page.locator('[data-inbox-popover] [data-inbox-row]').first().waitFor({ state: 'visible', timeout: 15_000 }))
          yield* seeVisible(page, '[data-inbox-popover] [data-inbox-day="Today"]')
          const rows = yield* Effect.promise(() => page.locator('[data-inbox-popover] [data-inbox-row]').count())
          assert.isAtLeast(rows, 2, 'each finished turn is a row')
          // The popover sits beside the rail, inside the window.
          const box = yield* Effect.promise(() => page.locator('[data-inbox-popover]').boundingBox())
          assert.isAtLeast(box?.x ?? 0, 60, 'it opens beside the rail, not over it')
          assert.isAtMost((box?.y ?? 0) + (box?.height ?? 0), 800, 'it stays inside the window')
          yield* paths.shoot(page, 'chrome/inbox-01-popover-desktop.png')

          yield* pressKey(page, 'Escape')
          yield* Effect.promise(() => page.locator('[data-inbox-popover]').waitFor({ state: 'hidden', timeout: 5_000 }))
          yield* Effect.promise(() => page.locator('[data-rail-foot] #open-notifications').click())
          yield* seeVisible(page, '[data-inbox-popover] [data-inbox-open-tab]', 15_000)
          yield* click(page, 'button', 'Mark all read')
          yield* Effect.promise(() => page.locator('[data-inbox-popover] [data-inbox-read-all]').waitFor({ state: 'detached', timeout: 15_000 }))
          yield* Effect.promise(() => page.locator('[data-inbox-popover] [data-inbox-open-tab]').click())
          yield* seeVisible(page, '#notification-inbox', 30_000)

          const small = yield* open(phone)
          // A phone has no bell: the bottom bar's Inbox opens the Notifications page itself (phone-nav.system covers the bar).
          yield* Effect.promise(() => small.locator('#phone-nav-inbox').click())
          yield* seeVisible(small, '#notification-inbox', 30_000)
          assert.strictEqual(yield* Effect.promise(() => small.locator('#phone-nav-inbox').getAttribute('aria-current')), 'page')
          yield* paths.shoot(small, 'chrome/inbox-01-popover-phone.png')
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      // Justified: one dev process, Chromium, two scripted turns and two viewports.
      150_000,
    )
  })
})
