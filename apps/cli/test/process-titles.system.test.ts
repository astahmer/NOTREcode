import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Option, Path, Schedule, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { scratch } from '@notrecode/cli-testing/scratch'

const platform = NodeServices.layer

/**
 * One field of `ps` for a pid, trimmed: `comm` is the name a desktop monitor and `top` show (Linux keeps 15 bytes, macOS
 * 16), `args` the command line they run alongside it. This is the assertion the user's report asks for — a name, read
 * the way KDE's System Monitor and Activity Monitor read it.
 */
const psField = (options: { readonly field: 'comm' | 'args'; readonly pid: number }) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const text = yield* spawner.string(ChildProcess.make('ps', ['-o', `${options.field}=`, '-p', String(options.pid)]))

    return text.trim()
  })

/** Repeats a read until it answers, then fails the case with `message` if it never does. */
const eventually = <A, E, R>(read: Effect.Effect<A | undefined, E, R>, message: string): Effect.Effect<A, E | Error, R> =>
  Effect.gen(function* () {
    const found = yield* read.pipe(
      Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: (value): value is A => value !== undefined }),
      Effect.timeoutOption('30 seconds'),
    )
    if (Option.isNone(found) || found.value === undefined) return yield* Effect.fail(new Error(message))

    return found.value
  })

describe('process names', () => {
  it.live(
    'the shared daemon shows up as `notre daemon <home>` in comm and args',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const path = yield* Path.Path
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
        const daemon = yield* spawner.spawn(
          ChildProcess.make(globalThis.process?.execPath ?? 'node', [path.join(import.meta.dirname, '..', 'src', 'main.ts'), 'server', 'run'], {
            env: { NOTRECODE_HOME: dirs.home },
            extendEnv: true,
            killSignal: 'SIGKILL',
          }),
        )
        yield* Effect.addFinalizer(() => daemon.kill({ killSignal: 'SIGKILL' }).pipe(Effect.ignore))
        const pid = Number(daemon.pid)
        // `server run` imports the whole CLI before it titles itself, so this waits on the name rather than on a clock.
        const expected = `notre daemon ${path.basename(dirs.home)}`
        const comm = yield* eventually(
          psField({ field: 'comm', pid }).pipe(Effect.map(text => (text.startsWith('notre daemon') ? text : undefined))),
          'ps -o comm= names the daemon',
        )
        // The kernel keeps 15 bytes on Linux, so the home is only part of the name there; the command line carries all of it.
        assert.strictEqual(comm, expected.slice(0, comm.length), 'comm is the daemon title, cut to the kernel limit')
        assert.include(yield* psField({ field: 'args', pid }), expected)
      }).pipe(Effect.scoped, Effect.provide(platform)),
    // Spawns the CLI from sources and waits for the name it sets once it booted (~3 s on an idle machine).
    60_000,
  )

  it.live('any process that titles itself is named in comm, on every runtime including a compiled binary', () =>
    Effect.gen(function* () {
      const path = yield* Path.Path
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const runner = path.join(import.meta.dirname, '..', '..', '..', 'packages', 'host', 'src', 'process-name.ts')
      // `notre plugin <id>` is what the isolate child sets; a title under 16 bytes is the one both kernels keep whole.
      const title = 'notre plugin demo'
      const child = yield* spawner.spawn(
        ChildProcess.make(
          globalThis.process?.execPath ?? 'node',
          [
            '--input-type=module',
            '-e',
            `import { claimProcessName, titleProcess } from ${JSON.stringify(runner)}; claimProcessName(); titleProcess(${JSON.stringify(title)}); setTimeout(() => {}, 60_000)`,
          ],
          { killSignal: 'SIGKILL' },
        ),
      )
      yield* Effect.addFinalizer(() => child.kill({ killSignal: 'SIGKILL' }).pipe(Effect.ignore))
      const pid = Number(child.pid)
      const comm = yield* eventually(
        psField({ field: 'comm', pid }).pipe(Effect.map(text => (text.startsWith('notre plugin') ? text : undefined))),
        'ps -o comm= names a process that titled itself',
      )
      assert.strictEqual(comm, title)
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  /**
   * On macOS the entry names a command only once it outlives a brief run (`titleProcess` with `afterMs`): the setter costs about
   * 10 ms there. A command that names itself before the delay (`notre serve <url>`, the daemon) must keep that name, and
   * one that never does still gets the deferred one.
   */
  it.live('a deferred first name yields to one the command set itself, and names a command that set none', () =>
    Effect.gen(function* () {
      const path = yield* Path.Path
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const runner = path.join(import.meta.dirname, '..', '..', '..', 'packages', 'host', 'src', 'process-name.ts')
      const named = (script: string, expected: string) =>
        Effect.gen(function* () {
          const child = yield* spawner.spawn(
            ChildProcess.make(
              globalThis.process?.execPath ?? 'node',
              [
                '--input-type=module',
                '-e',
                // `ready` is printed after the deferred timer had its turn, so `ps` reads the name that stays.
                `import { claimProcessName, titleProcess } from ${JSON.stringify(runner)}; claimProcessName(); ${script}; setTimeout(() => console.log('ready'), 20); setTimeout(() => {}, 60_000)`,
              ],
              { killSignal: 'SIGKILL' },
            ),
          )
          yield* Effect.addFinalizer(() => child.kill({ killSignal: 'SIGKILL' }).pipe(Effect.ignore))
          yield* child.stdout.pipe(
            Stream.decodeText(),
            Stream.splitLines,
            Stream.filter(line => line === 'ready'),
            Stream.runHead,
          )
          assert.strictEqual(yield* psField({ field: 'comm', pid: Number(child.pid) }), expected)
        })
      yield* named(`titleProcess('notre early', { afterMs: 0 }); titleProcess('notre refined')`, 'notre refined')
      yield* named(`titleProcess('notre later', { afterMs: 0 })`, 'notre later')
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )
})
