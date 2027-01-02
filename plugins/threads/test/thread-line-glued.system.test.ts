import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect, FileSystem, Path } from 'effect'
import { desktop, fill, openSession, phone, platform, press, seeVisible } from '@notrecode/web-plugin/testing'

/**
 * The thread's line ("Working for 12s · 1 queued") stands right on the queue over the message box, in a card as the
 * queue's, and over the messages that scroll behind it (owner 2026-12-31: "juste au dessus de la prompt input message box
 * collé … dans le meme style de container … faut que ca passe par dessus le texte derriere").
 *
 * `NOTRECODE_SCREENSHOTS=1` writes `thread-line-glued/{desktop,phone}-{1..7}-<state>.png`, one per state the line goes
 * through: alone on the message box, scrolled, on the queue, the queue open, scrolled, the Status box open, and the turn done.
 */

const lineSelector = '[data-part="thread-lane"] [data-part="thread-line"]'

/** The line's box, the queue card's and the scroller's, and what the page draws at the line's middle. */
const scrollBy = (page: Page, distance: number) =>
  Effect.gen(function* () {
    yield* Effect.promise(() => page.locator('#messages').evaluate((node, by) => node.closest('[id$="thread-scroll"]')?.scrollBy(0, by), distance))
    yield* Effect.promise(() => page.waitForTimeout(400))
  })

const placed = (page: Page) =>
  Effect.promise(() =>
    page.evaluate(selector => {
      const edges = (node: Element | null) => {
        const box = node?.getBoundingClientRect()
        return box === undefined ? null : { top: Math.round(box.top), bottom: Math.round(box.bottom), left: Math.round(box.left), right: Math.round(box.right) }
      }
      const line = document.querySelector(selector)
      const box = line?.getBoundingClientRect()
      const middle = box === undefined ? null : document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2)
      return {
        line: edges(line),
        queue: edges(document.querySelector('[data-part="thread-status"] [data-part="queue"]')),
        card: edges(document.querySelector('[data-part="composer-card"]')),
        on: line !== null && middle !== null && line.contains(middle),
        filled: line === null ? '' : getComputedStyle(line).backgroundColor,
      }
    }, lineSelector),
  )

describe('the thread line on the queue', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect.each([desktop, phone])(
      '$name: glued on the queue, over the messages, scrolled or not',
      viewport =>
        Effect.gen(function* () {
          const path = yield* Path.Path
          const fs = yield* FileSystem.FileSystem
          const project = path.resolve(import.meta.dirname, '..')
          const gate = path.join(yield* fs.makeTempDirectoryScoped({ prefix: 'thread-line-glued-' }), 'gate')
          const long = Array.from({ length: 40 }, (_, index) => `Line ${String(index + 1)} of a long answer that runs on behind the line.`)
          const script = JSON.stringify([
            { text: [long.join('\n\n')] },
            {
              toolCalls: [
                {
                  name: 'shell_run',
                  params: { command: `while [ ! -e ${gate} ] && [ -d ${path.dirname(gate)} ]; do sleep 0.05; done`, description: 'Run the test suite' },
                },
              ],
            },
            { text: ['Done.'] },
            { text: ['Release notes read.'] },
          ])
          yield* Effect.addFinalizer(() => fs.writeFileString(gate, '').pipe(Effect.ignore))
          const { invoke, open, pageErrors, paths } = yield* openSession(script, {
            devArgs: ['--project', project],
            artifacts: path.join(project, 'artifacts'),
          })
          yield* invoke('config.set', { key: 'agent-loop.agents', value: [{ id: 'default', tools: ['shell.run'] }] })
          yield* invoke('config.set', { key: 'approvals.mode', value: 'full-access' })
          yield* invoke('config.set', { key: 'tools.shellDetachAfterMs', value: 0 })
          yield* invoke('config.set', { key: 'web.stackUnwrap', value: 'upward' })
          const page = yield* open(viewport)
          yield* seeVisible(page, '#message-draft', 30_000)
          yield* Effect.promise(() => page.locator(':root[data-stack-unwrap="upward"]').waitFor({ state: 'attached', timeout: 10_000 }))
          yield* fill(page, '#message-draft', 'Fill the page')
          yield* press(page, '#message-draft', 'Enter')
          yield* seeVisible(page, '#messages :text("Line 40 of a long answer")', 30_000)
          yield* fill(page, '#message-draft', 'Hold')
          yield* press(page, '#message-draft', 'Enter')
          yield* seeVisible(page, `${lineSelector} [data-part="line-working"]:visible`, 30_000)
          const shoot = (state: string) => paths.shoot(page, `thread-line-glued/${viewport.name}-${state}.png`)

          const alone = yield* placed(page)
          const onCard = (alone.card?.top ?? 0) - (alone.line?.bottom ?? 0)
          assert.isTrue(onCard >= 0 && onCard <= 8, `with no queue the line stands on the message box: ${JSON.stringify(alone)}`)
          yield* shoot('1-working')
          yield* scrollBy(page, -400)
          assert.deepStrictEqual((yield* placed(page)).line, alone.line, 'alone, the line stays on the message box while the messages scroll')
          yield* shoot('2-working-scrolled')
          yield* scrollBy(page, 10_000)

          yield* fill(page, '#message-draft', 'then check the release notes')
          yield* press(page, '#message-draft', 'Enter')
          yield* seeVisible(page, '[data-part="thread-status"] [data-part="queue"]', 10_000)
          yield* Effect.promise(() => page.waitForTimeout(400))

          const newest = yield* placed(page)
          assert.isNotNull(newest.line)
          assert.isNotNull(newest.queue)
          const gap = (newest.queue?.top ?? 0) - (newest.line?.bottom ?? 0)
          assert.isTrue(gap >= 0 && gap <= 8, `the line stands on the queue: ${JSON.stringify(newest)}`)
          assert.strictEqual(newest.line?.left, newest.queue?.left, 'the line and the queue share their left edge')
          assert.strictEqual(newest.line?.right, newest.queue?.right, 'the line and the queue share their right edge')
          assert.notStrictEqual(newest.filled, 'rgba(0, 0, 0, 0)', 'the line is filled: no word behind it shows through')
          yield* shoot('3-queued')

          const header = page.locator('[data-part="thread-status"] [data-part="queue-header"]')
          const headerBefore = yield* Effect.promise(() => header.boundingBox())
          assert.isNotNull(headerBefore, 'the folded queue header has a box')
          const clickX = (headerBefore?.x ?? 0) + (headerBefore?.width ?? 0) / 2
          const clickY = (headerBefore?.y ?? 0) + (headerBefore?.height ?? 0) / 2
          yield* Effect.promise(() => page.mouse.click(clickX, clickY))
          yield* seeVisible(page, '[data-part="thread-status"] [data-part="queue-list"]', 10_000)
          yield* Effect.promise(() => page.waitForTimeout(400))
          const headerAfter = yield* Effect.promise(() => header.boundingBox())
          const listAfter = yield* Effect.promise(() => page.locator('[data-part="thread-status"] [data-part="queue-list"]').boundingBox())
          assert.isNotNull(headerAfter, 'the open queue header has a box')
          assert.isNotNull(listAfter, 'the open queue list has a box')
          assert.isAtMost(
            Math.abs((headerAfter?.y ?? 0) - (headerBefore?.y ?? 0)),
            1,
            `the queue header stays under the pointer when unwrapped: before=${JSON.stringify(headerBefore)} after=${JSON.stringify(headerAfter)}`,
          )
          assert.isAtMost(
            (listAfter?.y ?? 0) + (listAfter?.height ?? 0),
            (headerAfter?.y ?? 0) + 1,
            `the queue rows unwrap above the parent header: list=${JSON.stringify(listAfter)} header=${JSON.stringify(headerAfter)}`,
          )
          const unfolded = yield* placed(page)
          const onOpenQueue = (unfolded.queue?.top ?? 0) - (unfolded.line?.bottom ?? 0)
          assert.isTrue(onOpenQueue >= 0 && onOpenQueue <= 8, `the line rides up on the open queue: ${JSON.stringify(unfolded)}`)
          yield* shoot('4-queue-open')
          // Clicking again at the exact same pointer coordinates folds it back without moving the mouse.
          yield* Effect.promise(() => page.mouse.click(clickX, clickY))
          yield* Effect.promise(() => page.locator('[data-part="thread-status"] [data-part="queue-list"]').waitFor({ state: 'detached', timeout: 5_000 }))
          yield* Effect.promise(() => page.waitForTimeout(400))

          yield* scrollBy(page, -400)
          const scrolled = yield* placed(page)
          assert.deepStrictEqual(scrolled.line, newest.line, 'the line stays on the queue while the messages scroll behind it')
          assert.isTrue(scrolled.on, 'the line is drawn over the messages, not under them')
          yield* shoot('5-queued-scrolled')
          yield* scrollBy(page, 10_000)

          yield* Effect.promise(() => page.locator(lineSelector).click())
          yield* seeVisible(page, '[data-part="thread-status"][data-open]', 10_000)
          yield* Effect.promise(() => page.waitForTimeout(400))
          yield* shoot('6-status-open')
          const close = page.locator('[aria-label="Close Status"]:visible')
          yield* Effect.promise(() => ((viewport.touch ?? false) ? close.click() : page.keyboard.press('Escape')))
          yield* Effect.promise(() => page.locator('[data-part="thread-status"][data-open]').waitFor({ state: 'detached', timeout: 5_000 }))

          yield* fs.writeFileString(gate, '')
          yield* seeVisible(page, '#messages :text("Release notes read.")', 30_000)
          yield* Effect.promise(() => page.locator(lineSelector).waitFor({ state: 'detached', timeout: 15_000 }))
          yield* scrollBy(page, 10_000)
          yield* shoot('7-done')
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
        }).pipe(Effect.scoped),
      180_000,
    )
  })
})
