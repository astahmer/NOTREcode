import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Stream, type Scope } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { runCliIn, runMainIn } from '@notrecode/cli-testing'
import { scratch } from '@notrecode/cli-testing/scratch'

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), timeout)

const parse = <A>(text: string): A => JSON.parse(text)

const jj = (args: ReadonlyArray<string>, cwd: string) =>
  Effect.scoped(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const child = yield* spawner.spawn(
        ChildProcess.make('jj', [...args], { cwd, env: { JJ_USER: 'Notrecode Test', JJ_EMAIL: 'test@notrecode.local' }, extendEnv: true }),
      )
      const [stderr, exitCode] = yield* Effect.all([Stream.mkString(Stream.decodeText(child.stderr)), child.exitCode], { concurrency: 'unbounded' })
      if (exitCode !== 0) return yield* Effect.fail(new Error(`jj ${args.join(' ')} failed: ${stderr}`))
    }),
  )

interface ProcessRecord {
  readonly name: string
  readonly status: string
  readonly pid: number | null
}

describe('W1 commands against real processes', () => {
  live(
    'notre processes: start, ps, logs, logs -f, restart and stop drive a real supervisor',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const run = (args: ReadonlyArray<string>) => runCliIn({ home: dirs.home, project: dirs.project, args })
        // The supervisor is a detached process under this temporary home: stop it whatever the test outcome.
        yield* Effect.addFinalizer(() => Effect.ignore(run(['ops', 'run', 'processes.shutdown', '{"confirm":true}'])))

        // A process that exits by itself: `logs -f` ends once its output is drained, which is the signal to read it.
        const once = yield* run(['processes', 'start', 'once', 'echo ready', '--json'])
        assert.isTrue(once.success, once.output)
        const followed = yield* run(['processes', 'logs', 'once', '-f'])
        assert.isTrue(followed.success, followed.output)
        assert.include(followed.stdout, 'ready')
        const logs = yield* run(['processes', 'logs', 'once', '--json'])
        assert.include(parse<{ text: string }>(logs.stdout).text, 'ready')
        assert.strictEqual(parse<{ process: ProcessRecord }>(logs.stdout).process.status, 'exited')

        const started = yield* run(['processes', 'start', 'web', 'exec sleep 30', '--json'])
        assert.isTrue(started.success, started.output)
        assert.deepInclude(parse<ProcessRecord>(started.stdout), { name: 'web', status: 'running' })

        const listed = yield* run(['ps', '--json'])
        assert.deepStrictEqual(
          parse<ReadonlyArray<ProcessRecord>>(listed.stdout).map(process => [process.name, process.status]),
          [
            ['web', 'running'],
            ['once', 'exited'],
          ],
        )

        const again = yield* run(['processes', 'start', 'web', 'echo other', '--json'])
        assert.strictEqual(parse<ProcessRecord>(again.stdout).pid, parse<ProcessRecord>(started.stdout).pid, 'idempotent by name')

        const restarted = yield* run(['processes', 'restart', 'web', '--json'])
        assert.isTrue(restarted.success, restarted.output)
        assert.notStrictEqual(parse<ProcessRecord>(restarted.stdout).pid, parse<ProcessRecord>(started.stdout).pid)

        const stopped = yield* run(['processes', 'stop', 'web', '--json'])
        assert.strictEqual(parse<ProcessRecord>(stopped.stdout).status, 'stopped')
        assert.include((yield* run(['ps'])).stdout, 'web\tstopped')

        const unknown = yield* runMainIn({ home: dirs.home, project: dirs.project, args: ['processes', 'stop', 'nope'] })
        assert.strictEqual(unknown.exitCode, 4, unknown.stderr)
      }),
    // A real supervisor spawn (Node start-up) plus a stop with its grace period: seconds, not milliseconds.
    60_000,
  )

  live(
    'notre workspaces recipe previews the slot, ports, environment and copied files of a new workspace',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* jj(['git', 'init'], dirs.project)
        yield* dirs.write('.gitignore', '.env\nlocal-settings.json\n')
        yield* dirs.write('.env', 'SECRET_NAME=value\n')
        yield* dirs.write('local-settings.json', '{"offline":true}\n')
        yield* (yield* FileSystem.FileSystem).makeDirectory(`${dirs.project}/.notrecode`)
        yield* dirs.write('.notrecode/workspace.json', JSON.stringify({ setup: ['true'], copy: ['.env', 'local-settings.json'], ports: { app: 3000 } }))
        // An untrusted project's recipe withholds its setup and env (08b04a62b): trust it, as its owner would.
        const trusted = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['trust', '--yes'] })
        assert.isTrue(trusted.success, trusted.output)
        const preview = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['workspaces', 'recipe', '--json'] })
        assert.isTrue(preview.success, preview.output)
        const view = parse<{
          slot: number
          ports: Record<string, number>
          files: ReadonlyArray<string>
          withheld: ReadonlyArray<string>
          environment: Record<string, string>
          applied: boolean
        }>(preview.stdout)
        // `.env` matches a copy rule and is still withheld: a secret never rides along without the explicit opt-in.
        assert.deepInclude(view, { slot: 0, ports: { app: 3000 }, files: ['local-settings.json'], withheld: ['.env'], applied: false })
        assert.strictEqual(view.environment['NOTRECODE_PORT_APP'], '3000')
        const human = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['workspaces', 'recipe'] })
        assert.include(human.stdout, 'setup  true')
        assert.include(human.stdout, 'copy   local-settings.json')
        assert.include(human.stdout, 'withheld .env')
      }),
    // `jj git init` plus a jj root/file list from the recipe query.
    30_000,
  )
})
