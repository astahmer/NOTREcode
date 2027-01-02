import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { notreCli, openMenu, openSession, platform, seeAttached, seeVisible } from '@notrecode/web-plugin/testing'
import { coldLoad, desktop, footItems, phone, tipOf } from './rail-foot.ts'

/** The rail foot is the `shell.rail-foot` slot: plugins' launchers draw in it by rank, each gone with its plugin. */

describe('web: the rail foot tips', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'is a slot: the backlog and inbox launchers draw by rank under a hairline while their plugins are on, and none while off',
      () =>
        Effect.gen(function* () {
          const { open, home, paths, pageErrors } = yield* openSession('[]', { artifacts: new URL('../artifacts', import.meta.url).pathname })
          // Off: the backlog is off on a fresh home, and the inbox is turned off here. Neither contributes a button.
          yield* notreCli(home, ['plugins', 'disable', 'inbox'])
          const off = yield* open(desktop, coldLoad)
          yield* seeAttached(off, '[data-plugins="loaded"] [data-rail-foot] #open-settings')
          assert.strictEqual(yield* Effect.promise(() => off.locator('#open-board, #open-notifications').count()), 0, 'no launcher while its plugin is off')
          yield* Effect.promise(() => off.close())

          yield* notreCli(home, ['plugins', 'enable', 'backlog'])
          yield* notreCli(home, ['plugins', 'enable', 'inbox'])
          const page = yield* open(desktop)
          yield* seeAttached(page, '[data-rail-foot] #open-board')
          yield* seeAttached(page, '[data-rail-foot] #open-notifications')
          const order = (yield* footItems(page)).filter(
            id => id === 'open-board' || id === 'open-notifications' || id === 'core:theme' || id === 'core:settings',
          )
          assert.deepStrictEqual(order, ['open-board', 'open-notifications', 'core:theme', 'core:settings'], 'the launchers by rank, before the shell’s own')
          // DSH's hairline over the foot, and every control the same 30 px square.
          const foot = yield* Effect.promise(() => page.locator('[data-rail-foot]').evaluate(node => getComputedStyle(node).borderTopWidth))
          assert.strictEqual(foot, '1px', 'a hairline above the foot')
          for (const id of ['#open-board', '#open-notifications', '#open-settings']) {
            const box = yield* Effect.promise(() => page.locator(id).boundingBox())
            assert.strictEqual(Math.round(box?.width ?? 0), 30, `${id} is a 30 px control`)
          }
          assert.strictEqual(yield* tipOf(page, '#open-board'), 'Board')
          assert.strictEqual(yield* tipOf(page, '#open-notifications'), 'Notifications')
          yield* paths.shoot(page, 'rail-foot/rail-foot-desktop.png')
          // A press runs the plugin's command: the board opens as a panel.
          yield* Effect.promise(() => page.locator('#open-board').click())
          yield* seeVisible(page, '#backlog')
          yield* Effect.promise(() => page.close())

          // A phone draws no rail: the same items are the Search screen's App rows, in words. Notifications is the bottom bar's
          // Inbox, so the screen does not list it twice (`chrome.ts`, visual council round 3).
          const small = yield* open(phone)
          yield* openMenu(small, phone)
          yield* seeVisible(small, '#search-screen #open-board')
          yield* seeVisible(small, '#phone-nav-inbox')
          assert.isFalse(yield* Effect.promise(() => small.locator('#search-screen #open-notifications').isVisible()), 'the bar holds the inbox')
          const rows = yield* Effect.promise(() =>
            small
              .locator('#search-screen #open-board, #search-screen #open-settings')
              .evaluateAll(nodes => nodes.map(node => ({ id: node.id, words: node.textContent, height: node.getBoundingClientRect().height }))),
          )
          assert.deepStrictEqual(
            rows.map(row => [row.id, row.words]),
            [
              ['open-board', 'Board'],
              ['open-settings', 'Settings'],
            ],
          )
          for (const row of rows) assert.isAtLeast(row.height, 44, `${row.id} is a 44 px row under a finger`)
          yield* paths.shoot(small, 'rail-foot/rail-foot-phone.png')
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      // Justified: one dev process, three CLI calls and three Chromium pages. Its first load waits out a cold dev server.
      180_000,
    )
  })
})
