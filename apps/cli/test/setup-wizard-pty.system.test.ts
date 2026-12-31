import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Duration, Effect, FileSystem, Option, Path, Schedule, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { scratch, withScript } from '@notrecode/cli-testing/scratch'
import { spawnPty, type PtySession } from './pty.ts'

/**
 * The interactive `notre setup` wizard on a real terminal (plans/17-verification-debt.md ON2): every pending step offers its
 * action, skip or later with the action first, so Enter takes it; skipping records a step without settling it; the run that
 * ends names the skipped step and the commands that put it back and settle it; and a second run lists what it will not ask
 * again and resumes at the first step still todo.
 *
 * The home is a fresh one with the scripted model (no account, no token spent) and every variable that would point a driver
 * at this machine's own logins set inside it, so no login is detected and no host install decides the walk. The one
 * program on PATH besides `node` is `python3`, which the pty runner spawns.
 *
 * Typing `s` does not skip here: `Prompt.Select` answers the arrows, `j`/`k`, tab and Enter, and beeps at a letter. The
 * skip below is the keyboard path the prompt does offer (down, Enter); binding `s` is a change to
 * the setup row's module (`plugins/plugin-manager/src/cli/setup.ts`), outside this order's own files.
 */

/** The pty merges stdout and stderr and wraps lines itself, so text is compared with its colour gone. */
// A terminal's colour has to match the escape character.
// oxlint-disable-next-line eslint/no-control-regex
const colour = /\u001b\[[0-9;?]*[A-Za-z]/gu
const plain = (text: string) => text.replaceAll(colour, '')

/**
 * Waits for text the terminal printed, with the colour gone: a prompt's frame is bold, its choices underlined and its
 * pointer glyph styled, so the raw stream never carries `Answered by ›` or `❯ Adopt logins` whole.
 */
const waitForPlain = (session: PtySession, needle: string, what: string, timeout: Duration.Input = '60 seconds') =>
  Effect.gen(function* () {
    const found = yield* session
      .text()
      .pipe(Effect.map(plain), Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: seen => seen.includes(needle) }), Effect.timeoutOption(timeout))
    if (Option.isSome(found)) return found.value
    return yield* Effect.fail(new Error(`${what}: the terminal never printed ${JSON.stringify(needle)}; saw: ${plain(yield* session.text()).slice(-2000)}`))
  })

/**
 * The choices one `Prompt.Select` shows, top to bottom, and which one the pointer (the default) starts on: the question
 * line, then one line per choice. Read before the step is answered, so the first frame is the only frame.
 */
const offered = (text: string, question: string) => {
  const shown = plain(text)
  const frame = shown.slice(shown.indexOf(question)).split('\n')
  return frame.slice(1, 4).map(line => ({ title: line.replace(/^\s*(?:❯\s*)?/u, '').trim(), pointed: line.includes('❯') }))
}

/** A run that ends is killed whatever happened: the wizard waits on a person for as long as it is up. */
const term = (session: PtySession) => session.handle.kill({ killSignal: 'SIGKILL' }).pipe(Effect.ignore, Effect.timeoutOption('10 seconds'))

/**
 * The interpreter the pty runner spawns, asked of the `python3` on this process's PATH. Not that `python3` itself: pyenv
 * and asdf put a `#!/usr/bin/env bash` shim first (CircleCI's Ubuntu images do), and the walk's PATH has no `bash`.
 */
const pythonOnPath = Effect.gen(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const handle = yield* spawner.spawn(ChildProcess.make('python3', ['-B', '-c', 'import sys; print(sys.executable)'], { stdin: 'ignore' }))
  const [code, out] = yield* Effect.all([handle.exitCode, Stream.mkString(Stream.decodeText(handle.stdout))], { concurrency: 'unbounded' })
  const executable = out.trim()
  if (Number(code) !== 0 || executable === '') return yield* Effect.fail(new Error('the pty runner spawns python3, which this PATH cannot run'))

  return executable
}).pipe(Effect.scoped)

/**
 * The steps this walk does not need, so it stops after the ones it drives: their own tests settle them. The logins step
 * is skipped because this home has none to adopt — an empty adoption leaves the step pending now (the buffered walk in
 * `setup-presentation.test.ts` covers that line), and `setup-pty.system.test.ts` walks it with fixture CLIs on PATH.
 */
const tail = [
  'ai-accounts/import-dsh',
  'ai-accounts/adopt-logins',
  'harness/recommended-plugins',
  'sessions/session-sources',
  'sessions/import-recent',
  'config/profile',
  'config/own-profile',
  'harness/model-account',
  'harness/serve-web',
].flatMap(step => ['--skip', step])

describe('notre setup on a terminal: the interactive wizard', () => {
  it.live(
    'offers run, skip and later with the default first, takes it on Enter, skips, and resumes at the first step todo',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const script = yield* withScript(dirs, [{ text: ['Setup is done.'] }])
        // A PATH of its own: no official CLI can answer a probe, so nothing outside the scratch home reaches the walk.
        const bin = path.join(dirs.root, 'bin')
        yield* fs.makeDirectory(bin, { recursive: true })
        yield* fs.symlink(globalThis.process.execPath, path.join(bin, 'node'))
        yield* fs.symlink(yield* pythonOnPath, path.join(bin, 'python3'))
        const env = {
          HOME: dirs.home,
          DSH_HOME: path.join(dirs.home, '.dsh'),
          NOTRECODE_HOME: dirs.home,
          NOTRECODE_PROJECT: dirs.project,
          PATH: bin,
          XDG_CONFIG_HOME: path.join(dirs.home, '.config'),
          XDG_DATA_HOME: path.join(dirs.home, '.local', 'share'),
          CLAUDE_CONFIG_DIR: path.join(dirs.home, '.claude'),
          CODEX_HOME: path.join(dirs.home, '.codex'),
          COPILOT_HOME: path.join(dirs.home, '.copilot'),
          VIBE_HOME: path.join(dirs.home, '.vibe'),
          ...script,
        }
        const start = (pidFile: string) =>
          Effect.acquireRelease(spawnPty({ args: ['setup', ...tail], cwd: dirs.project, env, pidFile: path.join(dirs.root, pidFile) }), term)

        const first = yield* start('first.pid')
        // The scripted route already connects a model. Approvals are the first decision still owed.
        yield* waitForPlain(first, 'Later', 'the required approval step shows all three choices')
        assert.deepStrictEqual(offered(yield* first.text(), 'Choose what agents may do unasked?'), [
          { title: 'Set approvals (ask)', pointed: true },
          { title: 'Skip (stop asking)', pointed: false },
          { title: 'Later', pointed: false },
        ])
        // A required step skipped from the keyboard stops the walk asking, and the run records it as skipped.
        yield* first.type('\u001b[B\r')
        yield* waitForPlain(first, 'skipped (notre setup --unskip harness/approvals offers it again)', 'the step was skipped, not settled')

        // "Later" is the third choice, two arrows down: the step is left and comes back on the next run.
        yield* waitForPlain(first, 'Explain this project?', 'the optional first thread is offered')
        yield* first.type('\u001b[B\u001b[B\r')
        yield* waitForPlain(first, 'left for later', 'Later leaves the step for the next run')

        // What ended: the skipped required step still fails the run, and the end names it with both commands that act on
        // it — the one that offers it again, and the step's own.
        yield* waitForPlain(first, 'for the whole list', 'the run ended with its one next step')
        const ended = plain(yield* first.text())
        assert.include(ended, 'setup is not complete: 1 required step left', 'the skipped step is still owed')
        assert.include(ended, 'Do the next one: notre setup --unskip harness/approvals.', 'the skipped step is named at the end')
        assert.include(ended, "the step's own action is `notre config set approvals.mode ask`", 'and the command that settles it')
        assert.isTrue(Option.isSome(yield* first.exitWithin('60 seconds')), 'the run ended')

        // A second run lists what it will not ask again — done and skipped — and resumes at the first step still todo.
        const second = yield* start('second.pid')
        yield* waitForPlain(second, 'Explain this project?', 'the second run resumes at the step left for later')
        const resumed = plain(yield* second.text())
        assert.include(resumed, '✓ Add an account', 'a step already done is listed, not asked again')
        assert.include(resumed, '↷ Choose what agents may do unasked (skipped)', 'a skipped step is listed as skipped')
        assert.notInclude(resumed, 'Pick a default model?', 'the step the first run settled is not asked again')
        assert.isBelow(
          resumed.indexOf('↷ Choose what agents may do unasked (skipped)'),
          resumed.indexOf('Explain this project?'),
          'the list of steps that need nothing comes before the first question',
        )
        // Enter picks the action and then its scripted route; no real provider can be charged.
        yield* second.type('\r')
        yield* waitForPlain(second, 'Answered by ›', 'the first task asks which route should answer')
        assert.include(plain(yield* second.text()), '❯ Explain this project', 'Enter selects the first task')
        yield* second.type('\r')
        yield* waitForPlain(second, '✓ Explain this project', 'Enter started the first task on the scripted route')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    180_000,
  )
})
