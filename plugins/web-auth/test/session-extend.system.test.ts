import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect, FileSystem, Path, Schema, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { openSession, openSettings, platform, seeAttached, settingsTab, type Viewport } from '@notrecode/web-plugin/testing'

/**
 * Settings › Session on the real dev process, desktop 1280 and phone 390: a browser signs in from a link `web.signIn`
 * mints, the section says when that session ends, "Extend by 1 day" runs `web.extend`, and the expiry the page shows
 * moves to one day from the press — the delta, never the rendered clock text.
 *
 * A session is extended from *now*, not from its old expiry (`plugins/web-app/src/plugin.ts`, `extendSession`: never
 * measured from the old expiry, never backwards), so the offer only moves an expiry that is nearer than the extension
 * asks for. The link therefore mints a one-day session (`web.signIn`'s `sessionDays`): a default 30-day session would be
 * left where it is, and the button would prove nothing. The same reason it is a link and not a seeded row: Settings ›
 * Session reads the id and expiry this browser signed in with (`LoginSession`), so only a real sign-in has one.
 *
 * Sign-in works as in `sessions.system.test.ts`: the dev process serves its own build at its transport address, and that
 * page is the one that trades the code for a session (`POST /web/login`, same origin).
 *
 * `NOTRECODE_SCREENSHOTS=1` writes `plugins/web-auth/artifacts/session-{desktop,phone}-01-expiry.png` and `-02-extended.png`.
 */

const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'phone', width: 390, height: 844, touch: true },
]

const phone = (viewport: Viewport) => viewport.width < 640

const dayMillis = 86_400_000

const repoRoot = `${import.meta.dirname}/../../..`
const webBuild = `${import.meta.dirname}/../../../apps/web/src/build.ts`

const spawn = (options: { readonly args: ReadonlyArray<string>; readonly cwd: string; readonly env: Readonly<Record<string, string>> }) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    return yield* spawner.spawn(
      ChildProcess.make(globalThis.process.execPath, options.args, {
        cwd: options.cwd,
        env: { ...options.env },
        extendEnv: false,
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: 'pipe',
      }),
    )
  })

/**
 * The page this checkout serves, built into this test's own directory: the dev process answers `/` with the build
 * `NOTRECODE_WEB_DIST` names. The shared `apps/web/dist` is emptied and rewritten by every other build in the checkout, and
 * the server reads its build once, so a read that met it half-written kept a blank page for the whole test.
 */
const buildPage = (options: { readonly outside: string; readonly outDir: string }) =>
  Effect.gen(function* () {
    const child = yield* spawn({
      args: [webBuild, '--out-dir', options.outDir],
      cwd: repoRoot,
      env: { HOME: options.outside, NOTRECODE_HOME: options.outside, NOTRECODE_OPEN: '0', PATH: globalThis.process.env['PATH'] ?? '' },
    })
    yield* child.stdout.pipe(Stream.decodeText, Stream.runDrain, Effect.forkScoped)
    const stderr = yield* child.stderr.pipe(Stream.decodeText, Stream.mkString)
    const code = Number(yield* child.exitCode)
    if (code !== 0) return yield* Effect.die(new Error(`the web build exited ${code}: ${stderr}`))
  })

/** What the dev entry puts in the page it serves: the address the server bound, and the token that page connects with. */
const meta = (page: Page, name: string) =>
  Effect.map(
    Effect.promise(() => page.locator(`meta[name="${name}"]`).getAttribute('content')),
    value => value ?? '',
  )

const MintedLink = Schema.fromJsonString(Schema.Struct({ link: Schema.String }))

/** What the page keeps under `notrecode.session`: `LoginSession`'s own record, of which this test reads the expiry. */
const Stored = Schema.fromJsonString(Schema.Struct({ expiresAt: Schema.optionalKey(Schema.Int) }))

/**
 * `web.signIn` over the process's own transport: the one-use link a person runs `notre web sign-in --days 1` for. One day, so
 * the extension has somewhere to move the expiry to.
 */
const mintLink = (options: { readonly server: string; readonly token: string }) =>
  Effect.gen(function* () {
    const response = yield* Effect.tryPromise(() =>
      fetch(`${options.server}/invoke/web.signIn`, {
        method: 'POST',
        headers: { authorization: `Bearer ${options.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ sessionDays: 1 }),
      }),
    )
    const body = yield* Effect.tryPromise(() => response.text())
    if (response.status !== 200) return yield* Effect.die(new Error(`web.signIn answered ${response.status}: ${body}`))

    return (yield* Schema.decodeUnknownEffect(MintedLink)(body)).link
  })

/** When the page says this browser signs out, in epoch milliseconds. */
const expiryOf = (page: Page) =>
  Effect.gen(function* () {
    const value = yield* Effect.promise(() => page.locator('#session-expiry').getAttribute('data-session-expires'))

    assert.isNotNull(value, 'the section says when this browser signs out')
    return Number(value)
  })

/** The page's own clock, the one the server reads: the extension is measured from here, so the test compares numbers. */
// oxlint-disable-next-line notrecode/no-wall-clock-in-tests, no-restricted-properties -- runs inside the page, where WallClock is not loaded; reads the browser page clock the server measures from, not the test clock
const nowOf = (page: Page) => Effect.promise(() => page.evaluate(() => Date.now()))

describe('web: Settings › Session', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'a signed-in browser reads its expiry, and Extend by 1 day moves it one day past the press, at 1280 and 390 px',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const scratch = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-web-session-extend-' })
          const outside = path.join(scratch, 'outside')
          yield* fs.makeDirectory(outside, { recursive: true })
          const outDir = path.join(scratch, 'web')
          yield* buildPage({ outside, outDir })
          const { paths, open, pageErrors } = yield* openSession('[]', {
            env: { NOTRECODE_WEB_DIST: outDir },
            artifacts: path.resolve(import.meta.dirname, '..', 'artifacts'),
          })

          for (const viewport of viewports) {
            const page = yield* open(viewport)
            const server = yield* meta(page, 'notrecode-server')
            const token = yield* meta(page, 'notrecode-token')
            assert.match(server, /^http:\/\/127\.0\.0\.1:\d+$/u)
            assert.notStrictEqual(token, '')
            const link = yield* mintLink({ server, token })
            // The link this server's own browser can open: its origin, one one-use code in the fragment.
            assert.isTrue(link.startsWith(`${server}/#login=`), link)
            yield* Effect.promise(() => page.goto(link))
            yield* seeAttached(page, '#connection[data-status="connected"]')

            yield* openSettings(page, viewport)
            yield* settingsTab(page, 'Sign-out timer')
            yield* seeAttached(page, '#session-panel')
            yield* seeAttached(page, '#session-expiry')
            const before = yield* expiryOf(page)
            // A one-day session, signed in seconds ago: an extension by a day lands one day after the press.
            assert.isAbove(before, (yield* nowOf(page)) + dayMillis - 60_000, 'the link minted a one-day session')

            if (phone(viewport)) {
              // 390 px: the panel fits the phone, and each way out of it is a 44 px target.
              const width = yield* Effect.promise(() => page.locator('#session-panel').evaluate(element => element.getBoundingClientRect().width))
              assert.isAtMost(width, viewport.width)
              const boxes = yield* Effect.promise(() =>
                page.locator('#session-panel [data-session-extend]').evaluateAll(elements => elements.map(element => element.getBoundingClientRect().height)),
              )
              assert.lengthOf(boxes, 2, 'a day and a week')
              for (const height of boxes) assert.isAtLeast(height, 44, 'a control is a 44 px target')
            }

            yield* paths.shoot(page, `session-${viewport.name}-01-expiry.png`)

            // The press: the server moves the expiry to one day from its own now, which is between these two readings.
            const pressedAt = yield* nowOf(page)
            yield* Effect.promise(() => page.locator('#session-panel [data-session-extend="1"]').click())
            yield* seeAttached(page, '#session-notice')
            const after = yield* expiryOf(page)
            const readAt = yield* nowOf(page)

            // The delta the command's own contract states: `days` measured from now, and never backwards.
            assert.isAtLeast(after - dayMillis, pressedAt, 'the expiry is one day after the press')
            assert.isAtMost(after - dayMillis, readAt, 'and not a day plus the read that followed it')
            // Which also moves this session forward: a command that answered the old expiry leaves it exactly here.
            assert.isAbove(after, before, 'the extension moved the expiry this section shows')
            // The stored session took the answer, so a reload keeps the new date instead of the one it signed in with.
            const kept = yield* Effect.promise(() => page.evaluate(() => globalThis.localStorage.getItem('notrecode.session') ?? ''))
            const stored = yield* Schema.decodeUnknownEffect(Stored)(kept)
            assert.strictEqual(stored.expiresAt, after, 'the page keeps the expiry the server answered')

            yield* paths.shoot(page, `session-${viewport.name}-02-extended.png`)
            yield* Effect.promise(() => page.close())
          }
          // A resource the browser could not load is logged, not thrown (a favicon, an image a view drops): anything else
          // is a real page error.
          assert.deepStrictEqual(
            pageErrors.filter(message => !message.startsWith('Failed to load resource')),
            [],
            'no page errors',
          )
        }),
      // Justified: the web build, one dev process (Vite and the runtime), Chromium, and two viewports signing in.
      120_000,
    )
  })
})
