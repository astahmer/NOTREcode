import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect, FileSystem, Option, Path, Schedule, Schema, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { openSession, openSettings, platform, seeAttached, seeText, settingsTab, type Viewport } from '@notrecode/web-testing'

/**
 * Settings › Signed-in browsers on the real dev process, desktop 1280 and phone 390: two browsers sign in from the links
 * `web.signIn` mints, `web.sessions` lists both, and each page's own row says "This device".
 *
 * A login link is redeemed by the page that renders it — `POST /web/login`, same-origin, which is the route the served
 * page calls and the only caller `web.redeem` has (`plugins/web-app/src/route.ts`). The dev entry's Vite page is not
 * that page: it declares its transport through meta tags and has no sign-in route, so a link cannot be redeemed there
 * at all. The same process serves its own build at its transport address (`notrecode-server` in the page's meta tags), and
 * that page does the whole product path: it trades the code for a session, keeps the id the redeem answered
 * (`LoginSession`), connects with that token, and the island then marks the row whose id matches. Nothing is seeded: both
 * rows are the two browsers this test opened.
 *
 * `NOTRECODE_SCREENSHOTS=1` writes `apps/web/artifacts/sessions-{desktop,phone}-01-list.png`.
 */

const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'phone', width: 390, height: 844, touch: true },
]

const phone = (viewport: Viewport) => viewport.width < 640

const repoRoot = `${import.meta.dirname}/../../..`
const webBuild = `${import.meta.dirname}/../src/build.ts`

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

/** `web.signIn` over the process's own transport: the one-use link a person runs `notre web sign-in` for, minted as its owner. */
const mintLink = (options: { readonly server: string; readonly token: string }) =>
  Effect.gen(function* () {
    const response = yield* Effect.tryPromise(() =>
      fetch(`${options.server}/invoke/web.signIn`, {
        method: 'POST',
        headers: { authorization: `Bearer ${options.token}`, 'content-type': 'application/json' },
        body: '{}',
      }),
    )
    const body = yield* Effect.tryPromise(() => response.text())
    if (response.status !== 200) return yield* Effect.die(new Error(`web.signIn answered ${response.status}: ${body}`))

    return (yield* Schema.decodeUnknownEffect(MintedLink)(body)).link
  })

/** How many answers the page keeps in Cache Storage (`apps/web/src/web/answer-store.ts`); -1 while it navigates. */
const storedAnswers = (page: Page) =>
  Effect.tryPromise(() =>
    page.evaluate(async () => ((await caches.has('notrecode-answers-v1')) ? (await (await caches.open('notrecode-answers-v1')).keys()).length : 0)),
  ).pipe(Effect.orElseSucceed(() => -1))

/** The count once `until` holds, or the last one read after 30 s: the assertion that follows names what the page kept. */
const settledAnswers = (page: Page, until: (count: number) => boolean) =>
  storedAnswers(page).pipe(
    Effect.repeat({ schedule: Schedule.spaced('200 millis'), until }),
    Effect.timeoutOption('30 seconds'),
    Effect.flatMap(Option.match({ onNone: () => storedAnswers(page), onSome: Effect.succeed })),
  )

/** The sessions the list draws, and the one row the page says is its own. */
const listOf = (page: Page) =>
  Effect.promise(async () => {
    const ids = await page.locator('#sessions-list [data-session]').evaluateAll(rows => rows.map(row => row.getAttribute('data-session') ?? ''))
    const own = await page.locator('[data-session-self="true"]').getAttribute('data-session')
    return { ids, own }
  })

describe('web: Settings › Signed-in browsers', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'two browsers sign in from their own links, each row is listed, and this device is marked on both viewports',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const scratch = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-web-sessions-' })
          const outside = path.join(scratch, 'outside')
          yield* fs.makeDirectory(outside, { recursive: true })
          const outDir = path.join(scratch, 'web')
          yield* buildPage({ outside, outDir })
          const { paths, open, pageErrors } = yield* openSession('[]', { env: { NOTRECODE_WEB_DIST: outDir } })

          // Both browsers sign in before either list is read: a capture taken after one redeem would show one session.
          const signedIn: Array<{ readonly viewport: Viewport; readonly page: Page }> = []
          for (const viewport of viewports) {
            const page = yield* open(viewport)
            // The dev page declares the transport it was served by; the build that same process serves is where a link
            // is redeemed.
            const server = yield* meta(page, 'notrecode-server')
            const token = yield* meta(page, 'notrecode-token')
            assert.match(server, /^http:\/\/127\.0\.0\.1:\d+$/u)
            assert.notStrictEqual(token, '')
            const link = yield* mintLink({ server, token })
            // The link this server's own browser can open: its origin, one one-use code in the fragment.
            assert.isTrue(link.startsWith(`${server}/#login=`), link)
            assert.match(link.slice(link.indexOf('#login=')), /^#login=[A-Za-z0-9_-]{43}$/u)
            // The whole link, fragment and all: the page trades the code for its own session and connects with it.
            yield* Effect.promise(() => page.goto(link))
            yield* seeAttached(page, '#connection[data-status="connected"]')
            signedIn.push({ viewport, page })
          }

          const own: Array<string> = []
          for (const { viewport, page } of signedIn) {
            yield* openSettings(page, viewport)
            yield* settingsTab(page, 'Signed-in browsers')
            yield* seeAttached(page, '#sessions-list')
            // The page keeps a session of its own, so the section offers the one command that ends it.
            yield* seeAttached(page, '#sessions-current')
            const list = yield* listOf(page)
            assert.lengthOf(list.ids, 2, 'both browsers this test opened are listed, and nothing else is')
            assert.strictEqual(new Set(list.ids).size, 2, 'each row is its own session')
            assert.isNotNull(list.own, 'the page names the row it signed in with')
            assert.strictEqual(list.ids.filter(id => id === list.own).length, 1, 'exactly one row is this device')
            yield* seeText(page, '[data-session-self="true"]', 'This device')
            own.push(list.own ?? '')
            yield* seeAttached(page, '[data-sessions-action="sign-out"]')

            if (phone(viewport)) {
              // 390 px: the panel fits the phone, and its one command is a 44 px target.
              const width = yield* Effect.promise(() => page.locator('#sessions-panel').evaluate(element => element.getBoundingClientRect().width))
              assert.isAtMost(width, viewport.width)
              const boxes = yield* Effect.promise(() =>
                page.locator('#sessions-panel [data-sessions-action]').evaluateAll(elements => elements.map(element => element.getBoundingClientRect().height)),
              )
              assert.isNotEmpty(boxes)
              for (const height of boxes) assert.isAtLeast(height, 44, 'a control is a 44 px target')
            }

            yield* paths.shoot(page, `sessions-${viewport.name}-01-list.png`)
            if (phone(viewport)) {
              // The last page signs itself out: the answers this person's reads left on the device go with the session.
              assert.isAbove(yield* settledAnswers(page, count => count > 0), 0, 'the page kept answers before it signed out')
              yield* Effect.promise(() => page.locator('[data-sessions-action="sign-out"]').click())
              yield* Effect.promise(() => page.locator('[data-page-dialog]').getByRole('button', { name: 'Sign out', exact: true }).click())
              assert.strictEqual(yield* settledAnswers(page, count => count === 0), 0, 'signing this device out left answers in its Cache Storage')
            }
            yield* Effect.promise(() => page.close())
          }
          // Two browsers, two sessions: neither page ended up claiming the other's row.
          assert.strictEqual(new Set(own).size, 2, 'each page signed in with its own session')
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
        }),
      // Justified: the web build, one dev process (Vite and the runtime), Chromium, two viewports signing in, and one signing out.
      180_000,
    )
  })
})
