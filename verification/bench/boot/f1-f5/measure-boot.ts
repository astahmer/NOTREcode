import * as NodeServices from '@effect/platform-node/NodeServices'
import { Clock, Console, Duration, Effect, FileSystem, Path, Stdio } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'

/**
 * F1/F5 boot measurement: runs one built CLI bundle N times per command with `NOTRECODE_BOOT_TRACE=1` and reports, per
 * command, the median wall clock and the median of every phase row the boot table prints
 * (`packages/kernel/src/boot-trace.ts`). `--pin` runs every child under `taskset -c <cores>`, so a busy machine does not
 * move one variant against another.
 *
 * `--compare <dir>` measures two bundles in the same pass, alternating one run of each: on a loaded machine two
 * independent passes drift apart, while alternation moves both medians by the same amount.
 *
 * A measured run needs a primed `NOTRECODE_HOME`: the first boot writes the generated-command manifest, which a narrowed
 * boot reads. `--home` and `--project` name one; otherwise the script makes a scratch pair and runs three warm-ups per
 * command and variant before the first sample.
 */

type Workload = { readonly name: string; readonly args: ReadonlyArray<string> }

/** The four one-shot commands F5 is measured on. `--help` boots no runtime and is the floor. */
const workloads: ReadonlyArray<Workload> = [
  { name: '--help', args: ['--help'] },
  { name: 'status', args: ['status'] },
  { name: 'threads list', args: ['threads', 'list'] },
  { name: 'config get', args: ['config', 'get'] },
]

interface PhaseSample {
  readonly phase: string
  readonly millis: number
  readonly detail?: string
}

interface Sample {
  readonly variant: string
  readonly workload: string
  readonly wallMillis: number
  readonly exitCode: number
  readonly output: string
  readonly phases: ReadonlyArray<PhaseSample>
}

interface Row {
  readonly variant: string
  readonly workload: string
  readonly runs: number
  readonly exitCodes: ReadonlyArray<number>
  readonly wallMedianMs: number
  readonly totalMedianMs: number | '-'
  readonly phases: ReadonlyArray<{ readonly phase: string; readonly medianMs: number; readonly rows: number }>
}

const ordered = (values: ReadonlyArray<number>) => values.toSorted((left, right) => left - right)

const median = (values: ReadonlyArray<number>) => {
  const sorted = ordered(values)
  const middle = Math.floor(sorted.length / 2)
  if (sorted.length === 0) return Number.NaN
  return sorted.length % 2 === 0 ? ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2 : (sorted[middle] ?? Number.NaN)
}

const round = (value: number) => Math.round(value * 10) / 10

/** `  plugin setup          15.1  leftovers`, `  pre-runtime          217.5`, `  total                947.5`. */
const phaseLine = /^ {2}(\S.*?) {2,}(\d+\.\d)(?: {2}(\S.*))?$/u

const phasesOf = (output: string): ReadonlyArray<PhaseSample> =>
  output.split('\n').flatMap(line => {
    const match = phaseLine.exec(line)
    if (match === null) return []
    const [, phase, millis, detail] = match
    const name = (phase ?? '').trim()
    const row: PhaseSample = { phase: name, millis: Number(millis) }
    // `detail` names the plugin a `plugin setup` row belongs to: absent on every other row.
    if (detail !== undefined) return [{ ...row, detail: detail.trim() }]
    return [row]
  })

const argumentsOf = (argv: ReadonlyArray<string>) => {
  const value = (flag: string) => {
    const at = argv.indexOf(flag)
    return at === -1 ? undefined : argv[at + 1]
  }
  return {
    dist: value('--dist') ?? '',
    compare: value('--compare'),
    runs: Number(value('--runs') ?? '15'),
    pin: value('--pin') ?? '0-3',
    home: value('--home'),
    project: value('--project'),
    output: value('--output'),
    label: value('--label') ?? 'after',
    compareLabel: value('--compare-label') ?? 'before',
  }
}

const rowOf = (variant: string, workload: Workload, taken: ReadonlyArray<Sample>): Row => {
  const totalOf = (one: Sample) => one.phases.find(row => row.phase === 'total')?.millis ?? Number.NaN
  const names = [...new Set(taken.flatMap(one => one.phases.map(row => row.phase)))].filter(phase => phase !== 'total')
  return {
    variant,
    workload: workload.name,
    runs: taken.length,
    exitCodes: [...new Set(taken.map(one => one.exitCode))],
    wallMedianMs: round(median(taken.map(one => one.wallMillis))),
    totalMedianMs: taken.some(one => Number.isNaN(totalOf(one))) ? '-' : round(median(taken.map(totalOf))),
    phases: names.map(phase => ({
      phase,
      medianMs: round(median(taken.flatMap(one => one.phases.filter(row => row.phase === phase).map(row => row.millis)))),
      rows: Math.max(...taken.map(one => one.phases.filter(row => row.phase === phase).length)),
    })),
  }
}

const phaseOf = (row: Row, phase: string) => row.phases.find(each => each.phase === phase)?.medianMs ?? '-'
const rowsOf = (row: Row, phase: string) => row.phases.find(each => each.phase === phase)?.rows ?? '-'

const main = Effect.gen(function* () {
  const argv = yield* (yield* Stdio.Stdio).args
  const options = argumentsOf(argv)
  if (options.dist === '') {
    yield* Console.error(
      'usage: node verification/bench/boot/f1-f5/measure-boot.ts --dist <built-cli-dir> [--compare <dir>] [--runs 15] [--pin 0-3] [--home <dir> --project <dir>] [--output <file>] [--label <name>] [--compare-label <name>]',
    )
    return 1
  }
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const scratch = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-boot-bench-' })
  const home = options.home ?? path.join(scratch, 'home')
  const project = options.project ?? path.join(scratch, 'project')
  yield* fs.makeDirectory(home, { recursive: true })
  yield* fs.makeDirectory(project, { recursive: true })
  const variants =
    options.compare === undefined
      ? [{ label: options.label, dist: options.dist }]
      : [
          { label: options.compareLabel, dist: options.compare },
          { label: options.label, dist: options.dist },
        ]

  /**
   * Each variant owns a home: the manifest a narrowed boot reads is keyed by the CLI build, so two bundles sharing one
   * home would invalidate each other's manifest and pay a refresh boot on every run.
   */
  const homeOf = (label: string) => (variants.length === 1 ? home : path.join(home, label))
  const projectOf = (label: string) => (variants.length === 1 ? project : path.join(project, label))
  /** A variant's scratch home and project, and the one variable that makes a boot write its table. */
  const envOf = (label: string) => ({
    NOTRECODE_HOME: homeOf(label),
    NOTRECODE_PROJECT: projectOf(label),
    NOTRECODE_SHARED_SERVER: 'off',
    NOTRECODE_BOOT_TRACE: '1',
  })

  /** One child: `taskset -c <cores> node <bundle> <args>` when pinned, the bare `node` call otherwise. */
  const commandOf = (variant: (typeof variants)[number], args: ReadonlyArray<string>) => {
    const entry = path.resolve(variant.dist, 'notre.mjs')
    const cwd = projectOf(variant.label)
    const env = envOf(variant.label)
    return options.pin === ''
      ? ChildProcess.make('node', [entry, ...args], { cwd, env, extendEnv: true })
      : ChildProcess.make('taskset', ['-c', options.pin, 'node', entry, ...args], { cwd, env, extendEnv: true })
  }

  /** The warm-up that primes the manifest and the SQLite file; its table is discarded. */
  const warm = (variant: (typeof variants)[number], args: ReadonlyArray<string>) =>
    spawner.exitCode(commandOf(variant, args)).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.orElseSucceed(() => 1),
    )

  const once = (variant: (typeof variants)[number], workload: Workload) =>
    Effect.gen(function* () {
      const measured = yield* Effect.timed(spawner.string(commandOf(variant, workload.args), { includeStderr: true }))

      const output = measured[1]
      return {
        variant: variant.label,
        workload: workload.name,
        // The child's exit status is not in `string`; a failed boot prints `error:` on stderr instead.
        exitCode: /\nerror: |^error: /u.test(output) ? 1 : 0,
        wallMillis: Duration.toMillis(measured[0]),
        output,
        phases: phasesOf(output),
      }
    }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner))

  for (const variant of variants) {
    yield* fs.makeDirectory(homeOf(variant.label), { recursive: true })
    yield* fs.makeDirectory(projectOf(variant.label), { recursive: true })
  }
  for (const workload of workloads) for (const variant of variants) yield* Effect.forEach([0, 1, 2], () => warm(variant, workload.args).pipe(Effect.asVoid))

  // Alternating variants, one run each: a machine that gets busier during the pass moves both medians by the same amount.
  const samples = yield* Effect.forEach(
    workloads,
    workload =>
      Effect.tap(
        Effect.forEach(
          Array.from({ length: options.runs }, (_, index) => index),
          () => Effect.forEach(variants, variant => once(variant, workload), { concurrency: 1 }),
          { concurrency: 1 },
        ).pipe(Effect.map(taken => taken.flat())),
        taken => Console.error(`${workload.name}: ${taken.length} runs (exit ${[...new Set(taken.map(one => one.exitCode))].join(',')})`),
      ),
    { concurrency: 1 },
  )
  const measured = workloads.map((workload, index) => ({ workload, taken: samples[index] ?? [] }))
  const rows = variants.flatMap(variant =>
    measured.map(({ workload, taken }) =>
      rowOf(
        variant.label,
        workload,
        taken.filter(one => one.variant === variant.label),
      ),
    ),
  )

  for (const variant of variants) {
    const own = rows.filter(row => row.variant === variant.label)
    yield* Console.log(`\n${variant.label} (\`${path.resolve(variant.dist, 'notre.mjs')}\`)`)
    yield* Console.log(
      `| command | runs | wall median ms | boot median ms | pre-runtime | plugin resolution | plugin setups (rows) | registry build | DB open |`,
    )
    yield* Console.log(`| --- | --- | --- | --- | --- | --- | --- | --- | --- |`)
    for (const row of own)
      yield* Console.log(
        `| \`${row.workload}\` | ${row.runs} | ${row.wallMedianMs} | ${row.totalMedianMs} | ${phaseOf(row, 'pre-runtime')} | ${phaseOf(row, 'plugin resolution')} | ${phaseOf(row, 'plugin setup')} (${rowsOf(row, 'plugin setup')}) | ${phaseOf(row, 'registry build')} | ${phaseOf(row, 'DB open/migrate')} |`,
      )
  }

  const paired =
    variants.length < 2
      ? []
      : measured.map(({ workload, taken }) => {
          const deltas: Array<number> = []
          for (let index = 0; index < options.runs; index++) {
            const first = taken[index * 2]
            const second = taken[index * 2 + 1]
            if (first === undefined || second === undefined) continue
            deltas.push(second.wallMillis - first.wallMillis)
          }
          return { workload: workload.name, pairs: deltas.length, medianDeltaMs: round(median(deltas)) }
        })
  if (paired.length > 0) {
    const [first, second] = variants
    yield* Console.log(`\npaired wall clock, \`${second?.label}\` minus \`${first?.label}\` per run`)
    yield* Console.log(`| command | pairs | median delta ms |`)
    yield* Console.log(`| --- | --- | --- |`)
    for (const row of paired) yield* Console.log(`| \`${row.workload}\` | ${row.pairs} | ${row.medianDeltaMs} |`)
  }

  const bad = rows.flatMap(row => row.exitCodes.filter(code => code !== 0).map(code => `${row.variant} ${row.workload}: ${code}`))
  if (bad.length > 0) yield* Console.error(`non-zero exits: ${bad.join(', ')}`)

  if (options.output !== undefined) {
    const report = {
      runs: options.runs,
      pin: options.pin,
      at: yield* Clock.currentTimeMillis,
      variants: variants.map(variant => ({ label: variant.label, bundle: path.resolve(variant.dist, 'notre.mjs') })),
      rows,
      paired,
      // The tables are per-run diagnostics; the outputs themselves stay out so the result fits beside the source.
      samples: samples.map(one => ({ variant: one.variant, workload: one.workload, wallMillis: one.wallMillis, exitCode: one.exitCode, phases: one.phases })),
    }
    yield* fs.writeFileString(options.output, `${JSON.stringify(report, undefined, 2)}\n`)
    yield* Console.log(`\nJSON: ${options.output}`)
  }

  return bad.length === 0 ? 0 : 1
})

await Effect.runPromise(main.pipe(Effect.scoped, Effect.provide(NodeServices.layer)), { discard: true }).then(code => {
  process.exitCode = Number(code)
})
