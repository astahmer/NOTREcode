import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect, FileSystem, Schema } from 'effect'
import { liveTimeout, openLiveSession, paletteRow, platform, seeAttached, seeCount, seeText, seeVisible, type Viewport } from '@notrecode/web-plugin/testing'
import { addAccounts, readLimits } from './panel-accounts.ts'

const Added = Schema.Struct({ profileDir: Schema.String })
const artifacts = new URL('../artifacts', import.meta.url).pathname

/**
 * The AI accounts panel opened from the palette: a check of one account, and the list then the detail on a phone. Apart
 * from `accounts-panel.system.test.ts` because each of the two files waits for whole `notre` starts.
 */

const desktop: Viewport = { name: 'desktop', width: 1440, height: 900, colorScheme: 'light' }
const phone: Viewport = { name: 'phone', width: 390, height: 844, colorScheme: 'light', touch: true }

describe("web: DSH's AI accounts panel from the palette", () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'Check again says Checking… at once, and a Copilot sign-in the CLI recorded reads Connected',
      () =>
        Effect.gen(function* () {
          const { open, invoke, paths, pageErrors } = yield* openLiveSession('[]', { artifacts })
          const { profileDir } = Schema.decodeUnknownSync(Added)(yield* invoke('accounts.add', { id: 'copilot-r13', kind: 'copilot', displayName: 'Copilot' }))
          const page = yield* open(desktop)
          yield* seeAttached(page, '#connection[data-status="connected"]')
          yield* paletteRow({ page, query: 'Open AI accounts', value: 'action:panel.open:ai-accounts' })
          yield* Effect.promise(() => page.locator('[data-account-open="copilot-r13"]').click({ timeout: 60_000 }))
          // The page's first read checks the new account by itself, and nobody signed in to its profile yet.
          yield* seeVisible(page, '[data-detail-head="copilot-r13"] [data-status="Unconfirmed"]', 60_000)
          // What `copilot login` leaves in the profile: the server reads who signed in, never the token.
          const fs = yield* FileSystem.FileSystem
          yield* fs.writeFileString(
            `${profileDir}/config.json`,
            `// copilot\n${JSON.stringify({ lastLoggedInUser: { host: 'https://github.com', login: 'octo' } })}\n`,
          )
          // Every status the header shows from the press on.
          yield* Effect.promise(() =>
            page.evaluate(() => {
              const seen: Array<string> = []
              const head = document.querySelector('[data-detail-head="copilot-r13"]')
              if (head === null) return
              new MutationObserver(() => {
                const label = head.querySelector('[data-status]')?.getAttribute('data-status') ?? ''
                if (seen.at(-1) !== label) seen.push(label)
                document.body.dataset['seenStatuses'] = seen.join('|')
              }).observe(head, { subtree: true, childList: true, attributes: true, characterData: true })
            }),
          )
          yield* Effect.promise(() => page.locator('[data-header-menu]').click())
          yield* Effect.promise(() => page.locator('[data-panel-menu] [data-menu-item="check"]').click())
          yield* seeVisible(page, '[data-detail-head="copilot-r13"] [data-status="Connected"]', 20_000)
          const statuses = (yield* Effect.promise(() => page.evaluate(() => document.body.dataset['seenStatuses'] ?? ''))).split('|')
          assert.deepInclude(statuses, 'Checking…', 'the press shows its pending state before the answer')
          assert.strictEqual(yield* Effect.promise(() => page.locator('[data-panel-notice]').textContent()), '', 'a check says nothing above the panel')
          yield* seeText(page, '[data-detail-head="copilot-r13"]', 'octo')
          yield* paths.shoot(page, 'accounts-r13/accounts-r13-desktop-checked.png')
          yield* Effect.promise(() => page.setViewportSize({ width: phone.width, height: phone.height }))
          // Back on the list, the row carries the same verdict (a healthy account says nothing beside its windows), then its detail.
          yield* Effect.promise(() => page.locator('[data-panel-back]').click())
          yield* seeAttached(page, '[data-account-row="copilot-r13"] [data-part="account-state"][data-health="healthy"]')
          yield* Effect.promise(() => page.locator('[data-account-open="copilot-r13"]').click())
          yield* seeVisible(page, '[data-detail-head="copilot-r13"] [data-status="Connected"]', 10_000)
          yield* paths.shoot(page, 'accounts-r13/accounts-r13-phone-checked.png')
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      liveTimeout,
    )

    it.effect(
      'the list menu hides the accounts turned off on a desktop and a phone, says how many, and the setting is still there after a reload',
      () =>
        Effect.gen(function* () {
          const { open, home, invoke, paths, pageErrors } = yield* openLiveSession('[]', { artifacts })
          yield* addAccounts({ invoke })
          yield* invoke('accounts.add', { id: 'codex-old', kind: 'codex', displayName: 'Codex Old' })
          yield* invoke('accounts.add', { id: 'claude-old', kind: 'claude', displayName: 'Claude Old' })
          yield* readLimits({ home })
          for (const account of ['codex-old', 'claude-old']) yield* invoke('accounts.disable', { account })
          const pick = (page: Page, item: string) =>
            Effect.promise(async () => {
              await page.locator('[data-list-menu]').click()
              await page.locator(`[data-panel-menu="list"] [data-menu-item="${item}"]`).click()
            })
          for (const viewport of [desktop, { ...desktop, name: 'desktop-dark', colorScheme: 'dark' } satisfies Viewport, phone]) {
            const page = yield* open(viewport)
            const shot = (name: string) => paths.shoot(page, `ai-accounts/ai-accounts-${viewport.name}-off-${name}.png`)
            const openPanel = Effect.gen(function* () {
              yield* seeAttached(page, '#connection[data-status="connected"]')
              yield* paletteRow({ page, query: 'Open AI accounts', value: 'action:panel.open:ai-accounts' })
              yield* seeVisible(page, '[data-account-row="codex-mine"]', 60_000)
            })
            yield* openPanel
            yield* seeVisible(page, '[data-account-row="codex-old"]')
            yield* shot('01-before')
            yield* pick(page, 'hide-off')
            yield* seeVisible(page, '[data-accounts-off="2"]')
            yield* seeText(page, '[data-accounts-off="2"]', '2 turned off, hidden')
            yield* seeCount(page, '[data-account-row$="-old"]', 0)
            yield* shot('02-hidden')
            yield* Effect.promise(() => page.locator('[data-accounts-off-toggle]').click())
            yield* seeVisible(page, '[data-account-row="codex-old"]')
            yield* shot('03-shown')
            // The setting is the server's: a reload still hides them, and what Show opened was this panel's alone.
            yield* Effect.promise(() => page.reload())
            if (yield* Effect.promise(() => page.locator('[data-ai-accounts-panel]').isHidden())) yield* openPanel
            yield* seeVisible(page, '[data-accounts-off="2"]', 60_000)
            yield* seeCount(page, '[data-account-row$="-old"]', 0)
            yield* pick(page, 'show-off')
            yield* seeVisible(page, '[data-account-row="codex-old"]')
            yield* Effect.promise(() => page.close())
          }
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      liveTimeout,
    )

    it.effect(
      'on a phone the panel lists the accounts, a press shows that account, Back returns to the list',
      () =>
        Effect.gen(function* () {
          const { open, home, invoke, paths, pageErrors } = yield* openLiveSession('[]', { artifacts })
          yield* addAccounts({ invoke })
          yield* readLimits({ home })
          const page = yield* open(phone)
          yield* seeAttached(page, '#connection[data-status="connected"]')
          yield* paletteRow({ page, query: 'Open AI accounts', value: 'action:panel.open:ai-accounts' })
          yield* seeVisible(page, '[data-ai-accounts-panel][data-view="list"]', 60_000)
          yield* seeVisible(page, '[data-account-row="codex-mine"]')
          yield* paths.shoot(page, 'ai-accounts/ai-accounts-phone-01-list.png')

          yield* Effect.promise(() => page.locator('[data-account-open="codex-mine"]').click())
          yield* seeVisible(page, '[data-ai-accounts-panel][data-view="detail"] [data-detail-head="codex-mine"]', 10_000)
          yield* seeAttached(page, '[data-ai-accounts-panel] [data-model-counts]')
          yield* paths.shoot(page, 'ai-accounts/ai-accounts-phone-02-detail.png')
          yield* Effect.promise(() => page.locator('[data-panel-back]').click())
          yield* seeVisible(page, '[data-ai-accounts-panel][data-view="list"]', 10_000)
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      liveTimeout,
    )
  })
})
