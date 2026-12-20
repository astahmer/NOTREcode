import { assert, describe, it } from '@effect/vitest'
import { invokeOperation } from '@notrecode/kernel-test/child'
import type { Page } from '@playwright/test'
import { Effect, Path, Schema } from 'effect'
import { fill, openSession, platform, pressKey, seeVisible, text, type Viewport } from '@notrecode/web-plugin/testing'

/**
 * The Spaces panel on the real dev app, at 1280 and 390 px: the palette opens the plugin-contributed kind, the panel
 * draws a space's page tree with the nested page indented under its parent, reads one page's text, saves an edit, says so
 * when the page moved since that read, and rewinds a revision only after the sheet's second press.
 *
 * The fixtures are written through the app's own door (`spaces.create`, `spaces.page.create`, `spaces.page.write`), never
 * through clicks: what the panel reads is what the operations answered.
 *
 * Screenshots under `plugins/spaces/artifacts/` (desktop and phone) with `NOTRECODE_SCREENSHOTS=1`.
 */

const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 900 },
  { name: 'phone', width: 390, height: 844, touch: true },
]

const modKey = globalThis.process?.platform === 'darwin' ? 'Meta' : 'Control'

/** The app's own door, as the page's connection calls it: every fixture is an operation, not simulated input. */
const door = (page: Page) =>
  Effect.gen(function* () {
    const server = yield* Effect.promise(() => page.locator('meta[name="notrecode-server"]').getAttribute('content'))
    const token = yield* Effect.promise(() => page.locator('meta[name="notrecode-token"]').getAttribute('content'))

    assert.isNotNull(server, 'the page carries its transport URL')
    assert.isNotNull(token, 'the page carries its token')
    return (operation: string, input: Schema.Json) => invokeOperation({ server, token, operation, input })
  })

type DoorCall = (operation: string, input: Schema.Json) => ReturnType<typeof invokeOperation>

/** What the three writes below answer: the space, then a page's body at one version. */
const CreatedSpace = Schema.Struct({ space: Schema.Struct({ id: Schema.String, slug: Schema.String }) })
const PageView = Schema.Struct({ page: Schema.Struct({ path: Schema.String }), text: Schema.String, version: Schema.Int, rev: Schema.Int })

const decode = <A>(schema: Schema.Codec<A, unknown>, body: string) => Schema.decodeUnknownEffect(Schema.fromJsonString(schema))(body)

/** One space with a page and a page under it: the tree the panel draws. */
const seed = (call: DoorCall) =>
  Effect.gen(function* () {
    const space = yield* decode(CreatedSpace, yield* call('spaces.create', { title: 'Launch', scope: { kind: 'team' } }))
    yield* call('spaces.page.create', { space: space.space.slug, title: 'Plan', text: 'Ship the launch.\n' })
    yield* call('spaces.page.create', { space: space.space.slug, parent: 'launch/plan', title: 'Risks', text: 'Unknowns.\n' })

    return space.space.slug
  })

/** Another writer moves the page on while the panel still holds the version it read. */
const writeBehindThePanel = (call: DoorCall, slug: string) =>
  Effect.gen(function* () {
    const read = yield* decode(PageView, yield* call('spaces.page.read', { page: `${slug}/plan` }))
    yield* call('spaces.page.write', { page: `${slug}/plan`, text: 'An agent changed this page first.\n', baseVersion: read.version })
  })

/** The panel, from the palette: a plugin-contributed kind is opened through the generic panel opener. */
const openSpaces = (page: Page) =>
  Effect.gen(function* () {
    yield* pressKey(page, `${modKey}+k`)
    yield* seeVisible(page, '#palette-input', 20_000)
    // A cold dev server transforms the island chunk on the first open, so the row appears once the palette is filled.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      yield* fill(page, '#palette-input', 'Open Spaces')
      const row = page.locator('#palette-list [role="option"][data-value="action:panel.open:spaces"]')
      const present = yield* Effect.promise(() =>
        row
          .first()
          .waitFor({ timeout: 20_000 })
          .then(
            () => true,
            () => false,
          ),
      )
      if (present) {
        yield* Effect.promise(() => row.first().click())
        break
      }
      if (attempt === 2) {
        const names = yield* Effect.promise(() => page.locator('#palette-list [role="option"]').allTextContents())
        assert.fail(`the palette lists no "Open Spaces" row: ${names.join(' | ')}`)
      }
    }
    yield* seeVisible(page, '#spaces-panel', 60_000)
  })

const clickOn = (page: Page, selector: string) => Effect.promise(() => page.locator(selector).first().click())

/**
 * Waits for the panel's notice to say what the last action did. A timeout reports both lines the panel could have drawn,
 * so a refusal names its own reason instead of a bare "not found".
 */
const seeNotice = (page: Page, expected: RegExp) =>
  Effect.gen(function* () {
    const shown = yield* Effect.promise(() =>
      page
        .locator('#spaces-notice')
        .filter({ hasText: expected })
        .first()
        .waitFor({ timeout: 20_000 })
        .then(
          () => true,
          () => false,
        ),
    )
    if (shown) return
    const notice = yield* Effect.promise(() =>
      page
        .locator('#spaces-notice')
        .innerText()
        .catch(() => '(none)'),
    )
    const error = yield* Effect.promise(() =>
      page
        .locator('[data-spaces-error]')
        .innerText()
        .catch(() => '(none)'),
    )
    assert.fail(`the panel never said ${String(expected)}: notice "${notice}", error "${error}"`)
  })

/** A `pre` keeps the newline a page body ends with; the panel's claims are about the text, not that newline. */
const pageText = (page: Page) => Effect.map(text(page, '[data-page-text]'), value => value.replace(/\s+$/u, ''))

/** A phone lifts every control to the 44 px touch target (`button-classes.ts`, `press.phone`). */
const seeTouchTarget = (page: Page, selector: string) =>
  Effect.gen(function* () {
    const box = yield* Effect.promise(() => page.locator(selector).first().boundingBox())
    assert.isNotNull(box, `${selector} is drawn before it is measured`)
    assert.isAtLeast(box.height, 44, `${selector} keeps a 44 px target on a phone (height ${box.height})`)
  })

describe('Spaces panel', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'draws the tree, reads a page, saves an edit, names a stale revision and rewinds one, at 1280 and 390',
      () =>
        Effect.gen(function* () {
          const { paths, open, pageErrors } = yield* openSession('[]', {
            // `spaces` is off by default and a page body lives in `drafts`: both are on for this session.
            env: { NOTRECODE_WEB_ENABLE: 'spaces,drafts' },
            artifacts: (yield* Path.Path).resolve(import.meta.dirname, '..', 'artifacts'),
          })

          const slug = yield* Effect.gen(function* () {
            const first = yield* open(viewports[0]!)
            const seeded = yield* seed(yield* door(first))
            yield* Effect.promise(() => first.close())

            return seeded
          })

          for (const viewport of viewports) {
            const page = yield* open(viewport)
            const call = yield* door(page)
            yield* openSpaces(page)

            // The tree: the nested page is drawn, one step deeper than the page it sits under.
            yield* seeVisible(page, `[data-page-open="${slug}/plan/risks"]`, 30_000)
            const depth = yield* Effect.promise(() => page.locator(`[data-page="${slug}/plan/risks"]`).getAttribute('data-page-depth'))
            assert.strictEqual(depth, '1', 'the nested page draws one step under its parent')
            yield* paths.shoot(page, `${viewport.name}-spaces-01-tree.png`)

            // A page's text, as the characters it holds.
            yield* clickOn(page, `[data-page-open="${slug}/plan"]`)
            yield* seeVisible(page, `[data-spaces-page="${slug}/plan"]`)
            assert.strictEqual(yield* pageText(page), 'Ship the launch.')
            yield* paths.shoot(page, `${viewport.name}-spaces-02-page.png`)

            // Save writes with the version the read returned.
            yield* fill(page, '[data-page-draft]', 'Ship the launch on Friday.\n')
            yield* clickOn(page, '[data-page-save]')
            yield* seeNotice(page, /Saved: the page is at revision \d+\./)
            yield* seeVisible(page, '[data-page-text]')
            assert.strictEqual(yield* pageText(page), 'Ship the launch on Friday.')

            // Another writer moves the page on; the panel's next save carries the version it read, so it is refused.
            yield* writeBehindThePanel(call, slug)
            yield* fill(page, '[data-page-draft]', 'My own version of the plan.\n')
            yield* clickOn(page, '[data-page-save]')
            yield* seeVisible(page, '[data-page-conflict]', 30_000)
            assert.include(yield* text(page, '[data-page-conflict]'), 'The page changed since you opened it')
            // Nothing was overwritten: the text the panel read is what it still shows.
            assert.strictEqual(yield* pageText(page), 'Ship the launch on Friday.')
            yield* paths.shoot(page, `${viewport.name}-spaces-03-conflict.png`)

            // History: the sheet lists the revisions, the first press names one, the second rewinds it.
            yield* clickOn(page, '[data-page-history-open]')
            yield* seeVisible(page, '[data-page-history]', 30_000)
            yield* seeVisible(page, '[data-revision-restore="1"]')
            yield* clickOn(page, '[data-revision-restore="1"]')
            yield* seeVisible(page, '#page-dialog')
            yield* paths.shoot(page, `${viewport.name}-spaces-04-restore.png`)
            yield* clickOn(page, '#page-dialog-confirm')
            yield* seeNotice(page, /Restored: revision \d+ carries the old text as a new edit\./)
            assert.strictEqual(yield* pageText(page), 'Ship the launch.')

            // A phone taps: the two actions that change a page are 44 px targets there.
            if (viewport.touch === true) {
              yield* seeTouchTarget(page, '[data-page-save]')
              yield* seeTouchTarget(page, '[data-page-history-open]')
            }

            yield* paths.shoot(page, `${viewport.name}-spaces-05-restored.png`)
            yield* Effect.promise(() => page.close())
          }

          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      // Boots the dev server (Vite + kernel) and Chromium, then two viewports of a tree, a save, a conflict and a
      // rewind: the first palette open waits for Vite to transform the island chunk, which a cold cache makes slow.
      240_000,
    )
  })
})
