import { assert, describe, it } from '@effect/vitest'
import { LastQueryRoute } from '@notrecode/runtime-contracts/cli-settings'
import { Effect, FileSystem, Path, Schema, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { sharedServerSlots } from '../src/shared-server/attach.ts'
import { scratch } from '@notrecode/cli-testing/scratch'
import { cli, daemonKnobs, eventually, killDaemons, platform, readServer, spawnDaemon } from './shared-server.ts'

/**
 * `cli.queriesViaDaemon` (on by default since 2026-12-06, plans/03-harness.md): a one-shot query asks this home's running
 * shared daemon instead of booting a runtime, and records which path served it for `notre doctor`. Cross-process by nature — a daemon, then real `notre` processes — so a system test. What it
 * holds: the bytes a script reads with `--json` are the in-process ones, the daemon really served the read (it booted
 * the project to answer), and a daemon that is gone costs nothing but the fallback.
 */

/** A daemon boots the project from sources on the first read it serves (~3 s idle); a batch loads the machine. */
const patient = '60 seconds'

const notre = (options: { readonly home: string; readonly project: string; readonly args: ReadonlyArray<string>; readonly sharedServer: 'off' | 'auto' }) =>
  Effect.scoped(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const handle = yield* spawner.spawn(
        ChildProcess.make(globalThis.process?.execPath ?? 'node', [cli, ...options.args], {
          cwd: options.project,
          // The project is the working directory, as for a person: a `NOTRECODE_*` variable the daemon lacks would name another slot.
          env: { NOTRECODE_HOME: options.home, NOTRECODE_SHARED_SERVER: options.sharedServer },
          extendEnv: true,
          stdin: 'ignore',
          killSignal: 'SIGKILL',
        }),
      )
      const [stdout, stderr, exitCode] = yield* Effect.all(
        [Stream.mkString(Stream.decodeText(handle.stdout)), Stream.mkString(Stream.decodeText(handle.stderr)), handle.exitCode],
        { concurrency: 'unbounded' },
      )

      return { stdout, stderr, exitCode: Number(exitCode) }
    }),
  )

/** `since` is the `threads.watch` cursor of the process that answered: every process starts its own history, so it alone may differ. */
const anyCursor = (stdout: string) => stdout.replace(/("since":\s*)"[^"]*"/, '$1"<cursor>"')

describe('a one-shot query through the shared daemon', () => {
  it.live(
    'prints the in-process --json bytes, is served by the daemon, and falls back in-process once the daemon is gone',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const dirs = yield* scratch
        const lastRoute = Effect.map(
          fs.readFileString(path.join(dirs.home, 'servers', 'last-query.json')),
          text => Schema.decodeUnknownSync(Schema.fromJsonString(LastQueryRoute))(text).route,
        )
        const run = (args: ReadonlyArray<string>, sharedServer: 'off' | 'auto') => notre({ home: dirs.home, project: dirs.project, args, sharedServer })
        const created = yield* run(['threads', 'new', 'served by the daemon'], 'off')
        assert.strictEqual(created.exitCode, 0, created.stderr)

        const daemon = yield* spawnDaemon({ home: dirs.home, env: daemonKnobs })
        const pid = Number(daemon.pid)
        yield* Effect.addFinalizer(() => killDaemons([pid]))
        const slot = yield* eventually(readServer(dirs.home), 'the daemon publishes its server.json', patient)
        const token = (yield* fs.readFileString(path.join(slot.directory, 'token'))).trim()
        const hosted = Effect.map(sharedServerSlots.daemonInfo({ url: slot.file.url, token }), info =>
          info._tag === 'Some' ? info.value.projects.map(project => project.project) : undefined,
        )
        assert.deepStrictEqual(yield* hosted, [], 'nothing asked the daemon for this project yet')

        const local = yield* run(['threads', 'list', '--json'], 'off')
        assert.strictEqual(local.exitCode, 0, local.stderr)
        assert.include(local.stdout, 'served by the daemon')
        assert.include(anyCursor(local.stdout), '"<cursor>"', 'the read hands out a watch cursor')
        assert.strictEqual(yield* lastRoute, 'shared-server-off', 'the in-process read says why it did not ask the daemon')
        const served = yield* run(['threads', 'list', '--json'], 'auto')
        assert.strictEqual(served.exitCode, 0, served.stderr)
        assert.strictEqual(anyCursor(served.stdout), anyCursor(local.stdout), 'the daemon read prints the in-process bytes')
        assert.deepStrictEqual(yield* hosted, [dirs.project], 'the daemon booted the project to serve the read')
        assert.strictEqual(yield* lastRoute, 'daemon', 'with nothing configured the read went through the daemon, and says so')

        yield* killDaemons([pid])
        yield* eventually(
          Effect.map(sharedServerSlots.daemonInfo({ url: slot.file.url, token }), info => (info._tag === 'None' ? true : undefined)),
          'the killed daemon stops answering',
          patient,
        )
        const fallback = yield* run(['threads', 'list', '--json'], 'auto')
        assert.strictEqual(fallback.exitCode, 0, fallback.stderr)
        assert.strictEqual(anyCursor(fallback.stdout), anyCursor(local.stdout), 'with the daemon gone the read runs in-process, same bytes')
        assert.include(['no-daemon', 'fallback'], yield* lastRoute, 'a killed daemon leaves either no slot or one that does not answer')
      }).pipe(Effect.scoped, Effect.provide(platform)),
    // A daemon boot, its project boot, and four `notre` processes from sources.
    180_000,
  )
})
