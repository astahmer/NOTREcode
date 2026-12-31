import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect } from 'effect'
import { listOption, openSettings, platform, seeAttached, settingsTab, type Viewport } from '@notrecode/web-testing'
import { liveTimeout } from '@notrecode/web-testing/live'
import { openLiveSession } from './fixtures/live-app.ts'

/**
 * The address bar is the view: a reload restores the open thread, its panel and the Settings section, and Back/Forward
 * move between the places the person was, each restoring the same way. The URL is written by the views
 * (`url-state.ts`), so this drives the real page and reads the URL back instead of trusting the model.
 *
 * The stored layout stays the device's (its tabs come back from the kernel), and a panel id is device-local (a shared
 * link only hints at it), so the checks are the thread and the Settings section the URL names.
 */
const desktop: Viewport = { name: 'desktop', width: 1280, height: 800, colorScheme: 'light' }
const variants: ReadonlyArray<Viewport> = [desktop, { name: 'phone', width: 390, height: 844, touch: true }]

const connected = (page: Page) => Effect.promise(() => page.locator('#connection[data-status="connected"]').waitFor({ state: 'attached', timeout: 30_000 }))
const threadReady = (page: Page) => Effect.promise(() => page.locator('#thread-view [data-wb-root]:not([data-wb-loading])').waitFor({ timeout: 30_000 }))

/** One address-bar parameter of the page as it stands. */
const param = (page: Page, name: string) => Effect.sync(() => new URL(page.url()).searchParams.get(name))

/** The section the Settings list marks as shown (`''` when Settings is shut), as its `data-settings-section` value. */
const settingsSection = (page: Page) =>
  Effect.promise(async () => {
    const dialog = page.getByRole('dialog')
    // The dialog frame is a chunk loaded with the first open (1de723515): a page restored on `?settings=` draws it a
    // moment after the shell, so a URL that names a section waits for it; a timeout still answers ''.
    if (new URL(page.url()).searchParams.get('settings') !== null) await dialog.waitFor({ timeout: 10_000 }).catch(() => undefined)
    if (!(await dialog.isVisible())) return ''
    return (await dialog.locator('[data-settings-section][aria-selected="true"]').first().getAttribute('data-settings-section')) ?? ''
  })

/** The new-thread composer: one sent message creates the thread the whole test follows. */
const startThread = (page: Page, title: string) =>
  Effect.promise(async () => {
    await page.locator('#message-draft').fill(title)
    await page.locator('#message-draft').press('Enter')
    await page.locator('#thread-title', { hasText: title }).first().waitFor({ timeout: 30_000 })
  })

/** The page after a navigation that keeps the same document: the connection and the thread panel are drawn again. */
const restored = (page: Page) =>
  Effect.gen(function* () {
    yield* connected(page)
    yield* threadReady(page)
  })

/**
 * The page's arrangement is stored: a page loaded before that opens the thread in a panel of its own, then moves to the
 * stored one when it arrives, which is one more place for Back to walk.
 */
const saved = (page: Page) => seeAttached(page, '[data-wb-root][data-wb-saved="true"]')

/** Reloads the page and waits for the view to come back, then answers the URL it now holds. */
const reload = (page: Page) =>
  Effect.gen(function* () {
    yield* saved(page)
    yield* Effect.promise(() => page.reload())
    yield* restored(page)
    return yield* param(page, 'settings')
  })

describe('the URL restores what it names', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'a reload restores the thread, its panel and the Settings section, and Back/Forward walk them',
      () =>
        Effect.gen(function* () {
          const { paths, open, pageErrors } = yield* openLiveSession(JSON.stringify([{ text: ['Done.'] }]))
          for (const viewport of variants) {
            const page = yield* open(viewport)
            yield* threadReady(page)
            if (viewport.name === 'desktop') {
              yield* listOption(page, 'sort:title')
              yield* listOption(page, 'filter:unread')
              const filters = (filter: string, sort?: string) =>
                page.waitForFunction(
                  ([filter, sort]) => {
                    const control = document.querySelector<HTMLElement>('#thread-filters')
                    return control?.dataset.filter === filter && (sort === undefined || control.dataset.sort === sort)
                  },
                  [filter, sort] as const,
                )
              yield* Effect.promise(async () => {
                await page.goBack()
                await filters('')
                await page.goForward()
                await filters('unread')
                await page.reload()
                await filters('unread', 'title')
              })
            }

            // One thread sent from the new-thread page, then Settings on one section: each is a place the URL names.
            const title = `URL state ${viewport.name}`
            yield* startThread(page, title)
            // The place write follows the update that opened the thread: wait for it, bounded, then read it.
            yield* Effect.promise(() => page.waitForURL(url => url.searchParams.get('thread') !== null, { timeout: 5_000 }).catch(() => undefined))
            const thread = yield* param(page, 'thread')
            assert.isNotNull(thread, 'opening a thread puts it in the URL')
            assert.isNotNull(yield* param(page, 'panel'), 'the focused panel is in the URL')
            yield* openSettings(page, viewport)
            yield* settingsTab(page, 'Models')
            // The page writes its place after the update that chose the section: wait for that write, bounded.
            yield* Effect.promise(() => page.waitForURL(url => url.searchParams.get('settings') === 'plugin:models', { timeout: 5_000 }).catch(() => undefined))
            assert.strictEqual(yield* param(page, 'settings'), 'plugin:models', 'the Settings section is in the URL')
            yield* paths.shoot(page, `url-state-${viewport.name}-01-settings.png`)

            // A reload lands on the same view: the thread, a panel drawing it, and the Settings section.
            yield* saved(page)
            yield* Effect.promise(() => page.reload())
            yield* restored(page)
            // The reload restored the thread: its row in the list and its own panel are in the page's text again. The
            // wait is on the page's text, not on a drawn element: a phone's Settings covers the panel it names, and the
            // panel's own title element is empty until its view loads (measured 2026-11-29: waiting for it visible spent
            // the whole test's budget, then the phone half of this test never ran).
            yield* Effect.promise(() => page.waitForFunction((text: string) => document.body.textContent?.includes(text) === true, title, { timeout: 30_000 }))
            assert.strictEqual(yield* param(page, 'thread'), thread, 'the reload restored the thread')
            const shownPanel = yield* param(page, 'panel')
            assert.isNotNull(shownPanel, 'the reload kept a panel in the URL')
            assert.isAtLeast(yield* Effect.promise(() => page.locator(`[data-wb-body="${shownPanel ?? ''}"]`).count()), 1, 'the URL panel is drawn')
            assert.strictEqual(yield* settingsSection(page), 'plugin:models', 'the reload restored the Settings section')
            yield* paths.shoot(page, `url-state-${viewport.name}-02-reloaded.png`)

            // Back is the place before: the URL moves off that section, and reloading it opens the section it names.
            yield* Effect.promise(() => page.goBack())
            // The page follows by itself, before any reload.
            yield* seeAttached(page, '[role="dialog"] [data-settings-section="general"][aria-selected="true"]')
            assert.notStrictEqual(yield* param(page, 'settings'), 'plugin:models', 'Back moves the URL off the section')
            yield* paths.shoot(page, `url-state-${viewport.name}-03-back.png`)
            assert.strictEqual(yield* reload(page), 'general', 'Back left the section before, and it restores')
            assert.strictEqual(yield* settingsSection(page), 'general', 'the Back URL opens that section')
            assert.strictEqual(yield* param(page, 'thread'), thread, 'the thread survives the history walk')

            // Forward returns to the section the page was on.
            yield* Effect.promise(() => page.goForward())
            yield* seeAttached(page, '[role="dialog"] [data-settings-section="plugin:models"][aria-selected="true"]')
            assert.strictEqual(yield* reload(page), 'plugin:models', 'Forward returns to the section the page was on')
            assert.strictEqual(yield* settingsSection(page), 'plugin:models', 'the Forward URL opens the section')
            assert.strictEqual(yield* param(page, 'thread'), thread, 'the thread survives the forward step')
            yield* paths.shoot(page, `url-state-${viewport.name}-04-forward.png`)
            yield* Effect.promise(() => page.close())
          }
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
        }).pipe(Effect.scoped),
      liveTimeout,
    )
  })
})
