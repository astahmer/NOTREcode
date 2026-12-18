import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect } from 'effect'
import { composerValue, fill, openSession, platform, pressKey, seeAttached, seeText, type Viewport } from '@notrecode/web-testing'

const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'phone', width: 390, height: 844, touch: true },
]

const script = JSON.stringify(viewports.map(viewport => ({ text: [`Answered (${viewport.name}).`] })))

const draft = (page: Page) => Effect.promise(() => composerValue(page.locator('#message-draft')))

/**
 * The composer bar's words a person reads: a key hint inside a screen-reader-only span is a 1 px box, so a hint that
 * sizes the layout means the bar prints a keyboard instruction a touch screen cannot follow.
 */
const printedHints = (page: Page) =>
  Effect.promise(() =>
    page.evaluate(selector => {
      const bar = document.querySelector(selector)
      if (bar === null) return ['no composer bar']
      const printed: Array<string> = []
      for (const node of bar.querySelectorAll('*')) {
        const own = Array.from(node.childNodes)
          .filter(child => child.nodeType === 3)
          .map(child => child.textContent ?? '')
          .join('')
        if (!/(Enter|⌘|Ctrl)/u.test(own)) continue
        const box = node.getBoundingClientRect()
        if (box.height > 4 && box.width > 4) printed.push(own.trim())
      }
      return printed
    }, '[data-part="composer-bar"]'),
  )

/** Whether the draft overflows its field, and whether the caret at the draft's end still shows inside it. */
const caretInView = (page: Page) =>
  Effect.promise(() =>
    page.evaluate(() => {
      const field = document.querySelector('#message-draft')
      if (field === null || !('caretRect' in field) || typeof field.caretRect !== 'function' || !('value' in field) || typeof field.value !== 'string')
        return { scrolls: false, caretShows: false }
      const caret: DOMRect = field.caretRect(field.value.length)
      const box = field.getBoundingClientRect()
      return { scrolls: field.scrollHeight > field.clientHeight, caretShows: caret.top >= box.top - 1 && caret.bottom <= box.bottom + 1 }
    }),
  )

describe('web: the composer is an Effect UI body the thread view hosts', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'Shift+Enter keeps typing, Enter sends and clears the field, `/` on an empty field opens the commands',
      () =>
        Effect.gen(function* () {
          const { paths, open, pageErrors } = yield* openSession(script)
          for (const viewport of viewports) {
            const page = yield* open(viewport)
            const shoot = (name: string) => paths.shoot(page, `composer-${viewport.name}-${name}.png`)
            yield* seeAttached(page, '#message-draft')
            const send = page.locator('#send')
            assert.isTrue(yield* Effect.promise(() => send.isDisabled()), 'Send waits for text')
            assert.deepStrictEqual(yield* printedHints(page), [], 'the bar prints no hint a touch screen cannot follow')

            yield* Effect.promise(() => page.locator('#message-draft').click())
            yield* Effect.promise(() => page.keyboard.type('First line'))
            yield* pressKey(page, 'Shift+Enter')
            yield* Effect.promise(() => page.keyboard.type(`second (${viewport.name})`))
            assert.strictEqual(yield* draft(page), `First line\nsecond (${viewport.name})`)
            assert.isFalse(yield* Effect.promise(() => send.isDisabled()), 'Send takes the draft')
            yield* shoot('01-draft')

            yield* pressKey(page, 'Enter')
            yield* seeText(page, '#messages', `Answered (${viewport.name}).`)
            assert.strictEqual(yield* draft(page), '', 'a sent draft leaves the field')
            yield* shoot('02-sent')

            if (viewport.name === 'desktop') {
              yield* Effect.promise(() => page.locator('#message-draft').click())
              for (const line of Array.from({ length: 12 }, (_, index) => String(index + 1))) {
                yield* Effect.promise(() => page.keyboard.type(line))
                yield* pressKey(page, 'Shift+Enter')
              }
              // No typing after the last line break: a typed key scrolls the caret into view on its own and would hide the bug.
              assert.deepStrictEqual(yield* caretInView(page), { scrolls: true, caretShows: true }, 'a line break in a long draft keeps the caret in view')
              yield* fill(page, '#message-draft', '')
            }

            yield* Effect.promise(() => page.locator('#message-draft').focus())
            // `/` is typed, and the card's slash menu offers DSH's commands (a fresh home has no skills).
            yield* pressKey(page, '/')
            yield* seeText(page, '[role="listbox"][aria-label="Mentions and commands"]', '/file')
            assert.strictEqual(yield* draft(page), '/', 'the slash is a character the field keeps')
            yield* pressKey(page, 'Escape')
            yield* Effect.promise(() => page.close())
          }
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      // Boots the dev server (Vite + runtime) and Chromium, then one turn per viewport; the boot alone passed 60 s on a fleet host under load.
      120_000,
    )
  })
})
