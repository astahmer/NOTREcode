import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path, Schema, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import type { EvalTask } from '../src/options.ts'
import { makeScorers } from '../src/scorers.ts'
import { loadTaskFiles } from '../src/task-files.ts'

/** This repository's own eval tasks: the ones that compare notrecode's roles. */
const directory = new URL('../../../.notrecode/evals', import.meta.url).pathname

const ShellCall = Schema.Struct({
  toolCalls: Schema.Array(Schema.Struct({ name: Schema.Literal('shell_run'), params: Schema.Struct({ command: Schema.String }) })),
})
const decodeShellCall = Schema.decodeUnknownOption(ShellCall)

/** Every `shell_run` command of a task's dry-run script: its reference solution. */
const commandsOf = (task: EvalTask) =>
  (task.script ?? []).flatMap(step => {
    const call = decodeShellCall(step)
    return call._tag === 'Some' ? call.value.toolCalls.map(each => each.params.command) : []
  })

const workspaceOf = (task: EvalTask) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const workspace = yield* fs.makeTempDirectoryScoped({ prefix: `evals-${task.id}-` })
    for (const [file, content] of Object.entries(task.files ?? {})) {
      yield* fs.makeDirectory(path.dirname(path.join(workspace, file)), { recursive: true })
      yield* fs.writeFileString(path.join(workspace, file), content)
    }

    return workspace
  })

const sh = (command: string, cwd: string) =>
  Effect.scoped(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const handle = yield* spawner.spawn(ChildProcess.make('sh', ['-c', command], { cwd, stdout: 'pipe', stderr: 'pipe' }))
      const [, , code] = yield* Effect.all([Stream.runDrain(handle.stdout), Stream.runDrain(handle.stderr), handle.exitCode], { concurrency: 'unbounded' })

      return Number(code)
    }),
  )

// Each task runs `node --test` and shell checks a few times: about 6 s for the sixteen tasks on an Apple M4.
const timeout = 60_000

describe('the repository’s eval tasks', () => {
  it.effect(
    'load with no skips, and each one’s deterministic scorers fail its starting files and pass its reference script',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const loaded = yield* loadTaskFiles({ fs, path, directories: [directory] })
        assert.deepStrictEqual(loaded.skipped, [])
        assert.deepStrictEqual(loaded.tasks.map(entry => entry.task.id).sort(), [
          'dl-fix-eight-modules',
          'dl-locale-fill',
          'dl-service-errors',
          'dl-single-rename',
          'dl-spec-client',
          'dl-three-packages',
          'fix-failing-test',
          'fix-pagination',
          'license-headers',
          'orders-summary',
          'plan-lockout',
          'refactor-split-module',
          'rename-across-files',
          'team-credits',
          'todo-report',
          'ui-copy',
        ])
        const scorers = makeScorers({ fs, path, spawner: yield* ChildProcessSpawner.ChildProcessSpawner })
        // The judge is out of scope here: a perfect verdict isolates the deterministic checks.
        const judge = () => Effect.succeed({ score: 1, reason: '' })
        for (const entry of loaded.tasks) {
          const task = entry.task
          const before = yield* Effect.scoped(
            Effect.flatMap(workspaceOf(task), workspace => scorers.score({ workspace, task, reply: '', judge, skillsLoaded: [] })),
          )
          const after = yield* Effect.scoped(
            Effect.gen(function* () {
              const workspace = yield* workspaceOf(task)
              for (const command of commandsOf(task)) assert.strictEqual(yield* sh(command, workspace), 0, `${task.id}: its script runs`)
              return yield* scorers.score({ workspace, task, reply: 'the plan', judge, skillsLoaded: [] })
            }),
          )
          if (task.id !== 'plan-lockout') assert.isFalse(before.pass, `${task.id}: the starting files must not already pass`)
          assert.isTrue(after.pass, `${task.id}: the reference script passes: ${after.lines.map(line => line.reason).join('; ')}`)
        }
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    timeout,
  )
})
