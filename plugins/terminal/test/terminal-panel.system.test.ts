import { assert, describe, it } from '@effect/vitest'
import { invokeOperation } from '@notrecode/kernel-test/child'
import type { Page } from '@playwright/test'
import { Effect, Path, Schedule, Schema } from 'effect'
import { fill, openMenu, openSession, platform, pressKey, seeVisible, type Viewport, waitStep } from '@notrecode/web-plugin/testing'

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

const modKey = globalThis.process?.platform === 'darwin' ? 'Meta' : 'Control'

const Created = Schema.Struct({ id: Schema.String })
const Terminals = Schema.Array(Schema.Struct({ name: Schema.String, status: Schema.String }))
const Drafts = Schema.Struct({ annotations: Schema.Array(Schema.Struct({ text: Schema.String })) })

const door = (page: Page) =>
  Effect.gen(function* () {
    const server = yield* Effect.promise(() => page.locator('meta[name="notrecode-server"]').getAttribute('content'))
    const token = yield* Effect.promise(() => page.locator('meta[name="notrecode-token"]').getAttribute('content'))

    assert.isNotNull(server, 'the page carries its transport URL')
    assert.isNotNull(token, 'the page carries its token')
    return (operation: string, input: Schema.Json) => invokeOperation({ server, token, operation, input })
  })

const attachedWithin = (page: Page, selector: string, timeout: number) =>
  Effect.promise(() =>
    page
      .locator(selector)
      .first()
      .waitFor({ state: 'attached', timeout })
      .then(
        () => true,
        () => false,
      ),
  )

const openTerminal = (page: Page) =>
  Effect.gen(function* () {
    const row = '#palette-list [data-value="action:panel.open:terminal"]'
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (!(yield* attachedWithin(page, '#palette-input', 20_000))) {
        yield* pressKey(page, `${modKey}+k`)
        continue
      }
      yield* fill(page, '#palette-input', 'Open a terminal')
      if (yield* attachedWithin(page, row, 20_000)) break
    }
    yield* Effect.promise(() => page.locator(row).first().click())
  })

/** The shell's screen holds `needle`: xterm draws rows as DOM, so the visible text is the signal. */
const screenShows = (page: Page, needle: string) =>
  waitStep({ page, step: `the terminal shows ${needle}`, locator: page.locator('[data-terminal-screen] .xterm-rows', { hasText: needle }), state: 'attached' })

describe('Terminal panel', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'opens a shell for the thread in the bottom dock, runs typed commands, survives a reload and quotes a selection into the message',
      () =>
        Effect.gen(function* () {
          const { paths, open, pageErrors } = yield* openSession(JSON.stringify([{ text: ['ok'] }]), {
            devArgs: ['--token', 'web-test-owner'],
            // The terminal is the owner's: the page holds the owner's credential, as `notre serve` at this machine gives it.
            env: { NOTRECODE_WEB_OWNER: '1' },
            artifacts: (yield* Path.Path).resolve(import.meta.dirname, '..', 'artifacts'),
          })

          for (const viewport of viewports) {
            const page = yield* open(viewport)
            const call = yield* door(page)
            const thread = Schema.decodeUnknownSync(Schema.fromJsonString(Created))(yield* call('threads.create', { title: `Terminal (${viewport.name})` }))
            const base = new URL(page.url()).origin
            yield* Effect.promise(() => page.goto(`${base}/?view=thread&thread=${thread.id}`))
            yield* waitStep({ page, step: 'the page connects', locator: page.locator('#connection[data-status="connected"]'), state: 'attached' })

            yield* openTerminal(page)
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
            // lists its open panels, each with its close, on the More sheet.
            yield* openMenu(page, viewport)
            yield* Effect.promise(() => page.locator('button[aria-label="Close Terminal"]:visible').first().click())
            assert.deepStrictEqual(yield* runningReach(0), [], `closing the panel ends ${before[0]?.name ?? 'its shell'}`)
            if (viewport.touch === true) yield* Effect.promise(() => page.locator('#sidebar [aria-label="Close"]').first().click())

            yield* openTerminal(page)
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
  })
})
