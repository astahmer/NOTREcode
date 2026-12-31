/* oxlint-disable antislop/no-export-bag -- verification/bench/ is evidence, not product code: the modes, the transcript reader and the runner one report is reproduced from, and a namespace class would only add a level between the test and the frames it asserts. */
/**
 * How long a person waits from `notre` to an answer they can use — on a *shipped* bundle, not on the sources.
 *
 * `verification/bench/perf-2026-11-27.py` times `repl` until it prints `/help`, and every startup number since times the painted
 * prompt. Neither is the moment the terminal becomes usable: the prompt is drawn before the boot (plans/03, "the REPL
 * prompt"), so a key typed at it is queued behind the runtime, and the answer to that key is what a person waits for.
 * This bench keeps the three moments apart, on one stopwatch started before the spawn:
 *
 * 1. **first prompt** — the `notre › ` line, the metric the existing startup run reports.
 * 2. **echo** — the line editor echoed the whole queued command back, so the boot is taking keys.
 * 3. **result** — the REPL printed the one answer only this read can produce: the row of a thread seeded with a marker
 *    title. Nothing else in the session contains that string, so the row is the verified result and not a banner that
 *    merely looks like one.
 *
 * The harness queues the read *before* the prompt exists: the keys wait in the pty until the line editor reads them, so a
 * sample is prompt → answered queued read, not a person typing twice.
 *
 * Two cells, and the difference between them is the whole point:
 *
 * - `local`: `NOTRECODE_SHARED_SERVER=off`. The terminal boots its own runtime behind the prompt.
 * - `ready`: a daemon is started and answering `server.info` *before* the terminal starts, which runs under
 *   `NOTRECODE_SHARED_SERVER=attach`. A `ready` sample whose terminal never showed up as a session on that daemon is
 *   refused rather than reported: it would be a `local` boot under the other name.
 *
 * Build the artifact once, in a temporary directory:
 *
 *     node apps/cli/build.ts --no-web --out-dir /tmp/rfo
 *
 * then, on a scratch home and project (nothing here touches the owner's `~/.notrecode` or its daemon):
 *
 *     NOTRECODE_HOME=/tmp/rfo/home node apps/cli/bench/repl-first-operation.ts \
 *       --notre /tmp/rfo/notre.mjs --project /tmp/rfo/project --runs 5
 *
 * A run seeds one marker thread, then each sample starts its daemon when its mode needs one, times the queued
 * `/threads` read and kills what it started. No wall-clock assertion lives here or in the tests: the numbers are written
 * down, and the tests check that the three milestones arrive in order and that the marker was read in both modes.
 */
import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { Host } from '@notrecode/host'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { Clock, Console, Duration, Effect, FileSystem, Option, Path, Queue, Ref, Result, Schedule, Schema, type Scope, Stdio, Stream } from 'effect'
import { sharedServerSlots } from '../src/shared-server/attach.ts'
import { type ServerFile, ServerFile as ServerFileSchema } from '../src/shared-server/slot.ts'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'

/** The prompt the REPL draws before its runtime exists (`@notrecode/cli-repl` `repl-loop.ts`, `commands/repl.ts`). */
const promptText = 'notre › '

/** What the line editor redraws on every key: `\r`, erase, then the prompt and the buffer. */
const promptMarker = '› '

/**
 * One sample's workload. The typed line is a documented read (`/help` lists it) that carries no marker of its own: a
 * command whose text held the marker would make its own echo indistinguishable from its answer, which is the confusion
 * this parser exists to refuse.
 */
export interface Workload {
  readonly prompt: string
  readonly typed: string
  /** The seeded thread's title: the one string only a `threads.list` answer prints. */
  readonly marker: string
}

export const workloadOf = (marker: string): Workload => ({ prompt: promptText, typed: '/threads', marker })

/** One chunk the terminal printed, at the moment it arrived, in milliseconds since the CLI was spawned. */
export interface Frame {
  readonly atMs: number
  readonly text: string
}

/** One complete line of the session, at the moment its last chunk arrived. */
export interface Line {
  readonly atMs: number
  readonly text: string
}

const esc = String.fromCharCode(27)
const bell = String.fromCharCode(7)

/**
 * The cursor controls the line editor writes — CSI (`ESC [ … final byte`) and OSC (`ESC ] … BEL`) — built from code
 * points so this source carries no control character of its own.
 */
const escapeSequence = new RegExp(`${esc}\\[[0-9;?]*[A-Za-z]|${esc}\\][^${bell}${esc}]*(?:${bell}|${esc}\\\\)`, 'gu')

/** A chunk as a reader sees it: the cursor controls the line editor writes are not text. */
export const plain = (text: string): string => text.replace(escapeSequence, '')

/**
 * The session as lines. The editor redraws its prompt with `\r`, so a carriage return ends a line exactly as a newline
 * does; a chunk that ends mid-line carries the rest into the next one, which is why a half-drawn redraw is never read as
 * a line of its own.
 */
export const linesOf = (frames: ReadonlyArray<Frame>): ReadonlyArray<Line> => {
  const lines: Array<Line> = []
  let pending = ''
  let lastAtMs = 0
  for (const frame of frames) {
    lastAtMs = frame.atMs
    const pieces = plain(`${pending}${frame.text}`).split(/\r\n|\r|\n/u)
    pending = pieces.pop() ?? ''
    for (const text of pieces) lines.push({ atMs: frame.atMs, text })
  }
  if (pending.length > 0) lines.push({ atMs: lastAtMs, text: pending })
  return lines
}

/** The three moments of one session. `null` is a milestone that never happened — an incomplete sample, not a zero. */
export interface Milestones {
  /** The painted prompt: the number the existing startup run reports, kept separate on purpose. */
  readonly promptMs: number | null
  /** The whole queued command echoed back: the boot takes keys. */
  readonly echoMs: number | null
  /** The answer the queued read produced: the milestone a person would call "usable". */
  readonly resultMs: number | null
}

/**
 * The milestones one recorded session reached. An answer is a line the REPL *printed*: the echo of a command that names
 * the marker itself is a prompt line, so it can never count as the result — that conflation is the failure this parser
 * has to rule out, and a frame set with only a prompt and an echo stays incomplete whatever marker it carries.
 */
export const milestonesOf = (frames: ReadonlyArray<Frame>, workload: Workload): Milestones => {
  // The prompt is on screen as soon as its bytes arrive, terminated or not: a person reads it, so the frame that carries
  // it is the milestone. The two later milestones need a complete line, which is `linesOf`'s job.
  let seen = ''
  const promptFrame = frames.find(frame => {
    seen += plain(frame.text)
    return seen.includes(workload.prompt)
  })
  const promptMs = promptFrame?.atMs ?? null
  const lines = linesOf(frames)
  const echo = lines.find(line => {
    const at = line.text.lastIndexOf(promptMarker)
    return at !== -1 && line.text.slice(at + promptMarker.length).trimEnd() === workload.typed
  })
  const echoMs = echo?.atMs ?? null
  // Before the echo there is no queued command to answer, so a marker printed earlier belongs to something else.
  const result =
    echoMs === null ? undefined : lines.find(line => line.atMs >= echoMs && !line.text.includes(promptMarker) && line.text.includes(workload.marker))
  return { promptMs, echoMs, resultMs: result?.atMs ?? null }
}

/** The transcript a refusal quotes: enough to see what the terminal printed instead of the marker row. */
const tailOf = (frames: ReadonlyArray<Frame>): string => plain(frames.map(frame => frame.text).join('')).slice(-2_000)

/** Which installation a cell measures. `local` boots its own runtime behind the prompt; `ready` attaches to a daemon. */
export const modes = ['local', 'ready'] as const
type Mode = (typeof modes)[number]

export interface BenchPlan {
  /** The shipped entry the terminal runs: `notre.mjs` behind `--node`, or an executable when the build emits one. */
  readonly notre: string
  /** The interpreter the artifact needs: `notre.mjs` is a bundle a runtime starts. */
  readonly node: string
  /** The directory both cells run in: one project, so the two rows read the same seeded thread. */
  readonly project: string
  /** Samples per mode. */
  readonly runs: number
  readonly modes: ReadonlyArray<Mode>
  /** The seeded thread's title; the default keeps two runs in one home apart. */
  readonly marker: string
}

class BenchRefusal extends Schema.TaggedError<BenchRefusal>()('BenchRefusal', {
  message: Schema.String,
  hint: Schema.String,
}) {}
export type Refusal = BenchRefusal

const usage =
  'node apps/cli/bench/repl-first-operation.ts --notre <notre.mjs> --project <dir> [--runs <samples>] [--modes local,ready] [--marker <title>] [--node <runtime>]'

const refused = (message: string) =>
  new BenchRefusal({
    message,
    hint: `Build the artifact with the recipe at the top of this file and name a scratch project: ${usage}`,
  })

/** The flag's value, or a refusal when it is missing or repeated: two artifacts would measure neither. */
const valueOf = (argv: ReadonlyArray<string>, flag: string): Result.Result<string, Refusal> => {
  const indexes = argv.flatMap((arg, index) => (arg === flag ? [index] : []))
  if (indexes.length === 0) return Result.fail(refused(`${flag} is required`))
  if (indexes.length > 1) return Result.fail(refused(`${flag} was passed ${indexes.length} times`))
  const value = argv[(indexes[0] ?? 0) + 1]
  if (value === undefined || value.startsWith('--')) return Result.fail(refused(`${flag} needs a value`))
  return Result.succeed(value)
}

const knownFlags = new Set(['--notre', '--project', '--runs', '--modes', '--marker', '--node'])

const modeOf = (word: string): Mode | undefined => modes.find(mode => mode === word)

/**
 * The argv a report is reproducible from, or the one sentence that says what is missing. Unknown flags are refused
 * rather than ignored: a typo would otherwise measure the default plan and be written down as what was asked for.
 */
export const parsePlan = (argv: ReadonlyArray<string>, node: string): Result.Result<BenchPlan, Refusal> =>
  Result.gen(function* () {
    const unknown = argv.filter((arg, index) => arg.startsWith('--') && !knownFlags.has(arg) && !argv[index - 1]?.startsWith('--'))
    const firstUnknown = unknown[0]
    if (firstUnknown !== undefined) return yield* Result.fail(refused(`${firstUnknown} is not a flag of this bench`))
    const notre = yield* valueOf(argv, '--notre')
    const project = yield* valueOf(argv, '--project')
    const runsFlag = argv.indexOf('--runs')
    const rawRuns = runsFlag === -1 ? undefined : argv[runsFlag + 1]
    if (runsFlag !== -1 && rawRuns === undefined) return yield* Result.fail(refused('--runs needs a sample count'))
    const runs = rawRuns === undefined ? 5 : Number(rawRuns)
    if (!Number.isInteger(runs) || runs < 1)
      return yield* Result.fail(
        new BenchRefusal({
          message: `--runs must be a whole number of samples, not ${String(rawRuns)}`,
          hint: `Pass --runs 5 for five samples per mode: ${usage}`,
        }),
      )
    const modesFlag = argv.indexOf('--modes')
    const rawModes = modesFlag === -1 ? undefined : argv[modesFlag + 1]
    const named = rawModes === undefined ? [...modes] : rawModes.split(',')
    const resolved: Array<Mode> = []
    for (const word of named) {
      const mode = modeOf(word)
      if (mode === undefined)
        return yield* Result.fail(
          new BenchRefusal({
            message: `--modes names ${JSON.stringify(word)}, which is not a mode of this bench`,
            hint: `A mode is one of ${modes.join(', ')}: local boots its own runtime, ready attaches to a started daemon: ${usage}`,
          }),
        )
      resolved.push(mode)
    }

    const markerFlag = argv.indexOf('--marker')
    const rawMarker = markerFlag === -1 ? undefined : argv[markerFlag + 1]
    const runtimeFlag = argv.indexOf('--node')
    const runtime = runtimeFlag === -1 ? node : (argv[runtimeFlag + 1] ?? node)
    return {
      notre,
      node: runtime,
      project,
      runs,
      modes: resolved,
      marker: rawMarker ?? `j25-marker-${WallClock.currentTimeMillis().toString(36)}`,
    } satisfies BenchPlan
  })

/** The pty a person would type into: Python allocates it and copies the pipe this process writes, as `test/pty.ts` does. */
const ptyRunner = 'import os, pty, sys\npty.spawn(["/bin/sh", "-c", sys.argv[1]])\nos._exit(0)\n'

const quote = (word: string) => `'${word.replaceAll("'", `'\\''`)}'`

const encoder = new TextEncoder()

/** A platform failure is a refusal with the recipe: an artifact that cannot start measures nothing. */
const asRefusal = <A, R>(effect: Effect.Effect<A, unknown, R>, what: string): Effect.Effect<A, Refusal, R> =>
  Effect.mapError(effect, error => (error instanceof BenchRefusal ? error : refused(`${what}: ${error instanceof Error ? error.message : String(error)}`)))

/** A process this bench started, killed and waited for: nothing a sample started outlives it. */
const stop = (handle: ChildProcessSpawner.ChildProcessHandle) =>
  handle.kill({ killSignal: 'SIGKILL' }).pipe(Effect.ignore, Effect.andThen(handle.exitCode.pipe(Effect.ignore, Effect.timeoutOption('10 seconds'))))

/**
 * One CLI in a pty, recorded frame by frame, with a queue for what a person types. The clock starts before the spawn, so
 * the first frame's offset already carries the process's own startup cost.
 */
const terminalOf = (options: { readonly plan: BenchPlan; readonly project: string; readonly env: Readonly<Record<string, string>> }) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const started = yield* Clock.currentTimeNanos
    const frames = yield* Ref.make<ReadonlyArray<Frame>>([])
    const keys = yield* Queue.unbounded<Uint8Array>()
    const line = `exec ${quote(options.plan.node)} ${quote(options.plan.notre)} repl`
    const handle = yield* spawner.spawn(
      ChildProcess.make('python3', ['-c', ptyRunner, line], {
        cwd: options.project,
        env: options.env,
        extendEnv: true,
        stdin: 'pipe',
        killSignal: 'SIGKILL',
      }),
    )
    yield* Stream.fromQueue(keys).pipe(Stream.run(handle.stdin), Effect.forkScoped)
    const record = (text: string) =>
      Effect.gen(function* () {
        const at = yield* Clock.currentTimeNanos
        yield* Ref.update(frames, all => [...all, { atMs: Number(at - started) / 1_000_000, text }])
      })
    for (const stream of [handle.stdout, handle.stderr]) yield* stream.pipe(Stream.decodeText(), Stream.runForEach(record), Effect.forkScoped)

    return { handle, frames, type: (text: string) => Queue.offer(keys, encoder.encode(text)) }
  }).pipe(Effect.mapError(error => refused(`the terminal could not start: ${String(error)}`)))

/** The slot a home's daemon published, once one exists: `server.json` lands last, after the router listens. */
const slotOf = (home: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const directory = path.join(home, 'servers')
    const names = yield* fs.readDirectory(directory).pipe(Effect.orElseSucceed(() => []))
    const decoded = yield* Effect.forEach(
      names.filter(name => name !== 'key'),
      name =>
        fs.readFileString(path.join(directory, name, 'server.json')).pipe(
          Effect.map(text => Schema.decodeUnknownOption(Schema.fromJsonString(ServerFileSchema))(text)),
          Effect.orElseSucceed(() => Option.none<ServerFile>()),
        ),
      { concurrency: 'unbounded' },
    )

    return decoded.flatMap(Option.toArray)[0]
  })

/** How to ask a daemon about itself: the slot's address and the token the terminal would have read. */
type DaemonTarget = { readonly url: string; readonly token: string }

/** Live sessions on a daemon right now, or `undefined` when it does not answer. */
const sessionsOf = (target: DaemonTarget): Effect.Effect<number | undefined> =>
  sharedServerSlots.daemonInfo(target).pipe(Effect.map(Option.map(info => info.sessions)), Effect.map(Option.getOrUndefined))

/**
 * The daemon a dwelling sample attaches to: started here, adopted only once it answers `server.info`, and killed by the
 * scope of the sample that started it. Nothing here ever reads the owner's daemon: the home is the caller's scratch one.
 */
const startDaemon = (options: { readonly plan: BenchPlan; readonly project: string; readonly home: string; readonly temp: string }) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const handle = yield* spawner.spawn(
      ChildProcess.make(options.plan.node, [options.plan.notre, 'server', 'run'], {
        cwd: options.project,
        // Long idle windows: the sample's own teardown ends the daemon, never a timer inside it.
        env: {
          NOTRECODE_HOME: options.home,
          // Under the caller's home, as the whole bench is: a daemon the sample ends with SIGKILL cannot run its own
          // finalizers, so whatever it wrote to the temp dir has to go with the scratch home it was given.
          TMPDIR: options.temp,
          NOTRECODE_SHARED_SERVER_IDLE_MS: '600000',
          NOTRECODE_SHARED_SERVER_PROJECT_IDLE_MS: '600000',
          NOTRECODE_SHARED_SERVER_GRACE_MS: '200',
        },
        extendEnv: true,
        stdin: 'ignore',
        killSignal: 'SIGKILL',
      }),
    )
    // The daemon's own words: a start that fails says why here, and a refusal quotes them instead of guessing.
    const printed = yield* Ref.make('')
    yield* handle.stderr.pipe(
      Stream.decodeText(),
      Stream.runForEach(text => Ref.update(printed, seen => (seen + text).slice(-4_000))),
      Effect.forkScoped,
    )
    const adopted = yield* asRefusal(
      Effect.gen(function* () {
        // The slot this daemon wrote, not just any slot: a killed daemon leaves its `server.json` behind, and adopting
        // that file would spend the whole ready cell asking a dead address.
        const ownPid = Number(handle.pid)
        const slot = yield* slotOf(options.home).pipe(
          Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: found => found !== undefined && found.pid === ownPid }),
          // A daemon that died while starting answers with its exit and what it printed, not with the clock.
          Effect.raceFirst(
            Effect.flatMap(handle.exitCode, code =>
              Effect.flatMap(Ref.get(printed), text =>
                Effect.fail(refused(`the daemon exited ${Number(code)} before it published a slot; it printed: ${JSON.stringify(text)}`)),
              ),
            ),
          ),
          Effect.timeoutOption('120 seconds'),
        )
        const published = Option.getOrUndefined(slot)
        if (published === undefined)
          return yield* Effect.fail(refused(`the daemon wrote no server.json for pid ${ownPid}; it printed: ${JSON.stringify(yield* Ref.get(printed))}`))
        const token = yield* fs.readFileString(path.join(options.home, 'servers', `${published.build}-${published.envKey}`, 'token'))
        const target = { url: published.url, token: token.trim() }
        // Ready is `server.info` answering, not `server.json` existing: the file a dead daemon left is not a server.
        const ready = yield* sessionsOf(target).pipe(
          Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: sessions => sessions !== undefined }),
          Effect.timeoutOption('120 seconds'),
        )
        if (Option.isNone(ready))
          return yield* Effect.fail(
            refused(`the daemon never answered server.info, so it was never ready; it printed: ${JSON.stringify(yield* Ref.get(printed))}`),
          )

        return { handle, target }
      }),
      'the shared daemon could not be readied',
    ).pipe(Effect.onError(() => stop(handle)))

    return adopted
  })

/** What one sample measured. Times are milliseconds from the spawn of the terminal, not from the prompt. */
export interface Sample {
  readonly mode: Mode
  readonly promptMs: number
  readonly echoMs: number
  readonly resultMs: number
  /** Live sessions on the daemon the sample attached to: `0` for `local`, which has none to attach to. */
  readonly sessions: number
}

interface SampleOptions {
  readonly plan: BenchPlan
  readonly home: string
  /** The temp dir its children inherit: a process the bench ends with SIGKILL cannot remove its own. */
  readonly temp: string
  readonly mode: Mode
  readonly timeout?: Duration.Input
}

/**
 * One sample: the terminal starts, the queued read goes in at once, and the session is read until the marker row lands.
 * A milestone that never arrives is a refusal with the transcript tail — an unfinished session is not a fast one.
 */
const sampleOf = (
  options: SampleOptions,
): Effect.Effect<Sample, Refusal, ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path | Scope.Scope> =>
  asRefusal(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const workload = workloadOf(options.plan.marker)
      const project = yield* fs.realPath(options.plan.project).pipe(Effect.mapError(() => refused(`the project ${options.plan.project} cannot be resolved`)))
      return yield* Effect.scoped(
        Effect.gen(function* () {
          // A `ready` sample's daemon is up and answering before this terminal starts: attaching to a ready daemon is a
          // different claim from starting one, and the two must never be reported as one column.
          const daemon = options.mode === 'ready' ? yield* startDaemon({ plan: options.plan, project, home: options.home, temp: options.temp }) : undefined
          if (daemon !== undefined) yield* Effect.addFinalizer(() => stop(daemon.handle))
          // The `PATH` the terminal needs to find `node` comes from this process: `Host` is the one service that lists
          // the environment, because Effect has none.
          const inherited = yield* (yield* Host).env
          const terminal = yield* terminalOf({
            plan: options.plan,
            project,
            // The `NOTRECODE_*` set is what splits a shared-server slot (`shared-server/environment.ts`): the daemon and
            // the terminal must agree on it, so nothing but the home is set here — the project is the terminal's cwd.
            env: {
              HOME: options.home,
              NOTRECODE_HOME: options.home,
              NOTRECODE_SHARED_SERVER: options.mode === 'ready' ? 'attach' : 'off',
              PATH: inherited['PATH'] ?? '/usr/bin:/bin',
              TMPDIR: options.temp,
            },
          })
          yield* Effect.addFinalizer(() => stop(terminal.handle))
          // Queued before the prompt exists: the keys wait in the pty, so this measures prompt → answer, not typing.
          yield* terminal.type(`${workload.typed}\n`)
          const settled = yield* Ref.get(terminal.frames).pipe(
            Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: frames => milestonesOf(frames, workload).resultMs !== null }),
            // A terminal that died before answering is a refusal with its exit, not a sample that waits out the clock.
            Effect.raceFirst(
              Effect.flatMap(terminal.handle.exitCode, code =>
                Effect.fail(refused(`${options.mode} · the terminal exited ${Number(code)} before the read answered`)),
              ),
            ),
            Effect.timeoutOption(options.timeout ?? '120 seconds'),
          )
          if (Option.isNone(settled)) {
            const frames = yield* Ref.get(terminal.frames)
            return yield* Effect.fail(
              refused(`${options.mode} · the ${workload.typed} read never answered; the terminal printed: ${JSON.stringify(tailOf(frames))}`),
            )
          }
          const milestones = milestonesOf(settled.value, workload)
          const promptMs = milestones.promptMs
          const echoMs = milestones.echoMs
          const resultMs = milestones.resultMs
          if (promptMs === null || echoMs === null || resultMs === null)
            return yield* Effect.fail(refused(`${options.mode} · a milestone went missing between the prompt and its answer`))
          if (resultMs < promptMs || echoMs < promptMs) return yield* Effect.fail(refused(`${options.mode} · the answer was read before the prompt it answers`))
          // The attachment is the cell's own claim: a terminal that quietly ran in-process here is a `local` boot wearing
          // the other mode's name, and it would be written down as the cost of attaching to a ready daemon.
          let sessions = 0
          if (daemon !== undefined) {
            // The session is held while the terminal is open, so this is the attach this very sample made.
            const attached = yield* sessionsOf(daemon.target).pipe(
              Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: count => count !== undefined && count > 0 }),
              Effect.timeoutOption('30 seconds'),
            )
            sessions = Option.getOrUndefined(attached) ?? 0
            if (sessions < 1)
              return yield* Effect.fail(
                refused(
                  `${options.mode} · the terminal never attached: the daemon reported ${sessions} sessions while the read answered; the terminal printed: ${JSON.stringify(tailOf(settled.value))}`,
                ),
              )
          }

          return { mode: options.mode, promptMs, echoMs, resultMs, sessions }
        }),
      )
    }),
    `${options.mode} · the sample could not run`,
  )

/**
 * The marker thread the read finds: one CLI invocation before any sample, so both modes read the same row and the
 * seeding cost is in neither of them. `NOTRECODE_SHARED_SERVER=off` keeps it out of the daemon a sample is about to use.
 */
const seedMarker = (options: {
  readonly plan: BenchPlan
  readonly home: string
}): Effect.Effect<void, Refusal, ChildProcessSpawner.ChildProcessSpawner | Scope.Scope> =>
  asRefusal(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const child = yield* spawner.spawn(
        ChildProcess.make(options.plan.node, [options.plan.notre, 'threads', 'new', options.plan.marker], {
          cwd: options.plan.project,
          env: { HOME: options.home, NOTRECODE_HOME: options.home, NOTRECODE_SHARED_SERVER: 'off' },
          extendEnv: true,
          stdin: 'ignore',
          killSignal: 'SIGKILL',
        }),
      )
      const [stdout, exitCode] = yield* Effect.all([Stream.mkString(Stream.decodeText(child.stdout)), child.exitCode], {
        concurrency: 2,
      })
      if (Number(exitCode) !== 0 || !stdout.includes(options.plan.marker))
        return yield* Effect.fail(refused(`seeding the marker thread failed (exit ${Number(exitCode)}): ${JSON.stringify(stdout.slice(-500))}`))
    }),
    'the marker thread could not be seeded',
  )

/**
 * Every sample of one plan: the marker seeded once, then each mode's samples one after another — one at a time on
 * purpose, since each sample measures a machine on which nothing else from this bench is running.
 */
export const measure = (options: {
  readonly plan: BenchPlan
  readonly home: string
}): Effect.Effect<ReadonlyArray<Sample>, Refusal, ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path | Scope.Scope> =>
  Effect.gen(function* () {
    yield* seedMarker(options)
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    // The children write their temp files under the home the caller named, never the machine's: a sample's own teardown
    // kills its daemon and terminal, so the directories they opened are only ever removed with the caller's scratch home.
    const temp = path.join(options.home, 'tmp')
    yield* fs.makeDirectory(temp, { recursive: true }).pipe(Effect.mapError(() => refused(`the temp dir ${temp} for this bench's children cannot be created`)))
    const samples: Array<Sample> = []
    for (const mode of options.plan.modes)
      for (let run = 0; run < options.plan.runs; run++) samples.push(yield* sampleOf({ plan: options.plan, home: options.home, temp, mode }))

    return samples
  })

/** The p50 and p90 of a column, on the convention `verification/bench/generated-table.ts` uses: a sorted index, never an average. */
const percentile = (samples: ReadonlyArray<number>, q: number): number => {
  const sorted = [...samples].toSorted((left, right) => left - right)
  return sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] ?? Number.NaN
}

export interface Row {
  readonly mode: Mode
  readonly samples: number
  /** Time to the painted prompt, kept as its own metric. */
  readonly promptP50: number
  readonly promptP90: number
  /** Prompt → the answer to the queued read: the number this bench exists for. */
  readonly resultP50: number
  readonly resultP90: number
}

/** One row per mode, the prompt→result column measured from the prompt: the two metrics stay separate. */
export const rowsOf = (samples: ReadonlyArray<Sample>): ReadonlyArray<Row> =>
  modes.flatMap(mode => {
    const measured = samples.filter(sample => sample.mode === mode)
    if (measured.length === 0) return []
    const column = (pick: (sample: Sample) => number, q: number) => percentile(measured.map(pick), q)
    return [
      {
        mode,
        samples: measured.length,
        promptP50: column(sample => sample.promptMs, 0.5),
        promptP90: column(sample => sample.promptMs, 0.9),
        resultP50: column(sample => sample.resultMs - sample.promptMs, 0.5),
        resultP90: column(sample => sample.resultMs - sample.promptMs, 0.9),
      },
    ]
  })

const cell = (value: string, width: number, align: 'left' | 'right' = 'left') => (align === 'left' ? value.padEnd(width) : value.padStart(width))

/** The report as one plain table: the numbers a reader copies into `repl-first-operation.md`. */
export const table = (rows: ReadonlyArray<Row>): string => {
  const header = [
    cell('mode', 6),
    cell('n', 3, 'right'),
    cell('prompt p50 ms', 13, 'right'),
    cell('prompt p90 ms', 13, 'right'),
    cell('prompt→result p50 ms', 20, 'right'),
    cell('prompt→result p90 ms', 20, 'right'),
  ].join('  ')
  const body = rows.map(row =>
    [
      cell(row.mode, 6),
      cell(String(row.samples), 3, 'right'),
      cell(row.promptP50.toFixed(1), 13, 'right'),
      cell(row.promptP90.toFixed(1), 13, 'right'),
      cell(row.resultP50.toFixed(1), 20, 'right'),
      cell(row.resultP90.toFixed(1), 20, 'right'),
    ].join('  '),
  )
  return [header, ...body].join('\n')
}

const program = Effect.gen(function* () {
  const host = yield* Host
  const argv = yield* (yield* Stdio.Stdio).args
  const plan = yield* Result.match(parsePlan(argv, host.execPath), {
    onFailure: refusal => Effect.fail(refusal),
    onSuccess: Effect.succeed,
  })
  const home = (yield* host.env)['NOTRECODE_HOME'] ?? ''
  if (home.length === 0)
    return yield* Effect.fail(
      new BenchRefusal({
        message: 'NOTRECODE_HOME is not set, so the samples would run on the owner’s installation',
        hint: `Point NOTRECODE_HOME at a scratch directory before running this bench: NOTRECODE_HOME=/tmp/rfo-home ${usage}`,
      }),
    )
  yield* Console.log(`artifact ${plan.notre} behind ${plan.node} · project ${plan.project} · ${plan.runs} samples per mode · marker ${plan.marker}`)
  const samples = yield* Effect.scoped(measure({ plan, home }))
  yield* Console.log(table(rowsOf(samples)))
})

if (import.meta.main) program.pipe(Effect.provide(NodeServices.layer), NodeRuntime.runMain)
