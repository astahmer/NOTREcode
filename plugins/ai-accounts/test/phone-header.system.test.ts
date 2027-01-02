import { assert, describe, it } from '@effect/vitest'
import { fixtureClis } from '@notrecode/cli-testing/fixture-clis'
import { Clock, Effect, FileSystem } from 'effect'
import { notreCli, openSession, platform } from '@notrecode/web-plugin/testing'

describe('Account cards above a wrapped status bar', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'a phone keeps the whole toolbar in reach even with more cards than fit',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const root = yield* fs.makeTempDirectoryScoped({ prefix: 'account-toolbar-' })
          const now = yield* Clock.currentTimeMillis
          const inTwoDays = now + 51 * 3_600_000
          const profiles = {
            'claude-work': { loggedIn: true },
            'claude-side': { loggedIn: true },
            'claude-pinned': { loggedIn: true },
            'claude-away': { loggedIn: false },
            'codex-spent': { loggedIn: true, secondary: 100, resetsAtSeconds: Math.floor(inTwoDays / 1000) },
          }
          const clis = yield* fixtureClis({ root, home: root, profiles })
          const { open, home, invoke, paths } = yield* openSession(JSON.stringify([]), {
            artifacts: new URL('../artifacts', import.meta.url).pathname,
            env: { PATH: `${clis}:${process.env.PATH ?? ''}` },
          })
          yield* invoke('config.set', { key: 'ai-accounts.statusBar', value: 'all' })
          const basePrefs = { order: [], pinned: ['claude-pinned'], hidden: [], shortNames: true }
          yield* invoke('config.set', { key: 'web.statusChips', value: basePrefs })
          const accounts = [
            { id: 'claude-work', kind: 'claude', displayName: 'Claude Work' },
            { id: 'claude-side', kind: 'claude', displayName: 'Claude Side' },
            { id: 'claude-pinned', kind: 'claude', displayName: 'Claude Pinned' },
            { id: 'claude-away', kind: 'claude', displayName: 'Claude Away' },
            { id: 'codex-spent', kind: 'codex', displayName: 'Codex Spent' },
          ] as const
          for (const account of accounts) yield* invoke('accounts.add', account)

          const observe = (account: string, usedPercent: number, hours: number) =>
            notreCli(home, [
              'ops',
              'run',
              'accounts.observeRateLimits',
              JSON.stringify({
                account,
                windows: [
                  { id: 'five_hour', usedPercent, resetsAt: now + hours * 3_600_000, status: 'allowed' },
                  { id: 'seven_day', usedPercent: usedPercent + 10, resetsAt: now + 100 * 3_600_000, status: 'allowed' },
                ],
              }),
            ])
          yield* observe('claude-work', 25, 3)
          yield* observe('claude-side', 10, 5)
          yield* observe('claude-pinned', 40, 2)

          for (const viewport of [
            { name: 'desktop', width: 1280, height: 800, touch: false },
            { name: 'phone', width: 390, height: 844, touch: true },
          ] as const) {
            const page = yield* open(viewport)
            yield* Effect.promise(async () => {
              if (viewport.touch) await page.locator('#phone-nav-search').first().tap()
              await page.locator('[data-account-chip="codex-spent"]').first().scrollIntoViewIfNeeded()
              const chip = page.locator('[data-account-chip="claude-work"]').first()
              if (viewport.touch) await chip.tap()
              else await chip.click()
              await page.locator('[data-account-card="claude-away"] [data-part="account-unread"]').waitFor()
              await page.locator('[data-account-card="codex-spent"] [data-part="account-limit"]').waitFor()
            })
            yield* paths.shoot(page, `account-status/toolbar-${viewport.name}.png`)
            if (!viewport.touch) continue
            const controls = page.locator('[data-part="account-cards"] [data-account-provider], [data-part="account-refresh"], [data-part="account-add"]')
            const boxes = yield* Effect.promise(() =>
              controls.evaluateAll(nodes =>
                nodes.map(node => {
                  const box = node.getBoundingClientRect()
                  const hit = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2)
                  return { top: box.top, reachable: node.contains(hit) }
                }),
              ),
            )
            assert.strictEqual(boxes.length, 5)
            for (const box of boxes) {
              assert.isAtLeast(box.top, 0, 'the toolbar fits above the bar')
              assert.isTrue(box.reachable, 'a tap reaches the control')
            }
            yield* Effect.promise(() => page.locator('[data-part="account-refresh"]').tap())
          }
        }).pipe(Effect.scoped),
      // One scratch server and a touch browser.
      120_000,
    )
  })
})
