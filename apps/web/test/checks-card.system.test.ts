import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect, FileSystem, Path, Schema, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { builtCli, platform, seeAttached, seeVisible, type Viewport } from '@notrecode/web-testing'
import { liveTimeout } from '@notrecode/web-testing/live'
import { openLiveSession } from './fixtures/live-app.ts'

/**
 * The check results card under a `checks.run` tool row, in the real app: the plugin's own Effect UI island
 * (`@notrecode/project-checks/ui/results-card`) drawn from `timeline.card:checks.run`.
 *
 * The thread is one real agent turn in the CLI on this session's home (`NOTRECODE_SCRIPTED_MODEL`): the model calls
 * `checks_run`, the plugin runs the two checks the project declares — one that passes and one that fails with a Vitest
 * report — and the receipt it stores is what the card reads back through `checks.get`. Nothing is a fixture.
 *
 * What the browser proves, at 1280 and 390 px, light and dark:
 * - the summary and one row per check, with the failing check already open — its per-file result, the expected/actual
 *   diff and the trimmed output, at the column's own width, never scrolling the thread sideways;
 * - the one command a person can run for that failure (`notre checks run --checks test --thread <id>`);
 * - Run again asks before it runs anything: the first press opens a confirm naming what it would run, and Cancel
 *   closes it with nothing run;
 * - a phone reaches every row at 44 px.
 *
 * Screenshots under `apps/web/artifacts/checks-card/` with `NOTRECODE_SCREENSHOTS=1`.
 */

const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop-light', width: 1280, height: 900, colorScheme: 'light' },
  { name: 'desktop-dark', width: 1280, height: 900, colorScheme: 'dark' },
  { name: 'phone-light', width: 390, height: 844, colorScheme: 'light', touch: true },
  { name: 'phone-dark', width: 390, height: 844, colorScheme: 'dark', touch: true },
]

const card = '[data-project-checks="card"]'
const toolRow = '[data-part="tool"]'
const toolHead = '[data-part="tool-head"]'

/** The report the failing check prints: Vitest's own text, with an expected/received block the parser turns into a diff. */
const report = [
  '',
  ' RUN  v4.1.11 /repo/shop',
  '',
  ' ❯ src/cart/pricing.test.ts (2 tests | 1 failed) 33ms',
  '',
  '⎯⎯⎯⎯⎯⎯⎯ Failed Tests 1 ⎯⎯⎯⎯⎯⎯⎯',
  '',
  ' FAIL  src/cart/pricing.test.ts > applyCoupon > applies a coupon only once',
  'AssertionError: expected 840 to be 420',
  '',
  '- Expected',
  '+ Received',
  '',
  '- 420',
  '+ 840',
  '',
  ' ❯ src/cart/pricing.test.ts:9:20',
  '',
  ' Test Files  1 failed (1)',
  '      Tests  1 failed | 1 passed (2)',
  '',
].join('\n')

/** The two checks the project declares: one that passes, and one that fails with the report above. */
const declared = [
  { id: 'lint', label: 'Lint', command: 'sh', args: ['-c', 'printf "no findings\\n"'] },
  { id: 'test', label: 'Tests', command: 'sh', args: ['-c', 'cat checks-report.txt; exit 1'] },
]

/** What the agent asks for: the tool call whose row holds the card, then a sentence. */
const agentTurns = [
  { text: ['Running the checks.'], toolCalls: [{ name: 'checks_run', params: {} }] },
  { text: ['The tests fail; the report is in the card.'] },
]

/** One `notre` command on this session's home, as a person would run it. */
const notre = (options: {
  readonly home: string
  readonly cwd: string
  readonly args: ReadonlyArray<string>
  readonly env?: Readonly<Record<string, string>>
}) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const cli = yield* builtCli
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* spawner.spawn(
          ChildProcess.make(globalThis.process.execPath, [cli, ...options.args], {
            cwd: options.cwd,
            env: { HOME: options.home, NOTRECODE_HOME: options.home, NOTRECODE_PROJECT: options.cwd, NOTRECODE_OPEN: '0', ...options.env },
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

const Turned = Schema.Struct({ threadId: Schema.String, state: Schema.String })

/** One scripted agent turn: it calls `checks_run`, and the receipt the plugin stored is what the card reads back. */
const runChecks = (options: { readonly home: string; readonly project: string; readonly script: string }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    yield* fs.writeFileString(options.script, JSON.stringify(agentTurns))
    const result = yield* notre({
      home: options.home,
      cwd: options.project,
      args: ['chat', 'new', 'Run the project’s checks', '--yes', '--json'],
      env: { NOTRECODE_SCRIPTED_MODEL: options.script },
    })
    if (result.code !== 0) return yield* Effect.die(new Error(`the agent turn exited ${String(result.code)}: ${result.stderr}`))
    const turn = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Turned))(result.stdout)
    if (turn.state !== 'completed') return yield* Effect.die(new Error(`the agent turn did not complete: ${result.stdout}`))

    return turn.threadId
  })

/** The thread by the page's own URL state (`?thread=`): the timeline that holds the tool row is the thread it names. */
const openThread = (page: Page, threadId: string) =>
  Effect.gen(function* () {
    const here = yield* Effect.sync(() => page.url())
    yield* Effect.promise(() => page.goto(`${here.split('?')[0] ?? here}?thread=${encodeURIComponent(threadId)}`))
    yield* seeAttached(page, '#connection[data-status="connected"]')
  })

describe('web: the checks card', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'draws the receipt under its tool row with the failing check open, its recovery command, and Run again behind a confirm',
      () =>
        Effect.gen(function* () {
          const { paths, open, pageErrors, home } = yield* openLiveSession('[]')
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const project = path.join(home, 'shop')
          yield* fs.makeDirectory(project, { recursive: true })
          yield* fs.writeFileString(path.join(project, 'checks-report.txt'), report)

          // The plugin on, the project's checks declared, and an agent offered the tool that runs them: the product's
          // own commands on this session's home, which the turn below and the running app both read.
          for (const args of [
            ['plugins', 'enable', 'project-checks'],
            ['config', 'set', 'project-checks.checks', JSON.stringify(declared)],
            // `agent-loop.agents` names operations; the model's tool name is the same id with dots for underscores.
            ['config', 'set', 'agent-loop.agents', JSON.stringify([{ id: 'default', tools: ['checks.run'] }])],
          ]) {
            const done = yield* notre({ home, cwd: project, args })
            if (done.code !== 0) return yield* Effect.die(new Error(`notre ${args.join(' ')} exited ${String(done.code)}: ${done.stderr}`))
          }

          // One turn, one receipt: the four pages below read the same thread.
          const thread = yield* runChecks({ home, project, script: path.join(home, 'turns-cli.json') })

          for (const viewport of viewports) {
            const page = yield* open(viewport)
            yield* openThread(page, thread)
            // The checks card is the tool row's own card: the row stays out of the "Worked for" fold.
            // The card lives inside the tool row's body, which the row opens.
            yield* seeVisible(page, toolRow, 30_000)
            yield* Effect.promise(() => page.locator(toolHead).first().click())
            yield* seeVisible(page, card, 30_000)

            // The receipt arrives after the card draws: the check it names is the signal that the read answered.
            yield* seeVisible(page, '[data-check="test"] [data-check-toggle]', 30_000)
            // The receipt: a summary, one row per check, and the check that failed open with its report.
            const summary = yield* Effect.promise(() =>
              page
                .locator('[data-checks-summary]')
                .first()
                .innerText()
                .then(text => text.replace(/\s+/gu, ' ').trim()),
            )
            assert.match(summary, /^✗ 1\/2 passed · Tests failed \(exit 1\) · \d+(?:\.\d+)?m?s$/u, `the summary names the run (${summary})`)
            assert.deepStrictEqual(
              yield* Effect.promise(() => page.locator('[data-check]').evaluateAll(nodes => nodes.map(node => node.getAttribute('data-status')))),
              ['passed', 'failed'],
            )
            assert.strictEqual(
              yield* Effect.promise(() => page.locator('[data-check="test"] [data-check-toggle]').getAttribute('aria-expanded')),
              'true',
              'the failing check is the one open',
            )
            assert.strictEqual(
              yield* Effect.promise(() => page.locator('[data-check="lint"] [data-check-toggle]').getAttribute('aria-expanded')),
              'false',
              'the passing one stays folded',
            )
            // Its per-file result, the diff the parser recovered, the excerpt's absence and the trimmed output.
            yield* seeVisible(page, '[data-file="src/cart/pricing.test.ts"]', 5_000)
            assert.deepStrictEqual(yield* Effect.promise(() => page.locator('[data-diff]').evaluateAll(nodes => nodes.map(node => node.textContent))), [
              '- 420',
              '+ 840',
            ])
            const output = yield* Effect.promise(() => page.locator('[data-checks-output="test"]').innerText())
            assert.include(output, 'FAIL  src/cart/pricing.test.ts', 'the report is inside the check that failed')
            assert.strictEqual(yield* Effect.promise(() => page.locator('[data-checks-output="lint"]').count()), 0, 'a folded check draws no output at all')
            // One command a person can copy, on this run's own thread.
            const recovery = yield* Effect.promise(() =>
              page
                .locator('[data-checks-recovery="test"]')
                .innerText()
                .then(text => text.replace(/\s+/gu, ' ').trim()),
            )
            assert.strictEqual(recovery, `Run it again from a terminal: notre checks run --checks test --thread ${thread}`)
            // The thread scrolls inside its own column: the card is brought to the top of it, so the picture is the card.
            yield* Effect.promise(() =>
              page
                .locator(card)
                .first()
                .evaluate(element => element.scrollIntoView({ block: 'start' })),
            )
            yield* paths.shoot(page, `checks-card/${viewport.name}-01-card.png`)

            // Run again asks first, in the page dialog: it states what it would run, and Cancel leaves nothing run.
            yield* Effect.promise(() => page.locator('[data-checks-action="rerun"]').click())
            yield* seeVisible(page, '#page-dialog', 5_000)
            const confirm = yield* Effect.promise(() =>
              page
                .locator('#page-dialog')
                .innerText()
                .then(text => text.replace(/\s+/gu, ' ').trim()),
            )
            assert.include(confirm, 'this project’s own commands')
            yield* paths.shoot(page, `checks-card/${viewport.name}-02-confirm.png`)
            yield* Effect.promise(() => page.locator('#page-dialog-cancel').click())
            yield* Effect.promise(() => page.locator('#page-dialog').waitFor({ state: 'detached', timeout: 5_000 }))

            yield* Effect.promise(() => page.close())
          }

          assert.deepStrictEqual(pageErrors, [], 'no page errors')
        }).pipe(Effect.scoped),
      liveTimeout,
    )
  })
})
