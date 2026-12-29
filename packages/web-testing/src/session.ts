import * as NodeServices from '@effect/platform-node/NodeServices'
import { type BrowserContext, type BrowserContextOptions, chromium, type Page } from '@playwright/test'
import { Console, Context, Effect, Exit, Fiber, FileSystem, Layer, Option, Path, Record, Schema, Stream } from 'effect'
import { checkout } from './checkout.ts'
import { devReady as Ready, startDevChild } from './dev-child.ts'
import { workerBrowser } from './engine.ts'
import { builtPage } from './built-page.ts'
import { printFailureRecord } from './failure-record.ts'
import { seedAt } from './paired.ts'
import { takePicture } from './picture.ts'
import { sessionEnv } from './session-env.ts'
import { stopSupervisorOnClose } from '@notrecode/serve-testing/scratch-supervisor'
import { writeScreenshotReported } from './screenshot-write.ts'
import { pageLogs, waitStep } from './see.ts'
import { outputLines, warmSession } from './warm-server.ts'
import type { Viewport } from './viewports.ts'

export const platform = NodeServices.layer

const screenshots = globalThis.process?.env.NOTRECODE_SCREENSHOTS === '1'

const layout = Effect.fn('web session layout')(function* (artifactsRoot?: string) {
  const path = yield* Path.Path
  const root = (yield* checkout).web
  const artifacts = artifactsRoot ?? path.join(root, 'artifacts')

  return {
    root,
    dev: path.join(root, 'src', 'dev.ts'),
    artifacts,
    // The artifacts are committed reference screenshots: a test run must not rewrite them. Refresh them on purpose with
    // `NOTRECODE_SCREENSHOTS=1 pnpm exec vitest run apps/web/test/web.system.test.ts`.
    shoot: (page: Page, name: string) =>
      screenshots
        ? Effect.gen(function* () {
            const bytes = yield* takePicture(page)
            yield* writeScreenshotReported({ file: path.join(artifacts, name), bytes })
          })
        : Effect.void,
  }
})
type Layout = Effect.Success<ReturnType<typeof layout>>
export type Shoot = Layout['shoot']

/**
 * Each session's own prebundled dependencies, inside its temp directory: two dev servers sharing one cache directory
 * both optimize a cold cache at once and the second moves the first one's directory away while it still serves from it.
 * A per-worker directory was not enough: workers on two checkouts or two Vitest runs still met. The temp directory goes
 * with the session, so nothing is left behind.
 */
export const sessionViteCacheDir = (options: { readonly path: Path.Path; readonly scratch: string }) => options.path.resolve(options.scratch, 'vite-cache')

/**
 * The real dev entry in a child process, so Vite and the runtime run exactly as `pnpm run dev` runs them. `dev-child.ts`
 * owns the child: detached, with a finalizer that ends its whole process group however this test ends.
 */
const startDev = Effect.fn('dev server start')(function* (options: {
  readonly paths: Layout
  readonly home: string
  readonly scriptFile: string
  readonly viteCacheDir: string
  readonly args: ReadonlyArray<string>
  /** A variable set to `undefined` is removed from the child's environment, as `ChildProcess` does. */
  readonly env: Readonly<Record<string, string | undefined>>
}) {
  // A test that wants no model at all (a live install with no account) passes `NOTRECODE_SCRIPTED_MODEL: undefined`.
  const { child, pid } = yield* startDevChild({
    dev: options.paths.dev,
    cwd: options.paths.root,
    home: options.home,
    args: options.args,
    env: { NOTRECODE_SCRIPTED_MODEL: options.scriptFile, ...options.env, NOTRECODE_OPEN: '0', NOTRECODE_WEB_VITE_CACHE_DIR: options.viteCacheDir },
  })
  // The child's last output lines, so a server that dies before READY names its cause in the test's own error, and a failed session prints them.
  const tail: Array<string> = []
  const remember = (stream: string) => (text: string) =>
    Effect.sync(() => {
      tail.push(`${stream}: ${text}`)
      if (tail.length > outputLines) tail.shift()
    })
  const stderr = yield* child.stderr.pipe(
    Stream.decodeText,
    Stream.splitLines,
    Stream.runForEach(text => remember('stderr')(text).pipe(Effect.andThen(Console.error(text)))),
    Effect.forkScoped,
  )
  const line = yield* child.stdout.pipe(
    Stream.decodeText,
    Stream.splitLines,
    Stream.tap(remember('stdout')),
    Stream.filter(candidate => candidate.startsWith('READY ')),
    Stream.runHead,
  )
  if (Option.isNone(line)) {
    const code = yield* child.exitCode
    // The pipe closes with the process; a grandchild still holding it must not hang the report.
    yield* Fiber.join(stderr).pipe(Effect.timeoutOption('5 seconds'))
    return yield* Effect.die(new Error(`the dev server exited with ${code} before READY; its last output:\n${tail.join('\n')}`))
  }

  return { ...(yield* Schema.decodeUnknownEffect(Ready)(line.value.slice('READY '.length))), pid, output: tail }
})

/**
 * What points a process at the machine's own data: each official CLI's profile home, notrecode's live home and every
 * provider key the plugins read. The lander runs with `CODEX_HOME` set and signed-in `~/.claude` and `~/.codex`
 * (2026-12-05): a dev server that inherits them adopts real accounts (golden rule 18).
 */
const liveVariables = [
  'NOTRECODE_HOME',
  'NOTRECODE_TOKEN',
  'DSH_HOME',
  'CLAUDE_CONFIG_DIR',
  'CODEX_HOME',
  'COPILOT_HOME',
  'VIBE_HOME',
  'MSB_HOME',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'CLAUDE_TOKEN',
  'COPILOT_GITHUB_TOKEN',
  'GH_TOKEN',
  'GITHUB_TOKEN',
  'CODEX_API_KEY',
  'COMMANDCODE_API_KEY',
  'COMMAND_CODE_API_KEY',
  'MISTRAL_API_KEY',
  'OPENAI_API_KEY',
  'OPENCODE_GO_API_KEY',
  'MSB_API_KEY',
  'HCLOUD_TOKEN',
  'OP_SERVICE_ACCOUNT_TOKEN',
]

const livePrefixes = ['XDG_', 'NOTRECODE_SECRET_']

/**
 * The directory holding the browsers Playwright installed (`chromium-NNNN`, `chromium_headless_shell-NNNN`), read from
 * the Chromium this process launches. Playwright looks for them under `HOME`, which the seal replaces, so a plugin that
 * starts its own browser (agent-browser's sidecar) would find none; a test never downloads one.
 */
const installedBrowsers = (() => {
  const parts = chromium.executablePath().split(/[\\/]/u)
  const at = parts.findIndex(part => part.startsWith('chromium-'))
  return at > 0 ? parts.slice(0, at).join('/') : undefined
})()

/**
 * The dev server's environment seal: `HOME` is the session's own scratch directory and every live variable above is
 * removed. A test reaches an account only by naming its variable in `openSession`'s `env`, which wins over the seal.
 */
const sealedEnv = (home: string) => ({
  PLAYWRIGHT_BROWSERS_PATH: globalThis.process.env.PLAYWRIGHT_BROWSERS_PATH ?? installedBrowsers,
  ...Object.fromEntries(
    [...liveVariables, ...Object.keys(globalThis.process.env).filter(name => livePrefixes.some(prefix => name.startsWith(prefix)))].map(name => [
      name,
      undefined,
    ]),
  ),
  HOME: home,
  // A scratch home is removed under the still-shutting-down process: its compile cache would race that removal.
  NOTRECODE_COMPILE_CACHE: 'off',
})

interface DevServerOptions {
  readonly devArgs?: ReadonlyArray<string>
  readonly env?: Readonly<Record<string, string | undefined>>
  /**
   * `built` (default): the page comes from the build this run shares (`builtPage`), and nothing compiles. `vite`: this
   * session's own Vite dev server, for a test of hot reload, of a module path (`/src/…`, `/@fs/…`) or of the source stamps
   * only Vite writes.
   */
  readonly page?: 'built' | 'vite'
  /**
   * `warm` (default): the session runs in the dev server process this test worker keeps (`warm-server.ts`). `own`: a process
   * of its own, for a test about the process itself: its pid, its command line, its end. A `vite` page has its own always.
   */
  readonly server?: 'warm' | 'own'
  /**
   * Keep the installation in the scratch `HOME` (`~/.notrecode`), as on a person's machine, so the paths a page shows read
   * `~/…`. Default: beside it, so nothing passes by reading the wrong one of the two.
   */
  readonly homeInside?: boolean
  /** Where screenshots go (`paths.artifacts` and `paths.shoot`); absent means the app's own `apps/web/artifacts`. A plugin's test passes its `artifacts/`. */
  readonly artifacts?: string
}

/**
 * The dev process alone, sealed (`sealedEnv`): a fresh installation home, a scripted model script, a scratch `HOME` and
 * no account of the machine in reach. `scratch` is the session's temp directory, gone with the scope, as is the process.
 * A test that drives its own browser (no Playwright) starts only this.
 */
export const devServer = Effect.fn('dev server session')(function* (script: string, options: DevServerOptions = {}) {
  const paths = yield* layout(options.artifacts)
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const scratch = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-web-' })
  const userHome = path.join(scratch, 'user-home')
  const home = options.homeInside === true ? path.join(userHome, '.notrecode') : path.join(scratch, 'home')
  const scriptFile = path.join(scratch, 'turns.json')
  yield* fs.makeDirectory(home, { recursive: true })
  yield* stopSupervisorOnClose({ home })
  yield* fs.writeFileString(scriptFile, script)
  if (screenshots) yield* fs.makeDirectory(paths.artifacts, { recursive: true })
  yield* fs.makeDirectory(userHome, { recursive: true })
  const env = {
    ...sealedEnv(userHome),
    ...sessionEnv,
    ...(options.page === 'vite' ? {} : { NOTRECODE_WEB_PAGE: yield* builtPage }),
    ...options.env,
  }
  const args = options.devArgs ?? []
  // A test's own plugin module runs inside the server and may change anything global there: its process serves nobody else.
  if (options.page === 'vite' || options.server === 'own' || options.env?.['NOTRECODE_WEB_PLUGINS'] !== undefined) {
    const { output, ...ready } = yield* startDev({ paths, home, scriptFile, viteCacheDir: sessionViteCacheDir({ path, scratch }), args, env })
    return { ready, paths, home, scratch, output }
  }
  // A test that wants no model at all (a live install with no account) passes `NOTRECODE_SCRIPTED_MODEL: undefined`.
  const whole: Readonly<Record<string, string | undefined>> = { ...globalThis.process.env, NOTRECODE_SCRIPTED_MODEL: scriptFile, ...env, NOTRECODE_OPEN: '0' }
  const session = yield* warmSession({
    entry: path.join(paths.root, 'src', 'dev-sessions.ts'),
    cwd: paths.root,
    home,
    args: ['--port', '0', ...args],
    env: Record.filter(whole, (value): value is string => value !== undefined),
  })
  const ready = { ...(yield* Schema.decodeUnknownEffect(Ready)(session.ready)), pid: session.pid }

  return { ready, paths, home, scratch, output: session.output }
})

/**
 * The page's first load from a dev server that has never compiled this tree: Vite transforms the module graph on
 * demand, so a fresh copy (every session gets its own cache) pays the compile. Measured 17.6 s on the M4 and 32.8–36.8 s
 * on the Linux fleet host while the fleet's gates ran; Playwright's 30 s default sits inside that range, so a correct page read as a
 * product red (every web test on that host). The element waits keep their own step
 * timeout, and a test's own timeout is the outer bound.
 */
const navigationTimeout = 60_000

interface SessionOptions extends DevServerOptions {
  /** Chromium flags; `webmcpBrowser` turns on the WebMCP API (`document.modelContext`). */
  readonly browserArgs?: ReadonlyArray<string>
  /**
   * The folder this browser chose last for a new thread (`start-memory.ts`): the page never takes the server's own
   * folder, so a session started with `--project <dir>` is a device that last chose `<dir>`. `''` is a fresh device,
   * whose new threads start as plain chats.
   */
  readonly lastFolder?: string
}

/**
 * One dev session: the dev process (`devServer`) and the worker's browser (`workerBrowser`) booting concurrently. `open`
 * gives a page at a viewport, connected; page errors are collected for the test's final assertion. Closing the scope
 * closes the session's home and its pages; the process and the browser stay for the worker's next session. A session whose
 * scope ends in a failure first prints what it left (`printFailureRecord`). A session a file shares (`SessionLayer`) does
 * not: its scope ends after the last test and never sees that one of them failed.
 */
export const openSession = Effect.fn('dev session open')(function* (script: string, options: SessionOptions = {}) {
  const [{ ready, paths, home, output }, browser] = yield* Effect.all([devServer(script, options), workerBrowser({ args: options.browserArgs })], {
    concurrency: 'unbounded',
  })

  const pageErrors: Array<string> = []
  // The browser outlives the session: the contexts this session opened go with it, and nothing of theirs stays.
  const contexts = new Set<BrowserContext>()
  yield* Effect.addFinalizer(() => Effect.promise(() => Promise.all([...contexts].map(context => context.close()))))
  const newPage = async (pageOptions: BrowserContextOptions) => {
    const page = await browser.newPage(pageOptions)
    contexts.add(page.context())
    return page
  }
  const devArgs = options.devArgs ?? []
  const projectAt = devArgs.indexOf('--project')
  const lastFolder = options.lastFolder ?? (projectAt === -1 ? '' : (devArgs[projectAt + 1] ?? ''))
  // Before the page's own scripts: the start bar reads it on its first draw.
  const remember = (page: Page) =>
    lastFolder === ''
      ? Promise.resolve()
      : page.addInitScript(folder => {
          // Every frame runs it: a sandboxed plugin frame has no storage to read, and keeps none.
          try {
            if (globalThis.localStorage.getItem('notrecode.newThread') === null)
              globalThis.localStorage.setItem('notrecode.newThread', JSON.stringify({ project: folder, host: '' }))
          } catch {
            return
          }
        }, lastFolder)
  /**
   * One page, connected. `as` opens it as another person: the dev entry lists one server token per participant and
   * `?as=<participant>` serves that person's token in the page's meta tags, so the second session is a different identity.
   * `navigationTimeout` raises the `goto` budget for a test that navigates a cold dev server on a loaded host. A
   * `serviceWorkers: 'block'` page is the one to read its requests through `page.route`: the app's offline worker claims
   * the page once it is idle and answers every later asset, and Playwright never routes a request a worker answers
   * (playwright#1090), so the intercepted list would stay empty while the page loads.
   */
  const open = (viewport: Viewport, options: { readonly as?: string; readonly navigationTimeout?: number; readonly serviceWorkers?: 'allow' | 'block' } = {}) =>
    Effect.promise(async () => {
      // Reduced motion settles the drawer and dialog at once, so a screenshot never catches them mid-slide.
      const page = await newPage({
        viewport: { width: viewport.width, height: viewport.height },
        reducedMotion: 'reduce',
        colorScheme: viewport.colorScheme ?? 'light',
        hasTouch: viewport.touch ?? false,
        isMobile: viewport.touch ?? false,
        serviceWorkers: options.serviceWorkers ?? 'allow',
      })
      await remember(page)
      page.on('pageerror', error => pageErrors.push(error.message))
      page.on('console', message => {
        if (message.type() === 'error') pageErrors.push(message.text())
      })
      const failures: Array<string> = []
      page.on('requestfailed', request => failures.push(`${request.failure()?.errorText ?? 'failed'} ${request.url()}`))
      page.on('response', response => {
        if (response.status() >= 400) failures.push(`${response.status()} ${response.url()}`)
      })
      pageLogs.set(page, { errors: pageErrors, failures })
      await page.goto(options.as === undefined ? ready.url : `${ready.url}/?as=${encodeURIComponent(options.as)}`, {
        timeout: options.navigationTimeout ?? navigationTimeout,
      })
      return page
    }).pipe(Effect.tap(page => waitStep({ page, step: 'the page connects', locator: page.locator('#connection[data-status="connected"]'), state: 'attached' })))
  /**
   * A page at a viewport on any path of the dev server, not waiting for a connection (the pairing page has none).
   * `serviceWorkers: 'block'` keeps the app's offline worker out: a page whose documents a test rewrites through
   * `page.route` needs it, because Playwright never routes a request the worker answers (playwright#1090).
   * `navigationTimeout` raises the `goto` budget for a test that navigates a cold dev server on a loaded host.
   */
  const openAt = (
    viewport: Viewport,
    path: string,
    options: {
      readonly serviceWorkers?: 'allow' | 'block'
      readonly navigationTimeout?: number
      /** Listeners a test attaches before the first request of the page: a request made while it loads is seen too. */
      readonly beforeLoad?: (page: Page) => void
    } = {},
  ) =>
    Effect.promise(async () => {
      const page = await newPage({
        viewport: { width: viewport.width, height: viewport.height },
        reducedMotion: 'reduce',
        colorScheme: viewport.colorScheme ?? 'light',
        hasTouch: viewport.touch ?? false,
        isMobile: viewport.touch ?? false,
        serviceWorkers: options.serviceWorkers ?? 'allow',
      })
      await remember(page)
      page.on('pageerror', error => pageErrors.push(error.message))
      options.beforeLoad?.(page)
      await page.goto(`${ready.url}${path}`, { timeout: options.navigationTimeout ?? navigationTimeout })

      return page
    })
  /** The page's own credential, from the document this server serves: read once, when a test first seeds. */
  const seeds = yield* Effect.cached(
    Effect.promise(async () => {
      const html = await (await fetch(ready.url)).text()
      const token = /<meta name="notrecode-token" content="([^"]+)"/u.exec(html)?.[1]
      if (token === undefined) throw new Error('the dev server serves a page without its token')
      return seedAt({ origin: ready.wsUrl.replace(/^ws/u, 'http'), token })
    }),
  )
  /**
   * One operation on the running server with the page's own rights, before or after a page opened: how a test puts its data
   * in place. `notreCli` starts a whole `notre` for it (seconds): it is for what is about the CLI, and for the operations a
   * page may not call.
   */
  const invoke = (operation: string, input: Schema.Json) => Effect.flatMap(seeds, seed => seed(operation, input))

  // Added last, so it runs first: the pages are open, the server answers and the home is there.
  yield* Effect.addFinalizer(exit =>
    Exit.isSuccess(exit) ? Effect.void : printFailureRecord({ pages: [...contexts].flatMap(context => context.pages()), output, invoke }),
  )

  return { paths, open, openAt, pageErrors, home, invoke }
})

type Session = Effect.Success<ReturnType<typeof openSession>>

/** The file's one dev session, as a service: every test of an `it.layer(SessionLayer(…))` block reads the same one. */
export class DevSession extends Context.Service<DevSession, Session>()('web-testing/DevSession') {}

/**
 * One dev session per file: `it.layer(SessionLayer({ script }), { excludeTestServices: true, timeout: '90 seconds' })` boots
 * the dev server and the browser once (the timeout is the boot's, longer than the project's hook default), the tests in
 * the block share them through `DevSession`, and the layer's scope closes both after the last test.
 */
export const SessionLayer = (options: SessionOptions & { readonly script: string }) =>
  Layer.effect(DevSession, openSession(options.script, options)).pipe(Layer.provideMerge(platform))

/**
 * Chromium's WebMCP switch (Blink runtime feature `WebMCP`; `chrome://flags/#enable-webmcp-testing` in a desktop
 * Chrome): the bundled Chromium 159 then has `document.modelContext` with `getTools` and `executeTool`.
 */
export const webmcpBrowser = ['--enable-blink-features=WebMCP'] as const
