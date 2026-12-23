import * as NodeServices from '@effect/platform-node/NodeServices'
import { Host } from '@notrecode/host'
import { assert, describe, it } from '@effect/vitest'
import { cliBundle } from '@notrecode/cli-testing/served'
import { Effect, FileSystem, Path, Schedule, Schema, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { version as cliVersion } from '../src/version.ts'

const root = new URL('../../../', import.meta.url)

const run = (command: string, args: ReadonlyArray<string>, options: { readonly cwd: string; readonly env?: Record<string, string> }) =>
  Effect.scoped(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const child = yield* spawner.spawn(ChildProcess.make(command, [...args], { ...options, extendEnv: true, stdin: 'ignore' }))
      const [stdout, stderr, exitCode] = yield* Effect.all(
        [Stream.mkString(Stream.decodeText(child.stdout)), Stream.mkString(Stream.decodeText(child.stderr)), child.exitCode],
        { concurrency: 'unbounded' },
      )

      return { stdout, stderr, exitCode: Number(exitCode) }
    }),
  )

/** The supervisor's registration: enough to find and prove gone the process the bundle started. */
const Registration = Schema.Struct({ pid: Schema.Int })
const Coverage = Schema.fromJsonString(Schema.Struct({ result: Schema.Array(Schema.Struct({ url: Schema.String })) }))

/** One `processes.*` row: a start, a stop and a list answer carry the same fields. */
const ProcessRow = Schema.Struct({ name: Schema.String, status: Schema.String, pid: Schema.NullOr(Schema.Int) })

/** `true` once `pid` is gone; bounded, so a supervisor that ignores shutdown fails the test instead of hanging it. */
const waitForExit = (pid: number) =>
  Effect.gen(function* () {
    const host = yield* Host
    const alive = yield* host.isAlive(pid).pipe(Effect.repeat({ schedule: Schedule.spaced('100 millis'), while: stillAlive => stillAlive, times: 50 }))

    return !alive
  })

describe('the Node bundle copied out of the checkout', () => {
  it.live(
    'starts a process supervisor, runs and stops a process through it, and leaves no supervisor behind',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const project = yield* path.fromFileUrl(root)
          const scratch = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-bundle-processes-' })
          // The copy is the point: nothing under it is the checkout, so the bundle must resolve its supervisor entry
          // from itself, not from a `daemon.ts` beside the sources.
          const installed = path.join(scratch, 'installed')
          const home = path.join(scratch, 'home')
          yield* fs.makeDirectory(home, { recursive: true })

          const dist = yield* cliBundle

          // The launcher trusts this stamp instead of walking the checkout: the build records the commit it came from.
          const head = yield* run('git', ['-C', project, 'rev-parse', 'HEAD'], { cwd: project })
          assert.strictEqual(head.exitCode, 0, head.stderr)
          const stamp = (yield* fs.readFileString(path.join(dist, '.source-commit'))).trim()
          assert.strictEqual(stamp, head.stdout.trim())

          yield* fs.copy(dist, installed)
          const bundle = path.join(installed, 'notre.mjs')
          const coverage = path.join(scratch, 'coverage')
          yield* fs.makeDirectory(coverage)
          const env = { NOTRECODE_HOME: home, NOTRECODE_PROJECT: home, NODE_V8_COVERAGE: coverage }
          const node = (args: ReadonlyArray<string>) => run('node', [bundle, ...args], { cwd: installed, env })

          const version = yield* node(['--version'])
          assert.strictEqual(version.exitCode, 0, version.stderr)
          assert.match(
            version.stdout,
            new RegExp(`^notre ${cliVersion} \\(source [0-9a-f]{12}\\)\\n$`, 'u'),
            'the build stamp names the commit a bug report needs',
          )

          const empty = yield* node(['ps', '--json'])
          assert.strictEqual(empty.exitCode, 0, empty.stderr)
          assert.deepStrictEqual(yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Array(ProcessRow)))(empty.stdout), [])

          const registrationFile = path.join(home, 'processes', 'supervisor.json')
          const supervisorPid = Effect.gen(function* () {
            const registration = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Registration))(yield* fs.readFileString(registrationFile))

            return registration.pid
          })
          /** Ends the daemon this test started, so a failed assertion never leaves one behind. */
          const shutdown = Effect.gen(function* () {
            if (!(yield* fs.exists(registrationFile))) return
            const pid = yield* supervisorPid
            const stopped = yield* node(['processes', 'shutdown', '--yes', '--json'])
            assert.strictEqual(stopped.exitCode, 0, stopped.stderr)
            assert.isTrue(yield* waitForExit(pid), `the supervisor daemon (pid ${pid}) still runs after shutdown`)
          })

          yield* Effect.ensuring(
            Effect.gen(function* () {
              const started = yield* node(['processes', 'start', 'probe', 'sleep 30', '--json'])
              assert.strictEqual(started.exitCode, 0, started.stderr)
              const process = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(ProcessRow))(started.stdout)
              assert.strictEqual(process.status, 'running')

              const running = yield* node(['ps', '--json'])
              assert.strictEqual(running.exitCode, 0, running.stderr)
              const rows = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Array(ProcessRow)))(running.stdout)
              assert.deepStrictEqual(
                rows.map(row => [row.name, row.status]),
                [['probe', 'running']],
              )

              const pid = yield* supervisorPid
              const command = yield* run('ps', ['-p', String(pid), '-o', 'command='], { cwd: installed })
              assert.include(command.stdout, `notre supervisor ${path.basename(home)}`)

              const stopped = yield* node(['processes', 'stop', 'probe', '--json'])
              assert.strictEqual(stopped.exitCode, 0, stopped.stderr)
              assert.strictEqual((yield* Schema.decodeUnknownEffect(Schema.fromJsonString(ProcessRow))(stopped.stdout)).status, 'stopped')
              if (process.pid !== null) assert.isTrue(yield* waitForExit(process.pid), `the process (pid ${process.pid}) still runs after stop`)

              // `shutdown` answers only once the supervisor released its registration, its lock and its process.
              const ended = yield* node(['processes', 'shutdown', '--yes', '--json'])
              assert.strictEqual(ended.exitCode, 0, ended.stderr)
              assert.isTrue(yield* waitForExit(pid), `the supervisor daemon (pid ${pid}) still runs after shutdown`)
              const reports = (yield* fs.readDirectory(coverage)).filter(name => name.startsWith(`coverage-${pid}-`))
              assert.isNotEmpty(reports, 'the supervisor wrote its own V8 coverage')
              const scripts = yield* Effect.forEach(reports, name =>
                Effect.flatMap(fs.readFileString(path.join(coverage, name)), Schema.decodeUnknownEffect(Coverage)),
              )
              const bundleUrl = yield* path.toFileUrl(yield* fs.realPath(bundle))
              assert.include(
                scripts.flatMap(report => report.result.map(script => script.url)),
                bundleUrl.href,
              )
              assert.isFalse(yield* fs.exists(registrationFile))
              assert.isFalse(yield* fs.exists(path.join(home, 'processes', 'supervisor.lock')))
            }),
            shutdown.pipe(Effect.orDie),
          )
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
    // One rolldown build, a directory copy and six Node processes: a start waits for its child to report a pid.
    120_000,
  )
})
