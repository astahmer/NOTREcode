import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect, Schedule, Schema } from 'effect'
import { desktop, DevSession, openThreads, phone, pressKey, seeAttached, seeText, SessionLayer } from '@notrecode/web-testing'
import { showThread } from './fixtures/boxes.ts'

/**
 * A search result opens its thread at the message it found (owner 2026-12-24, megacook of long threads): the palette's
 * Messages rows and the thread list's own search used to land at the thread's last line, far below the match. Only a
 * browser scrolls, so the claim is where the message stands on screen; `NOTRECODE_SCREENSHOTS=1` keeps the pictures.
 */

/** Answers a search for `attic` as the server does while it fills its index. */
const preparing = new URL('./fixtures/search-preparing.ts', import.meta.url).pathname

const Created = Schema.Struct({ id: Schema.String })
const wanted = 'The release day is Thursday, never Friday.'
/** Enough after it that the thread's last line is many screens below the message. */
const after = 40

const send = Effect.fn('send')(function* (input: { readonly thread: string; readonly text: string }) {
  const { invoke } = yield* DevSession
  yield* invoke('messages.send', { thread: input.thread, parts: [{ _tag: 'Text', text: input.text }] })
})

/** Where the message stands: `in view` once it is inside the window, else what the page shows instead. */
const wantedPlace = (page: Page) =>
  Effect.promise(() =>
    page.evaluate(text => {
      const rows = [...document.querySelectorAll('[data-message-id]')]
      const box = rows.find(row => row.textContent?.includes(text))?.getBoundingClientRect()
      if (box === undefined) return `not drawn among ${String(rows.length)} messages, the last says "${(rows.at(-1)?.textContent ?? '').slice(0, 60)}"`
      if (box.height > 0 && box.top >= 0 && box.bottom <= window.innerHeight) return 'in view'
      return `drawn at ${String(Math.round(box.top))} px of a window of ${String(window.innerHeight)} px`
    }, wanted),
  )

/** The mark a jump leaves: how it is drawn on the message, `''` when it is on none. */
const markOn = (page: Page) =>
  Effect.promise(() =>
    page
      .waitForFunction(
        text => {
          const marked = [...document.querySelectorAll('[data-landed]')].find(element => element.textContent?.includes(text))
          if (marked === undefined) return ''
          const style = getComputedStyle(marked)
          return `${marked.getAttribute('data-part') ?? ''} ${style.outlineStyle} ${style.boxShadow === 'none' ? 'no bar' : 'bar'}`
        },
        wanted,
        { timeout: 5_000 },
      )
      .then(handle => handle.jsonValue()),
  )

/** The message stands inside the window, not merely in the document; a picture of the page is kept when it never does. */
const seesWanted = Effect.fn('seesWanted')(function* (page: Page) {
  const { paths } = yield* DevSession
  const place = yield* wantedPlace(page).pipe(
    Effect.repeat({ until: at => at === 'in view', schedule: Schedule.spaced('100 millis'), times: 100 }),
    Effect.andThen(wantedPlace(page)),
  )
  if (place !== 'in view') yield* paths.shoot(page, 'search-opens-at-message-failed.png')
  assert.strictEqual(place, 'in view')
})

describe('web: a search result opens at the message it found', () => {
  it.layer(SessionLayer({ script: JSON.stringify([{ text: ['Noted.'] }]), env: { NOTRECODE_WEB_PLUGINS: preparing } }), {
    excludeTestServices: true,
    timeout: '90 seconds',
  })(it => {
    it.effect(
      'the palette’s Messages rows and the list’s search both land on the message, high up in a long thread',
      () =>
        Effect.gen(function* () {
          const { open, invoke, paths, pageErrors } = yield* DevSession
          const { id: long } = yield* Schema.decodeUnknownEffect(Created)(yield* invoke('threads.create', { title: 'Plan the winter version' }))
          const { id: other } = yield* Schema.decodeUnknownEffect(Created)(yield* invoke('threads.create', { title: 'Tidy the icons' }))
          yield* send({ thread: long, text: wanted })
          for (let part = 1; part <= after; part++)
            yield* send({ thread: long, text: `Part ${part} of the plan.\n\nIt names what is left.\n\nAnd who does it.` })
          yield* send({ thread: other, text: 'Make every icon the same size.' })
          const page = yield* open(desktop)
          yield* showThread(page, other)
          yield* seeText(page, '#messages', 'Make every icon the same size.')

          yield* pressKey(page, 'ControlOrMeta+k')
          yield* seeAttached(page, '#palette-input')
          yield* Effect.promise(() => page.locator('#palette-input').fill('m:release day'))
          const row = `#palette-list [data-value="scope:threads.messages:${long}"]`
          yield* seeAttached(page, row)
          yield* paths.shoot(page, 'search-opens-at-message-desktop-01-found.png')
          yield* Effect.promise(() => page.locator(row).click())
          yield* seesWanted(page)
          assert.strictEqual(yield* markOn(page), 'message-bubble solid bar')
          yield* paths.shoot(page, 'search-opens-at-message-desktop-02-opened.png')

          const small = yield* open(phone)
          yield* showThread(small, other)
          yield* openThreads(small, phone)
          yield* Effect.promise(() => small.locator('#thread-search').fill('release day'))
          const hit = small.locator('#threads li', { hasText: 'release day' }).locator('button').first()
          yield* Effect.promise(() => hit.waitFor({ timeout: 15_000 }))
          yield* paths.shoot(small, 'search-opens-at-message-phone-01-found.png')
          yield* Effect.promise(() => hit.click())
          yield* seesWanted(small)
          assert.strictEqual(yield* markOn(small), 'message-bubble solid bar')
          yield* paths.shoot(small, 'search-opens-at-message-phone-02-opened.png')
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
        }).pipe(Effect.scoped),
      // Justified: two pages of a real browser, each from its first load.
      60_000,
    )

    it.effect(
      'one or two letters say under the results what was not searched, in the palette and in the list, until the third',
      () =>
        Effect.gen(function* () {
          const { open, invoke, paths, pageErrors } = yield* DevSession
          const { id } = yield* Schema.decodeUnknownEffect(Created)(yield* invoke('threads.create', { title: 'Search the attic' }))
          yield* send({ thread: id, text: 'The seventh box holds the lamps.' })
          const said = 'Not searched: beginnings of words in messages (type three letters)'
          const page = yield* open(desktop)
          yield* showThread(page, id)
          yield* pressKey(page, 'ControlOrMeta+k')
          yield* seeAttached(page, '#palette-input')
          yield* Effect.promise(() => page.locator('#palette-input').fill('t:se'))
          yield* seeAttached(page, `#palette-list [data-value="scope:threads.threads:${id}"]`)
          yield* seeText(page, '#palette-not-searched', said)
          yield* paths.shoot(page, 'search-short-desktop-palette.png')
          yield* Effect.promise(() => page.locator('#palette-input').fill('sev'))
          yield* seeAttached(page, `#palette-list [data-value="scope:threads.threads:${id}"]`)
          yield* Effect.promise(() => page.locator('#palette-not-searched').waitFor({ state: 'detached', timeout: 15_000 }))

          const small = yield* open(phone)
          yield* showThread(small, id)
          yield* openThreads(small, phone)
          yield* Effect.promise(() => small.locator('#thread-search').fill('se'))
          yield* seeText(small, '#threads-not-searched', said)
          yield* seeText(small, '#threads', 'Search the attic')
          yield* paths.shoot(small, 'search-short-phone-list.png')
          yield* Effect.promise(() => small.locator('#thread-search').fill('sev'))
          yield* seeText(small, '#threads', 'seventh')
          yield* Effect.promise(() => small.locator('#threads-not-searched').waitFor({ state: 'detached', timeout: 15_000 }))
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
        }).pipe(Effect.scoped),
      // Justified: two pages of a real browser, each from its first load.
      60_000,
    )

    it.effect(
      'the list says in one quiet line that search is still being prepared, and drops it with the next search that is not',
      () =>
        Effect.gen(function* () {
          const { open, invoke, paths, pageErrors } = yield* DevSession
          const { id } = yield* Schema.decodeUnknownEffect(Created)(yield* invoke('threads.create', { title: 'Clear the attic' }))
          yield* send({ thread: id, text: 'The lamps go to the cellar.' })
          for (const size of [desktop, phone]) {
            const page = yield* open(size)
            yield* showThread(page, id)
            if (size === phone) yield* openThreads(page, phone)
            yield* Effect.promise(() => page.locator('#thread-search').fill('attic'))
            yield* seeText(page, '#threads-search-note', 'Still preparing search; older messages may take a moment')
            yield* seeText(page, '#threads', 'Clear the attic')
            yield* paths.shoot(page, `search-preparing-${size === phone ? 'phone' : 'desktop'}.png`)
            yield* Effect.promise(() => page.locator('#thread-search').fill('lamps'))
            yield* Effect.promise(() => page.locator('#threads-search-note').waitFor({ state: 'detached', timeout: 15_000 }))
          }
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
        }).pipe(Effect.scoped),
      // Justified: two pages of a real browser, each from its first load.
      60_000,
    )

    it.effect(
      'opened beside or in a tab behind, the thread stands at the message too, the tab once it is looked at',
      () =>
        Effect.gen(function* () {
          const { open, invoke, paths, pageErrors } = yield* DevSession
          const { id: long } = yield* Schema.decodeUnknownEffect(Created)(yield* invoke('threads.create', { title: 'Plan the spring version' }))
          const { id: other } = yield* Schema.decodeUnknownEffect(Created)(yield* invoke('threads.create', { title: 'Sort the fonts' }))
          yield* send({ thread: long, text: `${wanted} Spring.` })
          for (let part = 1; part <= after; part++)
            yield* send({ thread: long, text: `Part ${part} of the plan.\n\nIt names what is left.\n\nAnd who does it.` })
          yield* send({ thread: other, text: 'Two fonts are enough.' })
          for (const how of ['beside', 'behind'] as const) {
            const page = yield* open({ ...desktop, colorScheme: 'dark' })
            yield* showThread(page, other)
            yield* seeText(page, '#messages', 'Two fonts are enough.')
            yield* Effect.promise(() => page.locator('#thread-search').fill('Friday. Spring'))
            const hit = page.locator('#threads li', { hasText: 'Plan the spring version' }).locator('button').first()
            yield* Effect.promise(() => hit.waitFor({ timeout: 15_000 }))
            yield* Effect.promise(() => hit.click({ modifiers: [how === 'beside' ? 'Shift' : 'ControlOrMeta'] }))
            if (how === 'behind') {
              const tab = page.locator('[data-wb-center] [role="tab"]', { hasText: 'Plan the spring version' })
              yield* Effect.promise(() => tab.waitFor({ timeout: 15_000 }))
              assert.strictEqual(yield* Effect.promise(() => tab.getAttribute('aria-selected')), 'false', 'the tab opens behind')
              yield* Effect.promise(() => tab.click())
            }
            yield* seesWanted(page)
            assert.strictEqual(yield* markOn(page), 'message-bubble solid bar')
            yield* paths.shoot(page, `search-opens-at-message-dark-${how}.png`)
          }
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
        }).pipe(Effect.scoped),
      // Justified: two pages of a real browser, each from its first load.
      60_000,
    )
  })
})
