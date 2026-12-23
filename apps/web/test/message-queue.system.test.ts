import { assert, describe, it } from '@effect/vitest'
import { invokeOperation } from '@notrecode/kernel-test/child'
import type { Page } from '@playwright/test'
import { Effect, FileSystem, Path, Schema } from 'effect'
import { closeStatus, fill, openSession, openStatus, platform, press, seeGone, seeText, seeVisible, type Viewport } from '@notrecode/web-testing'

/**
 * DSH's stack above the composer on the real dev app (owner round 5): while a turn waits on its tool's approval, the
 * approval card is the one signal (no Working row; composer-stack.effect.test.ts proves its ticking); Enter queues the
 * draft in the queue card (`agent.queue.add`) instead of steering; a real mouse drag of a row's handle reorders the
 * queue (`agent.queue.move`, read back through the kernel), ↑ (Alt+↑ on a phone, where ↑ ↓ give way to the touch
 * handle) moves one, the trash deletes one, Send now steers the running turn with one, and once the turn completes the
 * queue's top message is its next turn. The round ↓ appears once the reader scrolls up and brings them back. The turn is held on the demo tool's approval, so it runs as long as the test needs.
 *
 * `NOTRECODE_SCREENSHOTS=1` writes `artifacts/queue/{desktop,phone}-0N-*.png`.
 */

const desktop: Viewport = { name: 'desktop', width: 1280, height: 800 }
const phone: Viewport = { name: 'phone', width: 390, height: 844, touch: true }

/** A long first answer, so the timeline scrolls and the ↓ has somewhere to bring the reader back from. */
const longAnswer = ['Writing.', ...Array.from({ length: 40 }, (_, line) => `\n\nLine ${line + 1} of a long answer that fills the column.`)]

const script = JSON.stringify([
  { text: longAnswer, toolCalls: [{ name: 'demo_write', params: { text: 'note' } }] },
  { text: ['Saved.'] },
  { text: ['Queued one answered.'] },
])

const Listed = Schema.Struct({ messages: Schema.Array(Schema.Struct({ id: Schema.String, text: Schema.String })) })

/** The queue as the kernel stores it, read through the page's own door: the drag's operation, not its drawing. */
const storedQueue = (page: Page) =>
  Effect.gen(function* () {
    const server = yield* Effect.promise(() => page.locator('meta[name="notrecode-server"]').getAttribute('content'))
    const token = yield* Effect.promise(() => page.locator('meta[name="notrecode-token"]').getAttribute('content'))
    const threadId = yield* Effect.promise(() => page.locator('[data-thread-panel]').first().getAttribute('data-thread-panel'))
    assert.isNotNull(server, 'the page carries its transport URL')
    assert.isNotNull(token, 'the page carries its token')
    assert.isNotNull(threadId, 'the panel names its thread')
    const body = yield* invokeOperation({ server, token, operation: 'agent.queue.list', input: { threadId } })
    const listed = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Listed))(body)

    return listed.messages.map(message => message.text)
  })

/** The queue rows' texts, top first, as drawn. */
const drawnQueue = (page: Page) => Effect.promise(() => page.locator('[data-queued]').allInnerTexts()).pipe(Effect.map(texts => texts.map(text => text.trim())))

/** Waits until the drawn queue is `order`: the panel's read after a change lands a moment after the click. */
const seeQueue = (page: Page, order: ReadonlyArray<string>) =>
  Effect.promise(() =>
    page.waitForFunction(
      expected => Array.from(document.querySelectorAll('[data-queued]'), row => (row.textContent ?? '').trim()).join('|') === expected,
      order.join('|'),
      { timeout: 10_000 },
    ),
  )

const row = (page: Page, text: string) => page.locator('[data-queued]', { hasText: text })

/**
 * How far the composer stack can pan sideways, and the rows whose own box reaches past their parent's: the stack scrolls
 * up and down, never across (owner 2026-12-20: "something makes a horizontal scroll possible in the main chat view").
 */
const dockPan = (page: Page) =>
  Effect.promise(() =>
    page
      .locator('[data-part="thread-status"]')
      .first()
      .evaluate(dock => {
        const offenders: Array<string> = []
        for (const element of dock.querySelectorAll('*')) {
          const parent = element.parentElement
          if (parent === null) continue
          const box = element.getBoundingClientRect()
          const parentBox = parent.getBoundingClientRect()
          if (box.width === 0 || parentBox.width === 0 || box.right <= parentBox.right + 1) continue
          const part = element.getAttribute('data-part')
          offenders.push(`${element.tagName.toLowerCase()}${part === null ? '' : `[${part}]`} +${Math.round(box.right - parentBox.right)}px`)
        }
        return { over: dock.scrollWidth - dock.clientWidth, offenders }
      }),
  )

/**
 * Runs one queue action and waits until the panel answered it: the queue card's `data-version` moves once the operation
 * returned, so the stored queue is read after the change, never before it.
 */
const answered = <E, R>(page: Page, act: Effect.Effect<void, E, R>) =>
  Effect.gen(function* () {
    const before = yield* Effect.promise(() => page.locator('[data-part="queue"]').getAttribute('data-version'))
    yield* act
    yield* Effect.promise(() =>
      page.waitForFunction(version => document.querySelector('[data-part="queue"]')?.getAttribute('data-version') !== version, before, { timeout: 10_000 }),
    )
  })

/** A real drag: the mouse presses the row's handle, moves in steps over the target row's top edge, and lets go. */
const dragAbove = (page: Page, from: string, to: string) =>
  Effect.promise(async () => {
    const grip = await row(page, from).locator('[data-queue-grip]').boundingBox()
    const target = await row(page, to).boundingBox()
    if (grip === null || target === null) throw new Error(`the rows "${from}" and "${to}" are drawn before they are dragged`)
    await page.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2)
    await page.mouse.down()
    await page.mouse.move(target.x + 40, target.y + 4, { steps: 8 })
    await page.mouse.up()
  })

describe('web: the composer stack and its queue', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    for (const viewport of [desktop, phone])
      it.effect(
        `queues three while the turn runs, drags, moves, deletes and steers with them, shows only the approval card, and ↓ returns at ${viewport.width} px`,
        () =>
          Effect.gen(function* () {
            const { open, pageErrors, paths } = yield* openSession(script)
            const fs = yield* FileSystem.FileSystem
            const path = yield* Path.Path
            yield* fs.makeDirectory(path.join(paths.artifacts, 'queue'), { recursive: true })
            const page = yield* open(viewport)
            const shoot = (name: string) => paths.shoot(page, `queue/${viewport.name}-${name}.png`)
            yield* fill(page, '#message-draft', 'Write a note')
            yield* press(page, '#message-draft', 'Enter')
            yield* seeText(page, '#approval', 'Demo write')

            // A turn parked on a person shows its approval card alone: no Working row counts while it waits (dogfood 2026-12-04 #6).
            assert.strictEqual(yield* Effect.promise(() => page.locator('[data-part="working"]').count()), 0, 'no Working row beside the approval card')

            yield* openStatus(page)
            for (const text of ['alpha', 'beta', 'gamma']) {
              yield* fill(page, '#message-draft', text)
              yield* press(page, '#message-draft', 'Enter')
              yield* seeVisible(page, `[data-queued]:has-text("${text}")`, 10_000)
            }
            yield* seeText(page, '[data-part="queue-header"]', '3 queued')

            // Three rows with long previews fit the stack: it never pans sideways.
            const pan = yield* dockPan(page)
            assert.isAtMost(pan.over, 0, `the composer stack does not scroll sideways: ${pan.over} px over (${pan.offenders.join(', ')})`)
            assert.strictEqual(
              yield* Effect.promise(() => page.locator('#messages', { hasText: 'alpha' }).count()),
              0,
              'a queued message is not posted: the running turn never reads it',
            )
            yield* shoot('01-stack')

            // A real drag puts the third on top: drawn at once, then stored (`agent.queue.move`).
            yield* answered(page, dragAbove(page, 'gamma', 'alpha'))
            yield* seeQueue(page, ['gamma', 'alpha', 'beta'])
            assert.deepStrictEqual(yield* storedQueue(page), ['gamma', 'alpha', 'beta'], 'the drag moved the stored queue')
            yield* shoot('02-dragged')

            // ↑ moves one up; a phone hides ↑ ↓ (the handle drags by touch there) and Alt+↑ on the row does the same.
            yield* answered(
              page,
              viewport === phone
                ? Effect.promise(() => row(page, 'beta').focus()).pipe(Effect.andThen(Effect.promise(() => page.keyboard.press('Alt+ArrowUp'))))
                : Effect.promise(() => row(page, 'beta').locator('[data-queue-action="up"]').click()),
            )
            yield* seeQueue(page, ['gamma', 'beta', 'alpha'])
            assert.deepStrictEqual(yield* storedQueue(page), ['gamma', 'beta', 'alpha'])

            // The trash deletes one; Steer joins another to the running turn, which the thread then shows.
            yield* answered(
              page,
              Effect.promise(() => row(page, 'alpha').locator('[data-queue-action="remove"]').click()),
            )
            yield* seeQueue(page, ['gamma', 'beta'])
            assert.deepStrictEqual(yield* storedQueue(page), ['gamma', 'beta'], 'the trash removed it from the store')
            yield* answered(
              page,
              Effect.promise(() => row(page, 'beta').locator('[data-queue-action="steer"]').click()),
            )
            yield* seeQueue(page, ['gamma'])
            yield* seeText(page, '#messages', 'beta')
            if (viewport === phone)
              for (const action of ['remove', 'steer', 'edit']) {
                const box = yield* Effect.promise(() => row(page, 'gamma').locator(`[data-queue-action="${action}"]`).boundingBox())
                assert.isNotNull(box)
                assert.isAtLeast(box.height, 44, `${action} keeps a 44 px target on a phone`)
              }
            yield* shoot('03-steered')

            if (viewport === phone) yield* closeStatus(page)
            // Up the timeline, the round ↓ appears; it brings the reader back to the newest message.
            yield* Effect.promise(() => page.locator('#thread-scroll').evaluate(element => element.scrollTo({ top: -2000 })))
            yield* seeVisible(page, '#to-bottom', 10_000)
            yield* shoot('04-to-bottom')
            yield* Effect.promise(() => page.locator('#to-bottom').click())
            // The column glides back; the button leaves once it arrived.
            yield* seeGone(page, '#to-bottom')
            const offset = yield* Effect.promise(() => page.locator('#thread-scroll').evaluate(element => element.scrollTop))
            assert.isAbove(offset, -40, 'the column is back at its newest message')

            // The turn completes; the queue's top message is its next turn.
            yield* Effect.promise(() => page.locator('#approval #approve').first().click())
            yield* seeText(page, '#messages', 'gamma')
            yield* seeText(page, '#messages', 'Queued one answered.')
            yield* seeGone(page, '[data-queued]')
            yield* seeGone(page, '[data-part="working"]')
            assert.strictEqual(yield* Effect.promise(() => page.locator('#messages', { hasText: 'alpha' }).count()), 0, 'the deleted one never went out')
            assert.deepStrictEqual(yield* drawnQueue(page), [])
            assert.deepStrictEqual(pageErrors, [])
          }).pipe(Effect.scoped),
        // Justified: one dev process and Chromium, a held turn, three queued messages and the turn the queue sends.
        120_000,
      )
  })
})
