import { Host } from '@notrecode/host'
import { chromium, type Locator, type Page } from '@playwright/test'
import { Effect, Exit, FileSystem, Option, Path, Result, Schema, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { Scratch, ScratchFailure, type ScratchState } from './instance.ts'
import { PageMeta, type PageConnection } from './page-meta.ts'
import { unfoldSettingsTo, writeScreenshotReported } from '@notrecode/web-testing'

/** What a recorded `notre` call printed; the transcript keeps it verbatim after `$ notre …`. */
export interface Recording {
  readonly args: ReadonlyArray<string>
  readonly exitCode: number
  readonly output: string
}

/** Scratch paths and ports differ per run; the recorded transcript names them by role so two runs diff cleanly. */
export const scrub = (state: Pick<ScratchState, 'dir' | 'url' | 'wsUrl'>, text: string) =>
  text
    .replaceAll(state.dir, '<scratch>')
    .replaceAll(state.url, '<web-url>')
    .replaceAll(state.wsUrl, '<ws-url>')
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gu, '<id>')
    .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z/gu, '<time>')
    .replace(/boot \d+ ms/gu, 'boot <n> ms')

/**
 * Runs the real `notre` (`apps/cli/src/main.ts`) on the scratch home, from the empty scratch project, in the sealed
 * environment, and appends `$ notre …`, its output and its exit code to `<evidence>/cli.txt`.
 */
export const notre = Effect.fn('scratch notre')(function* (options: {
  readonly state: ScratchState
  readonly args: ReadonlyArray<string>
  /** `notre --pass-env …`: variables this call also gets (a `secret:ALIAS` the CLI's own kernel resolves), never printed. */
  readonly passed?: Readonly<Record<string, string>> | undefined
}) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const host = yield* Host
  const layout = yield* Scratch.layout
  const env = { ...(yield* Scratch.sealedEnvironment(options.state)), ...options.passed }
  const recording = yield* Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* spawner.spawn(
        ChildProcess.make(host.execPath, [layout.cli, ...options.args], { cwd: options.state.project, env, extendEnv: false, stdin: 'ignore' }),
      )
      const [exitCode, stdout, stderr] = yield* Effect.all(
        [handle.exitCode, Stream.mkString(Stream.decodeText(handle.stdout)), Stream.mkString(Stream.decodeText(handle.stderr))],
        { concurrency: 'unbounded' },
      )

      return { args: options.args, exitCode: Number(exitCode), output: [stdout.trimEnd(), stderr.trimEnd()].filter(part => part !== '').join('\n') }
    }),
  ).pipe(
    Effect.mapError(
      error => new ScratchFailure({ message: `notre ${options.args.join(' ')} could not run: ${error.message}`, hint: 'Run `pnpm install`; then retry.' }),
    ),
  )
  const quoted = options.args.map(arg => (/^[\w./:@=-]+$/u.test(arg) ? arg : `'${arg.replaceAll("'", "'\\''")}'`)).join(' ')
  const entry = `$ notre ${quoted}\n${scrub(options.state, recording.output)}\n[exit ${recording.exitCode}]\n\n`
  yield* fs
    .writeFileString(path.join(options.state.evidence, 'cli.txt'), entry, { flag: 'a' })
    .pipe(
      Effect.mapError(
        error => new ScratchFailure({ message: `could not record to ${options.state.evidence}: ${error.message}`, hint: 'Check the --evidence directory.' }),
      ),
    )

  return recording
})

export const viewports = {
  desktop: { width: 1280, height: 800, touch: false },
  phone: { width: 390, height: 844, touch: true },
} as const
export type ViewportName = keyof typeof viewports

/**
 * The shell's root once its transport authenticated the page (`data-connection`, on the root so a layout without the
 * rail's connection dot still says it); a page that serves itself instead lands on its login screen, with no shell.
 */
export const connectedSelector = '[data-connection="connected"]'

/**
 * The shell once its controls are settled: `plugins.list` answered, so the menu holds every row it will hold. The
 * launchers a plugin adds (`Board`, `Notifications`, `Pair WebMCP`) are drawn above the theme switch and `Settings`, so
 * the rows still arrive for a moment after the page connects and moving the ones below them — a press aimed at
 * `Settings` in the phone's menu while it fills lands on the row that took its place.
 */
export const settledSelector = '[data-plugins="loaded"]'

/**
 * What the page shows while it is not the connected app, read in the same pass as the failed wait.
 */
const pageState = async (page: Page) => {
  const status = await page
    .locator('[data-connection]')
    .getAttribute('data-connection', { timeout: 1_000 })
    .catch(() => undefined)
  if (status !== undefined) return `the page showed its connection ${status}`
  const mounted = await page.evaluate(() => (document.querySelector('#app')?.childElementCount ?? 0) > 0).catch(() => true)
  if (!mounted) return 'the page never rendered the app: #app is empty, so its entry module did not run'
  return `the page showed ${
    (
      await page
        .getByRole('heading')
        .first()
        .innerText()
        .catch(() => '')
    ).slice(0, 120) || 'no connection'
  }`
}

/**
 * What the dev server refused while the page loaded. A page carries Vite's injected client module in `<head>`, ahead of
 * the entry, so a `504 Outdated Optimize Dep` on a pre-bundled dependency stops the entry from ever importing: an empty
 * `#app`, no page error, and a capture that used to sit out its whole timeout with nothing to read.
 */
const servedInvalided = (refused: ReadonlyArray<string> | undefined) =>
  refused === undefined || refused.length === 0
    ? ''
    : `; the dev server answered ${[...new Set(refused)].slice(0, 4).join(', ')}, so its dependency pre-bundle was invalidated`

/**
 * Waits for the app's connection on a page that loaded, then for its controls to settle, and names both sides when
 * either never appears: what was waited for, what the page showed instead, and where to look (the page Chromium kept, or
 * the server's own log).
 */
export const waitConnected = (options: {
  readonly page: Page
  readonly file: string
  readonly log: string | undefined
  /** Test seam: how long a disconnected page keeps a capture waiting. */
  readonly timeoutMs?: number | undefined
  /** What the dev server answered meanwhile; a `504 Outdated Optimize Dep` is why no page boots. */
  readonly refused?: ReadonlyArray<string> | undefined
}) =>
  Effect.mapError(
    Effect.tryPromise({
      try: async () => {
        const timeout = options.timeoutMs ?? 60_000
        try {
          // The root says it on the update after the transport connected; a minute covers a cold Vite transform of the shell.
          await options.page.locator(connectedSelector).waitFor({ state: 'attached', timeout })
          // Its controls only settle once `plugins.list` answered: a step pressed before that aims at rows that move.
          await options.page.locator(settledSelector).waitFor({ state: 'attached', timeout })
        } catch {
          throw new Error(
            `waited ${timeout} ms for ${connectedSelector}, then ${settledSelector}; ${await pageState(options.page)}${servedInvalided(options.refused)}`,
          )
        }
      },
      catch: error => error,
    }),
    error =>
      new ScratchFailure({
        message: `${options.page.url()} never showed the settled, connected app: ${error instanceof Error ? error.message : String(error)}`,
        hint:
          options.log === undefined
            ? `Look at ${options.file}: the page serves itself and did not reach its server, sits on its login screen, or never finished reading its plugins.`
            : `Look at ${options.file}; read ${options.log} for server errors.`,
      }),
  )

/**
 * One interaction before a capture, in the order the flags gave it: visible text (`--click`), a CSS selector
 * (`--select`), a selector and the text typed into it (`--type`), an ARIA role and exact accessible name
 * (`--role tab:Usage`), or one key pressed on whatever has the focus (`--press ArrowDown`). Selector, type and role steps refuse anything but exactly one visible match, searched in the
 * topmost open dialog first.
 */
export type ShotStep =
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'select'; readonly selector: string }
  | { readonly kind: 'type'; readonly selector: string; readonly text: string }
  | { readonly kind: 'role'; readonly role: string; readonly name: string }
  | { readonly kind: 'press'; readonly key: string }
  | { readonly kind: 'storage'; readonly key: string; readonly value: string }

/** The last open dialog in DOM order, the one drawn on top; nothing when none is open. */
const topmostDialog = async (page: Page): Promise<Locator | undefined> => {
  let top: Locator | undefined
  for (const dialog of await page.getByRole('dialog').or(page.getByRole('alertdialog')).all()) if (await dialog.isVisible()) top = dialog
  return top
}

/** The one visible match, or an error saying how many matched (the caller names the step). */
const onlyVisible = async (locator: Locator): Promise<Locator> => {
  // A drawer slides in and a dialog mounts on the update after the click that opens it: wait for one match to show,
  // then count. Counting at once would refuse a step whose target was still sliding in (a phone's Menu drawer).
  await locator
    .first()
    .waitFor({ state: 'visible', timeout: 5_000 })
    .catch(() => undefined)
  const matches: Array<Locator> = []
  for (const element of await locator.all()) if (await element.isVisible()) matches.push(element)
  const [match] = matches
  if (matches.length !== 1 || match === undefined) throw new Error(`matched ${matches.length} visible element(s); expected exactly 1`)
  return match
}

/**
 * The ARIA roles Playwright's `getByRole` accepts (`node_modules/playwright-core/types/types.d.ts`): the flag is user
 * input, so it is decoded against this list rather than cast, and an unknown role names the value the user passed.
 */
const ariaRoles = [
  'alert',
  'alertdialog',
  'application',
  'article',
  'banner',
  'blockquote',
  'button',
  'caption',
  'cell',
  'checkbox',
  'code',
  'columnheader',
  'combobox',
  'complementary',
  'contentinfo',
  'definition',
  'deletion',
  'dialog',
  'directory',
  'document',
  'emphasis',
  'feed',
  'figure',
  'form',
  'generic',
  'grid',
  'gridcell',
  'group',
  'heading',
  'img',
  'insertion',
  'link',
  'list',
  'listbox',
  'listitem',
  'log',
  'main',
  'marquee',
  'math',
  'meter',
  'menu',
  'menubar',
  'menuitem',
  'menuitemcheckbox',
  'menuitemradio',
  'navigation',
  'none',
  'note',
  'option',
  'paragraph',
  'presentation',
  'progressbar',
  'radio',
  'radiogroup',
  'region',
  'row',
  'rowgroup',
  'rowheader',
  'scrollbar',
  'search',
  'searchbox',
  'separator',
  'slider',
  'spinbutton',
  'status',
  'strong',
  'subscript',
  'superscript',
  'switch',
  'tab',
  'table',
  'tablist',
  'tabpanel',
  'term',
  'textbox',
  'time',
  'timer',
  'toolbar',
  'tooltip',
  'tree',
  'treegrid',
  'treeitem',
] as const

const AriaRole = Schema.Literals(ariaRoles)

/** An ARIA role Playwright accepts: the decoded literals are exactly the values `getByRole` takes. */
type Role = Parameters<Page['getByRole']>[0]

/** The role a `--role` step names, or the failure that names the value and points at the list of roles. */
const roleOf = (role: string): Role => {
  const decoded = Schema.decodeUnknownOption(AriaRole)(role)
  if (Option.isNone(decoded))
    throw new ScratchFailure({
      message: `--role '${role}' is not an ARIA role Playwright accepts`,
      hint: 'Pass one of the roles `getByRole` documents (https://playwright.dev/docs/locators#locate-by-role): `button`, `link`, `tab`, `heading`, …',
    })
  return decoded.value
}

/**
 * Clicks one control and, when it declares that it opens a dialog (`aria-haspopup="dialog"`), waits for a dialog that
 * was not drawn before the click: the next step searches the topmost dialog, and Settings mounts its frame from a lazy
 * chunk a moment after the click, so a step that looked at once searched the page under it instead. Bounded: a control
 * that opens a tab rather than its dialog leaves the next step to report what it found.
 */
const clickAndAwaitDialog = async (page: Page, control: Locator): Promise<void> => {
  if ((await control.getAttribute('aria-haspopup')) !== 'dialog') return control.click()
  const before = await page.evaluateHandle(() =>
    [...document.querySelectorAll('[role="dialog"], [role="alertdialog"]')].filter(dialog => dialog.checkVisibility()),
  )
  await control.click()
  await page
    .waitForFunction(
      shown => [...document.querySelectorAll('[role="dialog"], [role="alertdialog"]')].some(dialog => dialog.checkVisibility() && !shown.includes(dialog)),
      before,
      {
        timeout: 30_000,
      },
    )
    .catch(() => undefined)
  await before.dispose()
}

/**
 * What `--click <text>` and `--phone-tap <name>` press: the first visible element whose text or accessible label is
 * exactly that. A phone keeps the desktop sidebar's hidden copy of a thread title before its switcher row, and draws its
 * switcher tabs (Threads) as icons named only by `aria-label`.
 */
const visibleNamed = (page: Page, name: string): Locator =>
  page
    .getByText(name, { exact: true })
    .or(page.getByLabel(name, { exact: true }))
    .filter({ visible: true })
    .first()

/** Runs the ordered steps on one viewport's page; a dialog opened by an earlier step scopes the later ones. */
const runSteps = async (page: Page, steps: ReadonlyArray<ShotStep>): Promise<void> => {
  for (const step of steps) {
    const dialog = await topmostDialog(page)
    const where = dialog === undefined ? '' : ' in the open dialog'
    const label =
      step.kind === 'text'
        ? `--click '${step.text}'`
        : step.kind === 'select'
          ? `--select '${step.selector}'${where}`
          : step.kind === 'type'
            ? `--type '${step.selector}=${step.text}'${where}`
            : step.kind === 'press'
              ? `--press '${step.key}'`
              : step.kind === 'storage'
                ? `--storage '${step.key}=${step.value}'`
                : `--role '${step.role}:${step.name}'${where}`
    try {
      switch (step.kind) {
        case 'text':
          await visibleNamed(page, step.text).click()
          break
        case 'select':
          await clickAndAwaitDialog(page, await onlyVisible(dialog === undefined ? page.locator(step.selector) : dialog.locator(step.selector)))
          break
        // `fill` replaces whatever the field held and fires its input event, so a filter narrows to the typed text and a
        // person's next step (or the shot itself) reads the filtered list, not the whole one.
        case 'type':
          await (await onlyVisible(dialog === undefined ? page.locator(step.selector) : dialog.locator(step.selector))).fill(step.text)
          break
        case 'press':
          await page.keyboard.press(step.key)
          break
        // The page reads a device-kept state once at boot: written, then reloaded, so the next step sees it applied.
        case 'storage':
          await page.evaluate(([key, value]) => globalThis.localStorage.setItem(key, value), [step.key, step.value] as const)
          await page.reload({ waitUntil: 'load' })
          break
        case 'role': {
          const role = roleOf(step.role)
          const target =
            dialog === undefined ? page.getByRole(role, { name: step.name, exact: true }) : dialog.getByRole(role, { name: step.name, exact: true })
          // A phone folds Settings' groups: a row in a folded one is reached the way a person does, by opening its heading.
          if (dialog !== undefined) await unfoldSettingsTo(page, target.first())
          await clickAndAwaitDialog(page, await onlyVisible(target))
          break
        }
      }
    } catch (error) {
      // A refusal this module raised already names what the user passed: never rewrapped, never renamed.
      throw error instanceof ScratchFailure ? error : new Error(`${label}: ${error instanceof Error ? error.message.split('\n')[0] : String(error)}`)
    }
  }
}

/** A capture's steps on a page, and what a text step presses: the shot runs them, tests drive them on a set page. */
export class ShotSteps {
  static readonly run = runSteps
  static readonly visibleNamed = visibleNamed
}

/**
 * One capture's page and where its files go: the local scratch instance's URL and evidence until the remote mode, then
 * the remote page (or the local web app served against a remote transport) with its own evidence directory.
 */
export interface ShootSource {
  readonly url: string
  readonly evidence: string
  /** The server log a failure points at; a remote capture has none on this machine. */
  readonly log: string | undefined
  /** Meta tags to add to a served page that declares no connection of its own. */
  readonly connection?: PageConnection | undefined
}

/**
 * Opens the app in Playwright's Chromium at each viewport, waits for the live connection (and `expect` text when
 * given), and saves a full-page screenshot as `<evidence>/<name>-<viewport>.webp`. One browser for all viewports, closed
 * with the scope.
 */
export const shoot = Effect.fn('scratch shot')(function* (
  options: ShootSource & {
    readonly name: string
    readonly at: string
    readonly expect: string | undefined
    /** Ordered interactions run on every viewport before the shot (and before `expect` is awaited). */
    readonly steps: ReadonlyArray<ShotStep>
    readonly viewports: ReadonlyArray<ViewportName>
    /** Text to tap first on a phone viewport: there the thread list is the `Threads` switcher item, not a sidebar. */
    readonly phoneTap: string | undefined
  },
) {
  const path = yield* Path.Path
  const browser = yield* Effect.acquireRelease(
    Effect.tryPromise({
      try: () => chromium.launch(),
      catch: error =>
        new ScratchFailure({
          message: `Chromium did not start: ${error instanceof Error ? error.message : String(error)}`,
          hint: 'Run `pnpm exec playwright install chromium`, then retry.',
        }),
    }),
    opened => Effect.promise(() => opened.close()),
  )
  const files: Array<string> = []
  for (const name of options.viewports) {
    const viewport = viewports[name]
    const file = path.join(options.evidence, `${options.name}-${name}.webp`)
    /** The page this capture kept when it gave up, and the log beside it: every failure below points at both. */
    const failed = file.replace(/\.webp$/u, '-failed.png')
    const failureHint =
      options.log === undefined
        ? `Look at ${failed}; the remote server’s log is not on this machine.`
        : `Look at ${failed}; read ${options.log} for server errors.`
    /** One Playwright call as an effect: a refusal this module raised keeps its own words, any other names the viewport. */
    const attempt = <A>(call: () => Promise<A>) =>
      Effect.tryPromise({
        try: call,
        catch: error =>
          error instanceof ScratchFailure
            ? error
            : new ScratchFailure({
                message: `${name} screenshot of ${options.at} failed: ${error instanceof Error ? error.message.split('\n')[0] : String(error)}`,
                hint: failureHint,
              }),
      })
    const bytes = yield* Effect.scoped(
      Effect.gen(function* () {
        // The page is the scope's resource, not a `finally`: an interrupted capture closes it at once instead of at the
        // timeout, which is what a Ctrl-C mid-wait asks for.
        const page = yield* Effect.acquireRelease(
          attempt(() =>
            browser.newPage({
              viewport: { width: viewport.width, height: viewport.height },
              reducedMotion: 'reduce',
              hasTouch: viewport.touch,
              isMobile: viewport.touch,
            }),
          ),
          opened => Effect.promise(() => opened.close()),
        )
        const refused: Array<string> = []
        page.on('response', response => {
          if (response.status() >= 500) refused.push(`http ${response.status()} to ${new URL(response.url()).pathname.slice(-50)}`)
        })
        const capture = Effect.gen(function* () {
          const connection = options.connection
          if (connection !== undefined)
            yield* attempt(() =>
              page.route('**/*', async route => {
                if (!route.request().isNavigationRequest()) return route.continue()
                const response = await route.fetch()
                const body = await response.text()
                const type = response.headers()['content-type'] ?? ''
                return route.fulfill({ response, body: type.includes('text/html') ? PageMeta.injectConnectionMeta(body, connection) : body })
              }),
            )
          yield* attempt(() => page.goto(`${options.url}${options.at}`))
          // The wait is an effect of this fiber, not a second runtime inside a promise: its timeout, its refusal and an
          // interrupt all reach this capture, and the page it names is closed by the scope.
          yield* waitConnected({ page, file, log: options.log, refused })
          const phoneTap = options.phoneTap
          if (phoneTap !== undefined && viewport.touch) yield* attempt(() => visibleNamed(page, phoneTap).click())
          yield* attempt(() => runSteps(page, options.steps))
          const expected = options.expect
          if (expected !== undefined) {
            const timeout = 30_000
            const shown = yield* Effect.result(attempt(() => page.getByText(expected).filter({ visible: true }).first().waitFor({ timeout })))
            if (Result.isFailure(shown)) {
              // Playwright's own timeout names its API, not what was asked of this page: name the viewport, the route
              // and the quoted text instead, and say what the page showed, so a connected page with the wrong view is
              // not read as a server connection failure.
              return yield* new ScratchFailure({
                message: `${name} screenshot of ${options.at} never showed '${expected}': waited ${timeout} ms; ${yield* attempt(() => pageState(page))}`,
                hint: failureHint,
              })
            }
          }
          return yield* attempt(() => page.screenshot({ fullPage: true, animations: 'disabled', style: '#foldkit-devtools { display: none }' }))
        })
        return yield* capture.pipe(
          // What the page showed when the capture gave up, failure or interrupt: the first thing to look at.
          Effect.onExit(exit =>
            Exit.isFailure(exit) ? Effect.promise(() => page.screenshot({ path: failed, fullPage: true }).catch(() => undefined)) : Effect.void,
          ),
        )
      }),
    )
    yield* writeScreenshotReported({ file, bytes })
    files.push(file)
  }

  return files
}, Effect.scoped)
