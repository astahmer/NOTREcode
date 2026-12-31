import { assert, describe, it } from '@effect/vitest'
import { chromium, type Locator, type Page } from '@playwright/test'
import { Deferred, Effect, FileSystem, Option, Path, Schema } from 'effect'
import { bundleCopy, callsOf, paletteRow, platform, runNotre, servedBundle, setupLeft, startOwnedServe } from '@notrecode/web-testing'

/**
 * A page open on this machine's server stays the same page when `notre serve --restart` hands the port to a new server: no
 * reload, the composer's draft and the address kept, and what happens after the handoff reaches it once. The loopback
 * page signs in with the server's per-process `/web/local` credential, which the new server does not know: the page
 * asks for the new one when its reconnect is refused, instead of reloading onto it. While the refused credential is the
 * only answer it gets, it shows a card that offers a reload, keeps asking, and carries on by itself with the new one.
 */

const composer = (page: Page) => page.getByRole('combobox', { name: 'Message' })

const Created = Schema.Struct({ id: Schema.String })

/** Waits for what the page shows, at most a minute, and names what it waited for when it gives up. */
const seen = (locator: Locator, what: string) =>
  Effect.tryPromise(() => locator.waitFor({ state: 'visible', timeout: 60_000 })).pipe(
    Effect.catch(() =>
      Effect.flatMap(
        Effect.promise(() => locator.page().locator('body').innerText()),
        text => Effect.die(new Error(`the page never showed ${what}; it showed:\n${text.slice(0, 1_500)}`)),
      ),
    ),
  )

/** The expected output never appears in the typed line, so the pty echo cannot satisfy the wait. */
const terminalLine = (page: Page, command: string, output: string) =>
  Effect.gen(function* () {
    const screen = page.locator('[data-wb-bottom] [data-terminal-screen]')
    yield* seen(screen.locator('.xterm-screen'), 'the docked terminal')
    yield* Effect.promise(() => screen.locator('.xterm-screen').click())
    yield* Effect.promise(() => page.keyboard.type(command))
    yield* Effect.promise(() => page.keyboard.press('Enter'))
    yield* seen(screen.locator('.xterm-rows', { hasText: output }), output)
  })

declare global {
  interface Window {
    __takeoverMarker?: number
  }
}

describe('web: a page survives a server takeover', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'notre serve --restart under an open page: no reload, the draft and terminal shell kept, and a thread created after it listed once',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const scratch = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-served-takeover-' })
          const home = path.join(scratch, 'home')
          const project = path.join(scratch, 'project')
          for (const directory of [home, project]) yield* fs.makeDirectory(directory, { recursive: true })
          yield* fs.writeFileString(path.join(home, 'config.json'), `${JSON.stringify(setupLeft({}), null, 2)}\n`)
          // Both servers resolve the external @lydell/node-pty from the CLI package's node_modules.
          const { dist } = yield* bundleCopy({
            bundle: yield* servedBundle,
            parent: path.resolve(import.meta.dirname, '../../cli/.tmp'),
          })
          const bundle = path.join(dist, 'notre.mjs')
          const serve = yield* startOwnedServe({
            bundle,
            home,
            cwd: project,
            // A kept successor is trusted after two seconds, so the old server leaves while the page is still open.
            env: { NOTRECODE_SHARED_SERVER: 'off', NOTRECODE_SERVE_PROBATION_MS: '2000' },
          })
          yield* Effect.addFinalizer(() => serve.closeOwnerPipe)
          const owner = (yield* fs.readFileString(path.join(home, 'secrets', 'SERVER_OWNER'))).trim()
          const call = (id: string, input: Schema.Json) =>
            Effect.tryPromise(() =>
              fetch(`${serve.url}/invoke/${id}`, {
                method: 'POST',
                headers: { authorization: `Bearer ${owner}`, 'content-type': 'application/json' },
                body: JSON.stringify(input),
              }).then(response => response.text()),
            )
          // A thread with a message: an empty one is folded under the list's empty drafts.
          const createThread = (title: string) =>
            call('threads.create', { title }).pipe(
              Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(Created))),
              Effect.tap(thread => call('messages.send', { thread: thread.id, parts: [{ _tag: 'Text', text: `about ${title}` }] })),
            )

          const browser = yield* Effect.acquireRelease(
            Effect.promise(() => chromium.launch()),
            instance => Effect.promise(() => instance.close()),
          )
          const page = yield* Effect.promise(() => browser.newPage({ viewport: { width: 1280, height: 800 } }))
          const thread = yield* createThread('opened before the restart')
          // Keep the terminal on its own page so typing in it cannot change the other page's draft.
          const terminal = yield* Effect.promise(() => browser.newPage({ viewport: { width: 1280, height: 800 } }))
          yield* Effect.promise(() => terminal.goto(`${serve.url}/?view=thread&thread=${thread.id}`))
          yield* seen(composer(terminal), 'the terminal thread')
          yield* Effect.addFinalizer(() => call('processes.shutdown', { confirm: true }).pipe(Effect.asVoid, Effect.orDie))
          yield* paletteRow({ page: terminal, query: 'Open a terminal', value: 'action:panel.open:terminal' })
          yield* terminalLine(terminal, 'takeover_value=41; echo "before $takeover_value"', 'before 41')
          yield* Effect.promise(() => page.goto(serve.url))
          yield* seen(composer(page), 'the composer')
          yield* seen(page.getByText('opened before the restart', { exact: true }).first(), 'the thread created before the restart')
          const draft = 'a draft typed before the restart'
          yield* Effect.promise(() => composer(page).fill(draft))
          yield* Effect.promise(() => page.evaluate(() => void (globalThis.window.__takeoverMarker = 1)))
          let loads = 0
          page.on('load', () => (loads += 1))
          // The session watch's own read, on whichever connection the page holds: a takeover must not cost a socket.
          const checked = yield* Deferred.make<void>()
          page.on('websocket', socket =>
            socket.on('framesent', frame => {
              if (callsOf(frame.payload).some(text => text.includes('"operation":"threads.list"') && text.includes('{"limit":1}')))
                Deferred.doneUnsafe(checked, Effect.void)
            }),
          )

          const restarted = yield* runNotre({ bundle, home, cwd: project, args: ['serve', '--restart', '--json'] })
          assert.strictEqual(restarted.code, 0, `notre serve --restart: ${restarted.stderr}${restarted.stdout}`)
          const after = 'created after the restart'
          yield* createThread(after)
          yield* seen(page.getByText(after, { exact: true }).first(), 'the thread created after the restart')
          // The session watch checks on the page's own connection: once one check after the restart ran there, a refused
          // credential would already have reloaded the page.
          const watchRan = yield* Deferred.await(checked).pipe(Effect.timeoutOption('30 seconds'))
          assert.isTrue(Option.isSome(watchRan), "the session watch checked on the page's connection after the restart")

          assert.strictEqual(loads, 0, 'the page did not reload')
          assert.strictEqual(yield* Effect.promise(() => page.evaluate(() => globalThis.window.__takeoverMarker)), 1, 'the window kept its state')
          assert.include(yield* Effect.promise(() => composer(page).innerText()), draft, 'the draft is still in the composer')
          assert.strictEqual(
            yield* Effect.promise(() => page.getByText(after, { exact: true }).count()),
            1,
            'the thread created after the restart is listed once',
          )

          // Only the original shell knows this unexported variable. Neither replaying its screen nor
          // opening a replacement shell can produce the new result through the still-open panel.
          yield* Effect.promise(() => terminal.locator('#connection[data-status="connected"]').waitFor({ state: 'attached' }))
          yield* terminalLine(terminal, 'echo "after $((takeover_value + 1))"', 'after 42')
          yield* Effect.promise(() => terminal.close())

          // A second restart, with the outgoing server's credential as the only answer the page gets: it says so, offers the
          // reload on a wide and on a phone screen, and carries on by itself once the new credential is there.
          const local = '**/web/local'
          const outgoing = yield* Effect.promise(() => page.evaluate(() => fetch('/web/local').then(response => response.text())))
          yield* Effect.promise(() => page.context().route(local, route => route.fulfill({ contentType: 'application/json', body: outgoing })))
          const again = yield* runNotre({ bundle, home, cwd: project, args: ['serve', '--restart', '--json'] })
          assert.strictEqual(again.code, 0, `the second notre serve --restart: ${again.stderr}${again.stdout}`)
          const notice = page.locator('#connection-notice')
          const reload = notice.getByRole('button', { name: 'Reload', exact: true })
          for (const viewport of [
            { width: 1280, height: 800 },
            { width: 390, height: 844 },
          ]) {
            yield* Effect.promise(() => page.setViewportSize(viewport))
            yield* seen(reload, `the reload on the connection card at ${viewport.width} px`)
            const box = yield* Effect.promise(() => reload.boundingBox())
            assert.isTrue(
              box !== null && box.x >= 0 && box.y >= 0 && box.x + box.width <= viewport.width && box.y + box.height <= viewport.height,
              `the reload is inside the ${viewport.width} px screen: ${JSON.stringify(box)}`,
            )
            // A trial click checks that nothing covers the button, and presses nothing.
            yield* Effect.promise(() => reload.click({ trial: true, timeout: 10_000 }))
          }
          yield* Effect.promise(() => page.setViewportSize({ width: 1280, height: 800 }))
          const during = 'created while the page was refused'
          yield* createThread(during)
          yield* Effect.promise(() => page.context().unroute(local))
          yield* seen(page.getByText(during, { exact: true }).first(), 'the thread created while the page was refused')
          yield* Effect.promise(() => notice.waitFor({ state: 'hidden', timeout: 30_000 }))
          assert.strictEqual(loads, 0, 'the page did not reload after the second restart')
          assert.include(yield* Effect.promise(() => composer(page).innerText()), draft, 'the draft outlived the refusal')
        }).pipe(Effect.scoped),
      // Builds the CLI bundle with the web UI (shared across the system run), boots three `notre serve` and a browser.
      300_000,
    )
  })
})
