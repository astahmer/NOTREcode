import { assert, describe, it } from '@effect/vitest'
import { webkit, type Browser, type Page } from '@playwright/test'
import { Console, Effect, FileSystem, Option, Path, Schema, Stream } from 'effect'
import { composerValue, devReady, fill, platform, seeAttached, seeText, startDevChild, type Viewport } from '@notrecode/web-testing'

/**
 * The composer and the phone drawer on WebKit (plans/17-verification-debt.md W2): Safari is the second engine a person
 * opens this app in, and the Chromium suite (`web.system.test.ts`) cannot say anything about it. Two rules the app owns
 * rather than the markup: Enter sends and Shift+Enter inserts a newline (`thread-view.ts`'s composer key handler, where
 * the browser's default must survive the app's own key), and the drawer is closed by tapping away from it.
 *
 * The dev session here is `dev-session.ts`'s, with WebKit in Chromium's place: the same scripted provider, the same
 * `--port 0 --home` child and the same ready line, so the page under test is the one `pnpm run dev` serves.
 */
const desktop: Viewport = { name: 'desktop', width: 1280, height: 800 }
const phone: Viewport = { name: 'phone', width: 390, height: 844, touch: true }

/**
 * Two turns of the scripted provider: the first message's answer, then the multi-line message's. The script is one queue
 * the dev process hands out in order, so each page takes its own two.
 */
const turns = [{ text: ['Answer one.'] }, { text: ['Answer two.'] }]
const script = JSON.stringify([...turns, ...turns])

const startDev = (options: { readonly root: string; readonly dev: string; readonly home: string; readonly scriptFile: string }) =>
  Effect.gen(function* () {
    // `dev-child.ts` owns the child: detached, with a finalizer that ends its whole process group however this test ends.
    const { child } = yield* startDevChild({
      dev: options.dev,
      cwd: options.root,
      home: options.home,
      args: [],
      // A fresh dev home would open `?setup` on its first visit; this page drives the shell.
      env: { NOTRECODE_SCRIPTED_MODEL: options.scriptFile, NOTRECODE_OPEN: '0', NOTRECODE_WEB_SETUP_OPENS: 'never' },
    })
    yield* child.stderr.pipe(Stream.decodeText, Stream.runForEach(Console.error), Effect.forkScoped)
    const line = yield* child.stdout.pipe(
      Stream.decodeText,
      Stream.splitLines,
      Stream.filter(candidate => candidate.startsWith('READY ')),
      Stream.runHead,
    )
    if (Option.isNone(line)) return yield* Effect.die(new Error(`the dev server exited with ${yield* child.exitCode} before READY`))
    return yield* Schema.decodeUnknownEffect(devReady)(line.value.slice('READY '.length))
  })

/** A dev process and WebKit, booting together; both end with the test's scope. */
const openWebkit = (turns: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const root = path.resolve(import.meta.dirname, '..')
    const scratch = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-webkit-' })
    const home = path.join(scratch, 'home')
    const scriptFile = path.join(scratch, 'turns.json')
    yield* fs.makeDirectory(home, { recursive: true })
    yield* fs.writeFileString(scriptFile, turns)
    const browser = yield* Effect.acquireRelease(
      Effect.promise(() => webkit.launch()),
      (each: Browser) => Effect.promise(() => each.close()),
    )
    const ready = yield* startDev({ root, dev: path.join(root, 'src', 'dev.ts'), home, scriptFile })

    const pageErrors: Array<string> = []
    /** One page, connected: the drawer's tap needs a touch screen, which only the phone viewport asks for. */
    const open = (viewport: Viewport) =>
      Effect.acquireRelease(
        Effect.promise(async () => {
          const page = await browser.newPage({
            viewport: { width: viewport.width, height: viewport.height },
            reducedMotion: 'reduce',
            colorScheme: 'light',
            hasTouch: viewport.touch ?? false,
            isMobile: viewport.touch ?? false,
          })
          page.on('pageerror', error => pageErrors.push(error.message))
          page.on('console', message => {
            if (message.type() === 'error' && !engineIgnored.test(message.text())) pageErrors.push(message.text())
          })
          await page.goto(ready.url)
          await page.locator('#connection[data-status="connected"]').waitFor({ state: 'attached', timeout: 0 })
          return page
        }),
        (page: Page) => Effect.promise(() => page.close()),
      )
    return { open, pageErrors }
  })

/**
 * A message WebKit logs at error level about its own parser, not about the app: its viewport reader names every key it
 * does not know, and `interactive-widget` (`index.html`) is Chromium's key for the soft keyboard resizing the page. Safari
 * ignoring it is that enhancement not applying, which every other engine tolerates in silence; every other console error
 * and every uncaught error still fails the test.
 */
const engineIgnored = /^Viewport argument key "interactive-widget" not recognized and ignored\.$/u

const draft = (page: Page) => Effect.promise(() => composerValue(page.locator('#message-draft')))

const seen = (page: Page, selector: string) => Effect.promise(() => page.locator(selector).count())

/**
 * The scrim the phone's drawer draws over the page (`chrome.ts`'s scrim, `ClosedSidebar` on a click): found by what
 * it is, the one fixed overlay at the drawer's own z-index, so no rules-in-JS class name is guessed in a test.
 */
const scrim = (page: Page) =>
  Effect.promise(() =>
    page.evaluate(() => {
      const root = document.querySelector('[data-sidebar="open"]')
      if (root === null) throw new Error('the drawer is not open')
      // The scrim is a slot region's item (`shell.scrim`), drawn inside its region's box: any descendant, not a child.
      const overlay = Array.from(root.querySelectorAll('*')).find(child => {
        const style = getComputedStyle(child)
        return style.position === 'fixed' && style.zIndex === '10'
      })
      if (overlay === undefined) throw new Error('the open drawer draws no scrim')
      const box = overlay.getBoundingClientRect()
      return { x: box.right - 12, y: box.top + box.height / 2 }
    }),
  )

/**
 * A host without Playwright's WebKit build cannot launch the engine at all: the suite skips there and its name says the
 * install step (`pnpm exec playwright install --with-deps webkit`), rather than failing on a missing executable. A
 * workstation with the build but not the system libraries it links (a Linux box that ran `install webkit` without
 * `--with-deps`) cannot launch it either: off CI, one launch decides. CI installs both, so there a broken WebKit fails.
 */
const webkitInstalled = await Effect.runPromise(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    if (!(yield* fs.exists(webkit.executablePath()))) return false
    if (process.env['CI'] !== undefined) return true
    const browser = yield* Effect.tryPromise(() => webkit.launch())
    yield* Effect.promise(() => browser.close())

    return true
  }).pipe(
    Effect.orElseSucceed(() => false),
    Effect.provide(platform),
  ),
)

describe.skipIf(!webkitInstalled)('WebKit (skipped when missing: pnpm exec playwright install --with-deps webkit)', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'sends on Enter, keeps Shift+Enter a newline, and opens and closes the phone drawer by touch',
      () =>
        Effect.gen(function* () {
          const { open, pageErrors } = yield* openWebkit(script)

          for (const viewport of [desktop, phone] as const) {
            const page = yield* open(viewport)

            // Enter sends: the draft becomes the thread's first message and its title.
            yield* seeAttached(page, '#thread-view[data-empty="true"]')
            yield* fill(page, '#message-draft', 'Say hi')
            yield* Effect.promise(() => page.locator('#message-draft').press('Enter'))
            yield* seeText(page, '#thread-title', 'Say hi')
            yield* seeText(page, '#messages', 'Answer one.')
            yield* seeAttached(page, '#run-state[data-state="completed"]')
            assert.strictEqual(yield* draft(page), '', 'a sent draft is emptied')

            // Shift+Enter is the person's own line break, not a send: the paragraph stays in the composer, unposted.
            yield* fill(page, '#message-draft', 'First line')
            yield* Effect.promise(() => page.locator('#message-draft').press('Shift+Enter'))
            assert.strictEqual(yield* draft(page), 'First line\n', 'Shift+Enter inserts a newline')
            yield* Effect.promise(() => page.keyboard.type('Second line'))
            assert.strictEqual(yield* draft(page), 'First line\nSecond line', 'typing continues after the break')
            const posted = yield* seen(page, '#messages [data-turn="user"]')
            assert.strictEqual(posted, 1, 'Shift+Enter posted nothing')

            // Enter sends the whole draft, line break included.
            yield* Effect.promise(() => page.locator('#message-draft').press('Enter'))
            yield* seeText(page, '#messages', 'Second line')
            yield* seeText(page, '#messages', 'Answer two.')
            yield* seeAttached(page, '#run-state[data-state="completed"]')

            if (viewport.touch === true) {
              // The phone's More sheet: More is a touch target, and tapping the scrim puts the sheet away.
              yield* seeAttached(page, '[data-sidebar="closed"]')
              yield* seeAttached(page, '#open-sidebar')
              yield* Effect.promise(() => page.locator('#open-sidebar').first().tap())
              yield* seeAttached(page, '[data-sidebar="open"]')
              yield* Effect.promise(() => page.locator('#sidebar [data-wb-phone-more-sheet]').waitFor({ state: 'visible', timeout: 10_000 }))
              const away = yield* scrim(page)
              yield* Effect.promise(() => page.touchscreen.tap(away.x, away.y))
              yield* seeAttached(page, '[data-sidebar="closed"]')
            }
          }

          assert.deepStrictEqual(pageErrors, [], 'no page errors')
        }).pipe(Effect.scoped),
      // One dev process (Vite plus the runtime), one WebKit browser, two pages; measured ~7 s on a laptop and ~32 s
      // inside Playwright's own Linux container, where the dev server takes most of it.
      90_000,
    )
  })
})
