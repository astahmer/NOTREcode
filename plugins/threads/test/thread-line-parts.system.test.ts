import { assert, describe, it } from '@effect/vitest'
import { invokeOperation } from '@notrecode/kernel-test/child'
import type { Locator, Page } from '@playwright/test'
import { Deferred, Effect, FileSystem, Path, Schema, Stream } from 'effect'
import { fill, openSession, platform, press, seeText, seeVisible, type Viewport } from '@notrecode/web-plugin/testing'

/**
 * The bands above the composer and a context card read apart (orchestrator's decision, 2026-12-28), where only a real browser
 * can tell:
 * - bands drawn while the card reads, then the card joins after them: the composer and the bands' rows do not move, and the
 *   goal count stays inside the line's counts while the card reads, on a phone too;
 * - no band, the card's need alone: the line appears above the composer. The composer does not move, and a message the reader
 *   sees does not move;
 * - the line pressed open while the card reads, then the card joins: the open rows, the line and the composer keep their place.
 *
 * The card is the scratch fixture `fixtures/late-card.ts`: it writes `asked` into the gate's folder when its read starts, and
 * answers once the gate file exists. The gate is a temporary folder of this test. Pictures and the measured movement go to
 * `plugins/threads/artifacts/thread-line-parts/` (`NOTRECODE_SCREENSHOTS=1`), a folder that recordings come back in.
 */

const artifacts = `${import.meta.dirname}/../artifacts`
const fixture = `${import.meta.dirname}/fixtures/late-card.ts`
const desktop: Viewport = { name: 'desktop', width: 1280, height: 800 }
const phone: Viewport = { name: 'phone', width: 390, height: 844, touch: true }

const longAnswer = ['Here is the plan.', ...Array.from({ length: 24 }, (_, line) => `\n\nStep ${line + 1}: read the file, change it, then run its check.`)]

const script = JSON.stringify([{ text: longAnswer }, { text: ['Saved.'] }])

const line = '[data-part="thread-line"]'
const open = '[data-part="thread-status"][data-open]'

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

const boxOf = (locator: Locator, what: string) =>
  Effect.gen(function* () {
    const box = yield* Effect.promise(() => locator.first().boundingBox())
    assert.isNotNull(box, `${what} is drawn`)

    return box
  })

/** Where the composer and a message the reader can see sit, in CSS pixels from the top of the page. */
const places = (page: Page, probe: string) =>
  Effect.gen(function* () {
    const composer = yield* boxOf(page.locator('[data-part="composer-card"]'), 'the composer')
    const message = yield* boxOf(page.locator('#messages').getByText(probe), `"${probe}"`)

    return { composer: Math.round(composer.y), probe: Math.round(message.y) }
  })

/** Where a band's row sits inside the line, in CSS pixels from the top-left of the page. */
const rowAt = (page: Page, text: string) =>
  Effect.gen(function* () {
    const row = yield* boxOf(page.locator(line).getByText(text), `the band "${text}"`)

    return { x: Math.round(row.x), y: Math.round(row.y) }
  })

/** Where the rows of the open line sit: the goals' row and the reminders. */
const openRowsAt = (page: Page) =>
  Effect.gen(function* () {
    const goal = yield* boxOf(page.locator(`${open} [data-goal-row]`), 'the open goal row')
    const reminders = yield* boxOf(page.locator(`${open} [data-part="reminders"]`), 'the open reminders')

    return { goal: Math.round(goal.y), reminders: Math.round(reminders.y) }
  })

/** Waits for a file another process writes: the folder is watched, and the file is looked for once the watcher is installed. */
const waitForFile = (fileSystem: FileSystem.FileSystem, path: Path.Path, file: string) =>
  Effect.gen(function* () {
    const ready = yield* Deferred.make<void>()
    const watching = fileSystem.watch(path.dirname(file), { onReady: () => Deferred.doneUnsafe(ready, Effect.void) }).pipe(
      Stream.filter(event => path.basename(event.path) === path.basename(file)),
      Stream.take(1),
      Stream.runDrain,
    )
    const alreadyThere = Deferred.await(ready).pipe(
      Effect.andThen(fileSystem.exists(file)),
      Effect.flatMap(found => (found ? Effect.void : Effect.never)),
    )
    yield* Effect.raceFirst(watching, alreadyThere).pipe(Effect.orDie)
  })

/** Wrapped counts can still be found by text. Check the visible row against the actual edges at both widths. */
const countsWhole = (page: Page) =>
  Effect.gen(function* () {
    const visible = yield* Effect.promise(() =>
      page.locator(`${line} [data-part="line-counts"]`).evaluate(counts => {
        const box = counts.getBoundingClientRect()
        return Array.from(counts.querySelectorAll('[data-band]')).flatMap(count => {
          const rect = count.getBoundingClientRect()
          if (rect.height === 0 || rect.top >= box.bottom || rect.bottom <= box.top) return []
          return [{ text: count.textContent, left: rect.left - box.left, right: box.right - rect.right }]
        })
      }),
    )
    assert.isTrue(
      visible.some(count => count.text === '2 automations'),
      'the last count stays on the visible row',
    )
    for (const count of visible) {
      assert.isAtLeast(count.left, -1, `the start of "${count.text}" fits`)
      assert.isAtLeast(count.right, -1, `the end of "${count.text}" fits`)
    }
  })

const cases = [
  ...([desktop, phone] as const).flatMap(viewport =>
    [false, true].flatMap(scrolled =>
      [true, false].map(bands => ({
        viewport,
        scrolled,
        bands,
        pressed: false,
        name: `${viewport.name}, ${bands ? 'bands drawn, then the card joins' : 'the card alone'}, reader ${scrolled ? 'scrolled up' : 'at the bottom'}`,
      })),
    ),
  ),
  // The line pressed open while the card reads: its open rows keep their place when the card joins.
  ...([desktop, phone] as const).map(viewport => ({
    viewport,
    scrolled: false,
    bands: true,
    pressed: true,
    name: `${viewport.name}, bands drawn, the line pressed open, then the card joins, reader at the bottom`,
  })),
]

describe('web: the bands and a late card above the composer', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect.each(cases)(
      '$name',
      ({ viewport, scrolled, bands, pressed }) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const scratch = yield* fs.makeTempDirectoryScoped()
          const gate = path.join(scratch, 'gate')
          const stem = `${viewport.name}-${pressed ? 'bands-open' : bands ? 'bands' : 'alone'}-${scrolled ? 'up' : 'bottom'}`
          const probe = scrolled ? 'Here is the plan.' : 'Step 24:'

          const {
            open: openPage,
            pageErrors,
            paths,
          } = yield* openSession(script, {
            artifacts,
            env: { NOTRECODE_WEB_PLUGINS: fixture, NOTRECODE_CARD_GATE: gate },
          })
          yield* fs.makeDirectory(path.join(paths.artifacts, 'thread-line-parts'), { recursive: true })
          const page = yield* openPage(viewport)
          // Keep the meter's space but leave usage figures out of public recordings.
          yield* Effect.promise(() => page.addStyleTag({ content: '[data-part="meter-line"] { visibility: hidden }' }))
          const shoot = (step: string) => paths.shoot(page, `thread-line-parts/${stem}-${step}.png`)

          yield* fill(page, '#message-draft', 'Plan the change')
          yield* press(page, '#message-draft', 'Enter')
          yield* seeText(page, '#messages', 'Step 24:')
          const { threadId, call } = yield* door(page)
          if (bands) {
            // Paused, so no round of its own runs: one goal paused and two automations are the bands drawn now.
            const goal = yield* call('goals.create', { threadId, objective: 'Show the bands and the late card', maxRounds: 5, start: false }).pipe(
              Effect.flatMap(body => Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Struct({ id: Schema.String })))(body)),
            )
            yield* call('goals.pause', { id: goal.id })
            yield* call('wake.me', { threadId, on: 'timer', every: '30m', message: 'Check the deploy' })
            yield* call('wake.me', { threadId, on: 'timer', every: '2h', message: 'Weekly triage of the queue' })
          }

          // The card has started to read: the bands, when there are any, are not waited for by it.
          yield* waitForFile(fs, path, path.join(scratch, 'asked'))
          if (bands) {
            yield* seeText(page, line, '2 automations')
            yield* seeText(page, line, '1 goal paused')
            yield* seeText(page, line, 'Late check: still reading')
            // The goal count is drawn inside the line's counts while the card reads, on a phone too: a count that wrapped out or
            // was clipped at the edge is not drawn, though its text stays in the page.
            const counts = yield* boxOf(page.locator(`${line} [data-part="line-counts"]`), 'the line counts')
            const goalCount = yield* boxOf(page.locator(line).getByText('1 goal paused'), 'the goal count')
            assert.isTrue(
              goalCount.x >= counts.x - 1 &&
                goalCount.x + goalCount.width <= counts.x + counts.width + 1 &&
                goalCount.y >= counts.y - 1 &&
                goalCount.y + goalCount.height <= counts.y + counts.height + 1,
              `the goal count is drawn inside the counts while the card reads (goal ${JSON.stringify(goalCount)}, counts ${JSON.stringify(counts)})`,
            )
          }
          if (pressed) {
            yield* Effect.promise(() => page.locator(line).click())
            yield* seeVisible(page, open, 10_000)
          }
          const strip = pressed && viewport.name === 'phone' ? `${open} [data-part="context-strip-text"]` : null
          if (strip !== null) yield* seeText(page, strip, 'Late check: still reading')
          const stripBefore = strip === null ? null : yield* boxOf(page.locator(strip), 'the late card in the open list')
          if (bands) yield* countsWhole(page)
          // Shot once what the case shows is drawn: the bands, when there are any, and the card still reading.
          yield* shoot('01-card-reading')
          if (scrolled) yield* Effect.promise(() => page.locator('#messages').evaluate(element => element.scrollTo({ top: 0 })))
          const before = yield* places(page, probe)
          const rowBefore = bands ? yield* rowAt(page, '2 automations') : null
          const lineBefore = bands ? yield* boxOf(page.locator(line), 'the line') : null
          const openBefore = pressed ? yield* openRowsAt(page) : null
          yield* shoot('02-before-the-answer')

          // The card answers: it joins, and nothing the reader sees moves.
          yield* fs.writeFileString(gate, 'released')
          yield* seeText(page, line, 'The late check waits for you')
          if (strip !== null && stripBefore !== null) {
            yield* seeText(page, strip, 'The late check waits for you')
            const stripAfter = yield* boxOf(page.locator(strip), 'the request in the open list')
            assert.strictEqual(Math.round(stripAfter.y - stripBefore.y), 0, 'the context row keeps its place')
          }
          if (bands) yield* countsWhole(page)
          const after = yield* places(page, probe)
          const rowAfter = bands ? yield* rowAt(page, '2 automations') : null
          const lineAfterBox = yield* boxOf(page.locator(line), 'the line')
          const lineHeight = lineAfterBox.height
          const openAfter = pressed ? yield* openRowsAt(page) : null
          yield* shoot('03-card-joined')

          const movement = {
            case: stem,
            composerMoved: after.composer - before.composer,
            probeMoved: after.probe - before.probe,
            bandRowMoved: bands && rowBefore !== null && rowAfter !== null ? rowAfter.y - rowBefore.y : null,
            bandRowMovedAcross: bands && rowBefore !== null && rowAfter !== null ? rowAfter.x - rowBefore.x : null,
            openMoved:
              openBefore !== null && openAfter !== null
                ? { goal: openAfter.goal - openBefore.goal, reminders: openAfter.reminders - openBefore.reminders }
                : null,
            lineHeight: Math.round(lineHeight),
          }
          yield* Effect.logInfo(`movement ${JSON.stringify(movement)}`)
          assert.deepStrictEqual(pageErrors, [])
          assert.strictEqual(movement.composerMoved, 0, 'the composer does not move when the card answers')
          if (bands && lineBefore !== null) {
            // The line is one button: its place and height stay; only the words inside it may change.
            assert.strictEqual(Math.round(lineAfterBox.y - lineBefore.y), 0, 'the line button keeps its place when the card joins')
            assert.strictEqual(Math.round(lineAfterBox.height - lineBefore.height), 0, 'the line button keeps its height when the card joins')
            assert.strictEqual(movement.bandRowMoved, 0, 'the drawn band rows keep their place')
            assert.isAtMost(Math.abs(movement.bandRowMovedAcross ?? 0), 1, 'the drawn band rows keep their place across the line when the card joins')
            assert.strictEqual(movement.probeMoved, 0, 'the last message does not move when the card joins')
          } else {
            // Measured on cachyos (run f482f0d31aa5ff40): no message moves when the line appears, at the bottom or scrolled up.
            // The picture shows the reason here: the answer ends about 100 px above the composer, so the line takes free space.
            // A conversation that fills that space is not measured by this test.
            assert.strictEqual(movement.probeMoved, 0, 'a message the reader sees does not move when the line appears')
          }
          if (openBefore !== null && openAfter !== null) {
            assert.strictEqual(movement.openMoved?.goal, 0, 'the open goal row keeps its place when the card joins')
            assert.strictEqual(movement.openMoved?.reminders, 0, 'the open reminders keep their place when the card joins')
          }
          yield* Effect.promise(() => page.close())
        }).pipe(Effect.scoped),
      // Justified: one dev process and Chromium per case, with a turn, two timers and a card read through the gate.
      240_000,
    )
  })
})
