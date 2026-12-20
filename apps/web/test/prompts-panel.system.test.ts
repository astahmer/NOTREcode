import { assert, describe, it } from '@effect/vitest'
import { invokeOperation } from '@notrecode/kernel-test/child'
import { expect as waitFor, type Page } from '@playwright/test'
import { Effect, Schema } from 'effect'
import { fill, openSession, platform, pressKey, seeVisible, type Viewport } from '@notrecode/web-testing'

/**
 * The Prompts panel on the real dev app, at 1280 and 390 px: the saved prompt library a person keeps. Two prompts are
 * written through the app's own door (`prompts.save`), then the browser opens the panel from the palette, narrows the
 * list with the plugin's own search, opens one prompt, copies it to the clipboard, saves a third from the form and
 * removes one behind its confirm.
 *
 * ⌘K opens the panel: a plugin-contributed kind is opened through the generic panel opener, and its island code is
 * fetched only then (nothing of it is in the page's entry chunk). The library ships off by default, so this session turns
 * it on (`NOTRECODE_WEB_ENABLE`), which is what a pack holding prompts does.
 *
 * Screenshots under `apps/web/artifacts/` (desktop and phone) with `NOTRECODE_SCREENSHOTS=1`.
 */

const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 900 },
  { name: 'phone', width: 390, height: 844, touch: true },
]

const modKey = globalThis.process?.platform === 'darwin' ? 'Meta' : 'Control'

/** The app's own door, as the page's connection calls it: the fixtures are written through operations, never input. */
const door = (page: Page) =>
  Effect.gen(function* () {
    const server = yield* Effect.promise(() => page.locator('meta[name="notrecode-server"]').getAttribute('content'))
    const token = yield* Effect.promise(() => page.locator('meta[name="notrecode-token"]').getAttribute('content'))

    assert.isNotNull(server, 'the page carries its transport URL')
    assert.isNotNull(token, 'the page carries its token')
    return (operation: string, input: Schema.Json) => invokeOperation({ server, token, operation, input })
  })

type DoorCall = (operation: string, input: Schema.Json) => ReturnType<typeof invokeOperation>

const reviewText = 'Review the diff before merging.\nCheck the edge cases a test would catch.'
const notesText = 'Summarize the changes since the last tag.'

/** Two prompts, so the list has an order to show and a search something to narrow. */
const seed = (call: DoorCall) =>
  Effect.gen(function* () {
    yield* call('prompts.save', { title: 'Release notes', text: notesText, expectedRevision: null })
    yield* call('prompts.save', { text: reviewText, expectedRevision: null })
  })

/** The palette, open and holding one row: a cold dev server answers the shortcut only once its shell is up. */
const paletteWith = (page: Page, row: { readonly query: string; readonly value: string }) =>
  Effect.gen(function* () {
    const selector = `#palette-list [data-value="${row.value}"]`
    for (let attempt = 0; attempt < 3; attempt += 1) {
      // ⌘K closes a sheet that is already open, so it is only pressed when the input is gone.
      if (!(yield* attachedWithin(page, '#palette-input', 20_000))) {
        yield* pressKey(page, `${modKey}+k`)
        continue
      }
      yield* fill(page, '#palette-input', row.query)
      if (yield* attachedWithin(page, selector, 20_000)) return selector
    }
    yield* seeVisible(page, selector, 60_000)

    return selector
  })

/** Waits for an element to be drawn, bounded: a step that never arrives names its selector. */
const attachedWithin = (page: Page, selector: string, timeout: number) =>
  Effect.promise(() =>
    page
      .locator(selector)
      .first()
      .waitFor({ state: 'attached', timeout })
      .then(
        () => true,
        () => false,
      ),
  )

/** The panel, from the palette: a plugin-contributed kind is opened through the generic panel opener. */
const openPrompts = (page: Page) =>
  Effect.gen(function* () {
    const selector = yield* paletteWith(page, { query: 'Open Prompts', value: 'action:panel.open:prompts' })
    yield* Effect.promise(() => page.locator(selector).first().click())
    yield* seeVisible(page, '#prompts-panel', 60_000)
  })

const clickOn = (page: Page, selector: string) => Effect.promise(() => page.locator(selector).first().click())
const textOf = (page: Page, selector: string) => Effect.promise(() => page.locator(selector).first().innerText())
const countOf = (page: Page, selector: string) => Effect.promise(() => page.locator(selector).count())

/** One row's control, found by the title that row draws. */
const clickRow = (page: Page, title: string, action: string) =>
  Effect.promise(() => page.locator('#prompts-list [data-prompt]', { hasText: title }).first().locator(`[data-prompt-action="${action}"]`).click())

/** A phone lifts every control to the 44 px touch target (`button-classes.ts`, `press.phone`). */
const seeTouchTarget = (page: Page, selector: string) =>
  Effect.gen(function* () {
    const box = yield* Effect.promise(() => page.locator(selector).first().boundingBox())
    assert.isNotNull(box, `${selector} is drawn before it is measured`)
    assert.isAtLeast(box.height, 44, `${selector} keeps a 44 px target on a phone (height ${box.height})`)
    assert.isAtLeast(box.width, 44, `${selector} keeps a 44 px target on a phone (width ${box.width})`)
  })

/** The page confirm as the accessibility tree reads it: an `aria-hidden` ancestor would hide it from a screen reader. */
const rolesOf = (page: Page) =>
  Effect.promise(async () => ({
    alertdialogs: await page.getByRole('alertdialog').count(),
    cancels: await page.getByRole('button', { name: 'Cancel', exact: true }).count(),
  }))

/** A settled confirm leaves no dialog, no Cancel and nothing Tab reaches in its frame. */
const closedFrame = (page: Page) =>
  Effect.gen(function* () {
    yield* Effect.promise(() => waitFor(page.getByRole('alertdialog')).toHaveCount(0))
    const roles = yield* rolesOf(page)
    const focusable = yield* Effect.promise(() =>
      page.evaluate(
        () =>
          [...document.querySelectorAll('#page-dialog-frame button, #page-dialog-frame [tabindex]')].filter(
            element => element instanceof HTMLElement && element.checkVisibility() && !element.closest('[inert]'),
          ).length,
      ),
    )

    return { alertdialogs: roles.alertdialogs, cancels: roles.cancels, focusable }
  })

/** What this browser's clipboard holds: the assertion a Copy has to pass. */
const clipboardText = (page: Page) => Effect.promise(() => page.evaluate(() => navigator.clipboard.readText()))

describe('Prompts panel', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'lists saved prompts, narrows them, opens one, copies it, saves a third and removes one behind its confirm',
      () =>
        Effect.gen(function* () {
          const { paths, open, pageErrors } = yield* openSession('[]', {
            // The library ships off by default: this installation turns it on, as a pack holding prompts does.
            env: { NOTRECODE_WEB_ENABLE: 'prompt-stash' },
          })

          // The library is one per installation, so it is seeded once: the second viewport reads what the first left.
          yield* Effect.gen(function* () {
            const first = yield* open(viewports[0]!)
            yield* seed(yield* door(first))
            yield* Effect.promise(() => first.close())
          })

          for (const viewport of viewports) {
            const page = yield* open(viewport)
            // The clipboard is a permission: without it the panel would copy into a browser that refuses, silently.
            yield* Effect.promise(() => page.context().grantPermissions(['clipboard-read', 'clipboard-write']))
            const call = yield* door(page)

            yield* openPrompts(page)
            yield* seeVisible(page, '#prompts-list')
            // The list is a read of its own: wait for the rows rather than for a pause.
            yield* Effect.promise(() => waitFor(page.locator('#prompts-list [data-prompt]')).toHaveCount(2))
            const listed = yield* textOf(page, '#prompts-list')
            assert.include(listed, 'Release notes', 'the newest prompt opens the list')
            assert.include(listed, 'Review the diff before merging.', 'a prompt saved without a title is its first line')
            yield* paths.shoot(page, `${viewport.name}-prompts-01-list.png`)

            // The danger confirm reaches a screen reader as one alert dialog; Cancel settles it and leaves nothing behind.
            yield* clickRow(page, 'Release notes', 'remove')
            yield* seeVisible(page, '#page-dialog')
            assert.deepStrictEqual(yield* rolesOf(page), { alertdialogs: 1, cancels: 1 }, 'the danger confirm is one alert dialog a reader reaches')
            yield* clickOn(page, '#page-dialog-cancel')
            assert.deepStrictEqual(
              yield* closedFrame(page),
              { alertdialogs: 0, cancels: 0, focusable: 0 },
              'the closed frame adds nothing to the a11y tree or tab order',
            )

            // The search is the plugin's own operation: one query, one row.
            yield* fill(page, '#prompts-search', 'release')
            // The read is a round trip: the query keeps the one prompt that matches.
            yield* Effect.promise(() => waitFor(page.locator('#prompts-list [data-prompt]')).toHaveCount(1))
            yield* paths.shoot(page, `${viewport.name}-prompts-02-search.png`)

            // Open draws the body as characters, and Copy hands exactly those characters to the clipboard.
            yield* clickOn(page, '#prompts-list [data-prompt-action="open"]')
            yield* seeVisible(page, '[data-prompt-text]')
            assert.strictEqual(yield* textOf(page, '[data-prompt-text]'), notesText, 'the open prompt is the body itself')
            yield* paths.shoot(page, `${viewport.name}-prompts-03-open.png`)
            if (viewport.touch === true) {
              yield* seeTouchTarget(page, '[data-prompt-action="copy"]')
              yield* seeTouchTarget(page, '[data-prompt-action="remove"]')
            }
            yield* clickOn(page, '[data-prompt-action="copy"]')
            yield* seeVisible(page, '#prompts-notice')
            assert.include(yield* textOf(page, '#prompts-notice'), 'Copied “Release notes”', 'the panel says the copy landed')
            assert.strictEqual(yield* clipboardText(page), notesText, 'the clipboard holds the body, byte for byte')
            yield* clickOn(page, '[data-prompt-action="close"]')

            // The form saves a third prompt; the library the write answered is what the rows draw.
            yield* fill(page, '#prompts-search', '')
            yield* fill(page, '[data-prompts-title]', 'Standup notes')
            yield* fill(page, '[data-prompts-text]', 'Summarize yesterday, today and the blockers.')
            yield* clickOn(page, '[data-prompt-action="save"]')
            yield* seeVisible(page, '#prompts-notice')
            assert.include(yield* textOf(page, '#prompts-notice'), 'Saved: the prompt is at the top of the library.')
            yield* Effect.promise(() => waitFor(page.locator('#prompts-list [data-prompt]')).toHaveCount(3))
            yield* paths.shoot(page, `${viewport.name}-prompts-04-saved.png`)

            // Remove asks first, in the page dialog: one press deletes nothing.
            yield* clickRow(page, 'Standup notes', 'remove')
            yield* seeVisible(page, '#page-dialog')
            assert.include(yield* textOf(page, '#page-dialog'), 'Remove “Standup notes”?')
            assert.strictEqual(yield* countOf(page, '#prompts-list [data-prompt]'), 3, 'the first press removed nothing')
            yield* paths.shoot(page, `${viewport.name}-prompts-05-confirm.png`)
            yield* clickOn(page, '#page-dialog-confirm')
            yield* seeVisible(page, '#prompts-notice')
            assert.include(yield* textOf(page, '#prompts-notice'), 'Removed: no read brings that prompt back.')
            yield* Effect.promise(() => waitFor(page.locator('#prompts-list [data-prompt]')).toHaveCount(2))
            yield* paths.shoot(page, `${viewport.name}-prompts-06-removed.png`)

            // The library itself lost one prompt, and the two the test wrote are still stored.
            const stored = yield* call('prompts.list', {})
            assert.include(stored, 'Release notes')
            assert.include(stored, 'Review the diff before merging.')

            yield* Effect.promise(() => page.close())
          }

          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      // Boots the dev server (Vite + runtime) and Chromium, then two viewports of a save, a search, an open, a copy and a
      // removal: the first palette open waits for Vite to transform the island chunk, which a cold cache makes slow.
      240_000,
    )
  })
})
