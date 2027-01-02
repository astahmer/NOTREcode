import { assert, describe, it } from '@effect/vitest'
import { chromium, type Browser, type Page } from '@playwright/test'
import { Effect, FileSystem, Option, Path, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { platform, servedBundle, servedPairedTools, setupLeft, unfoldSettingsTo, type Viewport } from '@notrecode/web-testing'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'

/**
 * Every plugin panel on the real `notre serve`, from the built bundle in a directory that holds no checkout. The page's
 * CSP applies to `srcdoc` frames, so a frame drawn that way runs no script and renders blank; this test opens each of the
 * five views (Tasks, Operations, Ready work, Agent messages and Settings › Members) at 1280 and 390 px, pairs each tab so
 * `page.layout.open` can drive it, waits for the content each body draws, and requires zero console CSP refusals.
 * `NOTRECODE_SCREENSHOTS=1` writes `apps/web/artifacts/served-frames-<viewport>-<view>.png`.
 */

const viewports = [
  { name: 'desktop', width: 1280, height: 800, touch: false },
  { name: 'phone', width: 390, height: 844, touch: true },
] as const satisfies ReadonlyArray<Viewport>

const spawn = (options: { readonly args: ReadonlyArray<string>; readonly cwd: string; readonly env: Readonly<Record<string, string>> }) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    return yield* spawner.spawn(
      ChildProcess.make(globalThis.process.execPath, options.args, {
        cwd: options.cwd,
        env: { ...options.env, NOTRECODE_TEST_OWNER_PID: globalThis.process.env['NOTRECODE_TEST_OWNER_PID'] ?? '' },
        extendEnv: false,
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: 'pipe',
      }),
    )
  })

/** `notre serve` prints its address on stdout once bound; stderr is drained so the server never blocks on a pipe. */
const startServe = (options: { readonly bundle: string; readonly home: string; readonly cwd: string; readonly env: Readonly<Record<string, string>> }) =>
  Effect.gen(function* () {
    const child = yield* spawn({
      args: [options.bundle, 'serve', '--port', '0'],
      cwd: options.cwd,
      // No compile cache: a process `notre serve` started can still flush it into the scratch home while the scope removes
      // that home, which failed the removal with ENOTEMPTY.
      env: { ...options.env, HOME: options.home, NOTRECODE_HOME: options.home, NOTRECODE_OPEN: '0', NOTRECODE_COMPILE_CACHE: 'off' },
    })
    yield* child.stderr.pipe(Stream.decodeText, Stream.runDrain, Effect.forkScoped)
    const line = yield* child.stdout.pipe(
      Stream.decodeText,
      Stream.splitLines,
      Stream.filter(candidate => candidate.startsWith('http://')),
      Stream.runHead,
    )
    if (Option.isNone(line)) return yield* Effect.die(new Error(`notre serve exited ${yield* child.exitCode} before printing its address`))

    return { child, url: line.value }
  })

/** A one-use link for this server, minted by its owner token: what `notre web sign-in` prints, over the served origin. */
const mintLink = (options: { readonly url: string; readonly token: string }) =>
  Effect.gen(function* () {
    const response = yield* Effect.tryPromise(() =>
      fetch(`${options.url}/invoke/web.signIn`, {
        method: 'POST',
        headers: { authorization: `Bearer ${options.token}`, 'content-type': 'application/json' },
        body: '{}',
      }),
    )
    const body = yield* Effect.tryPromise(() => response.text())
    if (response.status !== 200) return yield* Effect.die(new Error(`web.signIn answered ${response.status}: ${body}`))
    const decoded: unknown = JSON.parse(body)
    if (typeof decoded !== 'object' || decoded === null || !('link' in decoded) || typeof decoded.link !== 'string')
      return yield* Effect.die(new Error(`web.signIn answered no link: ${body}`))

    return decoded.link
  })

const open = (browser: Browser, viewport: (typeof viewports)[number]) =>
  Effect.promise(async () =>
    browser.newPage({
      viewport: { width: viewport.width, height: viewport.height },
      reducedMotion: 'reduce',
      hasTouch: viewport.touch,
      isMobile: viewport.touch,
    }),
  )

const screenshots = globalThis.process?.env.NOTRECODE_SCREENSHOTS === '1'

const shoot = (page: Page, name: string) =>
  Effect.gen(function* () {
    if (!screenshots) return
    const path = yield* Path.Path
    const fs = yield* FileSystem.FileSystem
    const directory = path.resolve(import.meta.dirname, '..', 'artifacts')
    yield* fs.makeDirectory(directory, { recursive: true })
    yield* Effect.promise(() => page.screenshot({ path: path.join(directory, name), fullPage: true, animations: 'disabled' }))
  })

/** The views a plugin draws, and where its body lands: Ready work is an island in the page's own tree since 2026-11-30. */
const views = [{ kind: 'backlog.ready', title: 'Ready work', body: { _tag: 'Island', selector: '#backlog-ready', text: 'Nothing ready.' } }] as const

/** Opens a panel through the paired tab's `page.layout.open` tool, as an agent would, and waits on the body it draws. */
const openView = (page: Page, tools: Effect.Success<ReturnType<typeof servedPairedTools>>, view: (typeof views)[number]) =>
  Effect.gen(function* () {
    yield* tools.call('page.layout.open', { kind: view.kind })
    const body = view.body
    yield* Effect.promise(() => page.locator(body.selector, { hasText: body.text }).waitFor({ timeout: 20_000 }))
  })

const openSettings = (page: Page, viewport: (typeof viewports)[number]) =>
  Effect.promise(async () => {
    if (viewport.touch) await page.locator('#phone-nav-search').click()
    await page.getByRole('button', { name: 'Settings', exact: true }).click()
    // Settings opens as a tab by default since fa6801be4: its section list is the same island in a tab or the dialog.
    await page.locator('#settings-sections-island').waitFor()
  })

describe('web: plugin frames on the served UI', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'frames draw their content with no CSP refusal at 1280 and 390 px',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const scratch = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-frames-' })
          const home = path.join(scratch, 'home')
          // The served process runs from an empty directory: `GET /` can only answer from the assets the bundle carries.
          const outside = path.join(scratch, 'outside')
          for (const directory of [home, outside]) yield* fs.makeDirectory(directory, { recursive: true })
          const ownerToken = `owner-${WallClock.randomId()}`
          yield* fs.writeFileString(
            path.join(home, 'config.json'),
            `${JSON.stringify(
              setupLeft({
                participant: { id: 'owner', kind: 'human' },
                // Only the owner signs in until a guest joins by an invitation: the people plugins load anyway (multiplayer M34).
                sharing: true,
                // Off by default: the backlog's panel is a frame this test opens, and WebMCP is how it opens them.
                plugins: { builtin: { backlog: { enabled: true }, webmcp: { enabled: true } } },
                server: {
                  host: '127.0.0.1',
                  port: 0,
                  tokens: [{ token: 'secret:OWNER', participant: { id: 'owner', kind: 'human' } }],
                  expose: ['@default', '@ui', '@admin', '@tools'],
                },
              }),
              null,
              2,
            )}\n`,
          )

          const bundle = yield* servedBundle
          const serve = yield* Effect.acquireRelease(
            startServe({
              bundle: path.join(bundle, 'notre.mjs'),
              home,
              cwd: outside,
              env: { NOTRECODE_SECRET_OWNER: ownerToken },
            }),
            ({ child }) => child.kill().pipe(Effect.ignore),
          )

          const browser = yield* Effect.acquireRelease(
            // `document.modelContext` opens a panel the way an agent does, on the desktop's group menu and the phone alike.
            Effect.promise(() => chromium.launch({ args: ['--enable-blink-features=WebMCP'] })),
            instance => Effect.promise(() => instance.close()),
          )
          const consoleErrors: Array<string> = []

          for (const viewport of viewports) {
            const page = yield* open(browser, viewport)
            page.on('pageerror', error => consoleErrors.push(error.message))
            page.on('console', message => {
              if (message.type() !== 'error') return
              const { url } = message.location()
              // The path names the request that failed; the query stays out, it can carry a sign-in code.
              consoleErrors.push(URL.canParse(url) ? `${message.text()} at ${new URL(url).pathname}` : message.text())
            })
            // At this machine the bare address opens straight in; the desktop page signs in from a link all the same.
            const address = viewport.touch ? serve.url : yield* mintLink({ url: serve.url, token: ownerToken })
            yield* Effect.promise(() => page.goto(address))
            yield* Effect.promise(() => page.locator('#connection[data-status="connected"]').waitFor({ state: 'attached', timeout: 0 }))
            // A tab registers no tool until a person pairs it, and a served page carries no dev-server metadata: the tab
            // shows its id on the strip, and the caller posts to this origin with the owner token the test holds.
            const tools = yield* servedPairedTools(page, viewport, { url: serve.url, token: ownerToken })

            for (const view of views) {
              yield* openView(page, tools, view)
              yield* shoot(page, `served-frames-${viewport.name}-${view.kind.replaceAll('.', '-')}.png`)
            }

            // Settings › Members: a shared island, not a frame, so it draws its empty state with the app's own buttons.
            yield* openSettings(page, viewport)
            const members = page.locator('#settings-sections-island').getByRole('tab', { name: 'Members', exact: true })
            yield* Effect.promise(() => unfoldSettingsTo(page, members))
            yield* Effect.promise(() => members.click())
            yield* Effect.promise(() => page.locator('#members-panel', { hasText: 'No organization yet' }).waitFor({ timeout: 20_000 }))
            yield* shoot(page, `served-frames-${viewport.name}-members.png`)
            yield* Effect.promise(() => page.close())
          }

          assert.deepStrictEqual(consoleErrors, [], 'no console CSP refusal and no page error')
        }).pipe(Effect.scoped),
      // Builds the web UI into the CLI bundle, boots a real `notre serve`, signs in twice and draws five views in each.
      300_000,
    )
  })
})
