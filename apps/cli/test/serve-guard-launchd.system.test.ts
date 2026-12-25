import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { recordOutput } from '@notrecode/cli-testing/recording'
import { scratch } from '@notrecode/cli-testing/scratch'
import { Host } from '@notrecode/host'
import { captureProcess } from '@notrecode/kernel/bounded-output'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'
import { Clock, Effect, FileSystem, Option, Path, Record, Schedule, Schema } from 'effect'
import { FetchHttpClient, HttpClient } from 'effect/http'
import { serveGuardJob } from '../src/commands/serve-guard.ts'
import { serveGuard } from '../src/serve-guard.ts'
import { serveProgram, spawnServe } from '../src/serve-successor.ts'
import { served } from '../src/served.ts'

/**
 * plans/17 SEC3, the macOS half: the job `notre serve install` writes, read by Apple's own parser and, behind
 * `NOTRECODE_SERVE_INSTALL_LIVE=1`, run by the real launchd. That case kills a real `notre serve` on a scratch home and
 * waits for the one the guard starts. It uses a label of its own and never writes to `~/Library/LaunchAgents`. What the
 * guard decides is `serve-guard.test.ts`'s to prove.
 */

const darwin = globalThis.process.platform === 'darwin'
const optedIn = globalThis.process.env.NOTRECODE_SERVE_INSTALL_LIVE === '1'

const Job = Schema.fromJsonString(
  Schema.Struct({
    Label: Schema.String,
    ProgramArguments: Schema.Array(Schema.String),
    EnvironmentVariables: Schema.Record(Schema.String, Schema.String),
    StandardOutPath: Schema.String,
    StartInterval: Schema.Int,
    AbandonProcessGroup: Schema.Boolean,
  }),
)

const run = (command: string, args: ReadonlyArray<string>) => captureProcess({ command, args, timeout: '20 seconds', maxBytes: 200_000 })

/** The generated job under a label nothing else on this Mac has. */
const trialJob = (options: Parameters<typeof serveGuardJob.plist>[0]) => {
  const label = `dev.notrecode.guard-proof.${WallClock.randomId().slice(0, 8)}`

  return { label, text: serveGuardJob.plist(options).replaceAll(serveGuard.label, label) }
}

const answers = (url: string) =>
  HttpClient.get(`${url}/health`).pipe(
    Effect.map(response => response.status === 200),
    Effect.orElseSucceed(() => false),
    Effect.provide(FetchHttpClient.layer),
  )

describe.skipIf(!darwin)('the launchd job of the guard', () => {
  it.live(
    'reads back under plutil as it was meant, with spaces and & intact',
    () =>
      Effect.gen(function* () {
        const { root } = yield* scratch
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const home = path.join(root, 'home & data')
        const { label, text } = trialJob({ home, searchPath: '/opt/a & b/bin:/usr/bin' })
        const file = path.join(root, 'job.plist')
        yield* fs.writeFileString(file, text)
        const decoded = yield* run('plutil', ['-convert', 'json', '-o', '-', file])
        const job = Schema.decodeUnknownSync(Job)(decoded.stdout)
        assert.strictEqual(job.Label, label)
        assert.deepStrictEqual(job.ProgramArguments, ['/bin/sh', '-c', serveGuard.script])
        assert.deepStrictEqual(job.EnvironmentVariables, { NOTRECODE_HOME: home, PATH: '/opt/a & b/bin:/usr/bin' })
        assert.strictEqual(job.StandardOutPath, `${home}/logs/serve.log`)
        assert.strictEqual(job.StartInterval, serveGuard.interval)
        assert.isTrue(job.AbandonProcessGroup, 'launchd would end the server it started when the job ends')

        yield* fs.writeFileString(file, text.replace('&amp;', '&'))
        assert.notStrictEqual((yield* run('plutil', ['-lint', file])).exitCode, 0, 'plutil takes an unescaped `&`, so the reading above proves nothing')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie),
    30_000,
  )

  it.live.skipIf(!optedIn)(
    'starts a killed server again at normal priority, and that server outlives the job',
    () =>
      Effect.gen(function* () {
        const { root } = yield* scratch
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const host = yield* Host
        const home = path.join(root, 'home & data')
        const project = path.join(root, 'my project')
        yield* Effect.forEach([path.join(home, 'logs'), path.join(home, 'servers'), project], each => fs.makeDirectory(each, { recursive: true }))
        const inherited = Record.filter(yield* host.env, (value): value is string => value !== undefined)
        // The server ends with the test run also when the run is killed.
        const owner = inherited['NOTRECODE_TEST_OWNER_PID'] ?? String(host.pid)
        const until = <A, E, R>(probe: Effect.Effect<A, E, R>, holds: (value: A) => boolean, seconds: number) =>
          probe.pipe(Effect.repeat({ schedule: Schedule.spaced('250 millis'), until: holds }), Effect.timeout(seconds * 1000))
        /** The server of this home that answers, other than `not`. */
        const serving = (not: number | undefined, seconds: number) =>
          until(
            Effect.gen(function* () {
              const record = Option.getOrUndefined(yield* served.recorded(home))

              return record !== undefined && record.pid !== not && (yield* answers(record.url)) ? record : undefined
            }),
            record => record !== undefined,
            seconds,
          ).pipe(Effect.flatMap(record => Effect.fromNullishOr(record)))
        yield* Effect.addFinalizer(() =>
          Effect.gen(function* () {
            const pid = Option.getOrUndefined(yield* served.holder(home))
            if (pid === undefined || !(yield* host.isAlive(pid))) return
            yield* host.signal({ pid, signal: 'SIGTERM' })
            yield* until(host.isAlive(pid), lives => !lives, 20).pipe(Effect.catch(() => host.signal({ pid, signal: 'SIGKILL' })))
          }).pipe(Effect.ignore),
        )

        yield* spawnServe({
          home,
          program: yield* serveProgram(home),
          args: ['serve', '--port', '0', '--no-hot'],
          cwd: project,
          env: { ...inherited, NOTRECODE_HOME: home, NOTRECODE_PROJECT: project, NOTRECODE_OPEN: '0', NOTRECODE_TEST_OWNER_PID: owner },
          startedBy: undefined,
        })
        const first = yield* serving(undefined, 60)

        const { label, text } = trialJob({
          home,
          searchPath: inherited['PATH'],
          environment: [
            ['NOTRECODE_OPEN', '0'],
            ['NOTRECODE_TEST_OWNER_PID', owner],
          ],
        })
        const file = path.join(root, `${label}.plist`)
        yield* fs.writeFileString(file, text)
        const job = { launchctl: 'launchctl', label, file }
        // Added after the server's finalizer, so it runs before it: no guard is left to start another server.
        yield* Effect.addFinalizer(() => serveGuardJob.unload(job).pipe(Effect.ignore))
        yield* serveGuardJob.load(job)
        yield* until(fs.exists(path.join(home, 'servers', 'guard-answered')), found => found, 20)

        const crashedAt = yield* Clock.currentTimeMillis
        yield* host.signal({ pid: first.pid, signal: 'SIGKILL' })
        const second = yield* serving(first.pid, 200)
        const seconds = Math.round(((yield* Clock.currentTimeMillis) - crashedAt) / 1000)
        assert.strictEqual(second.startedBy, 'guard')
        assert.strictEqual(second.url, first.url, 'it serves the address the last one had')
        assert.notInclude(
          yield* fs.readFileString(path.join(home, 'logs', 'serve.log')).pipe(Effect.map(log => log.slice(log.indexOf('started a new one')))),
          '#login=',
        )
        const niceness = yield* host.niceness(second.pid)
        assert.strictEqual(niceness, 0)

        const uid = (yield* run('id', ['-u'])).stdout.trim()
        const printed = run('launchctl', ['print', `gui/${uid}/${label}`])
        yield* until(printed, result => /^\s*state = not running$/mu.test(result.stdout), 40)
        assert.isTrue(yield* answers(second.url), 'the server ended with the job that started it')
        yield* serveGuardJob.unload(job)
        assert.notStrictEqual((yield* printed).exitCode, 0, 'launchd still knows the job')
        assert.isTrue(yield* answers(second.url), 'the server ended when the guard was taken away')

        yield* recordOutput({
          directory: 'apps/cli/artifacts',
          name: 'serve-guard-launchd',
          command: 'NOTRECODE_SERVE_INSTALL_LIVE=1 pnpm exec vitest run apps/cli/test/serve-guard-launchd.system.test.ts',
          text: [
            'kill -9 of a real `notre serve`, with the guard loaded in the real launchd under a label of its own',
            `a new server answered on the same address after ${String(seconds)} s`,
            `its priority (nice): ${String(niceness)}`,
            'it still answered after the job ended, and after the job was taken out of launchd',
            '',
          ].join('\n'),
          replace: [[root, '<scratch>']],
        })
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie),
    // The guard waits a minute before it acts and looks every 30 seconds, and a real server boots twice: about two minutes.
    400_000,
  )
})
