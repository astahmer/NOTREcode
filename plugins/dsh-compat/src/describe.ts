import { Host } from '@notrecode/host'
import { confinementFor } from '@notrecode/language-host'
import { Effect, FileSystem, Option, Path, Schema, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { DshCompatError } from './contracts.ts'
import type { RunnerSpec } from './package.ts'

const JsonObject = Schema.Record(Schema.String, Schema.Json)

/** The runner's `--describe` line: what the plugin registered once applied, and what it waits for. */
export const RunnerReport = Schema.Struct({
  t: Schema.Literal('report'),
  state: Schema.Literals(['active', 'waiting', 'failed', 'unsupported']),
  error: Schema.optionalKey(Schema.String),
  inject: Schema.Struct({ required: Schema.Array(Schema.String), optional: Schema.Array(Schema.String) }),
  missing: Schema.Array(Schema.String),
  asked: Schema.Array(Schema.String),
  tools: Schema.Array(Schema.Struct({ name: Schema.String, operation: Schema.String, description: Schema.String })),
  operations: Schema.Array(Schema.Struct({ id: Schema.String, kind: Schema.Literals(['query', 'mutation']), input: JsonObject, output: JsonObject })),
  runtimeTools: Schema.Array(Schema.String),
  guards: Schema.Number,
  commands: Schema.Array(Schema.String),
  prompts: Schema.Array(Schema.String),
  connection: Schema.Array(Schema.String),
  events: Schema.Struct({ listened: Schema.Array(Schema.String), emitted: Schema.Array(Schema.String) }),
  settings: Schema.NullOr(Schema.Json),
  typert: Schema.Array(
    Schema.Struct({ endpoint: Schema.String, description: Schema.String, input: Schema.NullOr(Schema.Json), inputError: Schema.optionalKey(Schema.String) }),
  ),
})
export type RunnerReport = typeof RunnerReport.Type

const decodeLine = Schema.decodeUnknownOption(Schema.fromJsonString(RunnerReport))

/** The runner program, next to this module: the language host starts it with `node <runner> dsh.json`. */
export const runnerPath = Effect.flatMap(Path.Path, path => Effect.orDie(path.fromFileUrl(new URL('./runner.ts', import.meta.url))))

const noGrant = { read: [], write: [], childProcess: false, net: false, secrets: [], operations: [] }

/**
 * Applies the plugin once in a confined child (no network, no writes, no forks where the OS can take them away; the
 * same Seatbelt profile an imported plugin runs under with no grant) and returns its report. The spec file is written to
 * a scoped temporary directory and removed with it.
 */
export const describeRunner = Effect.fn('dsh plugin describe')(function* (spec: RunnerSpec) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const host = yield* Host
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  yield* Effect.annotateCurrentSpan({ package: spec.package.name })
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-dsh-' })
      const specFile = path.join(directory, 'dsh.json')
      yield* fs.writeFileString(specFile, JSON.stringify(spec))
      const confinement = yield* confinementFor({ platform: host.platform, grant: noGrant })
      const program = [...confinement.prefix, host.execPath, yield* runnerPath, specFile, '--describe']
      const [command = host.execPath, ...args] = program
      const handle = yield* spawner.spawn(
        ChildProcess.make(command, args, {
          cwd: directory,
          env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' },
          extendEnv: false,
          forceKillAfter: '1 second',
        }),
      )
      const [stdout, stderr] = yield* Effect.all([Stream.mkString(Stream.decodeText(handle.stdout)), Stream.mkString(Stream.decodeText(handle.stderr))], {
        concurrency: 2,
      })
      const report = stdout
        .split('\n')
        .map(line => decodeLine(line))
        .find(Option.isSome)
      if (report === undefined)
        return yield* new DshCompatError({
          message: `${spec.package.name} could not be applied: ${stderr.trim().split('\n').slice(-4).join(' | ') || 'the runner printed no report'}`,
          hint: 'Check that its workspace is built and installed (pnpm install, dshx build), or port it as a native plugin (notre plugins create <id>).',
        })

      return report.value
    }),
  ).pipe(
    Effect.timeoutOrElse({
      duration: '30 seconds',
      orElse: () =>
        Effect.fail(new DshCompatError({ message: `${spec.package.name} did not report within 30 seconds`, hint: 'Its activation hangs: port it instead.' })),
    }),
    Effect.mapError(error =>
      error instanceof DshCompatError
        ? error
        : new DshCompatError({ message: `the runner could not start: ${error.message}`, hint: 'Provide a process spawner (NodeServices.layer) and Node 24.' }),
    ),
  )
})
