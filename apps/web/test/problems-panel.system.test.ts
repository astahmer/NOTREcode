import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect, FileSystem, Path, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { builtCli, fill, openSession, platform, press, pressKey, seeVisible, text, type Viewport } from '@notrecode/web-testing'

/**
 * The Problems panel on the real dev app, at 1280 and 390 px: a thread writes two files, one with an error and one with a
 * warning, and the panel — opened from the palette — draws the diagnostics the language server answered for them, grouped
 * by file, without a typecheck anywhere. The palette offers the panel only while a thread is in view, and binds it to that
 * thread (owner round 28: it used to open with no thread).
 *
 * The language server is `plugins/code-intel/test/fixtures/fake-lsp.mjs`, the fixture the code-intel tests use, spawned by
 * `code-intel.servers` on the session's own home. Its root is a scratch project, so nothing here touches the checkout. The
 * page opens on the thread (`?thread=<thread>`), so the palette's Open Problems binds the panel to it.
 *
 * Screenshots under `apps/web/artifacts/` (desktop and phone) with `NOTRECODE_SCREENSHOTS=1`.
 */

const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 900 },
  { name: 'phone', width: 390, height: 844, touch: true },
]

const modKey = globalThis.process?.platform === 'darwin' ? 'Meta' : 'Control'

const prompt = 'Write the two files'

/**
 * `src/a.ts` as the turn writes it, and as this test rewrites it between the two captures: the error moves down a line,
 * so the refreshed row is only on screen if Refresh read the workspace again.
 */
const wroteA = 'const a = BOOM\n'
const rewrittenA = '// moved down one line\nconst a = BOOM\n'

/** One turn writes both files; the fixture server reports `BOOM` as an error and `warn` as a warning. */
const script = JSON.stringify([
  {
    match: prompt,
    toolCalls: [
      { name: 'fs_write', params: { path: 'src/a.ts', content: wroteA } },
      { name: 'fs_write', params: { path: 'src/b.ts', content: 'warn here\nconst b = 1\n' } },
    ],
  },
  { match: prompt, text: ['Both files are written.'] },
])

const fakeLsp = `${import.meta.dirname}/../../../plugins/code-intel/test/fixtures/fake-lsp.mjs`

/** One `notre` command on the session's home: the same installation the browser drives. */
const notre = (options: { readonly home: string; readonly args: ReadonlyArray<string> }) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const cli = yield* builtCli
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* spawner.spawn(
          ChildProcess.make(globalThis.process.execPath, [cli, ...options.args], {
            cwd: options.home,
            env: { HOME: options.home, NOTRECODE_HOME: options.home },
            extendEnv: false,
            stdin: 'ignore',
          }),
        )
        const [code, stdout, stderr] = yield* Effect.all(
          [handle.exitCode, handle.stdout.pipe(Stream.decodeText, Stream.mkString), handle.stderr.pipe(Stream.decodeText, Stream.mkString)],
          { concurrency: 'unbounded' },
        )

        return { code: Number(code), stdout, stderr }
      }),
    )
  })

/** A command that must work: anything else is the environment, not the behavior under test. */
const works = (options: { readonly home: string; readonly args: ReadonlyArray<string> }) =>
  Effect.flatMap(notre(options), result =>
    result.code === 0
      ? Effect.succeed(result.stdout)
      : Effect.die(new Error(`notre ${options.args.join(' ')} exited ${result.code}: ${result.stdout}${result.stderr}`)),
  )

/** The palette, open and holding one row: a cold dev server answers the shortcut only once its shell is up. */
const paletteWith = (page: Page, row: { readonly query: string; readonly value: string }) =>
  Effect.gen(function* () {
    const selector = `#palette-list [data-value="${row.value}"]`
    for (let attempt = 0; attempt < 3; attempt += 1) {
      // ⌘K closes a sheet that is already open, so it is only pressed when the input is gone.
      if (!(yield* attachedWithin(page, '#palette-input', 20_000))) {
        yield* pressKey(page, `${modKey}+k`)
        continue
      }
      yield* fill(page, '#palette-input', row.query)
      if (yield* attachedWithin(page, selector, 20_000)) return selector
    }
    yield* seeVisible(page, selector, 60_000)

    return selector
  })

/** Waits for an element to be drawn, bounded: a step that never arrives names its selector. */
const attachedWithin = (page: Page, selector: string, timeout: number) =>
  Effect.promise(() =>
    page
      .locator(selector)
      .first()
      .waitFor({ state: 'attached', timeout })
      .then(
        () => true,
        () => false,
      ),
  )

/** The panel, from the palette: a plugin-contributed kind is opened through the generic panel opener. */
const openProblems = (page: Page) =>
  Effect.gen(function* () {
    const selector = yield* paletteWith(page, { query: 'Open Problems', value: 'action:panel.open:problems' })
    yield* Effect.promise(() => page.locator(selector).first().click())
    yield* seeVisible(page, '#problems-panel', 60_000)
  })

/** A phone lifts every control to the 44 px touch target (`button-classes.ts`, `press.phone`). */
const seeTouchTarget = (page: Page, selector: string) =>
  Effect.gen(function* () {
    const box = yield* Effect.promise(() => page.locator(selector).first().boundingBox())
    assert.isNotNull(box, `${selector} is drawn before it is measured`)
    assert.isAtLeast(box.height, 44, `${selector} keeps a 44 px target on a phone (height ${box.height})`)
    assert.isAtLeast(box.width, 44, `${selector} keeps a 44 px target on a phone (width ${box.width})`)
  })

const inFile = (file: string, severity: string) => `[data-problems-file="${file}"] [data-problem-severity="${severity}"]`

const clickOn = (page: Page, selector: string) => Effect.promise(() => page.locator(selector).first().click())

/** A row's words on one line: the browser's `innerText` breaks a flex row into a line per span. */
const lineOf = (page: Page, selector: string) => Effect.map(text(page, selector), shown => shown.replace(/\s+/gu, ' ').trim())

/** Waits for the row at `selector` to read `wanted`, bounded: a read that never lands names the words it missed. */
const seeLine = (page: Page, selector: string, wanted: string) =>
  Effect.promise(() => page.locator(selector, { hasText: wanted }).first().waitFor({ state: 'visible', timeout: 60_000 }))

describe('Problems panel', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'a thread that writes two files lists its diagnostics grouped by file, and Refresh reads them again',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const scratch = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-problems-' })
          const project = path.join(scratch, 'project')
          yield* fs.makeDirectory(project, { recursive: true })

          const { paths, open, pageErrors, home } = yield* openSession(script, {
            devArgs: ['--project', project],
            // `code-intel` is off by default; with a project it decorates the file tools the agent writes through.
            env: { NOTRECODE_WEB_ENABLE: 'code-intel' },
          })

          // The session's agent may write files (the dev agent offers the demo tools only), and the language server is
          // the code-intel fixture: two settings on this installation, no dev-only switch.
          yield* works({ home, args: ['config', 'set', 'agent-loop.agents', JSON.stringify([{ id: 'default', tools: ['fs.write'] }])] })
          // Edits land without an approval, which the dev app's default (`ask`) would park the run on; shells still ask.
          yield* works({ home, args: ['config', 'set', 'approvals.mode', 'auto-edit'] })
          yield* works({
            home,
            args: [
              'config',
              'set',
              'code-intel.servers',
              JSON.stringify([{ language: 'typescript', extensions: ['.ts'], command: [globalThis.process.execPath, fakeLsp] }]),
            ],
          })

          // One turn writes the two files, once: every viewport then reads the same thread, so neither waits for a
          // second model turn nor writes over a file it would first have to read.
          const { thread, origin } = yield* Effect.gen(function* () {
            const first = yield* open(viewports[0]!)
            yield* fill(first, '#message-draft', prompt)
            yield* press(first, '#message-draft', 'Enter')
            // The run control is a screen-reader line (`aria-live`), so it is attached rather than visible.
            assert.isTrue(yield* attachedWithin(first, '#run-state[data-state="completed"]', 90_000), 'the turn settled')
            // The turn's two writes landed in the scratch project, which is the workspace the panel resolves paths in.
            for (const file of ['src/a.ts', 'src/b.ts'])
              assert.isTrue(yield* fs.exists(path.join(project, file)), `the turn wrote ${file} into the scratch project`)
            // The thread the run belongs to, from the address bar the app wrote: the panel's own parameter carries it.
            const opened = yield* Effect.promise(async () => new URL(first.url()))
            assert.notStrictEqual(opened.searchParams.get('thread') ?? '', '', 'the run happened in a thread')
            yield* Effect.promise(() => first.close())

            return { thread: opened.searchParams.get('thread') ?? '', origin: opened.origin }
          })

          for (const viewport of viewports) {
            const page = yield* open(viewport)
            // The thread in view: the palette offers Problems only bound to a focused thread, and fills it in.
            yield* Effect.promise(() => page.goto(`${origin}/?thread=${encodeURIComponent(thread)}`))
            yield* Effect.promise(() => page.locator('#connection[data-status="connected"]').waitFor({ state: 'attached', timeout: 60_000 }))

            yield* openProblems(page)
            // One folding group per file the thread wrote, each row with its severity, its message and its position.
            yield* seeVisible(page, '[data-problems-file="src/a.ts"]', 60_000)
            yield* seeVisible(page, inFile('src/a.ts', 'error'), 60_000)
            yield* seeVisible(page, inFile('src/b.ts', 'warning'), 60_000)
            assert.strictEqual(yield* lineOf(page, inFile('src/a.ts', 'error')), 'error: boom here Ln 1, Col 1')
            assert.strictEqual(yield* lineOf(page, inFile('src/b.ts', 'warning')), 'warning: warning here Ln 1, Col 3')
            assert.strictEqual(yield* lineOf(page, '#problems-panel [data-panel-count]'), '2')
            yield* paths.shoot(page, `${viewport.name}-problems-01-grouped.png`)

            if (viewport.touch === true) yield* seeTouchTarget(page, '[data-problems-action="refresh"]')

            // The workspace changes under the panel: the next capture's row is only on screen if Refresh re-read the file.
            yield* fs.writeFileString(path.join(project, 'src/a.ts'), rewrittenA)

            // Refresh re-reads: the rows leave while the read runs and come back, without a reload.
            yield* clickOn(page, '[data-problems-action="refresh"]')
            yield* seeLine(page, inFile('src/a.ts', 'error'), 'Ln 2, Col 1')
            assert.strictEqual(yield* lineOf(page, inFile('src/a.ts', 'error')), 'error: boom here Ln 2, Col 1')
            yield* paths.shoot(page, `${viewport.name}-problems-02-refreshed.png`)

            // Back to what the turn wrote: the next viewport starts from the same workspace, not from the rewrite.
            yield* fs.writeFileString(path.join(project, 'src/a.ts'), wroteA)

            yield* Effect.promise(() => page.close())
          }

          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      // Boots the dev server (Vite + runtime), runs one turn, and waits on a language server for two files, twice, in
      // two viewports: the first palette open also waits for Vite to transform the island chunk on a cold cache.
      240_000,
    )
  })
})
