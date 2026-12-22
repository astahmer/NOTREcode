import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect, FileSystem, Path, Schema, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { openSession, openThreads, platform, seeAttached, seeVisible, type Viewport, writeScreenshotReported } from '@notrecode/web-testing'

/**
 * The mail tool call card under an `agents.send` row, in the real app: a `thread:<id>` recipient with its chip, the
 * whole Markdown body open, a failed send with its error, and the row and its chip reached by Tab (Enter and Space each
 * toggle once). At 390 px a long recipient title must not push the state chip out of the row.
 *
 * `NOTRECODE_SCREENSHOTS=1` writes `plugins/agent-mail/artifacts/mail-card/mail-row-<viewport>-0*.webp`.
 */

const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 900 },
  { name: 'phone', width: 390, height: 844, touch: true },
]

const longTitle = 'Fix the login flow before a long reference chip runs off a phone'
/** The thread whose turn sends the mails: the one the page opens. */
const chatTitle = 'Mail the weekly digest'

const body = [
  'Weekly digest for the coders.',
  '',
  '## What changed',
  '',
  'The whole body stays readable past its first line, with **bold** words and a list:',
  '',
  '- one item',
  '- another item',
  '',
  '```ts',
  'export const answer = 42',
  '```',
  '',
  'Last line after the code.',
].join('\n')

const cliMain = `${import.meta.dirname}/../../../apps/cli/src/main.ts`

/** One `notre` command on this session's home, as a person would run it. */
const notre = (options: {
  readonly home: string
  readonly cwd: string
  readonly args: ReadonlyArray<string>
  readonly env?: Readonly<Record<string, string>>
}) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* spawner.spawn(
          ChildProcess.make(globalThis.process.execPath, [cliMain, ...options.args], {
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

const Created = Schema.Struct({ id: Schema.String })
const Turned = Schema.Struct({ threadId: Schema.String, state: Schema.String })

/** The thread the fixture mailed, opened from its own list row as a person opens it (`?thread=` in the URL is the shell's). */
const openThread = (page: Page, viewport: Viewport, title: string, threadId: string) =>
  Effect.gen(function* () {
    if (viewport.touch === true) yield* openThreads(page, viewport)
    yield* Effect.promise(async () => {
      const row = page.locator('#threads li[data-thread]', { hasText: title })
      await row.waitFor({ state: 'attached', timeout: 30_000 })
      await row.locator('button').first().click()
      await page.locator(`[data-thread-panel="${threadId}"]`).waitFor({ state: 'attached', timeout: 30_000 })
    })
    yield* seeAttached(page, '#connection[data-status="connected"]')
    yield* seeAttached(page, '#messages')
  })

/** One scripted turn: a mail to the long-titled thread, then a send to an agent that does not exist. */
const runMails = (options: { readonly home: string; readonly project: string; readonly target: string; readonly script: string }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const turns = [
      {
        text: ['Sending the mails.'],
        toolCalls: [
          { name: 'agents_send', params: { to: `thread:${options.target}`, body, wake: false } },
          { name: 'agents_send', params: { to: 'agent:missing', body: 'This one fails.', wake: false } },
        ],
      },
      { text: ['Done.'] },
    ]
    yield* fs.writeFileString(options.script, JSON.stringify(turns))
    const result = yield* notre({
      home: options.home,
      cwd: options.project,
      args: ['chat', 'new', chatTitle, '--yes', '--json'],
      env: { NOTRECODE_SCRIPTED_MODEL: options.script },
    })
    if (result.code !== 0) return yield* Effect.die(new Error(`the agent turn exited ${String(result.code)}: ${result.stderr}`))
    const turn = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Turned))(result.stdout)
    if (turn.state !== 'completed') return yield* Effect.die(new Error(`the agent turn did not complete: ${result.stdout}`))

    return turn.threadId
  })

const expanded = (page: Page, selector: string) => Effect.promise(() => page.locator(selector).getAttribute('aria-expanded'))

/** The state chip's right edge: the row's own right edge whether the row is closed or open. */
const stateRight = (page: Page, card: string) =>
  Effect.promise(() =>
    page.evaluate(selector => {
      const chip = document.querySelector(`${selector} [data-mail-state]`)
      return chip instanceof HTMLElement ? chip.getBoundingClientRect().right : Number.NaN
    }, card),
  )

describe('web: the mail tool call card', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'opens the whole Markdown body and a failed send’s error, draws a thread recipient chip, and answers Tab, Enter and Space',
      () =>
        Effect.gen(function* () {
          const { open, pageErrors, home } = yield* openSession('[]')
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const project = path.join(home, 'mail-project')
          yield* fs.makeDirectory(project, { recursive: true })

          // The plugin's own commands on this session's home: the default agent may send mail.
          const configured = yield* notre({
            home,
            cwd: project,
            args: ['config', 'set', 'agent-loop.agents', JSON.stringify([{ id: 'default', tools: ['agents.send'] }])],
          })
          if (configured.code !== 0) return yield* Effect.die(new Error(`config set exited ${String(configured.code)}: ${configured.stderr}`))
          const target = yield* notre({ home, cwd: project, args: ['threads', 'new', longTitle, '--json'] })
          if (target.code !== 0) return yield* Effect.die(new Error(`threads new exited ${String(target.code)}: ${target.stderr}`))
          const other = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Created))(target.stdout)
          const thread = yield* runMails({ home, project, target: other.id, script: path.join(home, 'mail-turns.json') })

          const shots = path.resolve(import.meta.dirname, '..', 'artifacts', 'mail-card')
          const shoot = (page: Page, name: string) =>
            Effect.gen(function* () {
              if (globalThis.process?.env.NOTRECODE_SCREENSHOTS !== '1') return
              yield* fs.makeDirectory(shots, { recursive: true })
              const bytes = yield* Effect.promise(() => page.screenshot({ fullPage: true, animations: 'disabled' }))
              yield* writeScreenshotReported({ file: path.join(shots, name), bytes })
            })

          for (const viewport of viewports) {
            const page = yield* open(viewport, { navigationTimeout: 120_000 })
            yield* openThread(page, viewport, chatTitle, thread)
            const delivered = '[data-mail-call="delivered"]'
            const failed = '[data-mail-call="failed"]'
            const toggle = `${delivered} [data-mail-call-toggle]`
            const chip = `${delivered} [data-mail-call-recipient]`
            yield* Effect.promise(() =>
              page.waitForFunction(
                ({ sent, bad }: { readonly sent: string; readonly bad: string }) =>
                  document.querySelector(sent) !== null && document.querySelector(bad) !== null,
                { sent: delivered, bad: failed },
                { timeout: 60_000 },
              ),
            )
            yield* seeVisible(page, chip, 15_000)
            assert.strictEqual(yield* Effect.promise(() => page.locator(chip).innerText()), longTitle)
            assert.strictEqual(yield* Effect.promise(() => page.locator(chip).getAttribute('data-mention-chip')), 'thread')
            assert.strictEqual(yield* Effect.promise(() => page.locator(chip).getAttribute('data-state')), 'known')
            assert.strictEqual(yield* Effect.promise(() => page.locator(chip).getAttribute('data-mail-call-recipient')), other.id)
            // Closed, the row is one line: the first line only, no body, and the state chip.
            assert.strictEqual(yield* expanded(page, toggle), 'false')
            assert.strictEqual(yield* Effect.promise(() => page.locator(`${delivered} [data-mail-call-body]`).count()), 0)
            assert.strictEqual(yield* Effect.promise(() => page.locator(`${delivered} [data-mail-call-line]`).innerText()), 'Weekly digest for the coders.')
            assert.strictEqual(yield* Effect.promise(() => page.locator(`${failed} [data-mail-call-body]`).count()), 0)

            // The keyboard reaches the row by Tab from the tab stop before it: closed, it shows its focus ring and the chip.
            const before = yield* Effect.promise(() =>
              page.evaluate(selector => {
                const target = document.querySelector(selector)
                if (!(target instanceof HTMLElement)) return 'missing'
                const tabbable = [
                  ...document.querySelectorAll('a[href], area[href], button, input, select, textarea, iframe, [tabindex], [contenteditable="true"]'),
                ].filter(
                  element =>
                    element instanceof HTMLElement && !element.hasAttribute('disabled') && element.tabIndex >= 0 && element.getClientRects().length > 0,
                )
                const previous = tabbable[tabbable.indexOf(target) - 1]
                if (!(previous instanceof HTMLElement)) return 'no-previous'
                previous.focus()

                return document.activeElement === previous ? 'focused' : 'refused'
              }, toggle),
            )
            assert.strictEqual(before, 'focused', `${viewport.name}: a tab stop sits before the row`)
            yield* Effect.promise(() => page.keyboard.press('Tab'))
            const reached = yield* Effect.promise(() =>
              page.evaluate(selector => document.activeElement instanceof Element && document.activeElement.matches(selector), toggle),
            )
            assert.isTrue(reached, `${viewport.name}: Tab reaches the mail row`)
            yield* shoot(page, `mail-row-${viewport.name}-01-closed.png`)
            const closedRight = yield* stateRight(page, delivered)

            // A real button turns Enter and Space into one click each: no double toggle.
            yield* Effect.promise(() => page.keyboard.press('Enter'))
            assert.strictEqual(yield* expanded(page, toggle), 'true')
            yield* seeVisible(page, `${delivered} [data-mail-call-body]`, 5_000)
            assert.strictEqual(yield* Effect.promise(() => page.locator(`${delivered} [data-markdown-heading]`).first().innerText()), 'What changed')
            const text = yield* Effect.promise(() => page.locator(`${delivered} [data-mail-call-text]`).innerText())
            for (const line of [
              'Weekly digest for the coders.',
              'What changed',
              'The whole body stays readable past its first line, with bold words and a list:',
              'one item',
              'another item',
              'export const answer = 42',
              'Last line after the code.',
            ])
              assert.include(text, line, `${viewport.name}: the open card shows the whole Markdown body`)
            assert.match(yield* Effect.promise(() => page.locator(`${delivered} [data-mail-call-id]`).innerText()), /^Mail \S+/u)
            assert.strictEqual(yield* Effect.promise(() => page.locator(`${delivered} [data-mail-call-reply-to]`).count()), 0)
            assert.strictEqual(
              yield* Effect.promise(() => page.locator(`${delivered} [data-mail-call-line]`).count()),
              0,
              `${viewport.name}: the open row hides its one-line preview`,
            )
            yield* shoot(page, `mail-row-${viewport.name}-02-open-body.png`)
            // The preview the open row hides leaves its room to the state chip, which keeps the row's right edge.
            assert.isAtMost(
              Math.abs((yield* stateRight(page, delivered)) - closedRight),
              1,
              `${viewport.name}: the state chip keeps the row's right edge when the row opens`,
            )

            yield* Effect.promise(() => page.keyboard.press('Space'))
            assert.strictEqual(yield* expanded(page, toggle), 'false')
            assert.strictEqual(yield* Effect.promise(() => page.locator(`${delivered} [data-mail-call-body]`).count()), 0)
            yield* Effect.promise(() => page.keyboard.press('Space'))
            assert.strictEqual(yield* expanded(page, toggle), 'true')
            yield* Effect.promise(() => page.keyboard.press('Enter'))
            assert.strictEqual(yield* expanded(page, toggle), 'false')

            // Tab from the row reaches the recipient chip next.
            yield* Effect.promise(() => page.keyboard.press('Tab'))
            const onChip = yield* Effect.promise(() =>
              page.evaluate(selector => document.activeElement instanceof Element && document.activeElement.matches(selector), chip),
            )
            assert.isTrue(onChip, `${viewport.name}: Tab reaches the recipient chip after the row`)
            // Focus opens the chip's hover card; Escape closes it before the next pointer press.
            yield* Effect.promise(() => page.keyboard.press('Escape'))
            yield* shoot(page, `mail-row-${viewport.name}-04-recipient-chip.png`)

            // At 390 px the long title shrinks inside the row and never pushes the state chip out or scrolls the thread.
            if (viewport.touch === true) {
              const boxes = yield* Effect.promise(() =>
                page.evaluate(selector => {
                  const card = document.querySelector(selector)
                  const row = card?.querySelector('[data-mail-call-toggle]')
                  const state = card?.querySelector('[data-mail-state]')
                  const recipient = card?.querySelector('[data-mail-call-recipient]')
                  const messages = document.querySelector('#messages')
                  const to = card?.querySelector('[data-mail-call-to]')
                  const prefix = to?.firstElementChild
                  if (
                    !(row instanceof HTMLElement) ||
                    !(state instanceof HTMLElement) ||
                    !(recipient instanceof HTMLElement) ||
                    !(prefix instanceof HTMLElement)
                  )
                    return null
                  const box = (element: HTMLElement) => {
                    const rect = element.getBoundingClientRect()
                    return {
                      left: rect.left,
                      right: rect.right,
                      width: rect.width,
                      height: rect.height,
                      centerY: rect.top + rect.height / 2,
                      clientWidth: element.clientWidth,
                      scrollWidth: element.scrollWidth,
                    }
                  }
                  return {
                    row: box(row),
                    state: box(state),
                    recipient: box(recipient),
                    prefix: box(prefix),
                    viewport: globalThis.innerWidth,
                    sideways: messages === null ? 0 : messages.scrollWidth - messages.clientWidth,
                  }
                }, delivered),
              )
              assert.isNotNull(boxes)
              assert.isAtLeast(boxes.state.width, 1, 'the state chip is drawn')
              assert.isAtLeast(boxes.state.left, boxes.row.left - 0.5, 'the state chip stays inside the row')
              assert.isAtMost(boxes.state.right, boxes.row.right + 0.5, 'the long recipient title does not push the state chip out')
              assert.isAtMost(boxes.row.right, boxes.viewport, 'the row stays inside the 390 px viewport')
              assert.isAtMost(boxes.sideways, 1, 'the long recipient title does not scroll the thread sideways')
              assert.isAtMost(boxes.state.scrollWidth, boxes.state.clientWidth, 'the state chip text is not cut')
              assert.isAtMost(Math.abs(boxes.prefix.centerY - boxes.recipient.centerY), 2, 'To and the recipient chip share one line')
            }

            // The failed send opens to the error its call returned.
            const failedToggle = `${failed} [data-mail-call-toggle]`
            assert.strictEqual(yield* expanded(page, failedToggle), 'false')
            yield* Effect.promise(() => page.locator(failedToggle).click())
            assert.strictEqual(yield* expanded(page, failedToggle), 'true')
            yield* seeVisible(page, `${failed} [data-mail-call-error]`, 5_000)
            assert.strictEqual(yield* Effect.promise(() => page.locator(`${failed} [data-mail-call-error]`).innerText()), 'no agent missing here')
            yield* shoot(page, `mail-row-${viewport.name}-03-failed.png`)

            yield* Effect.promise(() => page.close())
          }

          assert.deepStrictEqual(pageErrors, [], 'no page errors')
        }).pipe(Effect.scoped),
      // Justified: one dev server boot, Chromium, one CLI turn with two real sends, then two viewports that each open
      // the same thread, unfold the card, drive the keyboard and capture it.
      300_000,
    )
  })
})
