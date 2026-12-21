import { assert, describe, it } from '@effect/vitest'
import { invokeOperation } from '@notrecode/kernel-test/child'
import type { Page } from '@playwright/test'
import { Effect, Path, Schema } from 'effect'
import { openSession, platform, seeAttached, seeVisible, type Viewport } from '@notrecode/web-plugin/testing'

/**
 * The plan's pinned step in the real thread header (`thread.header.actions`, an Effect UI island from
 * `@notrecode/agent-plan/ui/plan`): the chip reads this thread's plan (`todos.get`) and shows "Step 2 of 3 · Fix the
 * rounding bug · 0s"; opening it lists every step with its done, active or pending seat and how long it took. The plan
 * is written through the app's own door (`todos.write`), so the fixture is a real plan the plugin stored.
 *
 * At 390 px the chip and every step seat are 44 px targets, which is what the port owes the phone: the v1 module it
 * replaces (`plugins/agent-plan/ui/pinned-step.js`) was never drawn in a browser.
 *
 * Screenshots under `plugins/agent-plan/artifacts/pinned-step/` (desktop and phone, light and dark) with `NOTRECODE_SCREENSHOTS=1`.
 */

const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop-light', width: 1280, height: 900, colorScheme: 'light' },
  { name: 'desktop-dark', width: 1280, height: 900, colorScheme: 'dark' },
  { name: 'phone-light', width: 390, height: 844, colorScheme: 'light', touch: true },
  { name: 'phone-dark', width: 390, height: 844, colorScheme: 'dark', touch: true },
]

const chip = '[data-agent-plan="pinned"] button'
const steps = 'ol[aria-label="Plan steps"] li'

/** The app's own door, as the page's connection calls it: the fixture plan is written through the operation, never input. */
const door = (page: Page) =>
  Effect.gen(function* () {
    const server = yield* Effect.promise(() => page.locator('meta[name="notrecode-server"]').getAttribute('content'))
    const token = yield* Effect.promise(() => page.locator('meta[name="notrecode-token"]').getAttribute('content'))

    assert.isNotNull(server, 'the page carries its transport URL')
    assert.isNotNull(token, 'the page carries its token')
    return (operation: string, input: Schema.Json) => invokeOperation({ server, token, operation, input })
  })

type DoorCall = (operation: string, input: Schema.Json) => ReturnType<typeof invokeOperation>

const Created = Schema.Struct({ id: Schema.String })

const decode = <A>(schema: Schema.Codec<A, unknown>, body: string) => Schema.decodeUnknownEffect(Schema.fromJsonString(schema))(body)

const step = (content: string, status: 'pending' | 'in_progress' | 'completed') => ({ content, status })

/** A thread with a plan in flight: one step done, one running, one pending — the state the chip is for. */
const planned = (call: DoorCall) =>
  Effect.gen(function* () {
    const thread = (yield* decode(Created, yield* call('threads.create', { title: 'Plan proof' }))).id
    yield* call('todos.write', {
      threadId: thread,
      todos: [step('Read the rounding bug', 'in_progress'), step('Fix the rounding bug', 'pending'), step('Prove it', 'pending')],
    })
    // The second write is the turn as it moves: what the person sees is the plan at rest, not the first draft.
    yield* call('todos.write', {
      threadId: thread,
      todos: [step('Read the rounding bug', 'completed'), step('Fix the rounding bug', 'in_progress'), step('Prove it', 'pending')],
    })

    return thread
  })

/** The thread by the page's own URL state (`?thread=`): the header slot is mounted for the thread it names. */
const openThread = (page: Page, threadId: string) =>
  Effect.gen(function* () {
    const here = yield* Effect.sync(() => page.url())
    yield* Effect.promise(() => page.goto(`${here.split('?')[0] ?? here}?thread=${encodeURIComponent(threadId)}`))
    yield* seeAttached(page, '#connection[data-status="connected"]')
  })

/** One phone control or seat: the 44 px target a touch screen needs (`button-classes.ts`, `press.phone`). */
const seeTouchTarget = (page: Page, selector: string) =>
  Effect.gen(function* () {
    const boxes = yield* Effect.promise(() => page.locator(selector).evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect().height)))
    assert.isNotEmpty(boxes, `${selector} is drawn before it is measured`)
    for (const height of boxes) assert.isAtLeast(height, 44, `${selector} keeps a 44 px seat on a phone (height ${height})`)
  })

describe('the plan’s pinned step', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'names the active step in the header, lists every step with its time, and opens from a 44 px seat on a phone',
      () =>
        Effect.gen(function* () {
          const path = yield* Path.Path
          const { paths, open, pageErrors } = yield* openSession('[]', { artifacts: path.resolve(import.meta.dirname, '..', 'artifacts') })

          // One plan, written once: the four pages below read the same thread.
          const thread = yield* Effect.gen(function* () {
            const first = yield* open(viewports[0]!)
            const created = yield* planned(yield* door(first))
            yield* Effect.promise(() => first.close())

            return created
          })

          for (const viewport of viewports) {
            const page = yield* open(viewport)
            yield* openThread(page, thread)

            // One home per fact (owner round 44): on a wide pane the context column's Plan card holds the step, and the
            // line above the composer gives way to it; folding the column brings the line back.
            if (viewport.touch !== true) {
              yield* seeVisible(page, '[data-part="context-column"] [data-context-card="agent-plan.plan"]', 30_000)
              assert.strictEqual(yield* Effect.promise(() => page.locator(chip).count()), 0, 'the Plan card is the step’s one home beside the conversation')
              yield* Effect.promise(() => page.locator('[data-part="context-fold"]').click())
            }

            // A chip that was never drawn names itself instead of waiting out the test's budget.
            yield* seeVisible(page, chip, 30_000)
            // `innerText` breaks a flex row at its parts: the
            // words are what this asserts, so they are normalized the way a person reads the row.
            const label = yield* Effect.promise(() =>
              page
                .locator(chip)
                .innerText()
                .then(text => text.replace(/\s+/gu, ' ').trim()),
            )
            // The dock row spans the column on every width; a phone truncates the step's words with an ellipsis (CSS), so
            // the row still says them.
            assert.match(label, /^Step 2 of 3 · Fix the rounding bug · \d+(?:\.\d)?[smh]$/u, `the chip names the step in flight, not the first (${label})`)
            assert.strictEqual(yield* Effect.promise(() => page.locator(chip).getAttribute('aria-expanded')), 'false')
            yield* paths.shoot(page, `pinned-step/${viewport.name}-01-chip.png`)

            // A phone taps instead of clicking, so the chip is a 44 px target there.
            if (viewport.touch === true) yield* seeTouchTarget(page, chip)

            yield* Effect.promise(() => page.locator(chip).click())
            yield* seeVisible(page, `${steps}[data-status="in_progress"]`, 10_000)
            assert.deepStrictEqual(
              yield* Effect.promise(() => page.locator(steps).evaluateAll(nodes => nodes.map(node => node.getAttribute('data-status')))),
              ['completed', 'in_progress', 'pending'],
              'the list is the whole plan, in order',
            )
            assert.strictEqual(yield* Effect.promise(() => page.locator(chip).getAttribute('aria-expanded')), 'true')
            // A phone taps instead of clicking, so every step seat is a 44 px row there too.
            if (viewport.touch === true) yield* seeTouchTarget(page, steps)
            // Every step that started carries how long it took; a pending one has none and says nothing rather than "0s".
            const times = yield* Effect.promise(() => page.locator(`${steps} [data-elapsed]`).allTextContents())
            assert.isAtLeast(times.length, 2, `a step that started or finished carries its time (${times.join(', ')})`)
            for (const shown of times) assert.match(shown, /^\d+(?:\.\d)?(?:ms|[smh])/u, `a duration, not a raw count (${shown})`)
            // The open list stays inside the page: a phone scrolls nothing sideways (DESIGN.md, Phone 4).
            const overflow = yield* Effect.promise(() => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth))
            assert.isAtMost(overflow, 1, `the open plan adds no horizontal overflow (${overflow} px)`)
            yield* paths.shoot(page, `pinned-step/${viewport.name}-02-steps.png`)

            yield* Effect.promise(() => page.close())
          }

          assert.deepStrictEqual(pageErrors, [], 'no page errors')
        }).pipe(Effect.scoped),
      // Justified: one dev server boot and Chromium, then four viewports that each open the same planned thread, measure
      // and capture it. The first page also creates the thread and writes the plan through the app's own door.
      180_000,
    )
  })
})
