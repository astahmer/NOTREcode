import { assert, describe, it } from '@effect/vitest'
import { desktop, phone, platform, scriptedTurns, servedSession, shootInto, type Viewport, waitStep } from '@notrecode/web-plugin/testing'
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

/** What a page shows of the draft: its field, the thread the binder follows, the text agreed with the server, its errors. */
const shown = (page: Page, errors: ReadonlyArray<string>) =>
  Effect.promise(async () => {
    const state = await page.evaluate(selector => {
      const found = document.querySelector(selector)
      return {
        field: found !== null && 'value' in found ? String(found.value) : null,
        fields: document.querySelectorAll('[data-part="composer-editor"]').length,
        shared: found?.getAttribute('data-shared') ?? null,
        binders: [...document.querySelectorAll('[data-part="composer-cursors"]')].map(binder => binder.getAttribute('data-thread')),
        connection: document.querySelector('#connection')?.getAttribute('data-status') ?? null,
        agreed: localStorage.getItem('notrecode.kept-drafts'),
      }
    }, field)
    return JSON.stringify({ ...state, errors: errors.slice(-5) })
  })

/** The field of `page` holds `text`; a miss carries what `explain` read, so it names the side that lost the words. */
const holds = (page: Page, text: string, step: string, explain: Effect.Effect<string>) =>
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
      .then(
        () => true,
        () => false,
      ),
  ).pipe(
    Effect.flatMap(isHeld =>
      isHeld ? Effect.void : Effect.flatMap(explain, found => Effect.die(new Error(`${step}: expected ${JSON.stringify(text)}\n${found}`))),
    ),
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

          const errors: Record<string, Array<string>> = {}
          const openThread = (viewport: Viewport) =>
            Effect.gen(function* () {
              const page = yield* open(viewport, `Sam ${viewport.name}`)
              const heard: Array<string> = []
              errors[viewport.name] = heard
              page.on('console', line => {
                if (line.type() === 'error' || line.type() === 'warning') heard.push(line.text())
              })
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
          const explain = Effect.gen(function* () {
            const server = yield* call('owner', 'drafts.kept', { thread })
            const [onLaptop, onPhone] = [yield* shown(laptop, errors[desktop.name] ?? []), yield* shown(mobile, errors[phone.name] ?? [])]

            return `server: ${server}\ndesktop: ${onLaptop}\nphone: ${onPhone}`
          })
          yield* holds(mobile, 'Freeze the branch at 18:00', 'the thread opened on the phone', explain)
          yield* shoot(mobile, 'kept-draft-phone-01-opened.png')
          const sideways = yield* Effect.promise(() =>
            mobile.evaluate(() => ({ scroll: document.documentElement.scrollWidth, client: document.documentElement.clientWidth })),
          )
          assert.strictEqual(sideways.scroll, sideways.client, 'the phone page does not scroll sideways')

          yield* Effect.promise(() => mobile.locator(field).tap())
          // End scrolls the page on macOS and moves no caret there: the text goes on where the tap landed.
          yield* Effect.promise(() =>
            mobile
              .locator(field)
              .evaluate((element: HTMLElement & { value: string; setSelectionRange: (start: number, end: number) => void }) =>
                element.setSelectionRange(element.value.length, element.value.length),
              ),
          )
          yield* Effect.promise(() => mobile.keyboard.type(', then tag it'))
          yield* holds(laptop, 'Freeze the branch at 18:00, then tag it', 'the phone’s edit on the desktop', explain)
          yield* shoot(laptop, 'kept-draft-desktop-02-joined.png')

          yield* Effect.promise(() => laptop.getByRole('button', { name: 'Send', exact: true }).click())
          yield* Effect.all([holds(laptop, '', 'the desktop after the send', explain), holds(mobile, '', 'the phone after the send', explain)], {
            concurrency: 'unbounded',
          })
          assert.deepStrictEqual(pageErrors, [], 'no page errors on either device')
        }).pipe(Effect.scoped),
      // A real `notre serve` and two Chromium contexts.
      180_000,
    )
  })
})
