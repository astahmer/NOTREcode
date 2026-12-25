import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { fill, openSession, platform, press, seeAttached, seeText, seeVisible, text, type Viewport } from '@notrecode/web-testing'
import { openFolds } from '@notrecode/web-testing/folds'

/**
 * The two timeline cards the agent loop serves from its own `ui/` folder, drawn in a real browser at both sizes: the
 * ask-the-user card (toggles, a typed answer, the sandboxed preview) and the turn footer with the tool timing beside
 * each row. Both come from the scripted model issuing real tool calls, so the cards are the ones the product draws, not
 * fixtures.
 *
 * The dev app's one agent is offered the demo tool and the goal tools; neither card's tool is among them, so a scripted
 * turn gains the tool it needs through `agent-loop.agents` — the product's own setting, which the running app re-reads
 * as its next generation. No dev-only switch is involved.
 */

const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 900 },
  { name: 'phone', width: 390, height: 844, touch: true },
]

const cliMain = `${import.meta.dirname}/../../cli/src/main.ts`

/** One `notre` command on the session's home: the same installation the browser drives. */
const notre = (options: { readonly home: string; readonly args: ReadonlyArray<string> }) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* spawner.spawn(
          ChildProcess.make(globalThis.process.execPath, [cliMain, ...options.args], {
            cwd: options.home,
            env: { HOME: options.home, NOTRECODE_HOME: options.home },
            extendEnv: false,
            stdin: 'ignore',
          }),
        )
        const [code, stdout, stderr] = yield* Effect.all(
          [handle.exitCode, handle.stdout.pipe(Stream.decodeText, Stream.mkString), handle.stderr.pipe(Stream.decodeText, Stream.mkString)],
          { concurrency: 'unbounded' },
        )

        return { code: Number(code), stdout, stderr }
      }),
    )
  })

/** A command that must work: anything else is the environment, not the behavior under test. */
const works = (options: { readonly home: string; readonly args: ReadonlyArray<string> }) =>
  Effect.flatMap(notre(options), result =>
    result.code === 0
      ? Effect.succeed(result.stdout)
      : Effect.die(new Error(`notre ${options.args.join(' ')} exited ${result.code}: ${result.stdout}${result.stderr}`)),
  )

/** The agent the session runs, with exactly the tools a scripted turn calls: the setting the config built-in serves. */
const grant = (home: string, tools: ReadonlyArray<string>) =>
  works({ home, args: ['config', 'set', 'agent-loop.agents', JSON.stringify([{ id: 'default', tools }])] })

/** One attribute of the first element a selector matches. */
const attribute = (page: Page, selector: string, name: string) => Effect.promise(() => page.locator(selector).first().getAttribute(name))

/** One choice of the card, by its label: the button carries the label and its description as its text. */
const choice = (page: Page, label: string) => Effect.promise(() => page.locator('[data-question="open"] button', { hasText: label }).click())

/**
 * Waits until the card has drawn a choice pressed or not: the click's message reaches the view asynchronously and the
 * re-render replaces the button, so the wait polls the live document rather than the element the click touched.
 */
const drawn = (page: Page, label: string, pressed: boolean) =>
  Effect.promise(() =>
    page.waitForFunction(
      (want: { readonly label: string; readonly pressed: boolean }) => {
        const button = [...document.querySelectorAll('[data-question="open"] button')].find(each => (each.textContent ?? '').includes(want.label))
        return button === undefined ? false : (button.getAttribute('aria-pressed') === 'true') === want.pressed
      },
      { label, pressed },
      { timeout: 15_000 },
    ),
  )

/** How a choice is drawn, pressed or not: the button says so (`aria-pressed`) and its edge takes the accent. */
const look = (page: Page, label: string) =>
  Effect.promise(() =>
    page.locator('[data-question="open"] button', { hasText: label }).evaluate(async element => {
      // Colours still fade under reduced motion (`base.css`): read right after the press, the edge is between two colours.
      await Promise.all(element.getAnimations().map(fade => fade.finished.catch(() => undefined)))
      const root = getComputedStyle(element)
      const probe = document.createElement('span')
      probe.style.color = 'var(--notre-color-accent)'
      element.append(probe)
      const accent = getComputedStyle(probe).color
      probe.remove()
      return { pressed: element.getAttribute('aria-pressed') === 'true', accent: root.borderTopColor === accent }
    }),
  )

/** Every box height a selector matches, in CSS pixels: the 44 px touch target is measured, not assumed. */
const heights = (page: Page, selector: string) =>
  Effect.promise(() => page.locator(selector).evaluateAll(elements => elements.map(element => element.getBoundingClientRect().height)))

/** Every box a selector matches, left edge and width in CSS pixels: a row's width is measured, not assumed. */
const boxes = (page: Page, selector: string) =>
  Effect.promise(() =>
    page.locator(selector).evaluateAll(elements =>
      elements.map(element => {
        const box = element.getBoundingClientRect()
        return { left: box.left, right: box.right, width: box.width }
      }),
    ),
  )

/** Each tool row measured whole: the row, its disclosure trigger and the clock the turn footer draws beside it. */
const toolRowBoxes = (page: Page) =>
  Effect.promise(() =>
    page.locator('[data-part="tool"]').evaluateAll(rows => {
      const boxOf = (element: Element | null) => {
        const box = element?.getBoundingClientRect()
        return { left: box?.left ?? 0, right: box?.right ?? 0, width: box?.width ?? 0 }
      }
      return rows.map(row => ({
        row: boxOf(row),
        head: boxOf(row.querySelector('[data-part="tool-head"]')),
        meta: boxOf(row.querySelector('[data-part="tool-meta"]')),
      }))
    }),
  )

/**
 * How far the conversation reaches past its column: an argument with no break in it is folded inside the row, never
 * scrolled sideways in the thread (or in the page).
 */
const sideways = (page: Page) =>
  Effect.promise(() =>
    page.evaluate(() => {
      const timeline = document.querySelector('#messages')
      const root = document.documentElement
      const inTimeline = timeline === null ? 0 : timeline.scrollWidth - timeline.clientWidth
      return Math.max(inTimeline, root.scrollWidth - root.clientWidth)
    }),
  )

const asked = 'Which environment should the release go to?'
const preview = [
  '<table style="font: 14px system-ui; border-collapse: collapse">',
  '<tr><th style="text-align:left;padding:4px 8px">Environment</th><th style="text-align:left;padding:4px 8px">Cluster</th></tr>',
  '<tr><td style="padding:4px 8px">Staging</td><td style="padding:4px 8px">eu-west</td></tr>',
  '</table>',
].join('')
const typed = 'Ship after the audit'

const questionScript = JSON.stringify(
  viewports.flatMap(viewport => [
    {
      match: `Release the ${viewport.name} build`,
      toolCalls: [
        {
          name: 'questions_ask',
          params: {
            questions: [
              {
                question: asked,
                options: [
                  { label: 'Staging', description: 'Ship to the staging cluster first' },
                  { label: 'Production', description: 'Ship straight to production' },
                ],
                multiSelect: true,
                allowCustom: true,
                preview,
              },
            ],
          },
        },
      ],
    },
    { match: `Release the ${viewport.name} build`, text: ['Noted the answer.'] },
  ]),
)

describe('web: the ask-the-user card in the timeline', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'toggles the choices, sends the typed answer, and shows the sandboxed preview at 1280 and 390 px',
      () =>
        Effect.gen(function* () {
          const { paths, open, pageErrors, home } = yield* openSession(questionScript)
          yield* grant(home, ['questions.ask'])
          for (const viewport of viewports) {
            const page = yield* open(viewport)
            const shoot = (name: string) => paths.shoot(page, `${viewport.name}-question-${name}.png`)

            yield* fill(page, '#message-draft', `Release the ${viewport.name} build`)
            yield* press(page, '#message-draft', 'Enter')
            // Bounded: a card that never appears must name its selector, not spend the test's budget.
            yield* seeVisible(page, '[data-question="open"]', 30_000)
            yield* seeText(page, '[data-question="open"]', asked)

            // The preview is a sandboxed frame: scripts only, no same origin, no network, and the CSP rides in the document.
            const frame = page.locator('[data-question="open"] iframe')
            yield* seeVisible(page, '[data-question="open"] iframe', 15_000)
            assert.strictEqual(
              yield* attribute(page, '[data-question="open"] iframe', 'sandbox'),
              'allow-scripts',
              'the preview runs scripts in an opaque origin',
            )
            const shown = frame.contentFrame()
            yield* Effect.promise(() => shown.locator('body', { hasText: 'eu-west' }).waitFor({ timeout: 15_000 }))
            assert.include(
              yield* Effect.promise(() => shown.locator('meta[http-equiv="Content-Security-Policy"]').getAttribute('content')),
              "default-src 'none'",
              'the preview document carries its own CSP',
            )
            // Focus reaches the frame: a person can click into the preview and read it with the keyboard. The frame loads
            // its own document, which can take the focus back once, so the wait is on the state, not on the call.
            yield* Effect.promise(() => frame.focus())
            yield* Effect.promise(() =>
              page
                .waitForFunction(() => document.activeElement?.tagName === 'IFRAME', undefined, { timeout: 10_000 })
                .catch(() => {
                  throw new Error('the preview never took focus')
                }),
            )

            // A multi-select card is a group, so several choices are allowed at once.
            yield* seeVisible(page, '[data-question="open"] [role="group"]', 15_000)
            // It toggles: one on, a second on too, then the second off again, each drawn pressed or not.
            const rest = { pressed: false, accent: false }
            assert.deepStrictEqual(yield* look(page, 'Staging'), rest, 'neither choice is pressed yet')
            assert.deepStrictEqual(yield* look(page, 'Production'), rest, 'neither choice is pressed yet')
            yield* choice(page, 'Staging')
            yield* drawn(page, 'Staging', true)
            assert.deepStrictEqual(yield* look(page, 'Staging'), { pressed: true, accent: true }, 'a chosen option is drawn pressed')
            assert.deepStrictEqual(yield* look(page, 'Production'), rest, 'the other choice is untouched')
            yield* choice(page, 'Production')
            yield* drawn(page, 'Production', true)
            assert.deepStrictEqual(yield* look(page, 'Production'), { pressed: true, accent: true }, 'a multi-select card takes a second choice')
            assert.deepStrictEqual(yield* look(page, 'Staging'), { pressed: true, accent: true }, 'the first choice stays pressed')
            yield* choice(page, 'Production')
            yield* drawn(page, 'Production', false)
            assert.deepStrictEqual(yield* look(page, 'Production'), rest, 'a pressed choice toggles off')
            assert.deepStrictEqual(yield* look(page, 'Staging'), { pressed: true, accent: true }, 'the first choice stays pressed')
            // A finger gets the 44 px target on every control (AGENTS.md plugin rule 5); a pointer gets rows of 32 px or more.
            const controls = viewport.touch === true ? '[data-question="open"] button' : '[data-question="open"] [data-question-choice]'
            const boxes = yield* heights(page, controls)
            assert.strictEqual(boxes.length, viewport.touch === true ? 4 : 2, 'the two choices, and Skip and Send')
            const target = viewport.touch === true ? 44 : 32
            for (const height of boxes) assert.isAtLeast(height, target - 0.5, `every control is ${target} px tall, measured ${height}`)
            // Skip and Send stay inside the composer's box however tall the preview.
            const placed = yield* Effect.promise(() =>
              page.evaluate(() => {
                const at = (selector: string) => document.querySelector(selector)?.getBoundingClientRect() ?? new DOMRect()
                const dock = document.querySelector('[data-part="composer-dock"]')
                if (dock !== null) dock.scrollTop = dock.scrollHeight
                const box = dock?.getBoundingClientRect() ?? new DOMRect()
                const ways = ['[data-question-submit]', '[data-question-skip]'].map(each => at(`[data-question="open"] ${each}`))
                return { under: Math.max(...ways.map(each => each.bottom)) - box.bottom, drawn: Math.min(...ways.map(each => each.height)) }
              }),
            )
            assert.isAbove(placed.drawn, 0, 'Skip and Send are drawn')
            assert.isAtMost(placed.under, 0.5, 'neither is cut off by the box on the composer')
            // The card has no field of its own: the composer under it takes the person's words, sent with the pressed choices.
            assert.strictEqual(yield* Effect.promise(() => page.locator('[data-question="open"] notre-composer-editor').count()), 0, 'one place to type')
            yield* fill(page, '#message-draft', typed)
            yield* shoot('01-pending')

            // Answer as a person: the composer sends the choices and the typed answer together.
            yield* press(page, '#message-draft', 'Enter')
            yield* seeAttached(page, '[data-question="answered"]')
            assert.include(
              yield* text(page, '[data-question="answered"]'),
              `Answered: Staging, “${typed}”`,
              'the card answered with the chosen option and the typed answer together',
            )
            yield* seeText(page, '#messages', 'Noted the answer.')
            yield* seeAttached(page, '#run-state[data-state="completed"]')
            yield* shoot('02-answered')
            // An answered card draws no choices: the decision was taken once.
            assert.strictEqual(yield* Effect.promise(() => page.getByRole('button', { name: 'Answer', exact: true }).count()), 0, 'no second answer')
            yield* Effect.promise(() => page.close())
          }
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
        }).pipe(Effect.scoped),
      // Justified: one dev process (Vite and the runtime), Chromium, one CLI boot on the same home, and two viewports of
      // turns and answers.
      120_000,
    )
  })
})

/** One argument with no break in it: the row has to fold it away, at 390 px too. */
const unbroken = 'q'.repeat(200)

/** One turn's two calls and the answer after them; each viewport runs its own, in the order the script serves them. */
const footerTurns = [
  {
    toolCalls: [
      { name: 'memory_search', params: { query: 'alpha' } },
      { name: 'memory_search', params: { query: unbroken } },
    ],
  },
  { text: ['Searched twice.'] },
]

const footerScript = JSON.stringify(viewports.flatMap(() => footerTurns))

describe('web: the turn footer and the tool timing in the timeline', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'a two-tool turn draws one footer, a timing beside each row, and rows that fill the column at 1280 and 390 px',
      () =>
        Effect.gen(function* () {
          const { open, pageErrors, home } = yield* openSession(footerScript)
          yield* grant(home, ['memory.search'])
          for (const viewport of viewports) {
            const page = yield* open(viewport)

            yield* fill(page, '#message-draft', 'Search the notes twice')
            yield* press(page, '#message-draft', 'Enter')
            yield* seeAttached(page, '#run-state[data-state="completed"]')
            yield* seeText(page, '#messages', 'Searched twice.')
            // The run ended: its settled tool calls fold under one "Worked for" row, opened to read them.
            yield* openFolds(page)

            // Two real calls, both done: the rows the footer and the timing add to.
            const rows = page.locator('[data-part="tool"]')
            assert.strictEqual(yield* Effect.promise(() => rows.count()), 2, 'one row per call')
            for (const status of yield* Effect.promise(() => rows.evaluateAll(elements => elements.map(element => element.getAttribute('data-status')))))
              assert.strictEqual(status, 'done', 'each row finished')

            // The deterministic count is two other tool calls, which the "Worked for · 2 tool calls" fold already says: the
            // footer stays quiet instead of repeating it (dogfood 2026-12-04 #7).
            yield* seeAttached(page, '[data-part="turn-footer"] [data-turn-summary="quiet"]')
            assert.strictEqual(yield* Effect.promise(() => page.locator('[data-part="turn-footer"]').count()), 1, 'one footer per turn')

            // One timing per row, finished, reading its duration.
            const timings = page.locator('[data-part="tool"] [data-tool-timing]')
            yield* Effect.promise(() => timings.first().waitFor({ state: 'visible', timeout: 30_000 }))
            assert.strictEqual(yield* Effect.promise(() => timings.count()), 2, 'a timing beside each row')
            for (const state of yield* Effect.promise(() => timings.evaluateAll(elements => elements.map(element => element.getAttribute('data-tool-timing')))))
              assert.strictEqual(state, 'done', 'the call ended, so the timing is not `running`')
            for (const timing of yield* Effect.promise(() => timings.evaluateAll(elements => elements.map(element => element.textContent ?? ''))))
              assert.match(timing, /^\d+(?:\.\d+)?(?:ms|s)$/u, `the timing reads the duration: ${timing}`)

            // The disclosure trigger reaches the clock beside it: a short call is still a row-wide target, and the clock
            // never sits inside the button (the button's own text stays the call).
            const measured = yield* toolRowBoxes(page)
            assert.strictEqual(measured.length, 2, 'one measured row per call')
            assert.strictEqual(
              yield* Effect.promise(() => page.locator('[data-part="tool-head"] [data-tool-timing]').count()),
              0,
              'the clock is beside the trigger, not in it',
            )
            for (const each of measured) {
              assert.isAtMost(each.head.left, each.row.left + 1, `the trigger starts at the row's edge: ${each.head.left} of ${each.row.left}`)
              // The row's `gap` between the two is 4 px: nothing else on the row is a dead seat.
              assert.isAtLeast(
                each.head.width + each.meta.width + 4,
                each.row.width - 1,
                `the trigger and the clock fill the row's ${each.row.width} px, got ${each.head.width} + ${each.meta.width}`,
              )
              assert.isAtMost(each.meta.right, each.row.right + 0.5, 'the clock stays inside the row')
            }

            // An argument with no break in it is folded inside the row: it never scrolls the thread sideways, at 390 px
            // too, where the trigger and the clock leave the least room.
            assert.isAtMost(yield* sideways(page), 1, `${viewport.name}: an unbroken argument stays inside the column`)

            // Opened (the two calls ran side by side, so `openFolds` opened them from their group's lines), the raw input
            // and result fill the row too, in the code well at the column's own width.
            yield* Effect.promise(() => page.locator('[data-part="tool-body"]').last().waitFor({ state: 'visible', timeout: 15_000 }))
            const well = yield* boxes(page, '[data-part="tool-body"] pre')
            const widest = Math.max(...well.map(each => each.width))
            assert.isAtLeast(widest, (measured[0]?.row.width ?? 0) - 20, `the code well keeps the column's width, got ${widest}`)

            assert.deepStrictEqual(pageErrors, [], 'no page errors')
            yield* Effect.promise(() => page.close())
          }
        }).pipe(Effect.scoped),
      // Justified: one dev process (Vite, the runtime) and Chromium, one CLI boot on the same home, and two viewports of
      // turns with two tool calls each.
      120_000,
    )
  })
})
