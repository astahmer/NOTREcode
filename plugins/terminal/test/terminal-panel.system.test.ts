import { assert, describe, it } from '@effect/vitest'
import { invokeOperation } from '@notrecode/kernel-test/child'
import type { Page } from '@playwright/test'
import { Effect, FileSystem, Path, Schedule, Schema } from 'effect'
import { fill, openSession, paletteRow, platform, pressKey, seeVisible, type Viewport, waitStep } from '@notrecode/web-plugin/testing'

/**
 * The terminal panel on the real dev app, at 1280 and 390 px: Open a terminal (palette) opens a login shell for the
 * focused thread in the layout's bottom dock; typed keys reach the shell and its output is drawn; a reload finds the same
 * shell with its screen; selecting output offers Add … to chat, which leaves an annotation draft on the thread. Closing the
 * panel ends its shell (VS Code's Kill Terminal, iTerm's closed tab; a reload is tmux's detach), so opening another
 * leaves exactly one shell running instead of a pile of forgotten ones (owner r33 item 14).
 *
 * Screenshots under `plugins/terminal/artifacts/` (desktop and phone) with `NOTRECODE_SCREENSHOTS=1`.
 */

const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'phone', width: 390, height: 844, touch: true },
]

const Created = Schema.Struct({ id: Schema.String })
const Terminals = Schema.Array(Schema.Struct({ name: Schema.String, status: Schema.String }))
const Drafts = Schema.Struct({ annotations: Schema.Array(Schema.Struct({ text: Schema.String })) })
const StoredLayout = Schema.fromJsonString(
  Schema.Struct({
    document: Schema.NullOr(
      Schema.Struct({
        layout: Schema.Struct({
          groups: Schema.Record(Schema.String, Schema.Struct({ panels: Schema.Array(Schema.String), active: Schema.String })),
          panels: Schema.Record(Schema.String, Schema.Struct({ kind: Schema.String, params: Schema.Record(Schema.String, Schema.Json) })),
        }),
      }),
    ),
  }),
)

const door = (page: Page) =>
  Effect.gen(function* () {
    const server = yield* Effect.promise(() => page.locator('meta[name="notrecode-server"]').getAttribute('content'))
    const token = yield* Effect.promise(() => page.locator('meta[name="notrecode-token"]').getAttribute('content'))

    assert.isNotNull(server, 'the page carries its transport URL')
    assert.isNotNull(token, 'the page carries its token')
    return (operation: string, input: Schema.Json) => invokeOperation({ server, token, operation, input })
  })

/** The shell's screen holds `needle`: xterm draws rows as DOM, so the visible text is the signal. */
const screenShows = (page: Page, needle: string) =>
  waitStep({ page, step: `the terminal shows ${needle}`, locator: page.locator('[data-terminal-screen] .xterm-rows', { hasText: needle }), state: 'attached' })

/** A phone's open pages, each with its close: the fold at the top of the Search screen, opened. */
const openPhonePages = (page: Page) =>
  Effect.promise(async () => {
    await page.evaluate(() => (document.activeElement instanceof HTMLElement ? document.activeElement.blur() : undefined))
    if ((await page.locator('#search-screen').count()) === 0) await page.locator('#phone-nav-search').click()
    await page.locator('#search-screen [data-wb-open-fold]').waitFor({ timeout: 15_000 })
    const shut = page.locator('#search-screen [data-wb-open-fold]:not([open]) > summary')
    if ((await shut.count()) > 0) await shut.click()
  })

const closeSearchScreen = (page: Page) =>
  Effect.promise(async () => {
    if ((await page.locator('#search-screen').count()) > 0) await page.locator('#phone-nav-search').click()
  })

describe('Terminal panel', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'opens a shell for the thread in the bottom dock, runs typed commands, survives a reload and quotes a selection into the message',
      () =>
        Effect.gen(function* () {
          const { paths, open, pageErrors } = yield* openSession(JSON.stringify([{ text: ['ok'] }]), {
            devArgs: ['--token', 'web-test-owner'],
            // The terminal is the owner's: the page holds the owner's credential, as `notre serve` at this machine gives it.
            env: { NOTRECODE_WEB_OWNER: '1', SHELL: '/bin/bash', PROMPT_COMMAND: "PS1='my-machine $ '", BASH_SILENCE_DEPRECATION_WARNING: '1' },
            artifacts: (yield* Path.Path).resolve(import.meta.dirname, '..', 'artifacts'),
          })

          for (const viewport of viewports) {
            const page = yield* open(viewport)
            const call = yield* door(page)
            const thread = Schema.decodeUnknownSync(Schema.fromJsonString(Created))(yield* call('threads.create', { title: `Terminal (${viewport.name})` }))
            const base = new URL(page.url()).origin
            yield* Effect.promise(() => page.goto(`${base}/?view=thread&thread=${thread.id}`))
            yield* waitStep({ page, step: 'the page connects', locator: page.locator('#connection[data-status="connected"]'), state: 'attached' })

            yield* paletteRow({ page, query: 'Open a terminal', value: 'action:panel.open:terminal' })
            const screen = viewport.touch === true ? '[data-terminal-screen]' : '[data-wb-bottom] [data-terminal-screen]'
            yield* seeVisible(page, screen, 60_000)
            yield* seeVisible(page, `${screen} .xterm-screen`, 60_000)
            yield* Effect.promise(() => page.locator(`${screen} .xterm-screen`).click())
            yield* Effect.promise(() => page.keyboard.type('echo "hello $((6*7)) from NOTREcode"'))
            yield* pressKey(page, 'Enter')
            yield* screenShows(page, 'hello 42 from NOTREcode')
            yield* paths.shoot(page, `${viewport.name}-terminal-01-shell.png`)

            // A reload reopens this panel's own shell, and its screen comes back. The layout saves the opened panel after
            // a debounce: reloading before that save lands restores a layout without the terminal.
            yield* waitStep({
              page,
              step: 'the layout with the terminal is saved',
              locator: page.locator('[data-wb-root][data-wb-saved="true"]'),
              state: 'attached',
            })
            yield* Effect.promise(() => page.reload())
            yield* waitStep({ page, step: 'the page reconnects', locator: page.locator('#connection[data-status="connected"]'), state: 'attached' })
            yield* seeVisible(page, `${screen} .xterm-screen`, 60_000)
            yield* screenShows(page, 'hello 42 from NOTREcode')
            // The shell is drawn in its own panel: the thread's stack of running processes does not list it as a job.
            assert.strictEqual(
              yield* Effect.promise(() => page.locator('[data-process-row^="terminal:"]').count()),
              0,
              'the terminal is no "Working" process row above the composer',
            )

            // Select the output line with the pointer: the overlay offers to quote it into the thread's message.
            const row = page.locator(`${screen} .xterm-rows > div`, { hasText: 'hello 42 from NOTREcode' }).last()
            const box = yield* Effect.promise(() => row.boundingBox())
            assert.isNotNull(box, 'the output row is drawn before it is selected')
            yield* Effect.promise(async () => {
              await page.mouse.move(box.x + 2, box.y + box.height / 2)
              await page.mouse.down()
              await page.mouse.move(box.x + Math.min(box.width - 2, 260), box.y + box.height / 2, { steps: 8 })
              await page.mouse.up()
            })
            yield* seeVisible(page, '[data-terminal-send]', 30_000)
            yield* paths.shoot(page, `${viewport.name}-terminal-02-selection.png`)
            yield* Effect.promise(() => page.locator('[data-terminal-send]').click())
            yield* seeVisible(page, '[data-terminal-notice]', 30_000)
            const drafts = Schema.decodeUnknownSync(Schema.fromJsonString(Drafts))(yield* call('annotations.list', { threadId: thread.id }))
            assert.isTrue(
              drafts.annotations.some(draft => draft.text.includes('hello 42')),
              `the selection is a draft of the thread (${JSON.stringify(drafts)})`,
            )
            yield* paths.shoot(page, `${viewport.name}-terminal-03-sent.png`)

            const running = Effect.map(call('terminal.list', { thread: thread.id }), text =>
              Schema.decodeUnknownSync(Schema.fromJsonString(Terminals))(text).filter(each => each.status === 'running'),
            )
            /** Reads the thread's running shells until `count` run: each read is the supervisor's own table. */
            const runningReach = (count: number) =>
              running.pipe(Effect.repeat({ until: shells => shells.length === count, schedule: Schedule.spaced('250 millis'), times: 120 }))
            const before = yield* runningReach(1)
            // The visible one: the layout also keeps a Close Terminal for the panel in a strip that is not drawn now. A phone
            // lists its open panels, each with its close, in the Search screen's open pages.
            if (viewport.touch === true) yield* openPhonePages(page)
            yield* Effect.promise(() => page.locator('button[aria-label="Close Terminal"]:visible').first().click())
            assert.deepStrictEqual(yield* runningReach(0), [], `closing the panel ends ${before[0]?.name ?? 'its shell'}`)
            if (viewport.touch === true) yield* closeSearchScreen(page)

            yield* paletteRow({ page, query: 'Open a terminal', value: 'action:panel.open:terminal' })
            yield* seeVisible(page, `${screen} .xterm-screen`, 60_000)
            const reopened = yield* runningReach(1)
            assert.lengthOf(reopened, 1, 'a terminal opened again runs one shell')
            assert.notStrictEqual(reopened[0]?.name, before[0]?.name, 'the new panel has a shell of its own')
            yield* paths.shoot(page, `${viewport.name}-terminal-04-reopened.png`)
            yield* Effect.promise(() => page.close())
          }

          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      // Boots the dev server and Chromium, then two viewports: the first terminal open waits for Vite to transform xterm.
      240_000,
    )

    // Owner, 2026-12-24: Run in terminal goes to the open terminal, and to a new one while that one runs something.
    it.effect(
      'Run in terminal runs a block in the open terminal, and in a new one while that one is busy',
      () =>
        Effect.gen(function* () {
          const answer = { text: ['Say hello:\n\n```bash\necho "ran $((40 + 2)) from the answer"\n```'] }
          const { paths, open, pageErrors } = yield* openSession(JSON.stringify([answer, answer]), {
            devArgs: ['--default-model', 'scripted/default', '--token', 'web-test-owner'],
            // The folder a reused terminal is typed into (`cd '<folder>'`) shows in the picture: a fixture name, not the runner's.
            homeName: 'example-project',
            // The same shell and prompt on every machine: a person's own prompt puts their account and machine name in the
            // screenshots. Bash runs PROMPT_COMMAND before each prompt, so after the machine's own profile set another one.
            env: { NOTRECODE_WEB_OWNER: '1', SHELL: '/bin/bash', PROMPT_COMMAND: "PS1='$ '", BASH_SILENCE_DEPRECATION_WARNING: '1' },
            artifacts: (yield* Path.Path).resolve(import.meta.dirname, '..', 'artifacts'),
          })
          /** A new thread whose answer holds the block, and its Run in terminal. */
          const answered = Effect.fn('answer with a shell block')(function* (viewport: Viewport) {
            const page = yield* open(viewport)
            yield* fill(page, '#message-draft', 'Show the shell command')
            yield* pressKey(page, 'Enter')
            const commands = page.locator('#messages [data-turn="agent"] [data-code-menu]').last()
            const run = page.locator('#messages [data-turn="agent"] [data-code-action="terminal/run"]').last()
            const shown = page.locator('[data-terminal]:visible')
            const shows = (text: RegExp) =>
              Effect.promise(() => shown.locator('.xterm-rows', { hasText: text }).waitFor({ state: 'attached', timeout: 60_000 }))

            return { page, shown, shows, pressRun: Effect.promise(() => commands.click().then(() => run.click())) }
          })
          const { page, shown, shows, pressRun } = yield* answered({ name: 'desktop', width: 1280, height: 800 })
          const shownName = Effect.promise(() => shown.getAttribute('data-terminal'))

          yield* pressRun
          yield* shows(/ran 42 from the answer/u)
          const first = yield* shownName
          // Marks this very screen: a panel mounted again would draw a new one, its selection and scroll lost.
          yield* Effect.promise(() => shown.locator('.xterm').evaluate(screen => screen.setAttribute('data-same-screen', '')))

          yield* pressRun
          yield* shows(/ran 42 from the answer.*ran 42 from the answer/su)
          assert.strictEqual(yield* shownName, first, 'the open terminal took the block')
          assert.strictEqual(yield* Effect.promise(() => shown.locator('.xterm[data-same-screen]').count()), 1, 'its screen stayed as it was')
          // The line under the first answer names this machine, and the screenshot is committed.
          yield* Effect.promise(() => page.addStyleTag({ content: '[data-part="answer-receipt"],[data-meter]{visibility:hidden!important}' }))
          yield* paths.shoot(page, 'desktop-run-in-terminal-01-open-terminal.png')

          // The reused terminal has the keyboard: what the person types reaches it without a click.
          yield* Effect.promise(() => page.keyboard.type('echo "up $((1 + 1))"; cat\n'))
          // Only then does Enter end a line for `cat`: while bash edits its command line, it is a bare carriage return.
          yield* shows(/up 2/u)
          yield* Effect.promise(() => page.keyboard.type('busy\n'))
          yield* shows(/busy.*busy/su)
          yield* pressRun
          yield* Effect.promise(() => page.locator(`[data-terminal]:not([data-terminal="${first ?? ''}"]):visible`).waitFor({ timeout: 60_000 }))
          yield* shows(/ran 42 from the answer/u)

          const phone = yield* answered({ name: 'phone', width: 390, height: 844, touch: true })
          yield* phone.pressRun
          yield* phone.shows(/ran 42 from the answer/u)
          yield* Effect.promise(() => phone.page.addStyleTag({ content: '[data-meter]{visibility:hidden!important}' }))
          yield* paths.shoot(phone.page, 'phone-run-in-terminal-01-open-terminal.png')

          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      // Boots the dev server and Chromium: the first terminal open waits for Vite to transform xterm.
      120_000,
    )

    // The press on Run in terminal has to show its terminal at once and say what it waits for while the shell is slow.
    it.effect(
      'Run in terminal shows its tab at once, says what it waits for and never runs twice while the shell is slow',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const gateDir = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: 'run-in-terminal-gate-' }))
          const gate = path.join(gateDir, 'gate')
          const shell = path.join(gateDir, 'slow-shell.sh')
          yield* fs.writeFileString(shell, `#!/bin/sh\nwhile [ ! -f '${gate}' ]; do sleep 0.05; done\nexec /bin/bash "$@"\n`, { mode: 0o755 })
          const longLine = `echo "deploying the example site to the preview environment with all its assets, step $((40 + 2)) of 42"`
          const secondLine = 'echo "second $((1 + 1))"'
          const answer = {
            text: [`Two commands:\n\n\`\`\`bash\n${longLine}\n\`\`\`\n\nAnd a second one:\n\n\`\`\`bash\n${secondLine}\n\`\`\``],
          }
          const { paths, open, pageErrors } = yield* openSession(JSON.stringify([answer, answer]), {
            devArgs: ['--default-model', 'scripted/default', '--token', 'web-test-owner'],
            env: { NOTRECODE_WEB_OWNER: '1', SHELL: shell, PROMPT_COMMAND: "PS1='$ '", BASH_SILENCE_DEPRECATION_WARNING: '1' },
            artifacts: path.resolve(import.meta.dirname, '..', 'artifacts'),
          })
          for (const viewport of viewports) {
            const page = yield* open(viewport)
            const call = yield* door(page)
            const thread = Schema.decodeUnknownSync(Schema.fromJsonString(Created))(
              yield* call('threads.create', { title: `Run in terminal (${viewport.name})` }),
            )
            const base = new URL(page.url()).origin
            yield* Effect.promise(() => page.goto(`${base}/?view=thread&thread=${thread.id}`))
            yield* waitStep({ page, step: 'the page connects', locator: page.locator('#connection[data-status="connected"]'), state: 'attached' })
            yield* Effect.promise(() => page.addStyleTag({ content: '[data-part="answer-receipt"],[data-meter]{visibility:hidden!important}' }))
            const device = yield* Effect.promise(() => page.evaluate(() => globalThis.localStorage.getItem('notrecode.device')))
            assert.isNotNull(device, 'the page minted its device id')
            yield* fill(page, '#message-draft', 'Show the shell commands')
            yield* pressKey(page, 'Enter')
            const frames = page.locator('#messages [data-turn="agent"] [data-markdown-code]')
            yield* waitStep({
              page,
              step: 'the answer draws both blocks',
              locator: frames.nth(1).locator('[data-code-menu]'),
              state: 'visible',
              timeout: 60_000,
            })
            const openMenuOf = (index: number) => Effect.promise(() => frames.nth(index).locator('[data-code-menu]').click())
            const pickAction = (index: number, action: string) => Effect.promise(() => frames.nth(index).locator(`[data-code-action="${action}"]`).click())
            const pressBlock = (index: number) => openMenuOf(index).pipe(Effect.andThen(pickAction(index, 'terminal/run')))
            const runningOf = Effect.map(call('terminal.list', { thread: thread.id }), text =>
              Schema.decodeUnknownSync(Schema.fromJsonString(Terminals))(text).filter(each => each.status === 'running'),
            )
            const runningReach = (count: number) =>
              runningOf.pipe(Effect.repeat({ until: shells => shells.length === count, schedule: Schedule.spaced('250 millis'), times: 120 }))
            const layoutOf = () => call('docklayout.get', { device }).pipe(Effect.map(text => Schema.decodeUnknownSync(StoredLayout)(text)))
            const panelsOf = (doc: typeof StoredLayout.Type) => {
              const layout = doc.document?.layout
              if (layout === undefined) return []
              return Object.entries(layout.panels).map(([id, panel]) => ({ id, kind: panel.kind, params: panel.params }))
            }
            const terminalPanelsOf = (doc: typeof StoredLayout.Type) => panelsOf(doc).filter(panel => panel.kind === 'terminal')
            const waitLayout = (pick: (doc: typeof StoredLayout.Type) => boolean) =>
              layoutOf().pipe(Effect.repeat({ until: pick, schedule: Schedule.spaced('250 millis'), times: 80 }))
            /** Shows one panel: its tab in the dock on a desktop, its row in the Search screen's open pages on a phone. */
            const activatePanel = (panelId: string) =>
              viewport.touch === true
                ? Effect.gen(function* () {
                    yield* openPhonePages(page)
                    const row = page.locator(`#search-screen [data-wb-tab-list-item="${panelId}"]`)
                    yield* waitStep({ page, step: 'the panel row in the open pages', locator: row, state: 'visible' })
                    yield* Effect.promise(() => row.click())
                    yield* closeSearchScreen(page)
                  })
                : Effect.promise(() => page.locator(`[data-wb-tab="${panelId}"]`).click())
            const terminalHasFocus = () =>
              Effect.promise(() =>
                page
                  .waitForFunction(
                    () => {
                      const terminals = [...document.querySelectorAll('[data-terminal]')].filter(element => element.getBoundingClientRect().height > 0)
                      const active = document.activeElement
                      return active !== null && terminals.some(element => element === active || element.contains(active))
                    },
                    undefined,
                    { timeout: 10_000 },
                  )
                  .then(
                    () => true,
                    () => false,
                  ),
              )
            const shows = (needle: string) =>
              Effect.promise(() =>
                page.waitForFunction(
                  text => {
                    const rows = [...document.querySelectorAll('[data-terminal] .xterm-rows')].filter(element => element.getBoundingClientRect().height > 0)
                    return rows.some(element =>
                      [...element.querySelectorAll(':scope > div')]
                        .map(row => row.textContent ?? '')
                        .join('')
                        .includes(text),
                    )
                  },
                  needle,
                  { timeout: 60_000 },
                ),
              )
            // c: the block's menu offers Run in a new terminal.
            yield* openMenuOf(0)
            const runNew = frames.nth(0).locator('[data-code-action="terminal/run-new"]')
            yield* waitStep({ page, step: 'the block menu offers Run in a new terminal', locator: runNew, state: 'visible' })
            assert.strictEqual(yield* Effect.promise(() => runNew.textContent()), 'Run in a new terminal')
            // a0: directly after the press, no wait at all.
            yield* pickAction(0, 'terminal/run')
            yield* paths.shoot(page, `${viewport.name}-run-in-terminal-01-pressed.png`)
            // a: the terminal is there and says it waits for its prompt.
            yield* seeVisible(page, '[data-terminal]:visible', 60_000)
            const promptLine = page.locator('[data-terminal-waiting="prompt"]:visible')
            yield* waitStep({
              page,
              step: 'the terminal says it waits for its prompt',
              locator: promptLine,
              state: 'visible',
              timeout: 60_000,
            })
            assert.strictEqual(yield* Effect.promise(() => promptLine.textContent()), 'Waiting for the shell prompt. The command runs as soon as it shows.')
            if (viewport.touch !== true) {
              assert.isTrue(yield* terminalHasFocus(), 'the keyboard belongs to the terminal after the first press')
            }
            const firstLayout = yield* waitLayout(
              doc => terminalPanelsOf(doc).length === 1 && panelsOf(doc).some(panel => panel.kind === 'thread' && panel.params['threadId'] === thread.id),
            )
            const firstPanel = terminalPanelsOf(firstLayout)[0]
            assert.isDefined(firstPanel, 'the layout holds the terminal tab')
            const threadPanel = panelsOf(firstLayout).find(panel => panel.kind === 'thread' && panel.params['threadId'] === thread.id)
            assert.isDefined(threadPanel, 'the layout holds this thread’s tab')
            /** A phone shows one panel at a time: the Search screen's open pages bring the thread tab back with the page's state kept. */
            const showThreadAgain = () =>
              Effect.gen(function* () {
                yield* activatePanel(threadPanel.id)
                yield* waitStep({
                  page,
                  step: 'the thread shows again',
                  locator: frames.nth(0).locator('[data-code-menu]'),
                  state: 'visible',
                  timeout: 60_000,
                })
              })
            // b: the same row again, gate still closed: one terminal tab and one running shell.
            if (viewport.touch === true) yield* showThreadAgain()
            yield* pressBlock(0)
            if (viewport.touch === true) yield* showThreadAgain()
            yield* waitStep({
              page,
              step: 'the second press settles',
              locator: frames.nth(0).locator('[data-code-menu]:not([aria-busy="true"])'),
              state: 'visible',
            })
            if (viewport.touch !== true) {
              assert.isTrue(yield* terminalHasFocus(), 'the keyboard belongs to the terminal after the second press')
            }
            const oneRunning = yield* runningReach(1)
            assert.lengthOf(oneRunning, 1, 'the second press opened no shell')
            yield* waitStep({
              page,
              step: 'the layout is saved',
              locator: page.locator('[data-wb-root][data-wb-saved="true"]'),
              state: 'attached',
            })
            assert.lengthOf(terminalPanelsOf(yield* layoutOf()), 1, 'still one terminal tab in the layout')
            // d: waiting picture, on the terminal panel.
            if (viewport.touch === true) {
              yield* activatePanel(firstPanel.id)
              yield* waitStep({
                page,
                step: 'the terminal tab shows again',
                locator: page.locator(`[data-terminal="${oneRunning[0]?.name ?? ''}"]:visible`),
                state: 'visible',
                timeout: 60_000,
              })
            }
            yield* waitStep({ page, step: 'the waiting line shows for the picture', locator: promptLine, state: 'visible' })
            if (viewport.touch === true) {
              const compose = page.locator('#phone-nav-new:visible')
              yield* waitStep({ page, step: 'the floating New button shows', locator: compose, state: 'visible' })
              const button = yield* Effect.promise(() => compose.boundingBox())
              assert.isNotNull(button)
              const bounds = yield* Effect.promise(() =>
                promptLine.evaluate(line => {
                  const text = document.createRange()
                  text.selectNodeContents(line)
                  const rect = text.getBoundingClientRect()
                  return { inset: rect.left - line.getBoundingClientRect().left, right: rect.right }
                }),
              )
              assert.isAbove(bounds.inset, 0, 'the waiting sentence keeps the status padding')
              assert.isAtMost(bounds.right, button.x, 'the whole waiting sentence fits beside New')
            }
            yield* paths.shoot(page, `${viewport.name}-run-in-terminal-02-waiting.png`)
            // d2: the second block waits for the taken terminal: its own button says Starting… inside its frame.
            if (viewport.touch === true) {
              yield* showThreadAgain()
              yield* waitStep({
                page,
                step: 'the thread shows the second block again',
                locator: frames.nth(1).locator('[data-code-menu]'),
                state: 'visible',
                timeout: 60_000,
              })
            }
            yield* pressBlock(1)
            if (viewport.touch === true) yield* showThreadAgain()
            const starting = frames.nth(1).locator('[data-code-menu][aria-busy="true"]', { hasText: 'Starting…' })
            yield* waitStep({ page, step: 'the second block says it is starting', locator: starting, state: 'visible' })
            assert.isNull(yield* Effect.promise(() => frames.nth(0).locator('[data-code-menu]').getAttribute('aria-busy')), 'only the second block is starting')
            assert.isTrue(
              yield* Effect.promise(() =>
                page.evaluate(() => {
                  const blocks = [...document.querySelectorAll('#messages [data-turn="agent"] [data-markdown-code]')]
                  const bar = blocks[1]?.firstElementChild
                  return bar instanceof HTMLElement && bar.scrollWidth <= bar.clientWidth
                }),
              ),
              'the starting bar stays inside its frame',
            )
            yield* Effect.promise(() => frames.nth(1).scrollIntoViewIfNeeded())
            yield* paths.shoot(page, `${viewport.name}-run-in-terminal-04-starting.png`)
            const twoRunning = yield* runningReach(2)
            assert.lengthOf(twoRunning, 2, 'the second block got a terminal of its own')
            // The supervisor can list the shell before the page receives its answer and activates the new tab.
            const second = twoRunning.find(shell => shell.name !== oneRunning[0]?.name)
            assert.isDefined(second)
            yield* waitStep({
              page,
              step: 'the second terminal tab opens before switching back',
              locator: page.locator(`[data-terminal="${second.name}"]`),
              state: viewport.touch === true ? 'attached' : 'visible',
              timeout: 60_000,
            })
            // Back to the first terminal's tab.
            yield* activatePanel(firstPanel.id)
            yield* waitStep({
              page,
              step: 'the first terminal tab shows',
              locator: page.locator(`[data-terminal="${oneRunning[0]?.name ?? ''}"]:visible`),
              state: 'visible',
              timeout: 60_000,
            })
            // e: the gate opens: the long code ran once and the waiting line is gone.
            yield* fs.writeFileString(gate, '')
            yield* shows('step 42 of 42')
            const rowTexts = yield* Effect.promise(() => page.locator('[data-terminal]:visible .xterm-rows > div').allTextContents())
            assert.strictEqual(rowTexts.join('').split('step 42 of 42').length - 1, 1, 'the long code ran once')
            yield* waitStep({ page, step: 'the waiting line is gone', locator: page.locator('[data-terminal-waiting]'), state: 'detached' })
            if (viewport.touch !== true) {
              assert.isTrue(yield* terminalHasFocus(), 'the keyboard belongs to the terminal after the command ran')
            }
            // f: on desktop the terminal is wider than 80 columns, so the long command reads uncut on its own line.
            if (viewport.touch !== true) {
              assert.isTrue(rowTexts.join('\n').includes(longLine), 'the terminal is wider than the long command line')
            }
            // g: ran picture.
            yield* paths.shoot(page, `${viewport.name}-run-in-terminal-03-ran.png`)
            yield* Effect.promise(() => page.close())
            yield* fs.remove(gate, { force: true })
          }
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      // Boots the dev server and Chromium, two viewports, and the slow shell's prompt waits for its gate.
      240_000,
    )
  })
})
