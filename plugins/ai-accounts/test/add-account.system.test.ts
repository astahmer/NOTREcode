import { assert, describe, it } from '@effect/vitest'
import { fixtureClis } from '@notrecode/cli-testing/fixture-clis'
import type { Page } from '@playwright/test'
import { Effect, FileSystem, Schema } from 'effect'
import { notreCli, openSession, paletteRow, platform, pressKey, seeAttached, seeGone, seeText, seeVisible, type Viewport } from '@notrecode/web-plugin/testing'

const artifacts = new URL('../artifacts', import.meta.url).pathname

/**
 * DSH's add-account flow (owner round 12, r12-img11 / r12-img13): the AI accounts panel lists only real accounts; its
 * Add account and the status bar's + open one dialog, "Add account · Choose a provider", then "Connect <provider> ·
 * Added only after verification" with the subscription and API-key modes. Cancel removes the disabled account the
 * subscription mode prepared. A phone draws the dialog as a full-height sheet. Screenshots under
 * `plugins/ai-accounts/artifacts/ai-accounts-add/` with `NOTRECODE_SCREENSHOTS=1`.
 */

const desktop: Viewport = { name: 'desktop', width: 1440, height: 900, colorScheme: 'light' }
const phone: Viewport = { name: 'phone', width: 390, height: 844, colorScheme: 'light', touch: true }

const openPanel = (page: Page) =>
  Effect.gen(function* () {
    yield* paletteRow({ page, query: 'Open AI accounts', value: 'action:panel.open:ai-accounts' })
    yield* seeVisible(page, '[data-ai-accounts-panel]', 30_000)
  })

const press = (page: Page, selector: string) => Effect.promise(() => page.locator(selector).first().click())

const box = (page: Page, selector: string) =>
  Effect.promise(() => page.locator(selector).first().boundingBox()).pipe(
    Effect.flatMap(found => (found === null ? Effect.die(new Error(`${selector} is not drawn`)) : Effect.succeed(found))),
  )

const dialog = '[data-add-account-dialog]'

/** The account ids `accounts.list` answers, so the test sees what the store holds, not what the page draws. */
const StoredAccounts = Schema.Array(Schema.Struct({ account: Schema.Struct({ id: Schema.String }) }))
const storedAccounts = (invoke: Effect.Success<ReturnType<typeof openSession>>['invoke']) =>
  invoke('accounts.list', {}).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(StoredAccounts)),
    Effect.map(views => views.map(view => view.account.id)),
    Effect.orDie,
  )

describe("web: DSH's add-account flow", () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'the panel lists only real accounts; Add account and the status bar + open the provider grid, then the connect form in both modes, and Cancel adds nothing',
      () =>
        Effect.gen(function* () {
          // Verify asks the `claude` program for its login: a signed-out stand-in answers, whatever this machine has installed.
          const root = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({ prefix: 'notrecode-add-account-' })
          const clis = yield* fixtureClis({ root, home: root, profiles: {} })
          const { open, home, invoke, paths, pageErrors } = yield* openSession(JSON.stringify([{ text: ['Hi.'] }]), {
            artifacts,
            env: { PATH: `${clis}:${process.env.PATH ?? ''}` },
          })
          yield* invoke('accounts.add', { id: 'codex-mine', kind: 'codex', displayName: 'Codex Mine' })
          // Internal, so not a page's to call: the one `notre` this file starts.
          yield* notreCli(home, [
            'ops',
            'run',
            'accounts.observeRateLimits',
            JSON.stringify({ account: 'codex-mine', windows: [{ id: 'weekly', usedPercent: 30, resetsAt: Date.UTC(2100, 0, 1), status: 'allowed' }] }),
          ])
          const page = yield* open(desktop)
          yield* openPanel(page)
          yield* seeAttached(page, '[data-account-row="codex-mine"]')
          // No built-in provider card: the providers live in the dialog.
          assert.strictEqual(yield* Effect.promise(() => page.locator('[data-ai-accounts-panel]').getByText('Built-in provider').count()), 0)

          yield* press(page, '[data-add-account="head"]')
          yield* seeText(page, `${dialog} [data-add-step="choose"]`, 'Choose a provider.')
          for (const kind of ['codex', 'claude', 'copilot', 'vibe', 'antigravity', 'opencode'])
            yield* seeAttached(page, `${dialog} [data-add-provider="${kind}"]`)
          yield* paths.shoot(page, 'ai-accounts-add/add-desktop-01-choose.png')

          yield* press(page, `${dialog} [data-add-provider="claude"]`)
          yield* seeText(page, `${dialog} [data-add-step="connect"]`, 'Added only after verification.')
          yield* Effect.promise(() => page.locator(`${dialog} [data-add-copy]:not([disabled])`).waitFor({ timeout: 20_000 }))
          yield* press(page, `${dialog} [data-add-fold="command"]`)
          yield* seeText(page, `${dialog} [data-add-command]`, 'claude')
          yield* paths.shoot(page, 'ai-accounts-add/add-desktop-02-connect-subscription.png')
          // The prepared account exists, disabled, until Verify or Cancel.
          assert.include(yield* storedAccounts(invoke), 'claude')

          yield* press(page, `${dialog} [data-add-mode="key"]`)
          yield* seeAttached(page, `${dialog} [data-add-current-mode="key"] [data-add-key]`)
          yield* paths.shoot(page, 'ai-accounts-add/add-desktop-03-connect-key.png')
          // Verify without a sign-in refuses with the next step, and adds nothing.
          yield* press(page, `${dialog} [data-add-mode="subscription"]`)
          yield* Effect.promise(() => page.locator(`${dialog} [data-add-verify]:not([disabled])`).waitFor({ timeout: 20_000 }))
          yield* press(page, `${dialog} [data-add-verify]`)
          yield* seeText(page, `${dialog} [data-add-error]`, 'notre accounts sign-in')
          yield* press(page, `${dialog} [data-add-cancel]`)
          yield* seeGone(page, dialog)
          assert.deepStrictEqual(yield* storedAccounts(invoke), ['codex-mine'], 'Cancel removed the prepared accounts')

          // The status bar's + opens the same dialog.
          yield* press(page, '[data-account-chip="codex-mine"]')
          yield* seeVisible(page, '[data-part="account-cards"]')
          yield* paths.shoot(page, 'ai-accounts-add/add-desktop-04-status-plus.png')
          yield* press(page, '[data-part="account-add"]')
          yield* seeText(page, `${dialog} [data-add-step="choose"]`, 'Choose a provider.')
          yield* pressKey(page, 'Escape')
          yield* seeGone(page, dialog)

          const small = yield* open(phone)
          yield* openPanel(small)
          yield* press(small, '[data-add-account="head"]')
          yield* seeText(small, `${dialog} [data-add-step="choose"]`, 'Choose a provider.')
          const sheet = yield* box(small, `${dialog} [data-add-step]`)
          assert.isAtMost(Math.abs(sheet.height - phone.height), 1, `a phone's dialog is a full-height sheet (${sheet.height})`)
          assert.isAtMost(Math.abs(sheet.width - phone.width), 1, 'the sheet spans the width')
          yield* paths.shoot(small, 'ai-accounts-add/add-phone-01-choose.png')
          yield* press(small, `${dialog} [data-add-provider="claude"]`)
          yield* Effect.promise(() => small.locator(`${dialog} [data-add-copy]:not([disabled])`).waitFor({ timeout: 20_000 }))
          yield* paths.shoot(small, 'ai-accounts-add/add-phone-02-connect.png')
          yield* press(small, `${dialog} [data-add-cancel]`)
          yield* seeGone(small, dialog)
          assert.deepStrictEqual(yield* storedAccounts(invoke), ['codex-mine'])
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      // Justified: one dev process and Chromium, two viewports, and one CLI start.
      180_000,
    )
  })
})
