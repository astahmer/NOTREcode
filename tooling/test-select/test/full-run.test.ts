import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Cause, ConfigProvider, Console, Effect, Exit, FileSystem, Path, Runtime, Sink, Stream } from 'effect'
import { ChildProcessSpawner } from 'effect/process'
import type { Selection } from '@notrecode/project-checks/contracts'
import { run } from '../main.ts'
import { AffectedTests } from '../t.ts'

/**
 * A full selection used to spawn `vitest run --project unit` with no file filter: every plugin package that hit
 * `toolchain` started all of the unit project on the machine that hosts the agent threads, with fleet workers
 * configured or without them. `main.ts --run` and `t.ts` now refuse it beside a fleet (naming the fleet command), and
 * without a fleet run only the touched and nearest unit files through `ChangedFiles`, leaving the rest to CI or the
 * landing gate. Only `--allow-local` (or a CI opt-in) runs the whole project here. Child processes are answered from
 * memory (AGENTS.md Toolchain 6): the assertion is which Vitest command would have started, not a test run.
 */

const full: Selection = { _tag: 'Full', reason: 'toolchain', paths: ['plugins/new/package.json'] }
const selected: Selection = { _tag: 'Selected', files: ['plugins/new/test/a.test.ts'], recorded: 1, unrecorded: [] }
const empty: Selection = { _tag: 'Selected', files: [], recorded: 0, unrecorded: [] }

/** Every child process answered with exit 0, recording its command line; no Vitest process is started. */
const memoryProcesses = (options?: { readonly fs: FileSystem.FileSystem; readonly listed?: ReadonlyArray<string> }) => {
  const spawned: Array<ReadonlyArray<string>> = []
  const spawner = ChildProcessSpawner.make(command =>
    Effect.gen(function* () {
      if (command._tag !== 'StandardCommand') throw new Error('a pipeline is not answered from memory')
      const args = command.args.map(String)
      spawned.push([command.command, ...args])
      const listed = options?.listed
      const json = args.find(arg => arg.startsWith('--json='))
      if (options !== undefined && listed !== undefined && json !== undefined) {
        const target = json.slice('--json='.length)
        const files = JSON.stringify(listed.map(file => ({ file, projectName: 'unit' })))
        yield* Effect.promise(() => Effect.runPromise(options.fs.writeFileString(target, files).pipe(Effect.provideService(FileSystem.FileSystem, options.fs))))
      }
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

const attempt = (input: {
  readonly root: string
  readonly selection: Selection
  readonly env: Record<string, string>
  readonly allowLocal?: boolean
  readonly changed?: ReadonlyArray<string>
  /** Absolute unit files `vitest list --filesOnly --json=<path>` answers with. */
  readonly listed?: ReadonlyArray<string>
}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const processes = memoryProcesses(input.listed === undefined ? undefined : { fs, listed: input.listed })
    const output = memoryConsole()
    const exit = yield* Effect.exit(
      run({
        root: input.root,
        selection: input.selection,
        allowLocal: input.allowLocal ?? false,
        ...(input.changed === undefined ? {} : { changed: input.changed }),
      }).pipe(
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

const runCommands = (spawned: ReadonlyArray<ReadonlyArray<string>>) =>
  spawned.filter(args => args.includes('run') && args.some(arg => arg.endsWith('vitest.mjs')))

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

  it.effect('runs non-full selections here, and a full one whole only with --allow-local or a CI opt-in', () =>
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
      assert.strictEqual(runCommands(allowed.spawned).length, 1)
      assert.isUndefined(runCommands(allowed.spawned)[0]?.find(arg => arg.endsWith('.test.ts')))

      const quietHome = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-test-select-quiet-home-' })
      const localAllowed = yield* attempt({ root, selection: full, env: fleetEnv(quietHome), allowLocal: true })
      assert.isTrue(Exit.isSuccess(localAllowed.exit), localAllowed.said)
      assert.strictEqual(localAllowed.spawned.length, 1)
      assert.isUndefined(runCommands(localAllowed.spawned)[0]?.find(arg => arg.endsWith('.test.ts')))

      const ci = yield* attempt({ root, selection: full, env: { ...fleetEnv(quietHome), CI: '1' } })
      assert.isTrue(Exit.isSuccess(ci.exit), ci.said)
      assert.strictEqual(ci.spawned.length, 1)
      assert.isUndefined(runCommands(ci.spawned)[0]?.find(arg => arg.endsWith('.test.ts')))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('narrows a full selection without a fleet to the touched and nearest files, says the rest is left, and never runs the whole project', () =>
    Effect.gen(function* () {
      const { path, home, root } = yield* scratch
      const universe = ['plugins/a/test/touched.test.ts', 'plugins/a/test/near.test.ts', 'plugins/z/test/far.test.ts']
      const changed = ['plugins/a/src/thing.ts', 'plugins/a/test/touched.test.ts']
      const narrowed = yield* attempt({
        root,
        selection: full,
        env: fleetEnv(home),
        changed,
        listed: universe.map(file => path.join(root, file)),
      })

      assert.isTrue(Exit.isSuccess(narrowed.exit), narrowed.said)
      const runs = runCommands(narrowed.spawned)
      assert.strictEqual(runs.length, 1, narrowed.said)
      const args = runs[0] ?? []
      assert.isTrue(args.includes('plugins/a/test/touched.test.ts'), args.join(' '))
      assert.isTrue(args.includes('plugins/a/test/near.test.ts'), args.join(' '))
      assert.isFalse(args.includes('plugins/z/test/far.test.ts'), args.join(' '))
      assert.include(narrowed.said, 'the rest is left to CI or the landing gate')
      assert.strictEqual(narrowed.said.split('\n').filter(line => line.includes('the rest is left to CI or the landing gate')).length, 1)

      const noFiles = yield* attempt({
        root,
        selection: full,
        env: fleetEnv(home),
        changed: ['plugins/a/src/thing.ts'],
        listed: [path.join(root, 'plugins/z/test/far.test.ts')],
      })
      assert.isTrue(Exit.isSuccess(noFiles.exit), noFiles.said)
      assert.strictEqual(runCommands(noFiles.spawned).length, 0, noFiles.said)
      assert.include(noFiles.said, 'the rest is left to CI or the landing gate')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('narrows a full selection in node --run t to the touched and nearest files without starting the whole project', () =>
    Effect.gen(function* () {
      const { fs, path, root } = yield* scratch
      const universe = ['plugins/a/test/touched.test.ts', 'plugins/a/test/near.test.ts', 'plugins/z/test/far.test.ts']
      for (const file of universe) {
        yield* fs.makeDirectory(path.dirname(path.join(root, file)), { recursive: true })
        yield* fs.writeFileString(path.join(root, file), '')
      }
      const processes = memoryProcesses({ fs, listed: universe.map(file => path.join(root, file)) })
      const plan = yield* AffectedTests.fullPlan({
        root,
        selection: full,
        changed: ['plugins/a/src/thing.ts', 'plugins/a/test/touched.test.ts'],
        budgetSeconds: 20,
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, processes.spawner))

      assert.deepStrictEqual(plan.files, ['plugins/a/test/near.test.ts', 'plugins/a/test/touched.test.ts'])
      assert.include(plan.rest ?? '', 'the rest is left to CI or the landing gate')
      assert.isUndefined(plan.unsure)
      assert.strictEqual(runCommands(processes.spawned).length, 0)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
