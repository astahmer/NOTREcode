import { assert, describe, it } from '@effect/vitest'
import { composerValue, desktop, phone, platform, scriptedTurns, servedSession, shootInto, type Viewport, waitStep } from '@notrecode/web-plugin/testing'
import type { Page } from '@playwright/test'
import { Effect, Path, Schema } from 'effect'

/**
 * One person, two devices, on a real `notre serve`: what Sam types on the desktop and does not send is in the composer
 * when Sam opens the thread on a phone (390x844), what Sam adds there comes back to the desktop, and sending empties
 * both. Every wait is on what a page's field holds; nothing sleeps.
 * `NOTRECODE_SCREENSHOTS=1` writes `plugins/drafts/artifacts/kept-draft-{phone-01-opened,desktop-02-joined}.webp`.
 */

const CreatedThread = Schema.fromJsonString(Schema.Struct({ id: Schema.String }))

const field = '#message-draft'

const connected = (page: Page) =>
  waitStep({ page, step: 'a connected page', locator: page.locator('#connection[data-status="connected"]'), state: 'attached', timeout: 60_000 })

/** The field of `page` holds `text`; a miss names what it held instead. */
const holds = (page: Page, text: string, step: string) =>
  Effect.promise(() =>
    page
      .waitForFunction(
        ([selector, expected]) => {
          const found = document.querySelector(selector ?? '')
          return found !== null && 'value' in found && found.value === expected
        },
        [field, text] as const,
        { timeout: 30_000 },
      )
      .then(() => undefined)
      .catch(async () => {
        const held = await composerValue(page.locator(field))
        throw new Error(`${step}: expected ${JSON.stringify(text)}, the page held ${JSON.stringify(held)}`)
      }),
  )

describe('web: an unsent draft follows its person to another device', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    // Planted fault: without the kept draft's feed the phone opens an empty field and the first wait names it.
    it.effect(
      'text typed on the desktop is in the phone’s composer, an edit there comes back, and a send empties both',
      () =>
        Effect.gen(function* () {
          const path = yield* Path.Path
          const { call, loginLink, open, pageErrors } = yield* servedSession({
            script: scriptedTurns([{ text: ['The branch is frozen.'] }]),
            plugins: {
              drafts: { enabled: true, config: {} },
              'agent-loop': { config: { agents: [{ id: 'default', model: 'scripted/default' }] } },
            },
          })
          const shoot = shootInto({ directory: path.resolve(import.meta.dirname, '..', 'artifacts') })
          const thread = Schema.decodeUnknownSync(CreatedThread)(yield* call('owner', 'threads.create', { title: 'Release notes' })).id

          const openThread = (viewport: Viewport) =>
            Effect.gen(function* () {
              const page = yield* open(viewport, `Sam ${viewport.name}`)
              const link = yield* loginLink('owner')
              yield* Effect.promise(() => page.goto(link))
              yield* connected(page)
              yield* Effect.promise(() => page.goto(`${new URL(page.url()).origin}/?thread=${encodeURIComponent(thread)}`))
              yield* connected(page)
              yield* waitStep({ page, step: 'the composer', locator: page.locator(field), state: 'visible', timeout: 60_000 })

              return page
            })

          const laptop = yield* openThread(desktop)
          yield* Effect.promise(() => laptop.locator(field).click())
          yield* Effect.promise(() => laptop.keyboard.type('Freeze the branch at 18:00'))

          const mobile = yield* openThread(phone)
          yield* holds(mobile, 'Freeze the branch at 18:00', 'the thread opened on the phone')
          yield* shoot(mobile, 'kept-draft-phone-01-opened.png')
          const sideways = yield* Effect.promise(() =>
            mobile.evaluate(() => ({ scroll: document.documentElement.scrollWidth, client: document.documentElement.clientWidth })),
          )
          assert.strictEqual(sideways.scroll, sideways.client, 'the phone page does not scroll sideways')

          yield* Effect.promise(() => mobile.locator(field).tap())
          yield* Effect.promise(() => mobile.keyboard.press('End'))
          yield* Effect.promise(() => mobile.keyboard.type(', then tag it'))
          yield* holds(laptop, 'Freeze the branch at 18:00, then tag it', 'the phone’s edit on the desktop')
          yield* shoot(laptop, 'kept-draft-desktop-02-joined.png')

          yield* Effect.promise(() => laptop.getByRole('button', { name: 'Send', exact: true }).click())
          yield* Effect.all([holds(laptop, '', 'the desktop after the send'), holds(mobile, '', 'the phone after the send')], { concurrency: 'unbounded' })
          assert.deepStrictEqual(pageErrors, [], 'no page errors on either device')
        }).pipe(Effect.scoped),
      // A real `notre serve` and two Chromium contexts.
      180_000,
    )
  })
})
