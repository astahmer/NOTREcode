import { assert, describe, it } from '@effect/vitest'
import { invokeOperation } from '@notrecode/kernel-test/child'
import type { Page } from '@playwright/test'
import { Effect, FileSystem, Path, Schema } from 'effect'
import { fill, openSession, platform, press, seeGone, seeText, seeVisible, type Viewport } from '@notrecode/web-plugin/testing'

/**
 * The bands above the composer as one line (owner 2026-12-22, plans/work/web-thread-ux.md RM-2, RM-3), where only a real
 * browser can tell: the line is one line high with a 44 px target on a phone, its bands open over the messages without
 * moving them, a keyboard opens and leaves them, and the queue joins the counts while a turn is held on its approval.
 *
 * `NOTRECODE_SCREENSHOTS=1` writes `plugins/threads/artifacts/thread-line/{desktop,phone}-0N-*.png`.
 */

const artifacts = `${import.meta.dirname}/../artifacts`
const desktop: Viewport = { name: 'desktop', width: 1280, height: 800 }
const phone: Viewport = { name: 'phone', width: 390, height: 844, touch: true }

const longAnswer = ['Here is the plan.', ...Array.from({ length: 24 }, (_, line) => `\n\nStep ${line + 1}: read the file, change it, then run its check.`)]

const script = JSON.stringify([
  { text: longAnswer },
  { text: ['Writing the note.'], toolCalls: [{ name: 'demo_write', params: { text: 'note' } }] },
  { text: ['Saved.'] },
  { text: ['Queued one answered.'] },
])

/** The page's own door to its dev server, and the thread its first panel shows. */
const door = (page: Page) =>
  Effect.gen(function* () {
    const server = yield* Effect.promise(() => page.locator('meta[name="notrecode-server"]').getAttribute('content'))
    const token = yield* Effect.promise(() => page.locator('meta[name="notrecode-token"]').getAttribute('content'))
    const threadId = yield* Effect.promise(() => page.locator('[data-thread-panel]').first().getAttribute('data-thread-panel'))
    assert.isNotNull(server, 'the page carries its transport URL')
    assert.isNotNull(token, 'the page carries its token')
    assert.isNotNull(threadId, 'the panel names its thread')

    return { threadId, call: (operation: string, input: Schema.Json) => invokeOperation({ server, token, operation, input }) }
  })

const line = '[data-part="thread-line"]'
const open = '[data-part="thread-status"][data-open]'

const boxOf = (page: Page, selector: string) =>
  Effect.gen(function* () {
    const box = yield* Effect.promise(() => page.locator(selector).first().boundingBox())
    assert.isNotNull(box, `${selector} is drawn`)

    return box
  })

/** Where the composer and the last message sit: opening the bands may move neither. */
const places = (page: Page) =>
  Effect.gen(function* () {
    const composer = yield* boxOf(page, '[data-part="composer-card"]')
    const message = yield* Effect.promise(() => page.locator('#messages').getByText('Step 24:').boundingBox())
    assert.isNotNull(message, 'the end of the answer is drawn')

    return { composer: Math.round(composer.y), message: Math.round(message.y) }
  })

describe('web: the bands above the composer are one line', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect.each([desktop, phone])(
      '$name: folded, open over the messages, and closed again from the keyboard',
      viewport =>
        Effect.gen(function* () {
          const { open: openPage, pageErrors, paths } = yield* openSession(script, { artifacts })
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          yield* fs.makeDirectory(path.join(paths.artifacts, 'thread-line'), { recursive: true })
          const page = yield* openPage(viewport)
          const shoot = (name: string) => paths.shoot(page, `thread-line/${viewport.name}-${name}.png`)

          yield* fill(page, '#message-draft', 'Plan the change')
          yield* press(page, '#message-draft', 'Enter')
          yield* seeText(page, '#messages', 'Step 24:')
          const { threadId, call } = yield* door(page)
          // Paused, so the held turn below starts no round of its own.
          const goal = yield* call('goals.create', { threadId, objective: 'Ship the one line above the composer', maxRounds: 5, start: false }).pipe(
            Effect.flatMap(body => Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Struct({ id: Schema.String })))(body)),
          )
          yield* call('goals.pause', { id: goal.id })
          yield* call('wake.me', { threadId, on: 'timer', every: '30m', message: 'Check the deploy' })
          yield* call('wake.me', { threadId, on: 'timer', every: '2h', message: 'Weekly triage of the queue' })

          yield* seeVisible(page, `${line} [data-band="triggers.automations"]`, 40_000)
          yield* seeText(page, line, '2 automations')
          yield* seeText(page, line, '1 goal paused')
          const folded = yield* boxOf(page, line)
          assert.isAtMost(folded.height, 48, `one line (${folded.height} px)`)
          if (viewport.touch === true) assert.isAtLeast(folded.height, 44, 'a 44 px target on a phone')
          assert.strictEqual(
            yield* Effect.promise(() => page.locator('[data-goal-row]:visible, [data-part="reminders"]:visible').count()),
            0,
            'no band is drawn',
          )
          yield* shoot('01-folded')

          const before = yield* places(page)
          yield* Effect.promise(() => page.locator(line).click())
          yield* seeVisible(page, `${open} [data-goal-row]`, 10_000)
          yield* seeVisible(page, `${open} [data-part="reminders"]`, 10_000)
          assert.deepStrictEqual(yield* places(page), before, 'the bands open over the messages and move nothing')
          const over = yield* boxOf(page, open)
          if (viewport.touch === true) {
            const close = yield* boxOf(page, `${open} [aria-label="Close Status"]`)
            assert.isAtLeast(Math.min(close.width, close.height), 44, 'a 44 px close button')
          } else assert.isAtMost(over.y + over.height, (yield* boxOf(page, line)).y + 1, 'the line that opened them stays in sight')
          assert.isAtMost(over.x + over.width, viewport.width, 'they fit the screen')
          yield* shoot('02-open')

          yield* Effect.promise(() => page.locator(line).press('Escape'))
          yield* seeGone(page, open)
          assert.isTrue(yield* Effect.promise(() => page.locator(line).evaluate(element => element === document.activeElement)), 'Escape returns to the line')
          yield* Effect.promise(() => page.keyboard.press('Enter'))
          yield* seeVisible(page, open, 10_000)
          // The phone's sheet lies over the Status button, so its own close button folds it.
          const closer = viewport.touch === true ? `${open} [aria-label="Close Status"]` : '[data-ui-item="core:status"] button'
          yield* Effect.promise(() => page.locator(closer).click())
          yield* seeGone(page, open)

          // The key, from the message field: Status takes the focus, Escape gives it back.
          yield* Effect.promise(() => page.locator('#message-draft').focus())
          yield* Effect.promise(() => page.keyboard.press('Control+Alt+KeyI'))
          yield* seeVisible(page, `${open}:focus`, 10_000)
          yield* Effect.promise(() => page.keyboard.press('Escape'))
          yield* seeGone(page, open)
          yield* seeVisible(page, '#message-draft:focus', 10_000)

          // A turn held on its approval: what waits behind it is counted, and the request stays whole.
          yield* fill(page, '#message-draft', 'Write a note')
          yield* press(page, '#message-draft', 'Enter')
          yield* seeText(page, '#approval', 'Demo write')
          for (const text of ['Then run the tests', 'And update the changelog']) {
            yield* fill(page, '#message-draft', text)
            yield* press(page, '#message-draft', 'Enter')
          }
          yield* seeText(page, line, '2 queued')
          yield* seeVisible(page, '#approval #approve', 10_000)
          yield* shoot('03-queued')

          assert.deepStrictEqual(pageErrors, [])
          yield* Effect.promise(() => page.close())
        }).pipe(Effect.scoped),
      // Justified: one dev process and Chromium, two turns, and three plugins' bands read through the real door.
      120_000,
    )
  })
})
