import type { Locator, Page } from '@playwright/test'
import { Effect } from 'effect'

/** What a session's page logged: its errors and its failed requests, read when a step gives up. */
export const pageLogs = new WeakMap<Page, { readonly errors: ReadonlyArray<string>; readonly failures: ReadonlyArray<string> }>()

/**
 * What the page shows when a step gives up: its address, open dialogs, panels still loading and the drawn element ids,
 * with the session's last page errors and the page's failed requests, so a failed wait says where the page stood
 * instead of only which selector never came.
 */
const pageState = (page: Page) =>
  Promise.all([
    page.evaluate(() => ({
      url: location.href,
      dialogs: [...document.querySelectorAll('dialog[open], [role="dialog"]')].map(element => element.id || element.tagName.toLowerCase()),
      loading: document.querySelectorAll('[data-wb-loading]').length,
    })),
    page
      .locator('[id]')
      .filter({ visible: true })
      .evaluateAll(elements => elements.map(element => element.id).slice(0, 80)),
  ]).then(
    ([state, drawn]) => JSON.stringify({ ...state, drawn, errors: pageLogs.get(page)?.errors.slice(-10), failures: pageLogs.get(page)?.failures.slice(-10) }),
    (error: unknown) => `unreadable (${String(error)})`,
  )

/**
 * The longest one step of a browser test waits for its DOM signal. A signal that never comes then fails that step, by
 * name and with the page's state, instead of spending the whole test's budget on a wait nobody can attribute.
 */
const stepTimeout = 45_000

/** Waits for `locator` to reach `state`; past `timeout` it fails naming `step` and dumping the page. */
export const waitStep = (options: {
  readonly page: Page
  readonly step: string
  readonly locator: Locator
  readonly state?: 'attached' | 'detached' | 'visible' | 'hidden'
  readonly timeout?: number
}) =>
  Effect.promise(async () => {
    const state = options.state ?? 'visible'
    const timeout = options.timeout ?? stepTimeout
    try {
      await options.locator.waitFor({ state, timeout })
    } catch (error) {
      throw new Error(`${options.step}: not ${state} after ${timeout} ms; page ${await pageState(options.page)}`, { cause: error })
    }
  })

/** Waits for an element holding `text` to be drawn. */
export const seeText = (page: Page, selector: string, text: string) =>
  waitStep({ page, step: `see "${text}" in ${selector}`, locator: page.locator(selector, { hasText: text }) })

/** Waits for an element to exist, drawn or not (a state carried only by an attribute and screen-reader text). */
export const seeAttached = (page: Page, selector: string) =>
  waitStep({ page, step: `see ${selector} attached`, locator: page.locator(selector), state: 'attached' })

/** Waits until exactly `total` elements match. */
export const seeCount = Effect.fn('page count wait')(function* (page: Page, selector: string, total: number) {
  const found = page.locator(selector)
  if (total > 0) yield* waitStep({ page, step: `see ${total} of ${selector}`, locator: found.nth(total - 1), state: 'attached' })
  yield* waitStep({ page, step: `see no more than ${total} of ${selector}`, locator: found.nth(total), state: 'detached' })
})

/** Waits for every element `selector` matches to leave the page. */
export const seeGone = (page: Page, selector: string) => waitStep({ page, step: `see ${selector} gone`, locator: page.locator(selector), state: 'detached' })

/**
 * Waits for an element to be drawn, visible to the person: an island's host left `hidden` keeps its whole view out of
 * the layout. Bounded, because a view that never appears must name its selector instead of spending the test's budget.
 */
export const seeVisible = (page: Page, selector: string, timeout = 5_000) => Effect.promise(() => page.locator(selector).waitFor({ state: 'visible', timeout }))

/** True once `locator` is attached within `timeout`; a late one answers false instead of failing. */
export const attachedWithin = (locator: Locator, timeout: number) =>
  Effect.promise(() =>
    locator.waitFor({ state: 'attached', timeout }).then(
      () => true,
      () => false,
    ),
  )

/** How many elements `selector` matches that hold `text`. */
export const count = (page: Page, selector: string, text: string) => Effect.promise(() => page.locator(selector, { hasText: text }).count())

/** The drawn text of the element `selector` matches. */
export const text = (page: Page, selector: string) => Effect.promise(() => page.locator(selector).innerText())
