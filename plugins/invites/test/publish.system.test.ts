import { assert, describe, it } from '@effect/vitest'
import { desktop, openThreads, phone, pickOption, platform, servedSession, shootInto, type Viewport, waitStep } from '@notrecode/web-plugin/testing'
import type { Page } from '@playwright/test'
import { Effect, Path, Schema } from 'effect'

/**
 * Publish on the real app (multiplayer M23, D60–D64): one real `notre serve` with share-links on. The owner (Sam), at
 * 1280 px, presses "Share from here" on his second message: Share opens on Publish with the range starting there. He ends
 * it at the third message, reads the server's redacted preview ("1 secret, 1 path hidden") and presses Publish & copy. A
 * browser that never signed in opens the public link at 390 px (and 1280 px): it reads those two messages only, the key
 * and his home folder hidden, and nothing of the messages around them. On his phone, Share is a bottom sheet whose
 * Publish tab lists the page with its view and its 44 px Revoke.
 * `NOTRECODE_SCREENSHOTS=1` writes `plugins/invites/artifacts/publish-{desktop-01-range,desktop-02-published,
 * public-phone-01-page,public-desktop-01-page,phone-01-pages}.webp`.
 */

/** `@notrecode/web-testing`'s `bothViewports`, through the plugin's test seam (a plugin depends on no harness package). */
const bothViewports: ReadonlyArray<Viewport> = [desktop, phone]

const Created = Schema.fromJsonString(Schema.Struct({ id: Schema.String }))
const Sent = Schema.fromJsonString(Schema.Struct({ id: Schema.String, seq: Schema.Int }))

/** The page is signed in and live. */
const connected = (page: Page) =>
  waitStep({ page, step: 'a connected page', locator: page.locator('#connection[data-status="connected"]'), state: 'attached', timeout: 60_000 })

const openThread = (page: Page, viewport: Viewport, title: string, threadId: string) =>
  Effect.gen(function* () {
    yield* openThreads(page, viewport)
    yield* Effect.promise(async () => {
      const row = page.locator('#threads li[data-thread]', { hasText: title })
      await row.waitFor({ state: 'attached', timeout: 30_000 })
      await row.locator('button').first().click()
    })
    yield* waitStep({ page, step: 'the thread panel', locator: page.locator(`[data-thread-panel="${threadId}"]`), state: 'attached' })
  })

/** A sheet's entrance has run to its end before it is measured or drawn. */
const settled = (page: Page, selector: string) =>
  Effect.promise(() => page.locator(selector).evaluate(element => Promise.all(element.getAnimations({ subtree: true }).map(animation => animation.finished))))

describe('web: Publish a range of a thread as a public page', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'the owner publishes from his second message to his third at 1280 px; a stranger’s browser reads only that range, redacted',
      () =>
        Effect.gen(function* () {
          const path = yield* Path.Path
          // Off in the shipped profile: publishing a thread is opt-in (VISION §5.13).
          const { call, loginLink, open, pageErrors } = yield* servedSession({ plugins: { 'share-links': { enabled: true, config: {} } } })
          const owner = (operation: string, body: Schema.Json) => call('owner', operation, body)
          const shoot = shootInto({ directory: path.resolve(import.meta.dirname, '..', 'artifacts') })

          yield* owner('participants.set', { name: 'Sam' })
          const title = 'Retries'
          const thread = Schema.decodeUnknownSync(Created)(yield* owner('threads.create', { title })).id
          const send = (text: string) =>
            Effect.map(owner('messages.send', { thread, parts: [{ _tag: 'Text', text }] }), body => Schema.decodeUnknownSync(Sent)(body))
          const key = 'sk-proj-abcdefghijklmnop1234'
          // A person's home folder as the page's redaction knows them (`/home/<name>`, `/Users/<name>`).
          const home = '/home/sam'
          yield* send('Kickoff notes that stay private.')
          const first = yield* send(`Use a queue for the retries; the key ${key} is in ${home}/notes/retries.md`)
          const last = yield* send('Capped at three attempts, then the inbox.')
          yield* send('Payroll numbers that stay private.')

          // Sam, at 1280 px: "Share from here" on the second message's ⋯.
          const sam = yield* open(desktop, 'sam desktop')
          yield* Effect.promise(async () => sam.goto(await Effect.runPromise(loginLink('owner'))))
          yield* connected(sam)
          yield* openThread(sam, desktop, title, thread)
          const message = sam.locator(`[data-message-id="${first.id}"]`)
          yield* Effect.promise(() => message.hover())
          yield* Effect.promise(() => message.locator('[data-message-menu]').click())
          yield* Effect.promise(() => sam.locator('[data-message-menu-item]', { hasText: 'Share from here' }).click())
          const range = sam.locator('[data-publish="range"]')
          yield* waitStep({ page: sam, step: 'Publish opened on a range', locator: range, state: 'visible' })
          assert.strictEqual(yield* Effect.promise(() => sam.locator('[data-share-tab="publish"]').getAttribute('aria-pressed')), 'true')
          yield* pickOption(sam, 'publish-to', String(last.seq))
          const preview = sam.locator('[data-publish="preview"]')
          yield* waitStep({ page: sam, step: 'the range’s preview', locator: preview.locator(`[data-publish-entry="${last.seq}"]`), state: 'visible' })
          assert.deepStrictEqual(
            yield* Effect.promise(() =>
              preview.locator('[data-publish-entry]').evaluateAll(entries => entries.map(entry => entry.getAttribute('data-publish-entry'))),
            ),
            [String(first.seq), String(last.seq)],
            'the preview holds the range and nothing around it',
          )
          const previewText = yield* Effect.promise(() => preview.innerText())
          assert.notInclude(previewText, key, 'the server redacted the key before the preview reached the page')
          assert.notInclude(previewText, home, 'and the home folder')
          assert.isAtLeast(yield* Effect.promise(() => preview.locator('[data-redacted]').count()), 2, 'what was hidden is marked')
          assert.strictEqual(yield* Effect.promise(() => sam.locator('[data-publish="counts"]').innerText()), '1 secret, 1 path hidden')
          yield* settled(sam, '[data-share="sheet"]')
          yield* shoot(sam, 'publish-desktop-01-range.png')

          yield* Effect.promise(() => sam.locator('[data-publish="publish"]').click())
          const published = sam.locator('[data-publish="published"] input')
          yield* waitStep({ page: sam, step: 'the published link', locator: published, state: 'visible' })
          const link = yield* Effect.promise(() => published.inputValue())
          assert.match(link, /\/share\/msl_[A-Za-z0-9_-]+$/u, link)
          yield* waitStep({ page: sam, step: 'the page in the list', locator: sam.locator('[data-publish-page]'), state: 'visible' })
          assert.isTrue(yield* Effect.promise(() => range.isVisible()), 'the range stays as picked once published')
          yield* shoot(sam, 'publish-desktop-02-published.png')

          // A browser that never signed in: the public page holds the range, redacted, at 390 and 1280 px.
          for (const viewport of bothViewports) {
            const stranger = yield* open(viewport, `stranger ${viewport.name}`)
            const response = yield* Effect.promise(() => stranger.goto(link))
            assert.strictEqual(response?.status(), 200)
            const page = yield* Effect.promise(() => stranger.locator('body').innerText())
            assert.include(page, 'Use a queue for the retries')
            assert.include(page, 'Capped at three attempts')
            assert.notInclude(page, 'Kickoff notes', 'the message before the range is not published')
            assert.notInclude(page, 'Payroll numbers', 'nor the one after it')
            assert.notInclude(page, key, 'the key never reaches the public page')
            assert.notInclude(page, home, 'nor the home folder')
            assert.include(page, '~/notes/retries.md', 'the path reads from the home folder')
            const overflow = yield* Effect.promise(() => stranger.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth))
            assert.strictEqual(overflow, 0, `the public page does not scroll sideways at ${viewport.width} px`)
            yield* shoot(stranger, `publish-public-${viewport.name}-01-page.png`)
          }
          // The same 404 for a token nobody minted: the page names no reason.
          const strangerAgain = yield* open(phone, 'stranger unknown')
          const unknown = yield* Effect.promise(() => strangerAgain.goto(link.replace(/msl_[A-Za-z0-9_-]+$/u, 'msl_unknown')))
          assert.strictEqual(unknown?.status(), 404)

          // Sam's phone: Share is a bottom sheet; Publish lists the page, read twice, with a 44 px Revoke.
          const samPhone = yield* open(phone, 'sam phone')
          yield* Effect.promise(async () => samPhone.goto(await Effect.runPromise(loginLink('owner'))))
          yield* connected(samPhone)
          yield* openThread(samPhone, phone, title, thread)
          yield* Effect.promise(() => samPhone.locator('[data-share="open"]').click())
          yield* Effect.promise(() => samPhone.locator('[data-share-tab="publish"]').click())
          const pageRow = samPhone.locator('[data-publish-page]')
          yield* waitStep({ page: samPhone, step: 'the page in the phone’s list', locator: pageRow, state: 'visible' })
          assert.include(yield* Effect.promise(() => pageRow.innerText()), '2 views', 'each stranger’s read counted once')
          for (const control of ['[data-publish="publish"]', '[data-publish="download"]', '[data-publish="revoke"]', '[data-share-tab="publish"]']) {
            const box = yield* Effect.promise(() => samPhone.locator(control).first().boundingBox())
            assert.isAtLeast(box?.height ?? 0, 44, `${control} is a 44 px target on a phone`)
          }
          yield* settled(samPhone, '[data-share="sheet"]')
          const sheet = yield* Effect.promise(() => samPhone.locator('[data-share="sheet"]').boundingBox())
          assert.strictEqual(Math.round(sheet?.width ?? 0), phone.width, 'a sheet the phone’s width')
          assert.strictEqual(Math.round((sheet?.y ?? 0) + (sheet?.height ?? 0)), phone.height, 'held at the bottom of the screen')
          yield* shoot(samPhone, 'publish-phone-01-pages.png')
          assert.deepStrictEqual(pageErrors, [], 'no page errors on any page')
        }).pipe(Effect.scoped),
      // A whole web build, a real `notre serve` and five Chromium contexts.
      300_000,
    )
  })
})
