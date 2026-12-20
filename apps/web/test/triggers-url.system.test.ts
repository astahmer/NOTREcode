import { invokeOperation } from '@notrecode/kernel-test/child'
import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect, Schema } from 'effect'
import { openSession, platform, runPageCommand, type Viewport } from '@notrecode/web-testing'

/**
 * The Triggers panel keeps the trigger whose history is open in the address bar (`url-state.ts`). This drives the real
 * page — a reload, and Back/Forward over an entry the address bar names — instead of trusting the model, so a view that
 * keeps the choice in its own state only fails here. One session, at 1280 and 390 px.
 *
 * After a reload the checks read the DOM, not the layout: a phone draws one panel at a time behind its switcher and a
 * dock comes back panel by panel, so a view that is restored is attached and carries its state, not necessarily drawn.
 */

const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 800, colorScheme: 'light' },
  { name: 'phone', width: 390, height: 844, touch: true },
]

/** Waits for the first match to be drawn: a launcher, a chip and a row are clicked after this. */
const seeFirst = (page: Page, selector: string, timeout = 15_000) => Effect.promise(() => page.locator(selector).first().waitFor({ state: 'visible', timeout }))

/** Waits for an element to exist, drawn or not: what a reload restored on a phone is behind the switcher. */
const seeAttached = (page: Page, selector: string, timeout = 30_000) =>
  Effect.promise(() => page.locator(selector).first().waitFor({ state: 'attached', timeout }))

/**
 * Waits until the address bar carries `expected` for one field of a plugin view's URL state (`null`: carries none),
 * under the panel-less name (`p.triggers.trigger`) or a panel's own (`p.triggers.p3.trigger`). A view writes it through a
 * Command after it redraws, so the address bar is waited on, never read once.
 */
const seeUrlField = (page: Page, plugin: string, name: string, expected: string | null) =>
  Effect.promise(() =>
    page
      .waitForFunction(
        ([plugin, name, expected]) => {
          const pattern = new RegExp(`^p\\.${plugin.replaceAll('.', '\\.')}(?:\\.p\\d+)?\\.${name}$`, 'u')
          const values = [...new URL(location.href).searchParams].filter(([key]) => pattern.test(key)).map(([, value]) => value)
          return expected === null ? values.length === 0 : values.includes(expected)
        },
        [plugin, name, expected] as const,
        { timeout: 10_000 },
      )
      .catch(() => Promise.reject(new Error(`the address bar never carried ${plugin}.${name}=${expected}: ${page.url()}`))),
  )

/** The name a plugin view's field is written under now (`p.triggers.p3.trigger`), for a test that pushes its own entry. */
const urlFieldName = (page: Page, plugin: string, name: string) =>
  Effect.promise(async () => {
    const pattern = new RegExp(`^p\\.${plugin.replaceAll('.', '\\.')}(?:\\.p\\d+)?\\.${name}$`, 'u')
    return [...new URL(page.url()).searchParams.keys()].find(key => pattern.test(key)) ?? `p.${plugin}.${name}`
  })

/** Waits for `selector` to match nothing, optionally: an absence cannot wait for what should never appear. */
const seeGone = (page: Page, selector: string, timeout = 20_000) =>
  Effect.promise(() => page.waitForFunction(s => document.querySelectorAll(s).length === 0, selector, { timeout }))

/**
 * Pushes an address-bar entry of its own, which the next Back and Forward then walk over: `null` removes a parameter,
 * a value sets it. The shell writes the entries a person walks; this one only says which entry Back lands on.
 */
const pushSearch = (page: Page, changes: Readonly<Record<string, string | null>>) =>
  Effect.promise(() =>
    page.evaluate(entries => {
      const url = new URL(location.href)
      for (const [name, value] of entries) {
        if (value === null) url.searchParams.delete(name)
        else url.searchParams.set(name, value)
      }
      history.pushState(null, '', url)
    }, Object.entries(changes)),
  )

describe('the trigger choice lives in the address bar', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'Triggers restores the trigger whose history is open on reload, and Back/Forward open and close it',
      () =>
        Effect.gen(function* () {
          const { open, pageErrors } = yield* openSession('[]')
          for (const viewport of viewports) {
            const page = yield* open(viewport)
            const server = yield* Effect.promise(() => page.locator('meta[name="notrecode-server"]').getAttribute('content'))
            const token = yield* Effect.promise(() => page.locator('meta[name="notrecode-token"]').getAttribute('content'))
            assert.isNotNull(server, 'the page carries its transport URL')
            assert.isNotNull(token, 'the page carries its token')
            const call = (operation: string, input: Schema.Json) => invokeOperation({ server, token, operation, input })
            const created = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Struct({ id: Schema.String, summary: Schema.String })))(
              yield* call('triggers.create', {
                name: `nightly check ${viewport.name}`,
                source: { type: 'cron', config: { expression: '0 3 * * *' } },
                action: { _tag: 'Invoke', operation: 'threads.list', input: {} },
              }),
            )
            // One fire in its history, so the open row has something to show: a dry run records why it would have run.
            yield* call('triggers.fire', { id: created.id, summary: 'a nightly check', dryRun: true })

            yield* runPageCommand({ page, command: 'page.panel.open', input: { kind: 'triggers' } })
            yield* seeFirst(page, '#triggers-panel', 30_000)
            yield* Effect.promise(() => page.locator(`[data-trigger-history="${created.id}"]`).click())
            yield* seeFirst(page, `[data-history="${created.id}"]`)
            // The open trigger is in the address bar.
            yield* seeUrlField(page, 'triggers', 'trigger', created.id)

            // A reload boots on the trigger the address bar names, and reads its history again: the layout store reopened
            // the Triggers panel, and the panel reads `p.triggers.trigger` from the address bar on either viewport.
            // The layout save lands after a debounce, so the reload waits on its signal to return under the same panel id.
            yield* Effect.promise(() => page.locator('[data-wb-root][data-wb-saved="true"]').waitFor({ state: 'attached', timeout: 20_000 }))
            yield* Effect.promise(() => page.reload())
            yield* seeAttached(page, '#connection[data-status="connected"]')
            yield* seeAttached(page, '#triggers-panel', 30_000)
            yield* seeAttached(page, `[data-history="${created.id}"] [data-fire-list]`, 30_000)

            // Back and Forward are the address bar's trigger: Forward names none, and the history closes.
            yield* pushSearch(page, { [yield* urlFieldName(page, 'triggers', 'trigger')]: null })
            yield* Effect.promise(() => page.goBack())
            yield* seeAttached(page, `[data-history="${created.id}"]`)
            yield* Effect.promise(() => page.goForward())
            yield* seeGone(page, `[data-history="${created.id}"]`)
            // Forward names no trigger.
            yield* seeUrlField(page, 'triggers', 'trigger', null)
          }
          assert.deepStrictEqual(pageErrors, [], 'the page reported no error')
        }),
      // Two viewports, each with a real trigger, a Settings dialog and a reload: the trigger is one operation call, the
      // rest is the browser.
      180_000,
    )
  })
})
