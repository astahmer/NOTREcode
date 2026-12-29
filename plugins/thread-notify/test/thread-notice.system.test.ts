import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect, FileSystem, Path, Schedule, Schema, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { builtCli, openSession, openThreads, platform, seeAttached, seeVisible, type Shoot, type Viewport } from '@notrecode/web-testing'

/**
 * A real notice from another thread in the running app: three finished turns from "Fix the parser" fold into one row
 * with a count and a long cut answer that opens as Markdown; a failed turn from a thread with a long title shows its
 * failure on the same page. At 1280 px a short title sits close to its words; at 390 px the long title keeps its room
 * and the menu stays in the row with no sideways scroll. Choosing "Stop these notices" ends the subscription, read
 * back through `notre threads subscriptions`.
 *
 * `NOTRECODE_SCREENSHOTS=1` writes `plugins/thread-notify/artifacts/thread-notice/<viewport>-{closed,open,menu}.webp`.
 */

export const subscriberTitle = 'Release coordination'
export const fixedTitle = 'Fix the parser'
export const longTitle = 'Move the release notes and the changelog generator to the new documentation site'

const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 900 },
  { name: 'phone', width: 390, height: 844, touch: true },
]

const answers: ReadonlyArray<string> = [
  ['# Parser pass one', '', '- fixed quoted strings', '- trimmed trailing commas', '', '```ts', 'export const firstPass = true', '```'].join('\n'),
  ['# Parser pass two', '', '- handled nested templates', '- kept line numbers', '', '```ts', 'export const secondPass = true', '```'].join('\n'),
  [
    '# Parser fixed',
    '',
    '```ts',
    'export const parserReady = true',
    '```',
    '',
    '- handles escaped quotes and multi-line template literals',
    '- recovers at the next statement after a bad token',
    '- keeps the existing error codes stable for callers',
    '',
    'The parser now reports the source line for every syntax error and recovers at the next statement after a bad token. I re-ran the failing cases from the release notes, including unterminated strings, comments inside argument lists and deeply nested template expressions, and they all pass now. Existing callers need no changes; the next step is running this against the saved corpus before the release notes cut.',
  ].join('\n'),
]

const prompts: ReadonlyArray<string> = ['fix quoted strings', 'fix nested templates', 'finish the parser pass']

interface TurnSpec {
  readonly text?: ReadonlyArray<string>
  readonly fail?: string
}

const Created = Schema.Struct({ id: Schema.String })
const Subscriptions = Schema.Struct({
  watching: Schema.Array(Schema.Struct({ thread: Schema.String })),
})

/** The dev server's scripted model: one short acknowledgement for each notice it is woken to read. */
const devScript = JSON.stringify(Array.from({ length: 10 }, () => ({ match: '\\[thread notice\\]', text: ['Noted.'] })))

interface NotreInput {
  readonly home: string
  readonly cwd: string
  readonly args: ReadonlyArray<string>
  readonly env?: Readonly<Record<string, string>>
}

/** One `notre` command on this session's home, as a person would run it. */
const notre = (options: NotreInput) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const cli = yield* builtCli
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* spawner.spawn(
          ChildProcess.make(globalThis.process.execPath, [cli, ...options.args], {
            cwd: options.cwd,
            env: { HOME: options.home, NOTRECODE_HOME: options.home, NOTRECODE_PROJECT: options.cwd, NOTRECODE_OPEN: '0', ...options.env },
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

const success = <A extends { readonly code: number; readonly stderr: string }, E, R>(command: Effect.Effect<A, E, R>, what: string) =>
  Effect.gen(function* () {
    const result = yield* command
    if (result.code !== 0) return yield* Effect.die(new Error(`${what} exited ${String(result.code)}: ${result.stderr}`))

    return result
  })

export interface NoticeScenario {
  readonly home: string
  readonly project: string
  readonly subscriberId: string
  readonly subscriberTitle: string
  readonly fixedThreadId: string
  readonly fixedTitle: string
  readonly longThreadId: string
  readonly longTitle: string
}

/**
 * The scenario's data: a subscriber thread and two target threads subscribed to it through `notre threads subscribe`,
 * then three finished Markdown turns on "Fix the parser" and one failed turn on the long-titled thread. It never reads
 * the notice row, so a before picture can set up the same threads.
 */
export const setupScenario = (options: { readonly home: string }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const project = path.join(options.home, 'notice-project')
    yield* fs.makeDirectory(project, { recursive: true })
    const script = path.join(options.home, 'notice-turn.json')
    const run = (args: ReadonlyArray<string>, env?: Readonly<Record<string, string>>) =>
      notre({ home: options.home, cwd: project, args, ...(env === undefined ? {} : { env }) })
    const create = (title: string, label: string) =>
      Effect.gen(function* () {
        const made = yield* success(run(['threads', 'new', title, '--json']), `create ${label}`)
        return yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Created))(made.stdout)
      })
    const subscriber = yield* create(subscriberTitle, 'subscriber')
    const fixed = yield* create(fixedTitle, 'Fix the parser')
    const long = yield* create(longTitle, 'long-titled thread')
    for (const target of [fixed, long]) {
      yield* success(run(['threads', 'subscribe', '--thread-id', target.id, '--subscriber-thread-id', subscriber.id, '--yes']), `subscribe ${target.id}`)
    }
    const turn = (threadId: string, prompt: string, specs: ReadonlyArray<TurnSpec>, expectSuccess: boolean) =>
      Effect.gen(function* () {
        yield* fs.writeFileString(script, JSON.stringify(specs))
        const result = yield* run(['chat', threadId, prompt, '--yes', '--json'], { NOTRECODE_SCRIPTED_MODEL: script })
        if (expectSuccess && result.code !== 0) return yield* Effect.die(new Error(`chat on ${threadId} exited ${String(result.code)}: ${result.stderr}`))

        return result
      })
    for (const [index, answer] of answers.entries()) {
      yield* turn(fixed.id, prompts[index] ?? 'finish the parser', [{ text: [answer] }], true)
    }
    yield* turn(long.id, 'move the release notes and the changelog generator', [{ fail: 'context-length' }, { fail: 'context-length' }], false)

    return {
      home: options.home,
      project,
      subscriberId: subscriber.id,
      subscriberTitle,
      fixedThreadId: fixed.id,
      fixedTitle,
      longThreadId: long.id,
      longTitle,
    } satisfies NoticeScenario
  })

/** One full-page picture of whatever page is open; it looks for nothing on the page. */
export const takePicture = (options: { readonly shoot: Shoot; readonly page: Page; readonly name: string }) => options.shoot(options.page, options.name)

/** The subscriber thread opened from its row in the thread list. */
const openSubscriber = (page: Page, viewport: Viewport, scenario: NoticeScenario) =>
  Effect.gen(function* () {
    if (viewport.touch === true) yield* openThreads(page, viewport)
    yield* Effect.promise(async () => {
      const row = page.locator('#threads li[data-thread]', { hasText: scenario.subscriberTitle })
      await row.waitFor({ state: 'attached', timeout: 30_000 })
      await row.locator('button').first().click()
      // The list reorders under a resting pointer, and the row that lands there would open its hover card over the page.
      await page.mouse.move(1, 1)
      await page.locator(`[data-thread-panel="${scenario.subscriberId}"]`).waitFor({ state: 'attached', timeout: 30_000 })
    })
    yield* seeAttached(page, '#connection[data-status="connected"]')
    yield* seeAttached(page, '#messages')
  })

const rowOf = (threadId: string) => `[data-part="thread-notice"][data-thread="${threadId}"]`

const waitForRows = (page: Page, scenario: NoticeScenario) =>
  Effect.promise(() =>
    page.waitForFunction(
      ({ fixed, long }: { readonly fixed: string; readonly long: string }) => {
        const fixedRow = document.querySelector(fixed)
        const longRow = document.querySelector(long)
        const count = fixedRow?.querySelector('[data-part="thread-notice-count"]')?.textContent ?? ''
        return fixedRow !== null && longRow !== null && count.includes('3 notices')
      },
      { fixed: rowOf(scenario.fixedThreadId), long: rowOf(scenario.longThreadId) },
      { timeout: 60_000 },
    ),
  )

const waitForCount = (page: Page, threadId: string, label: string) =>
  Effect.promise(() =>
    page.waitForFunction(
      ({ row, text }: { readonly row: string; readonly text: string }) =>
        (document.querySelector(row)?.querySelector('[data-part="thread-notice-count"]')?.textContent ?? '').includes(text),
      { row: rowOf(threadId), text: label },
      { timeout: 30_000 },
    ),
  )

const waitAttr = (page: Page, selector: string, name: string, value: string) =>
  Effect.promise(() =>
    page.waitForFunction(
      ({ selector, name, value }: { readonly selector: string; readonly name: string; readonly value: string }) =>
        document.querySelector(selector)?.getAttribute(name) === value,
      { selector, name, value },
      { timeout: 10_000 },
    ),
  )

/** Scrolls the subject row to the top of the thread scroller and lets a frame pass before the picture. */
const showForPicture = (page: Page, selector: string) =>
  Effect.promise(async () => {
    const row = page.locator(selector).first()
    await row.scrollIntoViewIfNeeded()
    await row.evaluate(element => element.scrollIntoView({ block: 'start', inline: 'nearest' }))
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
  })

const measurements = (page: Page, scenario: NoticeScenario) =>
  Effect.promise(() =>
    page.evaluate(
      ({ fixed, long }: { readonly fixed: string; readonly long: string }) => {
        const fixedRow = document.querySelector(fixed)
        const longRow = document.querySelector(long)
        const fixedTitle = fixedRow?.querySelector('[data-part="thread-notice-title"]')
        const fixedWords = fixedRow?.querySelector('[data-part="thread-notice-words"]')
        const fixedCount = fixedRow?.querySelector('[data-part="thread-notice-count"]')
        const fixedMenu = fixedRow?.querySelector('[data-part="thread-notice-menu"]')
        const longIcon = longRow?.querySelector('[data-thread-notice-icon]')
        const longTitle = longRow?.querySelector('[data-part="thread-notice-title"]')
        const longWords = longRow?.querySelector('[data-part="thread-notice-words"]')
        const longMenu = longRow?.querySelector('[data-part="thread-notice-menu"]')
        const longQuote = longRow?.querySelector('[data-part="thread-notice-quote"]')
        const timeline = document.querySelector('#messages')
        if (
          !(fixedRow instanceof HTMLElement) ||
          !(longRow instanceof HTMLElement) ||
          !(fixedTitle instanceof HTMLElement) ||
          !(fixedWords instanceof HTMLElement) ||
          !(fixedCount instanceof HTMLElement) ||
          !(fixedMenu instanceof HTMLElement) ||
          !(longIcon instanceof HTMLElement) ||
          !(longTitle instanceof HTMLElement) ||
          !(longWords instanceof HTMLElement) ||
          !(longMenu instanceof HTMLElement) ||
          !(longQuote instanceof HTMLElement) ||
          !(timeline instanceof HTMLElement)
        )
          return null
        const rect = (element: HTMLElement) => {
          const box = element.getBoundingClientRect()
          return {
            left: box.left,
            right: box.right,
            top: box.top,
            bottom: box.bottom,
            width: box.width,
            height: box.height,
            centerY: box.top + box.height / 2,
          }
        }
        const contentLeft = (element: HTMLElement) => element.getBoundingClientRect().left + Number.parseFloat(getComputedStyle(element).paddingLeft)
        const countTap = (() => {
          const box = fixedCount.getBoundingClientRect()
          const centerX = box.left + box.width / 2
          const hit = (y: number) => {
            const element = document.elementFromPoint(centerX, y)
            return element === fixedCount || (element !== null && fixedCount.contains(element))
          }
          let top = box.top
          let bottom = box.bottom
          for (let step = 0; step < 80 && hit(top - 0.5); step += 1) top -= 0.5
          for (let step = 0; step < 80 && hit(bottom + 0.5); step += 1) bottom += 0.5
          return { height: bottom - top, topHit: hit(top + 0.5), bottomHit: hit(bottom - 0.5) }
        })()
        return {
          fixedRow: rect(fixedRow),
          fixedTitle: rect(fixedTitle),
          fixedWords: rect(fixedWords),
          fixedCount: rect(fixedCount),
          fixedMenu: rect(fixedMenu),
          longRow: rect(longRow),
          longIcon: rect(longIcon),
          longTitle: rect(longTitle),
          longWords: rect(longWords),
          longMenu: rect(longMenu),
          longQuote: { ...rect(longQuote), left: contentLeft(longQuote) },
          countTap,
          timelineClientWidth: timeline.clientWidth,
          timelineScrollWidth: timeline.scrollWidth,
        }
      },
      { fixed: rowOf(scenario.fixedThreadId), long: rowOf(scenario.longThreadId) },
    ),
  )

const watchedThreads = (scenario: NoticeScenario) =>
  Effect.gen(function* () {
    const listed = yield* success(
      notre({
        home: scenario.home,
        cwd: scenario.project,
        args: ['threads', 'subscriptions', '--thread', scenario.subscriberId, '--json'],
      }),
      'read subscriptions',
    )
    const decoded = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Subscriptions))(listed.stdout)

    return decoded.watching.map(entry => entry.thread)
  })

describe('web: the thread notice row', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'a real notice from another thread draws one folded row, opens its answer, keeps its layout at both widths, and stops the notices from its menu',
      () =>
        Effect.gen(function* () {
          const path = yield* Path.Path
          const artifacts = path.resolve(import.meta.dirname, '..', 'artifacts', 'thread-notice')
          const { open, pageErrors, home, paths } = yield* openSession(devScript, { artifacts, env: { NOTRECODE_OPEN: '0' } })
          const scenario = yield* setupScenario({ home })

          for (const viewport of viewports) {
            const page = yield* open(viewport, { navigationTimeout: 120_000 })
            yield* openSubscriber(page, viewport, scenario)
            yield* waitForRows(page, scenario)
            yield* seeVisible(page, rowOf(scenario.fixedThreadId), 15_000)
            yield* seeVisible(page, rowOf(scenario.longThreadId), 15_000)

            const fixedRow = rowOf(scenario.fixedThreadId)
            const longRow = rowOf(scenario.longThreadId)
            const count = `${fixedRow} [data-part="thread-notice-count"]`
            assert.include(yield* Effect.promise(() => page.locator(count).innerText()), '3 notices')
            assert.strictEqual(yield* Effect.promise(() => page.locator(`${fixedRow} [data-part="thread-notice-words"]`).innerText()), 'finished')
            assert.strictEqual(yield* Effect.promise(() => page.locator(`${longRow} [data-part="thread-notice-words"]`).innerText()), 'failed')
            assert.strictEqual(
              yield* Effect.promise(() => page.locator(rowOf(scenario.fixedThreadId)).count()),
              1,
              `${viewport.name}: three notices from one thread are one row`,
            )
            const visible = yield* Effect.promise(() => page.locator('#messages').innerText())
            assert.notInclude(visible, '[thread notice]', `${viewport.name}: the row draws typed data, not the agent text`)
            assert.notInclude(visible, 'threads.unsubscribe', `${viewport.name}: the agent instructions stay hidden`)

            const boxes = yield* measurements(page, scenario)
            assert.isNotNull(boxes, `${viewport.name}: the rows are drawn`)
            if (boxes === null) return yield* Effect.die(new Error('the notice rows were not drawn'))
            assert.isAtMost(boxes.fixedMenu.right, boxes.fixedRow.right + 0.5, `${viewport.name}: the menu stays inside the notice row`)
            assert.isAtMost(boxes.longMenu.right, boxes.longRow.right + 0.5, `${viewport.name}: the long row keeps its menu inside`)
            assert.isAtMost(Math.abs(boxes.longIcon.centerY - boxes.longTitle.centerY), 2, `${viewport.name}: the icon is centred on the long row's title line`)
            assert.isAtMost(Math.abs(boxes.longMenu.centerY - boxes.longTitle.centerY), 2, `${viewport.name}: the menu is centred on the long row's title line`)
            assert.isAtMost(Math.abs(boxes.longQuote.left - boxes.longTitle.left), 1, `${viewport.name}: the quote starts under the title, not the icon`)
            if (viewport.width === 1280) {
              const gap = boxes.fixedWords.left - boxes.fixedTitle.right
              assert.isAtLeast(gap, 0, `${viewport.name}: the words follow the short title`)
              assert.isBelow(gap, 24, `${viewport.name}: a short title does not push its words far away`)
            }
            if (viewport.touch === true) {
              assert.isAtLeast(boxes.longTitle.width, 160, `${viewport.name}: the long title keeps its room`)
              assert.isAtLeast(boxes.longTitle.height, 44, `${viewport.name}: the long title link takes a finger`)
              assert.isAtLeast(boxes.longMenu.height, 44, `${viewport.name}: the menu button takes a finger`)
              assert.isAtMost(boxes.timelineScrollWidth, boxes.timelineClientWidth, `${viewport.name}: the timeline does not scroll sideways`)
              const fixedGap = boxes.fixedWords.centerY - boxes.fixedTitle.bottom
              const longGap = boxes.longWords.centerY - boxes.longTitle.bottom
              assert.isAtMost(Math.abs(fixedGap - longGap), 1, `${viewport.name}: the words sit the same distance under both titles`)
              assert.isAtLeast(boxes.countTap.height, 44, `${viewport.name}: the count button keeps a 44 px tap area`)
              assert.isTrue(boxes.countTap.topHit, `${viewport.name}: the count tap area reaches up`)
              assert.isTrue(boxes.countTap.bottomHit, `${viewport.name}: the count tap area reaches down`)
            }

            if (viewport.name === 'desktop') yield* seeVisible(page, '[data-context-card="thread-notify.subscriptions"]', 20_000)
            const shoot = (name: string) => takePicture({ shoot: paths.shoot, page, name: `${viewport.name}-${name}.png` })
            const fixedToggle = `${fixedRow} [data-part="thread-notice-toggle"]`
            const fixedCount = `${fixedRow} [data-part="thread-notice-count"]`
            const longToggle = `${longRow} [data-part="thread-notice-toggle"]`
            const menuButton = `${fixedRow} [data-part="thread-notice-menu"]`

            yield* showForPicture(page, fixedRow)
            yield* shoot('closed')

            assert.strictEqual(yield* Effect.promise(() => page.locator(fixedToggle).innerText()), 'Show more')
            yield* Effect.promise(() => page.locator(fixedToggle).click())
            yield* waitAttr(page, fixedToggle, 'aria-expanded', 'true')
            yield* seeVisible(page, `${fixedRow} [data-markdown-code]`, 10_000)
            assert.isAtLeast(yield* Effect.promise(() => page.locator(`${fixedRow} [data-markdown-heading]`).count()), 1)
            assert.isAtLeast(yield* Effect.promise(() => page.locator(`${fixedRow} li`).count()), 1)
            assert.isAtLeast(yield* Effect.promise(() => page.locator(`${fixedRow} [data-markdown-code]`).count()), 1)
            yield* seeVisible(page, `${fixedRow} [data-thread-notice-open]`, 10_000)
            yield* showForPicture(page, fixedRow)
            yield* shoot('open')
            yield* Effect.promise(() => page.locator(fixedToggle).click())
            yield* waitAttr(page, fixedToggle, 'aria-expanded', 'false')

            yield* Effect.promise(() => page.locator(fixedCount).click())
            yield* waitAttr(page, fixedCount, 'aria-expanded', 'true')
            yield* showForPicture(page, fixedRow)
            yield* shoot('fold')
            yield* Effect.promise(() => page.locator(fixedCount).click())
            yield* waitAttr(page, fixedCount, 'aria-expanded', 'false')

            assert.strictEqual(yield* Effect.promise(() => page.locator(longToggle).innerText()), 'Show more')
            yield* Effect.promise(() => page.locator(longToggle).click())
            yield* waitAttr(page, longToggle, 'aria-expanded', 'true')
            const reasonText = yield* Effect.promise(() => page.locator(`${longRow} [data-thread-notice-reason]`).innerText())
            assert.include(reasonText, 'maximum context length', `${viewport.name}: the failed reason is readable when open`)
            yield* showForPicture(page, longRow)
            yield* shoot('reason')
            yield* Effect.promise(() => page.locator(longToggle).click())
            yield* waitAttr(page, longToggle, 'aria-expanded', 'false')

            yield* showForPicture(page, fixedRow)
            yield* Effect.promise(() => page.locator(menuButton).click())
            yield* seeVisible(page, '[data-menu-item="stop"]:visible', 10_000)
            yield* shoot('menu')

            if (viewport.name === 'desktop') {
              const before = yield* watchedThreads(scenario)
              assert.includeMembers(before, [scenario.fixedThreadId], 'the fixed thread is watched before Stop')
              yield* Effect.promise(() => page.locator('[data-menu-item="stop"]:visible').click())
              const stopped = yield* watchedThreads(scenario).pipe(
                Effect.map(watching => !watching.includes(scenario.fixedThreadId)),
                Effect.repeat({ schedule: Schedule.spaced('100 millis'), until: gone => gone }),
                Effect.timeout('20 seconds'),
                Effect.orElseSucceed(() => false),
              )
              assert.isTrue(stopped, 'Stop these notices ended the subscription for the fixed thread')
            } else {
              yield* Effect.promise(() => page.keyboard.press('Escape'))
              yield* Effect.promise(() => page.locator(longToggle).click())
              yield* waitAttr(page, longToggle, 'aria-expanded', 'true')
              const fs = yield* FileSystem.FileSystem
              const script = path.join(scenario.home, 'notice-turn.json')
              yield* fs.writeFileString(script, JSON.stringify([{ fail: 'context-length' }, { fail: 'context-length' }]))
              yield* notre({
                home: scenario.home,
                cwd: scenario.project,
                args: ['chat', scenario.longThreadId, 'move the release notes and the changelog generator', '--yes', '--json'],
                env: { NOTRECODE_SCRIPTED_MODEL: script },
              })
              yield* waitForCount(page, scenario.longThreadId, '2 notices')
              const kept = yield* Effect.promise(() =>
                page.evaluate(
                  ({ row, toggle }: { readonly row: string; readonly toggle: string }) => {
                    const rowElement = document.querySelector(row)
                    const reason = rowElement?.querySelector('[data-thread-notice-reason]')
                    return {
                      expanded: rowElement?.querySelector(toggle)?.getAttribute('aria-expanded'),
                      whiteSpace: reason instanceof HTMLElement ? getComputedStyle(reason).whiteSpace : null,
                    }
                  },
                  { row: longRow, toggle: longToggle },
                ),
              )
              assert.strictEqual(kept.expanded, 'true', 'phone: the opened row stays open when another notice joins')
              assert.strictEqual(kept.whiteSpace, 'pre-wrap', 'phone: the opened reason stays drawn open when another notice joins')
            }
            yield* Effect.promise(() => page.close())
          }

          assert.deepStrictEqual(pageErrors, [], 'no page errors')
        }).pipe(Effect.scoped),
      // Justified: one dev server boot, Chromium, nine real CLI processes for the threads and turns, then two viewports
      // that each open the same thread, open its answer, open its menu and capture it.
      300_000,
    )
  })
})
