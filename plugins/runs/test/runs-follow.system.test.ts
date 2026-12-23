import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Config, Deferred, Effect, FileSystem, Option, Path, Queue, Ref, Schema, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { checkout } from '@notrecode/cli-testing/checkout'
import { scrub, writeRecording } from '@notrecode/cli-testing/scrub'
import { builtCli } from '@notrecode/cli-testing/served'

interface Spawned {
  readonly stdout: string
  readonly stderr: string
  readonly exitCode: number
}

/**
 * `notre` as a real process. What `runs follow` adds is only worth anything across the process boundary — one process
 * follows a run another process started and a third approves — so this file spawns the built CLI instead of
 * calling `runCli` in-process.
 */
const notre = (options: { readonly args: ReadonlyArray<string>; readonly env: Record<string, string> }) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const { root: project } = yield* checkout
    const cli = yield* builtCli
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const child = yield* spawner.spawn(
          ChildProcess.make(process.execPath, [cli, ...options.args], {
            cwd: project,
            env: options.env,
            extendEnv: true,
            stdin: Stream.empty,
          }),
        )
        const [stdout, stderr, exitCode] = yield* Effect.all(
          [Stream.mkString(Stream.decodeText(child.stdout)), Stream.mkString(Stream.decodeText(child.stderr)), child.exitCode],
          { concurrency: 'unbounded' },
        )

        return { stdout, stderr, exitCode: Number(exitCode) } satisfies Spawned
      }),
    )
  })

/** A `notre` still running: every line it printed, the next one it prints, its stderr so far, and its exit code. */
interface Running {
  readonly lines: Ref.Ref<ReadonlyArray<string>>
  readonly printed: Queue.Queue<string>
  readonly stderr: Ref.Ref<string>
  readonly exitCode: Deferred.Deferred<number>
}

const start = (options: { readonly args: ReadonlyArray<string>; readonly env: Record<string, string> }) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const { root: project } = yield* checkout
    const cli = yield* builtCli
    const child = yield* spawner.spawn(
      ChildProcess.make(process.execPath, [cli, ...options.args], {
        cwd: project,
        env: options.env,
        extendEnv: true,
        stdin: Stream.empty,
      }),
    )
    const running: Running = {
      lines: yield* Ref.make<ReadonlyArray<string>>([]),
      printed: yield* Queue.unbounded<string>(),
      stderr: yield* Ref.make(''),
      exitCode: yield* Deferred.make<number>(),
    }
    yield* Effect.forkScoped(
      Stream.decodeText(child.stdout).pipe(
        Stream.splitLines,
        Stream.runForEach(line =>
          Effect.andThen(
            Ref.update(running.lines, lines => [...lines, line]),
            Queue.offer(running.printed, line),
          ),
        ),
      ),
    )
    yield* Effect.forkScoped(
      Stream.decodeText(child.stderr).pipe(
        Stream.runFold(
          () => '',
          (text, chunk) => text + chunk,
        ),
        Effect.flatMap(text => Ref.set(running.stderr, text)),
      ),
    )
    yield* Effect.forkScoped(child.exitCode.pipe(Effect.flatMap(code => Deferred.succeed(running.exitCode, Number(code)))))

    return running
  })

/**
 * The next line the command printed. A command that exits first fails with what it said instead (a command the build
 * does not have refuses and leaves), and one that neither prints nor exits fails by name rather than out of the budget.
 */
const next = (running: Running, what: string) =>
  Effect.raceFirst(
    Queue.take(running.printed).pipe(Effect.map(line => ({ _tag: 'Line' as const, line }))),
    Deferred.await(running.exitCode).pipe(Effect.map(code => ({ _tag: 'Exit' as const, code }))),
  ).pipe(
    Effect.flatMap((arrived): Effect.Effect<string> =>
      arrived._tag === 'Line'
        ? Effect.succeed(arrived.line)
        : Effect.flatMap(Ref.get(running.stderr), stderr => Effect.die(new Error(`${what} exited ${arrived.code} before printing a line:\n${stderr}`))),
    ),
    Effect.timeoutOption('20 seconds'),
    Effect.map(options => Option.getOrElse(options, () => assert.fail(`${what} printed nothing within 20 s`))),
  )

/** How the command ended, waiting as long as the scenario allows: a follow that never exits fails by name. */
const ended = (running: Running, what: string) =>
  Deferred.await(running.exitCode).pipe(
    Effect.timeoutOption('30 seconds'),
    Effect.flatMap(options =>
      Option.isNone(options)
        ? Effect.flatMap(Ref.get(running.lines), lines => Effect.die(new Error(`${what} did not exit within 30 s; it printed ${JSON.stringify(lines)}`)))
        : Effect.succeed(options.value),
    ),
  )

const workspace = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-runs-follow-' }))
  const home = path.join(root, 'home')
  const project = path.join(root, 'project')
  yield* fs.makeDirectory(home, { recursive: true })
  yield* fs.makeDirectory(project, { recursive: true })
  /**
   * One shell call that waits for approval, scripted on `match` rather than position: the process that resumes the parked
   * run reads this file afresh, and a flat script would hand it the tool call it already answered — parking it again.
   */
  const turns = path.join(project, 'turns.json')
  yield* fs.writeFileString(
    turns,
    JSON.stringify([
      { match: 'echo', toolCalls: [{ name: 'shell_run', params: { command: 'echo followed' } }] },
      { match: 'echo', text: ['Done.'] },
    ]),
  )

  const env = { NOTRECODE_HOME: home, NOTRECODE_PROJECT: project, NOTRECODE_SCRIPTED_MODEL: turns }
  return { home, project, turns, env }
})

const RunRow = Schema.Struct({ runId: Schema.String, kind: Schema.String, state: Schema.String, reason: Schema.NullOr(Schema.String) })

/** The one parked run, as `runs list --json` prints it: `--state` keeps an older settled run from answering instead. */
const parkedRun = (printed: Spawned) => {
  const rows = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(RunRow)))(printed.stdout)
  const [row] = rows
  return row === undefined ? assert.fail(`no parked run was listed: ${printed.stdout}${printed.stderr}`) : row
}

const listed = (env: Record<string, string>, state: string) => notre({ args: ['runs', 'list', '--json', '--state', state], env })

/**
 * Starts the scripted turn and lets it park: with stdin a pipe and no `--yes` the CLI refuses the approval it needs and
 * the run waits for one, which is the state a follow and a stop exist for.
 */
const park = (dirs: { readonly env: Record<string, string> }) =>
  Effect.gen(function* () {
    const refused = yield* notre({ args: ['-p', 'run the echo'], env: dirs.env })
    assert.strictEqual(refused.exitCode, 1, refused.stderr)
    assert.include(refused.stderr, 'notre runs approve', `the refusal names the way out: ${refused.stderr}`)
    const run = parkedRun(yield* listed(dirs.env, 'waitingApproval'))

    assert.strictEqual(run.state, 'waitingApproval')
    return { run, refused }
  })

describe('notre runs follow and notre runs stop', () => {
  it.live(
    'follow streams a parked run and exits 0 when another process approves it',
    () =>
      Effect.gen(function* () {
        const dirs = yield* workspace
        const { run } = yield* park(dirs)
        // The 8-character prefix `runs list` shows: `runs.get` resolves it, so a follow needs no copy of the full id.
        const following = yield* start({ args: ['runs', 'follow', run.runId.slice(0, 8)], env: dirs.env })
        const first = yield* next(following, '`notre runs follow`')
        assert.include(first, 'waitingApproval', `the parked state is the first thing it prints: ${first}`)

        const approved = yield* notre({ args: ['runs', 'approve', run.runId, '--yes'], env: dirs.env })
        assert.isTrue(approved.stdout.startsWith('approved'), approved.stdout)

        assert.strictEqual(yield* ended(following, 'follow'), 0)
        const lines = yield* Ref.get(following.lines)
        assert.isTrue(
          lines.some(line => line.includes('completed')),
          `the stream ends with the run's final state: ${JSON.stringify(lines)}`,
        )
        assert.include(yield* Ref.get(following.stderr), 'completed')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Six `notre` processes from source, plus the runs journal's 1 s cross-process poll.
    90_000,
  )

  it.live(
    'stop refuses where nobody can be asked, and --yes cancels the run',
    () =>
      Effect.gen(function* () {
        const dirs = yield* workspace
        const { run } = yield* park(dirs)

        const refused = yield* notre({ args: ['runs', 'stop', run.runId], env: dirs.env })
        assert.notStrictEqual(refused.exitCode, 0, refused.stdout)
        assert.include(refused.stderr, 'but nobody can be asked on a pipe', refused.stderr)
        assert.include(refused.stderr, 'Pass --yes', `the refusal names the flag that answers it: ${refused.stderr}`)
        assert.strictEqual(parkedRun(yield* listed(dirs.env, 'waitingApproval')).runId, run.runId, 'a refused stop changes nothing')

        const stopped = yield* notre({ args: ['runs', 'stop', run.runId, '--yes'], env: dirs.env })
        assert.strictEqual(stopped.exitCode, 0, stopped.stderr)
        assert.strictEqual(parkedRun(yield* listed(dirs.env, 'cancelled')).runId, run.runId)

        // Idempotent, and it says so instead of cancelling a run that already ended.
        const again = yield* notre({ args: ['runs', 'stop', run.runId, '--yes'], env: dirs.env })
        assert.strictEqual(again.exitCode, 0, again.stderr)
        assert.include(again.stdout, 'nothing to stop')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    60_000,
  )

  it.live(
    'the recorded transcript: following a run to its approved end, a refused stop, a --yes stop',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const dirs = yield* workspace
        const first = yield* park(dirs)
        const following = yield* start({ args: ['runs', 'follow', first.run.runId], env: dirs.env })
        yield* next(following, '`notre runs follow`')
        const approved = yield* notre({ args: ['runs', 'approve', first.run.runId, '--yes'], env: dirs.env })
        yield* ended(following, 'follow')
        const followed = yield* Ref.get(following.lines)
        const second = yield* park(dirs)
        const refusedStop = yield* notre({ args: ['runs', 'stop', second.run.runId], env: dirs.env })
        const stopped = yield* notre({ args: ['runs', 'stop', second.run.runId, '--yes'], env: dirs.env })

        /** One recorded command: its `$` line, then what it wrote on stdout and stderr in that order. */
        const recorded = (command: string, result: Spawned) =>
          [`$ ${command}`, ...[result.stdout, result.stderr].map(text => text.trimEnd()).filter(text => text.length > 0)].join('\n')
        const text = [
          recorded('NOTRECODE_HOME=<scratch> notre -p "run the echo"   # the shell call parks: stdin is a pipe', first.refused),
          `$ NOTRECODE_HOME=<scratch> notre runs follow <run>\n${followed.join('\n')}`,
          recorded('NOTRECODE_HOME=<scratch> notre runs approve <run> --yes   # in another terminal', approved),
          recorded('NOTRECODE_HOME=<scratch> notre runs stop <run>', refusedStop),
          recorded('NOTRECODE_HOME=<scratch> notre runs stop <run> --yes', stopped),
        ].join('\n\n')

        const file = path.resolve(import.meta.dirname, '..', 'artifacts', 'runs-follow.txt')
        const home = Option.getOrUndefined(yield* Config.option(Config.String('HOME')).pipe(Effect.orElseSucceed(() => Option.none())))
        /**
         * The thread the followed run belongs to, which the scenario only learns from what the commands print: the whole id
         * from the refusal's `--thread` hint, and the 8-character form the follow's header names it by. The whole id goes
         * first, so the short form replaced after it is not a piece of an id already turned into a placeholder.
         */
        const header = followed.join('\n')
        const threadId = /--thread ([0-9a-f-]{36})/u.exec(first.refused.stderr)?.[1] ?? ''
        const thread = /thread ([0-9a-f]{8})/u.exec(header)?.[1] ?? ''
        const normalized = scrub({
          text: `${text}\n`,
          replace: [
            [dirs.home, '<scratch>'],
            [dirs.project, '<project>'],
            [threadId, '<thread>'],
            [thread, '<thread>'],
            // The same for the runs: the id whole, then the 8-character prefix a follow's header prints.
            [first.run.runId, '<run>'],
            [first.run.runId.slice(0, 8), '<run>'],
            [second.run.runId, '<run-2>'],
            [second.run.runId.slice(0, 8), '<run-2>'],
          ],
          home,
        })
        const screenshots = Option.getOrUndefined(yield* Config.option(Config.String('NOTRECODE_SCREENSHOTS')).pipe(Effect.orElseSucceed(() => Option.none())))
        if (screenshots === '1') return yield* writeRecording({ file, text: normalized })
        const committed = yield* fs.readFileString(file)
        assert.strictEqual(normalized, committed, 'record again with NOTRECODE_SCREENSHOTS=1')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    90_000,
  )
})
