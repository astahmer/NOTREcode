import { assert, describe, it } from '@effect/vitest'
import { chromium, type Browser, type Page } from '@playwright/test'
import { Effect, FileSystem, Option, Path, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { openThreads, platform, servedBundle } from '@notrecode/web-testing'

/**
 * The owner's browser on the real thing: a built CLI bundle, a zero-config `notre serve` (a fresh home, no
 * `server.expose`, no tokens, so `notre serve` mints its owner credential on loopback), and a home profile `mine` that
 * extends `full`. QA (`.tmp/qa-web-2026-11-26.md` #2, #11, #19) found that page refused its own owner reads:
 * Settings › Profiles said no profile applied and listed the `profiles.list` refusal, the thread header carried a red
 * "!" for `agentPresets.list`, and the Plan chip sat at "Plan unavailable" because `todos.get` was not served.
 *
 * This proves the page against the groups the owner's session actually carries (`@default` + `@ui` + `@admin`, never
 * `@tools`): the Profile tab names `mine`, the thread header has no "!" and loads the presets, the Plan chip settles on
 * the empty plan instead of a dead pill, and Activity lists its kinds without withholding decisions from the owner.
 * `NOTRECODE_SCREENSHOTS=1` writes `apps/web/artifacts/served-owner-{desktop,phone}-0{1-thread,2-profile,3-activity}.png`.
 */

const viewports = [
  { name: 'desktop', width: 1280, height: 800, touch: false },
  { name: 'phone', width: 390, height: 844, touch: true },
] as const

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
      env: { ...options.env, HOME: options.home, NOTRECODE_HOME: options.home, NOTRECODE_OPEN: '0' },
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

/** One CLI command against the same home, as the owner at the keyboard (it creates the thread the browser opens). */
const runNotre = (options: {
  readonly bundle: string
  readonly home: string
  readonly env: Readonly<Record<string, string>>
  readonly args: ReadonlyArray<string>
}) =>
  Effect.gen(function* () {
    const child = yield* spawn({
      args: [options.bundle, ...options.args],
      cwd: repoRoot,
      env: { ...options.env, HOME: options.home, NOTRECODE_HOME: options.home, NOTRECODE_OPEN: '0' },
    })
    const [stdout, stderr, exit] = yield* Effect.all(
      [child.stdout.pipe(Stream.decodeText, Stream.mkString), child.stderr.pipe(Stream.decodeText, Stream.mkString), child.exitCode],
      { concurrency: 'unbounded' },
    )
    const code = Number(exit)
    if (code !== 0) return yield* Effect.die(new Error(`notre ${options.args.join(' ')} exited ${code}: ${stderr}`))

    return stdout
  })

/**
 * A one-use login link for the served origin, minted with the owner credential `notre serve` wrote to the scratch home's
 * secrets (the owner at their own machine: `web.login` is `@admin`, served to that credential).
 */
const mintOwnerLink = (options: { readonly url: string; readonly home: string }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const token = (yield* fs.readFileString(path.join(options.home, 'secrets', 'SERVER_OWNER'))).trim()
    const response = yield* Effect.tryPromise(() =>
      fetch(`${options.url}/invoke/web.login`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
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
  Effect.promise(() =>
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

/** A bounded wait that names the selector: an open-ended one only stalls until the test's own deadline. */
const seen = (page: Page, selector: string) => Effect.promise(() => page.locator(selector).first().waitFor({ state: 'attached', timeout: 30_000 }))
const count = (page: Page, selector: string) => Effect.promise(() => page.locator(selector).count())

/**
 * The masks `selector` draws, as the page computes them: each must be an SVG `url(…)`. A stylesheet that lacks a mask's
 * rule leaves `none`, and the glyph is a filled square of `currentColor` (the owner's "colored squares").
 */
const masks = (page: Page, selector: string) =>
  Effect.promise(() =>
    page.evaluate(selector => [...document.querySelectorAll(selector)].map(element => getComputedStyle(element).maskImage.slice(0, 30)), selector),
  )

const allPainted = (painted: ReadonlyArray<string>) => painted.length > 0 && painted.every(mask => mask.startsWith('url("data:image/svg+xml'))

/** The palette action that opens Settings on a section, or a registered island's panel. */
const palette = (page: Page, query: string) =>
  Effect.promise(async () => {
    await page.keyboard.press(process.platform === 'darwin' ? 'Meta+k' : 'Control+k')
    await page.fill('#palette-input', query)
    // The active row, not the palette: the unfiltered list also holds the row, and Enter runs whichever row is active.
    await page.locator('#palette [role="option"][aria-selected="true"]', { hasText: new RegExp(`^${query}$`, 'iu') }).waitFor({ timeout: 30_000 })
    await page.press('#palette-input', 'Enter')
  })

describe('web: the owner’s browser on `notre serve`', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'reads its profile, presets, plan and decisions with no refusal at 1280 and 390 px',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const scratch = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-served-owner-' })
          const home = path.join(scratch, 'home')
          // The served process runs from an empty directory: `GET /` can only answer from the assets the bundle carries.
          const outside = path.join(scratch, 'outside')
          for (const directory of [home, outside]) yield* fs.makeDirectory(directory, { recursive: true })
          // The owner's own setup: one home profile that extends `full`, chosen by the environment.
          yield* fs.makeDirectory(path.join(home, 'profiles'), { recursive: true })
          yield* fs.writeFileString(
            path.join(home, 'profiles', 'mine.json'),
            `${JSON.stringify({ format: 'notrecode.profile', version: 1, name: 'mine', description: 'The owner’s profile', extends: 'full' }, null, 2)}\n`,
          )
          const env = { NOTRECODE_PROFILE: 'mine' }

          const bundle = yield* servedBundle
          const serve = yield* Effect.acquireRelease(startServe({ bundle: path.join(bundle, 'notre.mjs'), home, cwd: outside, env }), ({ child }) =>
            child.kill().pipe(Effect.ignore),
          )
          const title = 'the owner’s thread'
          const created = yield* runNotre({ bundle: path.join(bundle, 'notre.mjs'), home, env, args: ['threads', 'new', title] })
          // Its first message: a thread nothing was sent in is an empty draft, folded away from the list's sections.
          const threadId = created.split('\n')[0]?.trim() ?? ''
          yield* runNotre({ bundle: path.join(bundle, 'notre.mjs'), home, env, args: ['threads', 'send', threadId, 'Plan the release.'] })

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

            // At this machine the bare address opens straight in; the desktop page signs in from a link all the same.
            const address = viewport.touch ? serve.url : yield* mintOwnerLink({ url: serve.url, home })
            yield* Effect.promise(() => page.goto(address))
            yield* seen(page, '#connection[data-status="connected"]')

            // The thread list: a phone shows it from the switcher's Threads tab.
            yield* openThreads(page, viewport)
            // The thread's own row: the project group that now holds it carries `#threads li` too.
            yield* seen(page, '#threads li[data-thread]')
            // The row's Done and ⋯ on hover, from the built stylesheet: line icons, never filled squares.
            const row = page.locator('#threads li[data-thread]', { hasText: title })
            yield* Effect.promise(() => row.hover())
            const rowMasks = yield* masks(page, '#threads [data-row-done] > span, #threads [data-row-actions] > span')
            assert.isTrue(allPainted(rowMasks), `the row's hover actions paint their masks: ${rowMasks.join(', ')}`)
            yield* shoot(page, `served-owner-${viewport.name}-00-row-actions.png`)
            if (!viewport.touch) {
              // The main area's pane menu (Split right, Split down…): an icon left of each entry, DSH's.
              yield* Effect.promise(() => page.locator('[data-wb-center] [data-wb-menu]').first().click())
              yield* seen(page, '[data-wb-center] [data-wb-menu-icon]')
              const menuMasks = yield* masks(page, '[data-wb-center] [data-wb-menu-icon]')
              assert.isTrue(allPainted(menuMasks), `the pane menu paints its icons: ${menuMasks.join(', ')}`)
              yield* shoot(page, `served-owner-${viewport.name}-00-pane-menu.png`)
              yield* Effect.promise(() => page.locator('[data-wb-center] [data-wb-menu]').first().click())
              yield* Effect.promise(() => page.locator('[data-wb-center] [data-wb-menu-icon]').first().waitFor({ state: 'detached', timeout: 5_000 }))
            }
            yield* Effect.promise(() => row.click())

            // The header: the preset list loaded (no red "!"), and the plan chip read the thread's (empty) plan.
            yield* seen(page, '[data-thread-agent]')
            // The tools control read the presets: its trigger is enabled and carries no red "!".
            yield* seen(page, '[data-thread-agent] [data-thread-tools]:not([disabled])')
            assert.strictEqual(yield* count(page, '[data-thread-agent] [role="alert"]'), 0, 'no red "!" for agents.list')
            yield* seen(page, '[data-agent-plan="empty"]')
            assert.strictEqual(yield* count(page, 'text=Plan unavailable'), 0, 'the Plan chip is not a dead pill')
            yield* shoot(page, `served-owner-${viewport.name}-01-thread.png`)

            // Settings › Profiles: the active profile, named, with no refusal.
            yield* palette(page, 'Settings: Profiles')
            yield* seen(page, '#profiles')
            yield* Effect.promise(() => page.locator('#profile-active[data-active-profile="mine"]').waitFor({ timeout: 30_000 }))
            assert.isTrue(
              yield* Effect.promise(
                async () => (await page.locator('#profile-active', { hasText: 'mine, chosen with --profile or NOTRECODE_PROFILE.' }).count()) === 1,
              ),
              'the headline names the active profile and how it was chosen, not the defaults',
            )
            assert.strictEqual(yield* count(page, '#profiles [role="alert"]'), 0, 'profiles.list is served to the owner')
            yield* shoot(page, `served-owner-${viewport.name}-02-profile.png`)
            yield* Effect.promise(() => page.keyboard.press('Escape'))
            yield* Effect.promise(() => page.getByRole('dialog').waitFor({ state: 'detached', timeout: 30_000 }))

            // Activity: the owner's session reads its own decisions and traces; nothing is withheld.
            yield* palette(page, 'Open Activity')
            yield* seen(page, '#activity-panel [data-activity-filters]')
            yield* seen(page, '[data-filter-kind="decision"]')
            assert.strictEqual(
              yield* count(page, '#activity-panel [data-kind-report][data-kind-state="withheld"]'),
              0,
              'Activity withholds nothing from the owner: decisions and traces are not "ask an admin"',
            )
            yield* shoot(page, `served-owner-${viewport.name}-03-activity.png`)
            yield* Effect.promise(() => page.close())
          }

          assert.deepStrictEqual(pageErrors, [], 'no page errors: no refused read, no unhandled throw')
        }).pipe(Effect.scoped),
      // Builds the whole web UI inside the CLI bundle, boots a real `notre serve`, signs in, opens a thread and drives
      // Settings and Activity at two viewports: cross-process work whose build takes the most time on a loaded machine
      // (measured 23-60 s when idle, and the shared checkout runs several agents' suites at once).
      420_000,
    )
  })
})
