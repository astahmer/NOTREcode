import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import type { Page } from '@playwright/test'
import { openSession, platform, seeVisible, type Viewport } from '@notrecode/web-plugin/testing'

const phone: Viewport = { name: 'phone', width: 390, height: 844, colorScheme: 'dark', touch: true }
/** The height `interactive-widget=resizes-content` leaves while a phone's soft keyboard is up. */
const withKeyboard = 544
const artifacts = `${import.meta.dirname}/../artifacts`

/** How a phone's keyboard takes height: the page shrinks (Android), or only the visible part does, as iOS leaves it. */
type KeyboardKind = 'page shrinks' | 'only the visible part shrinks'
type Subject = 'bar' | 'dock' | 'search'

interface Reading {
  readonly innerHeight: number
  readonly keyboard: boolean
  readonly caretWithKeyboard: boolean
  readonly closed: boolean
  readonly caretAfterClose: boolean
}

interface SubjectState {
  readonly noKeyboard: boolean
  readonly caretBefore: boolean
  readonly pageShrinks: Reading
  readonly visibleShrinks: Reading
}

const settle = (page: Page) => Effect.promise(() => page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))))

const keyboardUp = (page: Page, kind: KeyboardKind) =>
  Effect.gen(function* () {
    if (kind === 'page shrinks') {
      yield* Effect.promise(() => page.setViewportSize({ width: phone.width, height: withKeyboard }))
      yield* Effect.promise(() => page.waitForFunction(height => window.innerHeight === height, withKeyboard, { timeout: 5_000 }))
    } else {
      yield* Effect.promise(() =>
        page.evaluate(height => {
          const view = window.visualViewport
          if (view === null) throw new Error('no visualViewport')
          Object.defineProperty(view, 'height', { configurable: true, get: () => height })
          view.dispatchEvent(new Event('resize'))
        }, withKeyboard),
      )
    }
    yield* settle(page)
  })

const keyboardDown = (page: Page, kind: KeyboardKind) =>
  Effect.gen(function* () {
    if (kind === 'page shrinks') {
      yield* Effect.promise(() => page.setViewportSize({ width: phone.width, height: phone.height }))
      yield* Effect.promise(() => page.waitForFunction(height => window.innerHeight === height, phone.height, { timeout: 5_000 }))
    } else {
      yield* Effect.promise(() =>
        page.evaluate(() => {
          const view = window.visualViewport
          if (view === null) throw new Error('no visualViewport')
          Reflect.deleteProperty(view, 'height')
          view.dispatchEvent(new Event('resize'))
        }),
      )
    }
    yield* settle(page)
  })

const caretInDraft = (page: Page) =>
  Effect.promise(() =>
    page.waitForFunction(() => document.querySelector('#message-draft')?.contains(document.activeElement) === true, undefined, {
      timeout: 10_000,
    }),
  )

const caretInSearch = (page: Page) =>
  Effect.promise(() =>
    page.waitForFunction(
      () => document.querySelector('#search-screen')?.contains(document.activeElement) === true && document.activeElement?.id === 'palette-input',
      undefined,
      { timeout: 10_000 },
    ),
  )

const caretOf = (page: Page, subject: Subject) =>
  Effect.promise(() =>
    page.evaluate(
      which =>
        which === 'search'
          ? document.querySelector('#search-screen')?.contains(document.activeElement) === true && document.activeElement?.id === 'palette-input'
          : document.querySelector('#message-draft')?.contains(document.activeElement) === true,
      subject,
    ),
  )

/** The boxes of the named elements, read once two animation frames agree. */
const settledBoxes = (page: Page, selectors: ReadonlyArray<string>) =>
  Effect.promise(async () => {
    const read = () =>
      page.evaluate(names => {
        const found: Record<string, { top: number; bottom: number } | null> = {}
        for (const name of names) {
          const node = document.querySelector(name)
          if (!(node instanceof Element)) {
            found[name] = null
            continue
          }
          const rect = node.getBoundingClientRect()
          found[name] = { top: Math.round(rect.top * 10) / 10, bottom: Math.round(rect.bottom * 10) / 10 }
        }
        return found
      }, selectors)
    const twoFrames = () => page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))))
    let last = await read()
    for (let turn = 0; turn < 20; turn += 1) {
      await twoFrames()
      const next = await read()
      if (JSON.stringify(next) === JSON.stringify(last)) return next
      last = next
    }
    return last
  })

/**
 * A phone's bottom bar steps aside for the soft keyboard, not for the caret: New puts the caret in the message box from
 * script, where a phone may show no keyboard, and Android's Back closes the keyboard and leaves the caret in the field.
 * The bar stays while no keyboard is up, hides while the keyboard is up, and comes back once it closes, whether the page
 * shrinks or only its visible part does. The floating dock and the Search screen follow the same rule.
 */
describe('web: the phone bottom bar returns when the keyboard is closed', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'stays while no keyboard is up, steps aside for the keyboard, and returns when it closes, for the bar, the dock and Search',
      () =>
        Effect.gen(function* () {
          const { open, invoke, pageErrors, paths } = yield* openSession(JSON.stringify([{ text: ['Hi.'] }]), { artifacts })
          const states: Partial<Record<Subject, SubjectState>> = {}
          for (const subject of ['bar', 'dock', 'search'] as const) {
            yield* invoke('config.set', { key: 'web.floatingPhoneLook', value: subject === 'dock' })
            if (subject === 'search') yield* invoke('config.set', { key: 'web.searchOpensIn', value: 'screen' })
            const page = yield* open(phone)
            yield* seeVisible(page, '#phone-nav-threads', 20_000)
            if (subject === 'dock') yield* seeVisible(page, '#phone-nav[data-phone-dock]', 10_000)
            if (subject === 'search') {
              yield* seeVisible(page, '#phone-nav-search', 10_000)
              yield* Effect.promise(() => page.locator('#phone-nav-search').click())
              yield* seeVisible(page, '#palette-input', 10_000)
              yield* Effect.promise(() => page.locator('#palette-input').click())
              yield* caretInSearch(page)
            } else {
              // New floats over the bar on the Threads list; on the thread page it has none.
              yield* Effect.promise(() => page.locator('#phone-nav-threads').click())
              yield* seeVisible(page, '#phone-nav-new', 10_000)
              yield* Effect.promise(() => page.locator('#phone-nav-new').click())
              yield* caretInDraft(page)
            }
            const selector = subject === 'dock' ? '#phone-nav[data-phone-dock]' : '#phone-nav'
            const shown = () => Effect.promise(() => page.locator(selector).first().isVisible())

            // b. No keyboard came up: the viewport is still full height and the bar must show.
            yield* settle(page)
            const noKeyboard = yield* shown()
            const caretBefore = yield* caretOf(page, subject)
            const reading = (kind: KeyboardKind, name: string) =>
              Effect.gen(function* () {
                // c. Keyboard up: the bar must hide while the caret stays in the box.
                yield* keyboardUp(page, kind)
                const innerHeight = yield* Effect.promise(() => page.evaluate(() => window.innerHeight))
                const keyboard = yield* shown()
                const caretWithKeyboard = yield* caretOf(page, subject)
                // d. Keyboard closed with the caret kept: the bar must come back and the caret stay in the box.
                yield* keyboardDown(page, kind)
                const closed = yield* shown()
                const caretAfterClose = yield* caretOf(page, subject)
                yield* paths.shoot(page, `phone-bar-returns/${subject}-${name}-keyboard-closed.png`)

                return { innerHeight, keyboard, caretWithKeyboard, closed, caretAfterClose }
              })
            const pageShrinks = yield* reading('page shrinks', 'pageShrinks')
            const visibleShrinks = yield* reading('only the visible part shrinks', 'visibleShrinks')
            states[subject] = { noKeyboard, caretBefore, pageShrinks, visibleShrinks }
            yield* Effect.promise(() => page.close())
          }
          const settled = { keyboard: false, caretWithKeyboard: true, closed: true, caretAfterClose: true }
          const expected = (): SubjectState => ({
            noKeyboard: true,
            caretBefore: true,
            pageShrinks: { innerHeight: withKeyboard, ...settled },
            // Only the visible part shrank: the layout viewport, and so the page's height, stays full.
            visibleShrinks: { innerHeight: phone.height, ...settled },
          })
          assert.deepStrictEqual(
            states,
            { bar: expected(), dock: expected(), search: expected() },
            'the bar shows while no keyboard is up, hides for the keyboard, and comes back when it closes',
          )
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
        }).pipe(Effect.scoped),
      // Justified: one served page per case and one thread each, on a loaded fleet host.
      150_000,
    )

    it.effect(
      'keeps the composer and Search above the open folding bar while the caret is in their field and no keyboard is up',
      () =>
        Effect.gen(function* () {
          const { open, invoke, pageErrors } = yield* openSession(JSON.stringify([{ text: ['Hi.'] }]), { artifacts })
          yield* invoke('config.set', { key: 'web.phoneBar', value: { places: ['threads', 'new', 'search'], hides: 'scroll' } })
          yield* invoke('config.set', { key: 'web.searchOpensIn', value: 'screen' })
          const page = yield* open(phone)
          yield* seeVisible(page, '#message-draft', 20_000)
          // A thread with a message open.
          yield* Effect.promise(() => page.locator('#message-draft').fill('Folding bar'))
          yield* Effect.promise(() => page.locator('#message-draft').press('Enter'))
          yield* Effect.promise(() => page.getByText('Hi.').filter({ visible: true }).first().waitFor({ timeout: 30_000 }))
          yield* seeVisible(page, '#phone-nav[data-phone-bar-over]:not([data-hidden])', 10_000)
          const keyboard = () =>
            Effect.promise(() =>
              page.evaluate(() => ({
                height: window.innerHeight,
                up: document.documentElement.hasAttribute('data-keyboard'),
                down: document.documentElement.hasAttribute('data-keyboard-down'),
              })),
            )
          // Caret in the message box, no keyboard: the bar is visible and the composer card ends above the open bar.
          yield* Effect.promise(() => page.locator('#message-draft').focus())
          yield* caretInDraft(page)
          yield* settle(page)
          assert.deepStrictEqual(yield* keyboard(), { height: phone.height, up: false, down: true }, 'no keyboard with the caret in the message box')
          const thread = yield* settledBoxes(page, ['#phone-nav', '#phone-nav-search', '[data-part="composer-card"]'])
          const place = thread['#phone-nav-search']
          const composer = thread['[data-part="composer-card"]']
          if (place === null || place === undefined || composer === null || composer === undefined)
            return yield* Effect.die(new Error(`a box of the thread is missing: ${JSON.stringify(thread)}`))
          assert.isTrue(yield* Effect.promise(() => page.locator('#phone-nav').isVisible()), 'the bar is visible with the caret in the message box')
          assert.isAtMost(composer.bottom, place.top, `the composer card ends above the open bar: ${JSON.stringify(thread)}`)
          // The same for the Search field: the Search screen ends above the open bar.
          yield* Effect.promise(() => page.locator('#phone-nav-search').click())
          yield* seeVisible(page, '#search-screen', 10_000)
          yield* seeVisible(page, '#palette-input', 10_000)
          yield* Effect.promise(() => page.locator('#palette-input').click())
          yield* caretInSearch(page)
          yield* settle(page)
          assert.deepStrictEqual(yield* keyboard(), { height: phone.height, up: false, down: true }, 'no keyboard with the caret in Search')
          const search = yield* settledBoxes(page, ['#phone-nav', '#phone-nav-search', '#search-screen'])
          const searchPlace = search['#phone-nav-search']
          const screen = search['#search-screen']
          if (searchPlace === null || searchPlace === undefined || screen === null || screen === undefined)
            return yield* Effect.die(new Error(`a box of Search is missing: ${JSON.stringify(search)}`))
          assert.isTrue(yield* Effect.promise(() => page.locator('#phone-nav').isVisible()), 'the bar is visible with the caret in Search')
          assert.isAtMost(screen.bottom, searchPlace.top, `the Search screen ends above the open bar: ${JSON.stringify(search)}`)
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
          yield* Effect.promise(() => page.close())
        }).pipe(Effect.scoped),
      // Justified: one served page, one thread and one turn, on a loaded fleet host.
      120_000,
    )
  })
})
