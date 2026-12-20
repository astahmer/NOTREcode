import { Host } from '@notrecode/host'
import { Clock, Duration, Effect, FileSystem, Option, Path, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { type Check, CheckFailure, Checks } from '../check.ts'
import { Commands } from '../command.ts'

/**
 * The startup budgets of `plans/03-harness.md` "Performance budgets", measured the way `verification/bench/perf-budgets-2026-11-25`
 * measures them, on every run: the same artifact, the same commands, the same metrics, recorded as one JSONL row in
 * `results/startup.jsonl`. This is the repeatable warm-start and memory proof VISION 16.7 and 16.20 ask for across the
 * two runtimes notrecode ships (the Node bundle and, when Bun is on PATH, the compiled binary — the default install
 * artifact), so a plan cell can be re-read from a check instead of a hand-run `hyperfine`.
 *
 * Three scenarios per artifact, 20 runs each: `notre --version`, `notre threads list` (a full boot of the plugin host) and
 * the idle REPL (`notre repl` waiting on stdin). Wall time is measured on a plain spawn; peak memory of a one-shot command
 * comes from `/usr/bin/time` (`peak memory footprint` on macOS, `Maximum resident set size` on Linux), and the idle REPL
 * is sampled at prompt + 3 s — boot work keeps running after the prompt (`verification/bench/perf-budgets-2026-11-25/rss.ts`).
 *
 * `plans/17` T7's three commands are measured the same way, per artifact, and gated on nothing: `--help`, `ops` and a nested
 * completion (`__complete -- ops describe th`) are what a generated-command change could slow, and `plans/03` states no
 * budget per command, so their medians in this same JSONL row are the before/after history a change is read against.
 *
 * Which numbers are gated, and why: `plans/03`'s memory rows name a ceiling per artifact, so both artifacts are held to
 * theirs. The warm-start row is `< 50 ms` for the Bun binary (`plans/17` T1) and the Node bundle is recorded as over it
 * (`plans/17` T2: 71.1 ms on the one recorded run, whose row states load 80.29/68.33/44.80, so an upper bound no idle
 * machine has beaten yet), which is also how VISION 16.7 words the claim ("hold only with the compiled binary"), so the
 * Node bundle's warm median is recorded from every run and gated on nothing. `notre threads list`'s wall time and the REPL's
 * time to prompt have no budget row: they are recorded every run so a regression shows in the history.
 */

/** The two runtimes a notrecode install runs on: the Node bundle, and the compiled binary Bun produces from it. */
export type Runtime = 'node' | 'bun'

type Unit = 'ms' | 'MB'

/**
 * `plans/03-harness.md` "Performance budgets", per artifact, in the units the table states. An absent field is a metric
 * plans/03 has no budget for: it is measured and recorded, never gated.
 */
export interface Budgets {
  /** `notre --version`, warm, the budget plans/17 T1 tracks for the compiled binary. */
  readonly warmStartMs?: number
  /** `notre --version`, peak footprint. */
  readonly versionPeakMb: number
  /** `notre threads list`, peak footprint. */
  readonly threadsListPeakMb: number
  /** The idle REPL, footprint at prompt + 3 s. */
  readonly idleMb: number
}

/** One measured median and the budget it is held to: what the comparator decides. */
export interface Measurement {
  /** The scenario, named as plans/03 names it (`notre --version`, warm start). */
  readonly metric: string
  readonly runtime: Runtime
  readonly median: number
  readonly unit: Unit
  /** Absent when plans/03 states no budget for this metric and artifact: recorded, never gated. */
  readonly budget?: number
}

/** A measurement and its verdict, in the shape the recorded row keeps. */
export interface Verdict extends Measurement {
  readonly over: boolean
  /** One line a report or a failure message can quote: the measured number and the budget, both. */
  readonly line: string
}

/** One command whose startup cost a generated-command change could move: `plans/17` T7's three, arg for arg. */
export interface GeneratedCommand {
  /** The scenario name in the row, the report and a verdict line. */
  readonly metric: string
  readonly args: ReadonlyArray<string>
}

const ordered = (values: ReadonlyArray<number>) => values.toSorted((left, right) => left - right)

// T2: the one recorded run puts the Node bundle's warm start at 71.1 ms against the 50 ms target under load
// 80.29/68.33/44.80, so that number is an upper bound no idle machine has beaten yet; recorded, not gated.
const nodeBudgets: Budgets = { versionPeakMb: 45, threadsListPeakMb: 65, idleMb: 80 }
const bunBudgets: Budgets = { warmStartMs: 50, versionPeakMb: 70, threadsListPeakMb: 90, idleMb: 115 }

/**
 * The budgets, the comparator and the three parsers that turn a tool's output into a number, as one seam the check and
 * its test share: the table is data, and each static is pure, so a fixture decides a verdict without a process.
 */
export class StartupBudgets {
  /** The name each runtime carries in the report, the recorded row and a verdict line. */
  static readonly names = {
    node: 'node bundle',
    bun: 'bun bytecode binary',
  } satisfies Readonly<Record<Runtime, string>>

  static readonly budgets = { node: nodeBudgets, bun: bunBudgets } satisfies Readonly<Record<Runtime, Budgets>>

  /**
   * `plans/17` T7: what an added generated command may not cost. These three are the surfaces a command table grows into
   * (the help screen, the registry listing and a nested completion), measured on both artifacts and held to no budget:
   * plans/03 states none per command, so each row is recorded as history and a change is read against it.
   */
  static readonly generated: ReadonlyArray<GeneratedCommand> = [
    { metric: 'notre --help, warm start', args: ['--help'] },
    { metric: 'notre ops, warm start', args: ['ops'] },
    { metric: 'notre __complete -- ops describe th, warm start', args: ['__complete', '--', 'ops', 'describe', 'th'] },
  ]

  /**
   * The comparator: a budget is an upper bound stated as `< n`, so a median at the budget is already over it. The line
   * always carries both numbers, which is what a budget miss must say (`plans/17` T1: the number and the budget).
   */
  static judge(measurement: Measurement): Verdict {
    const over = measurement.budget !== undefined && !(measurement.median < measurement.budget)
    const numbers = `${measurement.median} ${measurement.unit}`
    const against = measurement.budget === undefined ? 'no budget (recorded)' : `against a budget of < ${measurement.budget} ${measurement.unit}`
    return {
      ...measurement,
      over,
      line: `${measurement.metric} · ${StartupBudgets.names[measurement.runtime]}: median ${numbers} ${against}${over ? ' (over)' : ''}`,
    }
  }

  /** Every measurement that missed its budget: an ungated one never does (`plans/03` has no number to miss). */
  static misses(verdicts: ReadonlyArray<Verdict>): ReadonlyArray<Verdict> {
    return verdicts.filter(verdict => verdict.over)
  }

  /** The median of the samples: the number plans/03 records, and the one the comparator reads. */
  static median(values: ReadonlyArray<number>) {
    const sorted = ordered(values)
    const middle = Math.floor(sorted.length / 2)
    if (sorted.length === 0) return Number.NaN
    return sorted.length % 2 === 0 ? ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2 : (sorted[middle] ?? Number.NaN)
  }

  /**
   * The two memory numbers `/usr/bin/time` writes to its report file: `peak memory footprint` (bytes, macOS, Activity
   * Monitor's "Memory") and `maximum resident set size` (bytes with `-l`, kilobytes with GNU `-v`). macOS keeps both,
   * Linux only the resident set, which is the metric `plans/03` names for it.
   */
  static peakMemory(report: string) {
    const footprint = /(\d+)\s+peak memory footprint/u.exec(report)
    // `time -l` prints `<bytes>  maximum resident set size`; GNU `time -v` prints `Maximum resident set size (kbytes): <n>`.
    const bytes = /(\d+)\s+maximum resident set size/iu.exec(report)
    const kilobytes = /maximum resident set size \(kbytes\):\s*(\d+)/iu.exec(report)
    return {
      footprintMb: footprint === null ? Number.NaN : Number(footprint[1]) / 2 ** 20,
      rssMb: kilobytes !== null ? Number(kilobytes[1]) / 1024 : bytes === null ? Number.NaN : Number(bytes[1]) / 2 ** 20,
    }
  }

  /** `footprint -p <pid>` prints a table; the budget reads its `phys_footprint:` line, in KB, MB or GB. */
  static footprint(report: string) {
    const line = /phys_footprint:\s+([\d.]+)\s+(KB|MB|GB)/u.exec(report)
    if (line === null) return Number.NaN
    const scale = line[2] === 'GB' ? 2 ** 10 : line[2] === 'MB' ? 1 : 1 / 1024
    return Number(line[1]) * scale
  }
}

const round = (value: number) => Math.round(value * 10) / 10

/** One artifact: the runtime it is, the command that runs it and the budgets it is held to. */
interface Artifact {
  readonly runtime: Runtime
  readonly command: ReadonlyArray<string>
}

interface Scenario {
  /** The median of every run's wall time, in ms. */
  readonly medianMs: number
  /** The median of the peak memory samples: footprint on macOS, resident set on Linux. */
  readonly peakMb: number
}

/** One artifact's three scenarios, as the row keeps them. */
interface Measured {
  readonly runtime: Runtime
  readonly version: Scenario
  readonly threadsList: Scenario
  readonly idle: { readonly readyMedianMs: number; readonly footprintMedianMb: number; readonly rssMedianMb: number }
  /** `plans/17` T7's three commands, in `StartupBudgets.generated` order: a median each, held to no budget. */
  readonly generated: ReadonlyArray<{ readonly metric: string; readonly medianMs: number }>
}

/** How many runs a budget is judged on, and how many of them are thrown away first: warm means a primed cache. */
const runs = 20
const warmupRuns = 3
/** Peak memory barely moves, and every sample costs one process: a median of three is enough. */
const peakSamples = 3
/** Boot work keeps running after the prompt (measured 2026-11-25), so the idle sample waits it out. */
const idleSettle = '3 seconds'
/**
 * The T7 commands are three more spawns per run per artifact, and none of them is gated: ten samples after two warm-ups
 * already settles a median well inside the 10–20 % the machine's load moves it, and the check keeps the runner's 300 s.
 */
const generatedRuns = 10
const generatedWarmups = 2

const cpuModel = Effect.fn('cpu model')(function* (options: { readonly platform: string; readonly repoRoot: string }) {
  const fs = yield* FileSystem.FileSystem
  if (options.platform === 'linux') {
    const info = yield* fs.readFileString('/proc/cpuinfo').pipe(Effect.orElseSucceed(() => ''))
    return /model name\s*:\s*(.+)/u.exec(info)?.[1]?.trim() ?? 'unknown'
  }
  if (options.platform !== 'darwin') return 'unknown'
  const probed = yield* Commands.run({ command: 'sysctl', args: ['-n', 'machdep.cpu.brand_string'] }).pipe(Effect.orElseSucceed(() => undefined))

  return probed === undefined ? 'unknown' : probed.stdout.trim()
})

const loadAverage = () =>
  Commands.run({ command: 'uptime', args: [] }).pipe(
    Effect.map(result => result.stdout.trim()),
    Effect.orElseSucceed(() => 'unavailable'),
  )

export const startupBudgetCheck: Check = {
  id: 'startup/budgets',
  title: "Warm start, `threads list` and idle-REPL memory stay inside plans/03 for both artifacts, with plans/17 T7's three commands recorded beside them",
  cost: 'none',
  slow: true,
  ledger: 'T1, T7',
  requires: {
    platforms: ['darwin', 'linux'],
    note: 'builds the CLI (Bun compiles the binary when it is on PATH) and boots it 60 times per artifact',
  },
  run: context =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const host = yield* Host
      const node = host.execPath
      const directory = yield* Commands.tempDirectory('notrecode-verify-startup-')
      const dist = path.join(directory, 'dist')
      const home = path.join(directory, 'home')
      const project = path.join(directory, 'project')
      const compileCache = path.join(directory, 'compile-cache')
      yield* Commands.asCheck(fs.makeDirectory(home, { recursive: true }), 'could not create the measured home')
      yield* Commands.asCheck(fs.makeDirectory(project, { recursive: true }), 'could not create the measured project')

      // The build is the artifact under test: `--out-dir` keeps it out of the checkout, and Bun's binary is part of it
      // whenever Bun is on PATH (`build.ts` skips it, with a line saying so, when it is not).
      const built = yield* Commands.run({
        command: node,
        args: [path.join(context.repoRoot, 'apps', 'cli', 'build.ts'), '--out-dir', dist],
        cwd: context.repoRoot,
        timeoutMs: 180_000,
      })
      yield* Checks.requireThat(built.exitCode === 0, `the CLI build exited ${built.exitCode}`, Checks.tail(built.stdout, built.stderr))
      const binary = path.join(dist, 'notre-bun-bytecode')
      const artifacts: Array<Artifact> = [
        // The bundle runs the way its shebang does: the young-generation cap is where its idle footprint comes from.
        { runtime: 'node', command: [node, '--max-semi-space-size=2', '--heap-growing-percent=50', '--memory-saver-mode', path.join(dist, 'notre.mjs')] },
      ]
      if (yield* fs.exists(binary).pipe(Effect.orElseSucceed(() => false))) artifacts.push({ runtime: 'bun', command: [binary] })

      // One thread, so `notre threads list` reads a row: a measured command must do its work, not skip it.
      const env = { NOTRECODE_HOME: home, NODE_NO_WARNINGS: '1', NODE_COMPILE_CACHE: compileCache }
      const primed = yield* Commands.run({ command: node, args: [path.join(dist, 'notre.mjs'), 'threads', 'new', 'bench'], cwd: project, env })
      yield* Checks.requireThat(primed.exitCode === 0, `threads new exited ${primed.exitCode}`, Checks.tail(primed.stdout, primed.stderr))

      const timeScenario = (options: {
        readonly artifact: Artifact
        readonly args: ReadonlyArray<string>
        readonly sampleRuns?: number
        readonly warmups?: number
      }) =>
        Effect.gen(function* () {
          const run = (args: ReadonlyArray<string>) =>
            Effect.timed(Commands.run({ command: options.artifact.command[0] ?? '', args: [...options.artifact.command.slice(1), ...args], cwd: project, env }))
          yield* Effect.forEach(Array.from({ length: options.warmups ?? warmupRuns }), () => run(options.args), { discard: true })
          const samples = yield* Effect.forEach(Array.from({ length: options.sampleRuns ?? runs }), () => run(options.args))
          for (const [, result] of samples)
            yield* Checks.requireThat(
              result.exitCode === 0,
              `notre ${options.args.join(' ')} exited ${result.exitCode} on ${StartupBudgets.names[options.artifact.runtime]}`,
              Checks.tail(result.stdout, result.stderr),
            )

          return round(StartupBudgets.median(samples.map(([duration]) => Duration.toMillis(duration))))
        })

      // Peak memory of a one-shot command: `/usr/bin/time` writes its report to a file, since the child's own streams are
      // captured separately. macOS takes `-l` (bytes), GNU time `-v` (the resident set in kilobytes).
      const peakScenario = (options: { readonly artifact: Artifact; readonly args: ReadonlyArray<string> }) =>
        Effect.gen(function* () {
          const measure = Effect.gen(function* () {
            const report = path.join(directory, `time-${options.artifact.runtime}-${options.args.join('-')}.txt`)
            const flags = context.platform === 'darwin' ? ['-l', '-o', report] : ['-v', '-o', report]
            yield* Commands.run({
              command: '/usr/bin/time',
              args: [...flags, ...options.artifact.command, ...options.args],
              cwd: project,
              env,
              timeoutMs: 60_000,
            })
            const text = yield* Commands.asCheck(fs.readFileString(report), 'could not read the time report')
            yield* Effect.ignore(fs.remove(report))

            const memory = StartupBudgets.peakMemory(text)
            return context.platform === 'darwin' ? memory.footprintMb : memory.rssMb
          })
          const samples = yield* Effect.forEach(Array.from({ length: peakSamples }), () => measure)

          return round(StartupBudgets.median(samples))
        })

      // The idle REPL: spawn, wait on the prompt (the idle signal, not a sleep), settle, then read the process's memory
      // and stop only that pid. The REPL treats SIGTERM as an interrupt, so the sample is killed with SIGKILL.
      const probeIdle = (artifact: Artifact) =>
        Effect.scoped(
          Effect.gen(function* () {
            const started = yield* Clock.currentTimeMillis
            const handle = yield* spawner
              .spawn(
                ChildProcess.make(artifact.command[0] ?? '', [...artifact.command.slice(1), 'repl'], {
                  cwd: project,
                  env,
                  extendEnv: true,
                  stdin: 'pipe',
                  stdout: 'ignore',
                }),
              )
              .pipe(
                Effect.mapError(
                  error =>
                    new CheckFailure({
                      message: `${StartupBudgets.names[artifact.runtime]} could not start: ${error.message}`,
                      hint: 'Build it by hand (`node apps/cli/build.ts`) and run `notre repl` to see the failure.',
                    }),
                ),
              )
            yield* Effect.addFinalizer(() => Effect.ignore(handle.kill({ killSignal: 'SIGKILL' })))
            const ready = yield* handle.stderr.pipe(
              Stream.decodeText(),
              Stream.takeUntil(text => text.includes('notre ›') || text.includes('notrecode REPL')),
              Stream.runDrain,
              Effect.timeoutOption('60 seconds'),
              Effect.mapError(
                error =>
                  new CheckFailure({
                    message: `could not read ${StartupBudgets.names[artifact.runtime]}'s stderr: ${error.message}`,
                    hint: 'Read the REPL output by hand; the prompt on stderr is what this check waits for.',
                  }),
              ),
            )
            if (Option.isNone(ready))
              return yield* new CheckFailure({
                message: `${StartupBudgets.names[artifact.runtime]} never reached the REPL prompt`,
                hint: 'Run `notre repl` by hand in a checkout: the prompt is what this check reads as "booted".',
              })
            const readyMs = (yield* Clock.currentTimeMillis) - started
            yield* Effect.sleep(idleSettle)
            const pid = String(handle.pid)
            const rss = yield* Commands.asCheck(
              spawner.string(ChildProcess.make('ps', ['-o', 'rss=', '-p', pid])),
              'could not read the REPL resident set',
              `ps -o rss= -p ${pid}`,
            )
            const report =
              context.platform === 'darwin'
                ? yield* Commands.asCheck(
                    spawner.string(ChildProcess.make('footprint', ['-p', pid])),
                    'could not read the REPL footprint',
                    `footprint -p ${pid}`,
                  )
                : ''

            return {
              readyMs,
              rssMb: Number(rss.trim()) / 1024,
              footprintMb: context.platform === 'darwin' ? StartupBudgets.footprint(report) : Number(rss.trim()) / 1024,
            }
          }),
        )

      const measureArtifact = (artifact: Artifact) =>
        Effect.gen(function* () {
          const versionMs = yield* timeScenario({ artifact, args: ['--version'] })
          const versionPeakMb = yield* peakScenario({ artifact, args: ['--version'] })
          const threadsMs = yield* timeScenario({ artifact, args: ['threads', 'list'] })
          const threadsPeakMb = yield* peakScenario({ artifact, args: ['threads', 'list'] })
          const generated = yield* Effect.forEach(StartupBudgets.generated, scenario =>
            timeScenario({ artifact, args: scenario.args, sampleRuns: generatedRuns, warmups: generatedWarmups }).pipe(
              Effect.map(medianMs => ({ metric: scenario.metric, medianMs })),
            ),
          )
          // Two idle probes at a time: each sample is its own process and its own pid, and twenty settle windows in
          // sequence would not fit the runner's bound.
          const idles = yield* Effect.forEach(Array.from({ length: runs }), () => probeIdle(artifact), { concurrency: 2 })

          return {
            runtime: artifact.runtime,
            version: { medianMs: versionMs, peakMb: versionPeakMb },
            threadsList: { medianMs: threadsMs, peakMb: threadsPeakMb },
            idle: {
              readyMedianMs: round(StartupBudgets.median(idles.map(idle => idle.readyMs))),
              footprintMedianMb: round(StartupBudgets.median(idles.map(idle => idle.footprintMb))),
              rssMedianMb: round(StartupBudgets.median(idles.map(idle => idle.rssMb))),
            },
            generated,
          } satisfies Measured
        })

      const measured = yield* Effect.forEach(artifacts, measureArtifact)
      /** `judge` without a budget key when plans/03 states none, so the row carries no `budget: null` to misread. */
      const judged = (metric: string, runtime: Runtime, median: number, unit: Unit, budget?: number) =>
        StartupBudgets.judge(budget === undefined ? { metric, runtime, median, unit } : { metric, runtime, median, unit, budget })
      const verdicts: Array<Verdict> = []
      for (const each of measured) {
        const budget = StartupBudgets.budgets[each.runtime]
        verdicts.push(
          judged('notre --version, warm start', each.runtime, each.version.medianMs, 'ms', budget.warmStartMs),
          judged('notre --version, peak memory', each.runtime, each.version.peakMb, 'MB', budget.versionPeakMb),
          judged('notre threads list, warm start', each.runtime, each.threadsList.medianMs, 'ms'),
          judged('notre threads list, peak memory', each.runtime, each.threadsList.peakMb, 'MB', budget.threadsListPeakMb),
          judged('notre repl, time to prompt', each.runtime, each.idle.readyMedianMs, 'ms'),
          judged('notre repl idle memory', each.runtime, each.idle.footprintMedianMb, 'MB', budget.idleMb),
          // plans/17 T7's three, ungated: plans/03 states no budget for one command, so these are the history only.
          ...each.generated.map(command => judged(command.metric, each.runtime, command.medianMs, 'ms')),
        )
      }
      const misses = StartupBudgets.misses(verdicts)

      // One row per run, in the bench's own results directory: the history is what makes a budget claim repeatable, and
      // a later run reads the previous number without a database.
      const results = path.join(context.repoRoot, 'verification', 'bench', 'perf-budgets-2026-11-25', 'results', 'startup.jsonl')
      const row = {
        at: new Date(yield* Clock.currentTimeMillis).toISOString(),
        machine: {
          platform: context.platform,
          arch: host.arch,
          cpu: yield* cpuModel({ platform: context.platform, repoRoot: context.repoRoot }),
          node: host.nodeVersion ?? 'unknown',
          load: yield* loadAverage(),
        },
        entry: 'startup budgets',
        runs,
        artifacts: measured,
        verdicts,
        missed: misses.length,
      }
      yield* Commands.asCheck(fs.makeDirectory(path.dirname(results), { recursive: true }), 'could not create the results directory')
      yield* Commands.asCheck(fs.writeFileString(results, `${JSON.stringify(row)}\n`, { flag: 'a' }), 'could not append the recorded row', results)

      const evidence = verdicts.map(verdict => verdict.line).join('\n')
      if (misses.length > 0)
        return yield* new CheckFailure({
          message: `${misses.length} startup budget(s) missed: ${misses.map(verdict => verdict.line).join('; ')}`,
          hint: `Find what the boot loads or allocates; plans/03 states each budget and this run recorded its numbers in ${path.relative(context.repoRoot, results)}. A budget is only raised by the change that measured why.`,
          evidence,
        })

      const gated = verdicts.filter(verdict => verdict.budget !== undefined)
      return Checks.passed(
        `${gated.length} budget(s) held on ${artifacts.length} artifact(s) (${artifacts.map(artifact => StartupBudgets.names[artifact.runtime]).join(', ')}), ${runs} runs each, plus ${StartupBudgets.generated.length} ungated generated-command medians on ${generatedRuns} runs, recorded in ${path.relative(context.repoRoot, results)}`,
        evidence,
      )
    }),
}
