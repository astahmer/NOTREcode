import { Effect, FileSystem, Path, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { checkout } from './checkout.ts'

/**
 * Stops the scratch home's processes supervisor when the scope closes. Reading the Processes rail count (6b972c174) lists
 * the home's processes, and that list starts a detached supervisor that outlives the server and keeps writing under
 * `processes/` while the scratch directory is removed (ENOTEMPTY). Register it after the scratch directory and before
 * the server that uses the home, so it runs once that server is stopped (a live one would restart the supervisor) and
 * before the removal. The shutdown answers once the supervisor exited and released its registration and lock.
 * `cli` is the `notre` entry the home's server runs: the source CLI or a built bundle.
 */
export const stopSupervisorOnClose = Effect.fn('scratch supervisor stop')(function* (options: { readonly home: string; readonly cli?: string }) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const cli = options.cli ?? (yield* checkout).cliMain
  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      if (!(yield* fs.exists(path.join(options.home, 'processes', 'supervisor.json')).pipe(Effect.orElseSucceed(() => false)))) return
      const [code, output] = yield* Effect.scoped(
        Effect.gen(function* () {
          const handle = yield* spawner.spawn(
            ChildProcess.make(globalThis.process.execPath, [cli, 'processes', 'shutdown', '--yes'], {
              cwd: options.home,
              env: { HOME: options.home, NOTRECODE_HOME: options.home, NOTRECODE_OPEN: '0' },
              extendEnv: false,
              stdin: 'ignore',
            }),
          )
          return yield* Effect.all([handle.exitCode, handle.all.pipe(Stream.decodeText, Stream.mkString)], { concurrency: 'unbounded' })
        }),
      )
      if (Number(code) !== 0) return yield* Effect.die(new Error(`the scratch supervisor did not stop (exit ${code}): ${output}`))
    }).pipe(Effect.orDie),
  )
})
