import { assert, describe, it } from '@effect/vitest'
import { chromium, type Browser, type Page } from '@playwright/test'
import { Effect, FileSystem, Option, Path, Schema, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { platform, servedBundle, setupLeft } from '@notrecode/web-plugin/testing'

/**
 * "Request access" on the served sign-in page, two browser viewports and a real `notre serve`: the visitor asks, the owner
 * approves from outside the page (the command the inbox names), and the page signs itself in through the poll. A second
 * round denies the request and proves the page says so and falls back to a login link.
 * `NOTRECODE_SCREENSHOTS=1` writes `plugins/web-auth/artifacts/served-{desktop,phone}-access-0{1-request,2-approved,3-denied}.png`.
 */

const viewports = [
  { name: 'desktop', width: 1280, height: 800, touch: false },
  { name: 'phone', width: 390, height: 844, touch: true },
] as const

const repoRoot = `${import.meta.dirname}/../../..`
const ownerToken = 'owner-token-4f2c'

const screenshots = globalThis.process?.env.NOTRECODE_SCREENSHOTS === '1'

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

/**
 * `notre serve` from the run's shared bundle (`served-app.ts`), which carries this checkout's page in memory. A source
 * `notre serve` reads `apps/web/dist` once, on the first request, while other system files rebuild it (`emptyOutDir`): a
 * read that met an emptied dist kept a blank page for the server's whole life. It prints its address on stdout once bound;
 * stderr is drained so the server never blocks on a pipe.
 */
const startServe = (options: { readonly bundle: string; readonly home: string; readonly userHome: string }) =>
  Effect.gen(function* () {
    const child = yield* spawn({
      args: [options.bundle, 'serve', '--port', '0'],
      cwd: repoRoot,
      env: { HOME: options.userHome, NOTRECODE_HOME: options.home, NOTRECODE_OPEN: '0', NOTRECODE_SECRET_OWNER: ownerToken, NOTRECODE_COMPILE_CACHE: 'off' },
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

const invoke = (url: string, operation: string, input: Schema.Json) =>
  Effect.gen(function* () {
    const response = yield* Effect.tryPromise(() =>
      fetch(`${url}/invoke/${operation}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${ownerToken}`, 'content-type': 'application/json' },
        body: JSON.stringify(input),
      }),
    )
    const body = yield* Effect.tryPromise(() => response.text())
    if (response.status !== 200) return yield* Effect.die(new Error(`${operation} answered ${response.status}: ${body}`))
    const decoded = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Json))(body)
    if (Option.isNone(decoded)) return yield* Effect.die(new Error(`${operation} answered no JSON object: ${body}`))

    return decoded.value
  })

const PendingList = Schema.Struct({ requests: Schema.Array(Schema.Struct({ id: Schema.String, matchCode: Schema.String })) })
const firstRequest = (body: Schema.Json) => Schema.decodeUnknownSync(PendingList)(body).requests[0]

const OwnedLink = Schema.Struct({ link: Schema.String })
const mintLink = (url: string) => Effect.map(invoke(url, 'web.login', { origin: url }), body => Schema.decodeUnknownSync(OwnedLink)(body).link)

/** The owner's own page: signs in from a link and decides in the inbox (the bell; a phone's Inbox tab), not through the API. */
const decideInTheInbox = (browser: Browser, url: string, match: string, viewport: (typeof viewports)[number], action: 'Approve' | 'Deny') =>
  Effect.gen(function* () {
    const page = yield* open(browser, viewport)
    const link = yield* mintLink(url)
    yield* Effect.promise(() => page.goto(link))
    yield* connected(page)
    if (viewport.touch) yield* Effect.promise(() => page.locator('#phone-nav-inbox').click({ timeout: 15_000 }))
    else {
      // The bell opens the inbox in place (owner round 11); the decisions live on the full panel it opens in a tab.
      yield* Effect.promise(() => page.locator('#open-notifications:visible').click({ timeout: 15_000 }))
      yield* Effect.promise(() => page.locator('[data-inbox-popover] [data-inbox-open-tab]').click({ timeout: 15_000 }))
    }
    // The panel opens on For you, as the bell does; a sign-in request waits under Needs action.
    yield* Effect.promise(() => page.locator('#notification-inbox [data-inbox-view="needs-action"]').click({ timeout: 15_000 }))
    const row = page.locator('#notification-inbox li', { hasText: match })
    const decision = row.getByRole('button', { name: action, exact: true })
    yield* Effect.promise(() => decision.waitFor({ timeout: 5000 }))
    // The buttons decide this request, so the row speaks to the person holding them (QA 2026-11-28 item 6): the CLI
    // fallback the body carries for the log and the terminal stays out of it.
    const spoken = yield* Effect.promise(() => row.innerText())
    assert.notInclude(spoken, 'notre approve', 'the row its buttons decide names no CLI command')
    assert.notInclude(spoken, 'NOTRECODE_HOME', 'nor a home path to copy')
    assert.include(spoken, 'Match code', 'the code the owner compares stays')
    if (action === 'Approve') yield* shoot(page, `served-${viewport.name}-access-04-inbox.png`)
    yield* Effect.promise(() => decision.click())
    yield* Effect.promise(() => decision.waitFor({ state: 'detached', timeout: 5000 }))
    yield* Effect.promise(() => page.close())
  })

const open = (browser: Browser, viewport: (typeof viewports)[number]) =>
  Effect.promise(async () => {
    const page = await browser.newPage({
      viewport: { width: viewport.width, height: viewport.height },
      reducedMotion: 'reduce',
      permissions: ['clipboard-read', 'clipboard-write'],
      hasTouch: viewport.touch,
      isMobile: viewport.touch,
    })
    return page
  })

const shoot = (page: Page, name: string) =>
  Effect.gen(function* () {
    if (!screenshots) return
    const path = yield* Path.Path
    const fs = yield* FileSystem.FileSystem
    const directory = path.resolve(import.meta.dirname, '..', 'artifacts')
    yield* fs.makeDirectory(directory, { recursive: true })
    yield* Effect.promise(() => page.screenshot({ path: path.join(directory, name), fullPage: true, animations: 'disabled' }))
  })

const connected = (page: Page) => Effect.promise(() => page.locator('#connection[data-status="connected"]').waitFor({ state: 'attached', timeout: 20_000 }))

/** One request from the page, and the match code it shows; the owner approves it out-of-band afterward. */
const askForAccess = (page: Page, name: string, home: string) =>
  Effect.gen(function* () {
    yield* Effect.promise(() => page.locator('#login').waitFor({ timeout: 20_000 }))
    yield* Effect.promise(() => page.fill('#login-name', name))
    yield* Effect.promise(() => page.locator('#login-request').click())
    const match = yield* Effect.promise(() => page.locator('#login-waiting [data-access-match]').getAttribute('data-access-match'))
    assert.match(match ?? '', /^[a-z]+-[a-z]+$/u, 'the page shows the two-word match code')
    // The server runs on a non-default home: the page shows the bare command and says so in words, never the path.
    const command = yield* Effect.promise(() => page.locator('#login-approve-command').textContent())
    assert.strictEqual(command, `notre approve ${match ?? ''}`)
    yield* Effect.promise(() => page.locator('#login-other-home').waitFor({ state: 'visible', timeout: 20_000 }))
    const html = yield* Effect.promise(() => page.content())
    assert.notInclude(html, home, 'the unauthenticated page never shows the server home path')
    yield* Effect.promise(() => page.locator('#login-copy-command').click())
    yield* Effect.promise(() => page.locator('#login-copy-command', { hasText: 'Copied' }).waitFor({ timeout: 20_000 }))
    const copied = yield* Effect.promise(() => page.evaluate(() => navigator.clipboard.readText()))
    assert.strictEqual(copied, command, 'the copy button puts the command on the clipboard')
    // An owner on a paired installation approves from their own shell, so the page names that form with the code it shows
    // — and still no alias or path, which this unauthenticated page never learns (QA remote #5).
    const pairedHint = yield* Effect.promise(() => page.locator('#login-paired-approve').textContent())

    assert.include(pairedHint ?? '', `notre approve ${match ?? ''} --server`, 'the page names the paired form with its own code')
    assert.include(pairedHint ?? '', 'notre servers list', 'and the command that shows the names')
    assert.notInclude(pairedHint ?? '', home, 'the paired hint carries no home path either')
    return match
  })

describe('web: requesting access from the sign-in page', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'a visitor asks, the owner approves, and the page signs in; a refused request says so and falls back to a link',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const scratch = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-access-' })
          // Not `$HOME/.notrecode`: the waiting page must hint at the other home without naming it.
          const home = path.join(scratch, 'server-home')
          yield* fs.makeDirectory(home, { recursive: true })
          yield* fs.writeFileString(
            path.join(home, 'config.json'),
            `${JSON.stringify(
              setupLeft({
                participant: { id: 'owner', kind: 'human' },
                server: {
                  host: '127.0.0.1',
                  port: 0,
                  expose: ['@default', '@ui', '@admin'],
                  tokens: [{ token: 'secret:OWNER', participant: { id: 'owner', kind: 'human' } }],
                },
                // The subject is the sign-in screen itself, which this machine's page skips by default.
                plugins: { builtin: { 'web-auth': { config: { localSignIn: true } } } },
              }),
              null,
              2,
            )}\n`,
          )
          // The page under test is this checkout's, built into this run's bundle: never a stale or half-rebuilt dist.
          const bundle = path.join(yield* servedBundle, 'notre.mjs')
          const serve = yield* Effect.acquireRelease(startServe({ bundle, home, userHome: scratch }), ({ child }) => child.kill().pipe(Effect.ignore))
          const browser = yield* Effect.acquireRelease(
            Effect.promise(() => chromium.launch()),
            instance => Effect.promise(() => instance.close()),
          )
          const pageErrors: Array<string> = []

          for (const viewport of viewports) {
            const page = yield* open(browser, viewport)
            page.on('pageerror', error => pageErrors.push(error.message))
            page.on('console', message => {
              if (message.type() !== 'error') return
              const { url } = message.location()
              pageErrors.push(`${viewport.name}: ${message.text()}${URL.canParse(url) ? ` at ${new URL(url).pathname}` : ''}`)
            })

            yield* Effect.promise(() => page.goto(serve.url))
            const match = yield* askForAccess(page, 'Visitor', home)
            yield* shoot(page, `served-${viewport.name}-access-01-request.png`)
            // The waiting view as its owner reads it, captured before anything acts on the request.
            yield* shoot(page, `served-${viewport.name}-access-03-waiting.png`)

            const pending = firstRequest(yield* invoke(serve.url, 'web.accessRequests', {}))
            assert.strictEqual(pending?.matchCode, match, 'the owner sees the code the browser shows')
            yield* decideInTheInbox(browser, serve.url, match ?? '', viewport, 'Approve')

            yield* connected(page)
            assert.isFalse(page.url().includes('#login'), 'the code is out of the URL once the page signs in')
            const stored = yield* Effect.promise(() => page.evaluate(() => globalThis.localStorage.getItem('notrecode.session') !== null))
            assert.isTrue(stored, 'the approved session is kept like a redeemed link')
            // QA remote #6: an approved request lands on the thread list, never back on the sign-in screen.
            yield* Effect.promise(() => page.locator('[data-thread-empty="true"]').first().waitFor({ state: 'attached', timeout: 20_000 }))
            // This server binds loopback, so the browser is on the serving machine and the first-run card is that
            // owner's own shell work: it is drawn (DECIDED 2026-11-30). A browser on another
            // machine gets the one line naming `notre setup` on the host instead (QA remote #6), which this page never
            // shows — the card's steps stay this machine's, never a remote visitor's.
            yield* Effect.promise(() => page.locator('#onboarding').first().waitFor({ state: 'visible', timeout: 20_000 }))
            assert.strictEqual(
              yield* Effect.promise(() => page.locator('[data-remote-setup]').count()),
              0,
              'a loopback page is not a remote browser, so it never sees the finish-on-the-host line',
            )
            yield* shoot(page, `served-${viewport.name}-access-02-approved.png`)

            // A second visit starts signed out: ask again, refuse it, and the page names the fallback.
            yield* Effect.promise(() =>
              page.evaluate(() => {
                globalThis.localStorage.clear()
                globalThis.sessionStorage.clear()
              }),
            )
            // The session also lives in an HttpOnly cookie the page renews its storage from.
            yield* Effect.promise(() => page.context().clearCookies())
            yield* Effect.promise(() => page.reload())
            const second = yield* askForAccess(page, 'Refused visitor', home)
            yield* decideInTheInbox(browser, serve.url, second ?? '', viewport, 'Deny')
            yield* Effect.promise(() => page.locator('#login-error', { hasText: 'refused' }).waitFor({ timeout: 20_000 }))
            yield* Effect.promise(() => page.locator('#login-code').waitFor({ state: 'visible', timeout: 20_000 }))
            const again = yield* Effect.promise(() => page.locator('#login-request').isVisible())
            assert.isTrue(again, 'the page offers to ask again')
            yield* shoot(page, `served-${viewport.name}-access-03-denied.png`)

            if (viewport.width === 390) {
              const overflow = yield* Effect.promise(() =>
                page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, client: document.documentElement.clientWidth })),
              )
              assert.strictEqual(overflow.scroll, overflow.client, 'the page does not scroll sideways at 390 px')
            }
            yield* Effect.promise(() => page.close())
          }

          // A signed-out page asks once per load whether its cookie still names a session; the browser logs that answer.
          const signedOut = (name: string) => `${name}: Failed to load resource: the server responded with a status of 401 (Unauthorized) at /web/resume`
          assert.deepStrictEqual(
            pageErrors,
            viewports.flatMap(({ name }) => [signedOut(name), signedOut(name)]),
            'no other page error: no CSP refusal, no unhandled throw',
          )
        }).pipe(Effect.scoped),
      // Builds or waits for the run's shared bundle (the web build plus the CLI bundle, which the separate 180 s build
      // step this file had covered), boots a real `notre serve`, and drives two browsers through two requests each.
      240_000,
    )
  })
})
