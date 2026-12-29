import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect, FileSystem, Schema } from 'effect'
import { openSession, platform, seeGone, seeText, seeVisible, type Viewport } from '@notrecode/web-plugin/testing'

/**
 * Find in thread and Jump to a turn in a thread's ⋯ and in its tab's right click (VISION 10.72): each row names its keys
 * and opens its field in that thread, with the caret in it, every time. From the menu of a tab behind another, that tab
 * comes to the front first, so the search never runs in the thread that was on screen.
 */

const artifacts = `${import.meta.dirname}/../artifacts`

const human = { id: 'local', kind: 'human', installation: null } as const
const agent = { id: 'agent', kind: 'agent', installation: null } as const
const now = Date.UTC(2026, 11, 24, 6)
const turns = 34

/** A thread of `turns` questions and answers; every fifth question asks about the `lantern`. */
const exported = (options: { readonly id: string; readonly title: string }) => ({
  format: 'notrecode.threads.export',
  version: 1,
  exportedAt: now,
  thread: {
    id: options.id,
    title: options.title,
    project: null,
    createdBy: human,
    createdAt: now - turns * 120_000,
    updatedAt: now,
    archivedAt: null,
    forkedFrom: null,
    importedFrom: null,
  },
  messages: Array.from({ length: turns * 2 }, (_, index) => {
    const turn = Math.floor(index / 2) + 1
    const asks = index % 2 === 0
    const text = asks ? `Question ${turn}${turn % 5 === 0 ? ': where does the lantern hang?' : ': what comes next?'}` : `Answer ${turn} of ${options.title}.`
    return {
      id: `${options.id}${index + 1}`,
      thread: options.id,
      seq: index + 1,
      parts: [{ _tag: 'Text', text }],
      author: asks ? human : agent,
      onBehalfOf: null,
      correlationId: `${options.id}${index + 1}`,
      at: now - (turns * 2 - index) * 60_000,
    }
  }),
})

const Imported = Schema.Struct({ id: Schema.String })
const row = (value: string) => `[data-tab-menu-item="${value}"]`
const list = '[data-part="message-list"]'
const bar = '[data-part="thread-find"]'

/** Waits until the caret is in `selector`, then checks that nothing takes it back in the next frames. */
const keepsCaret = (page: Page, selector: string) =>
  Effect.gen(function* () {
    yield* seeVisible(page, `${selector}:focus`, 20_000)
    yield* Effect.promise(() => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))))
    assert.isTrue(yield* Effect.promise(() => page.locator(selector).evaluate(node => node === document.activeElement)), `${selector} keeps the caret`)
  })

/** Waits until what slides or fades in stands still, for a picture. */
const still = (page: Page) =>
  Effect.promise(() =>
    page.waitForFunction(() =>
      document.getAnimations().every(each => each.playState !== 'running' || each.effect?.getComputedTiming().iterations === Infinity),
    ),
  )

describe("web: a thread's menu finds in it and jumps to a turn", () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'both rows show their keys and open in their own thread, from ⋯ and from the menu of a tab behind another',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          yield* fs.makeDirectory(`${artifacts}/thread-menu`, { recursive: true })
          const { paths, openAt, pageErrors, invoke } = yield* openSession('[]', { artifacts })
          const imported = (id: string, title: string) =>
            Effect.map(invoke('threads.import', { document: exported({ id, title }), asNew: true }), Schema.decodeUnknownSync(Imported))
          const lamps = yield* imported('lamps', 'the lamp shop')
          const boats = yield* imported('boats', 'the boat yard')
          for (const viewport of [
            { name: 'desktop', width: 1280, height: 800 } satisfies Viewport,
            { name: 'phone', width: 390, height: 844, touch: true } satisfies Viewport,
          ]) {
            const phone = viewport.name === 'phone'
            const page = yield* openAt(viewport, `/?panel=p1&view=thread&thread=${encodeURIComponent(lamps.id)}`)
            yield* seeText(page, '#messages', `Answer ${turns} of the lamp shop.`)
            if (!phone) yield* seeVisible(page, `#select-${boats.id}`, 20_000)
            const tap = (selector: string) => Effect.promise(() => (phone ? page.locator(selector).first().tap() : page.locator(selector).first().click()))

            for (const opening of ['first', 'second']) {
              yield* tap('#thread-menu')
              yield* seeText(page, row('find'), 'Find in threadCtrl+F')
              yield* seeText(page, row('turns'), 'Jump to a turn…G then M')
              // Every row shows its whole label beside its keys.
              const cut = yield* Effect.promise(() =>
                page
                  .locator(row('turns'))
                  .evaluate(node => [...node.children].some(child => child.scrollWidth > child.clientWidth + 1 && child.clientWidth > 0)),
              )
              assert.isFalse(cut, 'Jump to a turn… is not cut by its keys')
              yield* still(page)
              if (opening === 'first') yield* paths.shoot(page, `thread-menu/${viewport.name}-01-menu.png`)
              if (phone)
                for (const value of ['find', 'turns'])
                  assert.isAtLeast((yield* Effect.promise(() => page.locator(row(value)).boundingBox()))?.height ?? 0, 44, `${value} is a finger's target`)
              yield* tap(row('find'))
              yield* keepsCaret(page, '[data-find-input]')
              yield* Effect.promise(() => page.keyboard.type('lantern'))
              yield* seeText(page, '[data-find-count]', '1 of 6')
              if (opening === 'first') yield* paths.shoot(page, `thread-menu/${viewport.name}-02-find.png`)
              yield* Effect.promise(() => page.keyboard.press('Escape'))
              yield* seeGone(page, bar)
            }

            for (const opening of ['first', 'second']) {
              yield* tap('#thread-menu')
              yield* tap(row('turns'))
              yield* seeVisible(page, list, 20_000)
              // A touch screen keeps its keyboard closed until the person asks for it: the list holds the focus there.
              yield* keepsCaret(page, phone ? list : '[data-part="message-search"]')
              yield* still(page)
              if (opening === 'first') yield* paths.shoot(page, `thread-menu/${viewport.name}-03-turns.png`)
              else {
                yield* tap(`${list} [role="option"]:has-text("Question 30")`)
                yield* seeVisible(page, '#messages [data-turn="user"]:has-text("Question 30")', 20_000)
              }
              if (opening === 'first') yield* Effect.promise(() => page.keyboard.press('Escape'))
              yield* seeGone(page, list)
            }

            // The other thread in front, this one's tab behind it: its menu's rows act on it, not on the one on screen.
            if (!phone) {
              const own = page.locator('[data-wb-center] [data-wb-tab]', { hasText: 'the lamp shop' })
              const panel = (yield* Effect.promise(() => own.getAttribute('data-wb-tab'))) ?? ''
              for (const value of ['find', 'turns']) {
                yield* tap(`#select-${boats.id}`)
                yield* seeText(page, '#messages:visible', `Answer ${turns} of the boat yard.`)
                yield* Effect.promise(() => own.click({ button: 'right' }))
                yield* tap(row(value))
                yield* seeVisible(page, `[data-wb-tab="${panel}"][aria-selected="true"]`, 20_000)
                const field = value === 'find' ? '[data-find-input]' : '[data-part="message-search"]'
                yield* keepsCaret(page, field)
                const inside = page.locator(`[data-wb-body="${panel}"]`).locator(value === 'find' ? bar : list)
                assert.strictEqual(yield* Effect.promise(() => inside.count()), 1, 'it opened in its own thread')
                yield* Effect.promise(() => page.keyboard.press('Escape'))
                yield* seeGone(page, value === 'find' ? bar : list)
              }
            }
            yield* Effect.promise(() => page.close())
          }
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      // One dev process and two pages.
      180_000,
    )
  })
})
