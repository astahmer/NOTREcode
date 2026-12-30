import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Cause, ConfigProvider, Console, Effect, Exit, FileSystem, Path, Runtime, Sink, Stream } from 'effect'
import { ChildProcessSpawner } from 'effect/process'
import type { Selection } from '../../../plugins/project-checks/src/contracts.ts'
import { run } from '../main.ts'

/**
 * A full selection on a machine with fleet workers configured used to spawn `vitest run --project unit` with no file
 * filter: every plugin package that hit `toolchain` started all of the unit project on the machine that hosts the agent
 * threads. `run` now refuses it and names the fleet command, unless `--allow-local` asks for it. Child processes are
 * answered from memory (AGENTS.md Toolchain 6): the assertion is which Vitest command would have started, not a test
 * run.
 */

const full: Selection = { _tag: 'Full', reason: 'toolchain', paths: ['plugins/new/package.json'] }
const selected: Selection = { _tag: 'Selected', files: ['plugins/new/test/a.test.ts'], recorded: 1, unrecorded: [] }
const empty: Selection = { _tag: 'Selected', files: [], recorded: 0, unrecorded: [] }

/** Every child process answered with exit 0, recording its command line; no Vitest process is started. */
const memoryProcesses = () => {
  const spawned: Array<ReadonlyArray<string>> = []
  const spawner = ChildProcessSpawner.make(command =>
    Effect.sync(() => {
      if (command._tag !== 'StandardCommand') throw new Error('a pipeline is not answered from memory')
      spawned.push([command.command, ...command.args.map(String)])
      const exitCode = ChildProcessSpawner.ExitCode(0)
      return ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1),
        exitCode: Effect.succeed(exitCode),
        exitStatus: Effect.succeed({ _tag: 'Exited' as const, code: exitCode }),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        stdin: Sink.drain,
        stdout: Stream.empty,
        stderr: Stream.empty,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
        unref: Effect.succeed(Effect.void),
      })
    }),
  )
  return { spawner, spawned }
}

const memoryConsole = () => {
  let said = ''
  const print = (...parts: ReadonlyArray<unknown>) => {
    said += `${parts.join(' ')}\n`
  }
  const console: Console.Console = Object.assign(Object.create(globalThis.console), { log: print, error: print })

  return { console, said: () => said }
}

const scratch = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-test-select-home-' })
  const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-test-select-root-' })

  return { fs, path, home, root }
})

const attempt = (input: { readonly root: string; readonly selection: Selection; readonly env: Record<string, string>; readonly allowLocal?: boolean }) =>
  Effect.gen(function* () {
    const processes = memoryProcesses()
    const output = memoryConsole()
    const exit = yield* Effect.exit(
      run({ root: input.root, selection: input.selection, allowLocal: input.allowLocal ?? false }).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, processes.spawner),
        Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env: input.env })),
        Effect.provideService(Console.Console, output.console),
      ),
    )

    return { exit, spawned: processes.spawned, said: output.said() }
  })

const fleetEnv = (home: string) => ({
  CI: '',
  HOME: home,
  NOTRECODE_HOME: home,
  NOTRECODE_TEST_REMOTE_ALLOW_LOCAL: '',
  NOTRECODE_TEST_REMOTE_WORKERS: '',
})

describe('test-select --run', () => {
  it.effect('refuses a full unit run with fleet workers configured, naming the fleet command and starting no Vitest', () =>
    Effect.gen(function* () {
      const { fs, path, home, root } = yield* scratch
      yield* fs.writeFileString(path.join(home, 'test-workers.json'), '{"workers":[{"name":"w","ssh":"w"}]}\n')
      const refused = yield* attempt({ root, selection: full, env: fleetEnv(home) })

      assert.isTrue(Exit.isFailure(refused.exit))
      const error = Exit.isFailure(refused.exit) ? Cause.squash(refused.exit.cause) : undefined
      assert.strictEqual(Runtime.getErrorExitCode(error), 2)
      assert.include(refused.said, 'Run it on the fleet: node --run test:remote -- unit --changed --typecheck')
      assert.include(refused.said, '--allow-local')
      assert.strictEqual(refused.spawned.length, 0)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('runs non-full selections here, and a full one only with --allow-local or no fleet configured', () =>
    Effect.gen(function* () {
      const { fs, path, home, root } = yield* scratch
      yield* fs.writeFileString(path.join(home, 'test-workers.json'), '{"workers":[{"name":"w","ssh":"w"}]}\n')
      const env = fleetEnv(home)

      const partial = yield* attempt({ root, selection: selected, env })
      assert.isTrue(Exit.isSuccess(partial.exit))
      assert.strictEqual(partial.spawned.length, 1)
      assert.isTrue(partial.spawned[0]?.includes('plugins/new/test/a.test.ts'))

      const nothing = yield* attempt({ root, selection: empty, env })
      assert.isTrue(Exit.isSuccess(nothing.exit))
      assert.strictEqual(nothing.spawned.length, 0)

      const allowed = yield* attempt({ root, selection: full, env, allowLocal: true })
      assert.isTrue(Exit.isSuccess(allowed.exit), allowed.said)
      assert.strictEqual(allowed.spawned.length, 1)

      const quietHome = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-test-select-quiet-home-' })
      const local = yield* attempt({ root, selection: full, env: fleetEnv(quietHome) })
      assert.isTrue(Exit.isSuccess(local.exit), local.said)
      assert.strictEqual(local.spawned.length, 1)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
