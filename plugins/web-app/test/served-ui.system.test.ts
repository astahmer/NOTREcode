import { assert, describe, it } from '@effect/vitest'
import { chromium, type Browser, type Page } from '@playwright/test'
import { Effect, FileSystem, Option, Path, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { openThreads, platform, servedBundle, setupLeft, writeScreenshotReported } from '@notrecode/web-plugin/testing'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'

/**
 * The served UI on the real thing, two processes plus a browser. Process 1 is the built CLI bundle (`--no-binaries`),
 * run from a directory that holds no checkout, so `GET /` answers the UI embedded in the bundle; it serves a temp
 * home whose `server.expose` names `@ui`. The browser signs in from the `#login=` link `notre web login` mints (desktop)
 * or pastes that link into the sign-in screen (phone). Process 2 runs `threads new --remote-url` as another
 * participant, and its thread appears in the sidebar **without a reload**, labelled with who started it.
 * `NOTRECODE_SCREENSHOTS=1` writes `apps/web/artifacts/served-{desktop,phone}-0{1-login,2-list}.png`.
 */

const viewports = [
  { name: 'desktop', width: 1280, height: 800, touch: false },
  { name: 'phone', width: 390, height: 844, touch: true },
] as const

const cliMain = `${import.meta.dirname}/../../../apps/cli/src/main.ts`
const repoRoot = `${import.meta.dirname}/../../..`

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

/** One command in another installation (`HOME`, so it never reads this checkout's config), as that home's participant. */
const runNotre = (options: { readonly home: string; readonly env: Readonly<Record<string, string>>; readonly args: ReadonlyArray<string> }) =>
  Effect.gen(function* () {
    const child = yield* spawn({
      args: [cliMain, ...options.args],
      cwd: repoRoot,
      env: { ...options.env, HOME: options.home, NOTRECODE_HOME: options.home, NOTRECODE_OPEN: '0', NOTRECODE_COMPILE_CACHE: 'off' },
    })
    yield* child.stdout.pipe(Stream.decodeText, Stream.runDrain, Effect.forkScoped)
    const stderr = yield* child.stderr.pipe(Stream.decodeText, Stream.mkString)
    const code = Number(yield* child.exitCode)
    if (code !== 0) return yield* Effect.die(new Error(`notre ${options.args.join(' ')} exited ${code}: ${stderr}`))
  })

/** A one-use link for this server, minted by its owner token: what `notre web login` prints, over the served origin. */
const mintLink = (options: { readonly url: string; readonly token: string }) =>
  Effect.gen(function* () {
    const response = yield* Effect.tryPromise(() =>
      fetch(`${options.url}/invoke/web.login`, {
        method: 'POST',
        headers: { authorization: `Bearer ${options.token}`, 'content-type': 'application/json' },
        body: '{}',
      }),
    )
    const body = yield* Effect.tryPromise(() => response.text())
    if (response.status !== 200) return yield* Effect.die(new Error(`web.login answered ${response.status}: ${body}`))
    const decoded: unknown = JSON.parse(body)
    if (typeof decoded !== 'object' || decoded === null || !('link' in decoded) || typeof decoded.link !== 'string')
      return yield* Effect.die(new Error(`web.login answered no link: ${body}`))

    return decoded.link
  })

const open = (browser: Browser, viewport: (typeof viewports)[number]) =>
  Effect.promise(async () => {
    const page = await browser.newPage({
      viewport: { width: viewport.width, height: viewport.height },
      reducedMotion: 'reduce',
      hasTouch: viewport.touch,
      isMobile: viewport.touch,
    })
    return page
  })

const screenshots = globalThis.process?.env.NOTRECODE_SCREENSHOTS === '1'

const shoot = (page: Page, name: string) =>
  Effect.gen(function* () {
    if (!screenshots) return
    const path = yield* Path.Path
    const fs = yield* FileSystem.FileSystem
    const directory = path.resolve(import.meta.dirname, '..', 'artifacts')
    yield* fs.makeDirectory(directory, { recursive: true })
    const bytes = yield* Effect.promise(() => page.screenshot({ fullPage: true, animations: 'disabled' }))
    yield* writeScreenshotReported({ file: path.join(directory, name), bytes })
  })

const connected = (page: Page) => Effect.promise(() => page.locator('#connection[data-status="connected"]').waitFor({ state: 'attached', timeout: 0 }))

const seeThread = (page: Page, title: string) =>
  Effect.promise(async () => {
    // `threads new` sends nothing, so the list files the new thread under the folded "Empty drafts" group (83fa94940):
    // it appears live there, and opening the group draws its row.
    const row = page.locator('#threads li[data-thread]', { hasText: title })
    const folded = page.locator('[data-extra-group="drafts"] button[aria-expanded="false"]')
    await row.or(folded).first().waitFor({ state: 'attached', timeout: 0 })
    if ((await row.count()) === 0) await folded.click()
    await row.waitFor({ state: 'attached', timeout: 0 })
    const creator = await page.locator('#threads li[data-thread]', { hasText: title }).locator('[data-creator]').getAttribute('data-creator')
    assert.strictEqual(creator, 'mac', 'the row says who started it')
  })

describe('web: the served UI', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'a browser signs in from a login link and a remote `threads new` appears live, labelled, at 1280 and 390 px',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const scratch = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-served-' })
          const serveHome = path.join(scratch, 'serve-home')
          const remoteHome = path.join(scratch, 'remote-home')
          // The served process runs from an empty directory: `GET /` can only answer from the assets the bundle carries.
          const outside = path.join(scratch, 'outside')
          for (const directory of [serveHome, remoteHome, outside]) yield* fs.makeDirectory(directory, { recursive: true })
          const ownerToken = `owner-${WallClock.randomId()}`
          const macToken = `mac-${WallClock.randomId()}`
          yield* fs.writeFileString(
            path.join(serveHome, 'config.json'),
            `${JSON.stringify(
              setupLeft({
                participant: { id: 'owner', kind: 'human' },
                server: {
                  host: '127.0.0.1',
                  port: 0,
                  tokens: [
                    { token: 'secret:OWNER', participant: { id: 'owner', kind: 'human' } },
                    { token: 'secret:MAC', participant: { id: 'mac', kind: 'human' } },
                  ],
                  expose: ['@default', '@ui', '@admin'],
                },
                // The subject is the sign-in screen itself, which this machine's page skips by default.
                plugins: { builtin: { 'web-auth': { config: { localSignIn: true } } } },
              }),
              null,
              2,
            )}\n`,
          )
          yield* fs.writeFileString(
            path.join(remoteHome, 'config.json'),
            `${JSON.stringify({ server: { tokens: [{ token: 'secret:MAC', participant: { id: 'mac', kind: 'human' } }] } }, null, 2)}\n`,
          )

          const bundle = yield* servedBundle
          const serve = yield* Effect.acquireRelease(
            startServe({
              bundle: path.join(bundle, 'notre.mjs'),
              home: serveHome,
              cwd: outside,
              env: { NOTRECODE_SECRET_OWNER: ownerToken, NOTRECODE_SECRET_MAC: macToken },
            }),
            ({ child }) => child.kill().pipe(Effect.ignore),
          )

          const browser = yield* Effect.acquireRelease(
            Effect.promise(() => chromium.launch()),
            instance => Effect.promise(() => instance.close()),
          )
          const pageErrors: Array<string> = []

          for (const viewport of viewports) {
            const page = yield* open(browser, viewport)
            page.on('pageerror', error => pageErrors.push(error.message))
            page.on('console', message => {
              if (message.type() === 'error') pageErrors.push(message.text())
            })
            // Nothing stored yet: the served page has no session, so it shows the way in.
            yield* Effect.promise(() => page.goto(serve.url))
            yield* Effect.promise(() => page.locator('#login').waitFor({ timeout: 0 }))
            yield* shoot(page, `served-${viewport.name}-01-login.png`)

            const link = yield* mintLink({ url: serve.url, token: ownerToken })
            if (viewport.touch) {
              // A phone copies the link as text: the field takes the whole link, the code in its fragment is what posts.
              yield* Effect.promise(() => page.fill('#login-code', link))
              yield* Effect.promise(() => page.getByRole('button', { name: 'Sign in', exact: true }).click())
            } else {
              // A fresh document, as a link printed by `notre serve` opens in a browser (a fragment change alone does not reload).
              yield* Effect.promise(() => page.goto('about:blank'))
              yield* Effect.promise(() => page.goto(link))
            }

            yield* connected(page)
            assert.isFalse(page.url().includes('#login'), 'the code is out of the URL once the page signs in')
            const stored = yield* Effect.promise(() => page.evaluate(() => globalThis.localStorage.getItem('notrecode.session') !== null))
            assert.isTrue(stored, 'the session is kept for the next load')

            // Another participant on another home creates a thread: no turn, no reload on this page.
            const title = `from the mac ${viewport.name}`
            yield* runNotre({ home: remoteHome, env: { NOTRECODE_SECRET_MAC: macToken }, args: ['threads', 'new', title, '--remote-url', serve.url] })
            // A phone draws one panel at a time: the Threads panel has to be the shown one before its rows exist.
            yield* openThreads(page, viewport)
            yield* seeThread(page, title)
            yield* shoot(page, `served-${viewport.name}-02-list.png`)

            if (viewport.width === 390) {
              const overflow = yield* Effect.promise(() =>
                page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, client: document.documentElement.clientWidth })),
              )
              assert.strictEqual(overflow.scroll, overflow.client, 'the page does not scroll sideways at 390 px')
            }
            yield* Effect.promise(() => page.close())
          }

          // A resource the browser could not load is logged, not thrown (a favicon, an image a view drops): anything else
          // is a real page error.
          assert.deepStrictEqual(
            pageErrors.filter(message => !message.startsWith('Failed to load resource')),
            [],
            'no page errors: no CSP refusal, no unhandled throw',
          )
        }).pipe(Effect.scoped),
      // Builds the whole web UI inside the CLI bundle, boots a real `notre serve` from it, signs in twice, and runs two
      // remote CLI creations; the work is cross-process and the machine may be loaded.
      180_000,
    )
  })
})
