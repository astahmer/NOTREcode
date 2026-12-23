import { Host } from '@notrecode/host'
import { Effect, FileSystem, Path, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { matrixRows, type Row, type RowResult } from './matrix.ts'
import { baselineDoctorFails, baselineReads, type Binaries, dependentsGraph, enabledBuiltins, launchBrowser, probeRow } from './probe.ts'

/**
 * The `notre` bundle the matrix drives, built once into `directory` (`apps/cli/build.ts --no-binaries`): it carries the web
 * UI, so `notre serve` answers `GET /` from the assets a release ships instead of the "not built" page a checkout serves.
 */
export const buildBundle = (options: { readonly repoRoot: string; readonly directory: string }) =>
  Effect.scoped(
    Effect.gen(function* () {
      const path = yield* Path.Path
      const fs = yield* FileSystem.FileSystem
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const home = path.join(options.directory, 'build-home')
      yield* fs.makeDirectory(home, { recursive: true })
      const out = path.join(options.directory, 'bundle')
      const child = yield* spawner.spawn(
        ChildProcess.make((yield* Host).execPath, [path.join(options.repoRoot, 'apps', 'cli', 'build.ts'), '--no-binaries', '--out-dir', out], {
          cwd: home,
          env: { HOME: home, NOTRECODE_HOME: home, NOTRECODE_OPEN: '0' },
          extendEnv: true,
          stdout: 'pipe',
          stderr: 'pipe',
        }),
      )
      const [code, , stderr] = yield* Effect.all([child.exitCode, Stream.runDrain(child.stdout), Stream.mkString(Stream.decodeText(child.stderr))], {
        concurrency: 'unbounded',
      })
      if (Number(code) !== 0) return yield* Effect.die(new Error(`apps/cli/build.ts exited ${code}: ${stderr.slice(-2000)}`))

      return { bundle: path.join(out, 'notre.mjs') } satisfies Binaries
    }),
  )

/**
 * Runs rows of the matrix. `only` picks rows by id (the CI subset); without it, every row `matrixRows` derives from what
 * this build enables by default. The dependents graph is probed from the rows' own ids, so a subset pays only for its
 * closure. Rows run `concurrency` at a time, each in its own scratch home under `root`.
 */
export const runMatrix = Effect.fn('plugin-off run matrix')(function* (options: {
  readonly binaries: Binaries
  readonly root: string
  readonly only?: ReadonlyArray<string> | undefined
  readonly concurrency?: number
  readonly onRow?: (result: RowResult) => Effect.Effect<void>
}) {
  const enabled = yield* enabledBuiltins(options)
  const all = matrixRows(enabled)
  const only = options.only
  const rows: ReadonlyArray<Row> = only === undefined ? all : all.filter(row => only.includes(row.id))
  // `all-off` already names every built-in and a raw row takes no closure: neither needs a probe.
  const graph = yield* dependentsGraph({
    ...options,
    ids: rows.filter(row => row.id !== 'all-off' && row.raw !== true && row.live !== true).flatMap(row => row.off),
  })
  const baselineFails = yield* baselineDoctorFails(options)
  const baseline = yield* baselineReads(options)
  const browser = yield* launchBrowser
  return yield* Effect.forEach(
    rows,
    row =>
      Effect.scoped(probeRow({ ...options, browser, row, graph, baselineFails, baseline })).pipe(Effect.tap(result => options.onRow?.(result) ?? Effect.void)),
    { concurrency: options.concurrency ?? 2 },
  )
})
