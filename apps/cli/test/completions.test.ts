import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Schema, type Scope } from 'effect'
import { runCliIn } from '@notrecode/cli-testing'
import { scratch, sharingScratch } from '@notrecode/cli-testing/scratch'

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout?: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), timeout)

// Each test's first call in its fresh home boots the runtime to build the exposed manifest, and the file's first one also
// imports it: 5.2-5.8 s for the three (concurrent) tests at load 18 on an M4, the same at edc99a4d. Later calls take ~20 ms.
const bootsRuntime = 30_000

const complete = (dirs: { readonly home: string; readonly project: string }, words: ReadonlyArray<string>) =>
  Effect.map(runCliIn({ home: dirs.home, project: dirs.project, args: ['__complete', '--', ...words] }), result =>
    result.stdout.split('\n').filter(line => line.length > 0),
  )

describe.concurrent('completions', () => {
  live(
    'scripts for bash, zsh and fish delegate to `notre __complete`',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        for (const shell of ['bash', 'zsh', 'fish']) {
          const result = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['completions', shell] })
          assert.isTrue(result.success, shell)
          assert.include(result.stdout, 'notre __complete --', shell)
        }
        const unknown = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['completions', 'powershell'] })
        assert.strictEqual(unknown.exitCode, 2)
      }),
    bootsRuntime,
  )

  live(
    '__complete walks the same command tree the parser uses, and stays out of --help',
    () =>
      Effect.gen(function* () {
        const dirs = yield* sharingScratch
        const top = yield* complete(dirs, [''])
        for (const name of ['threads', 'ops', 'runs', 'guide', 'completions', 'status']) assert.include(top, name)
        assert.notInclude(top, '__complete')
        // `threads.share` (members) is a generated command beside the hand-written `show`.
        assert.deepStrictEqual(yield* complete(dirs, ['threads', 'sh']), ['show', 'share'])
        assert.include(yield* complete(dirs, ['ops', 'describe', 'threads.c']), 'threads.create')
        assert.deepStrictEqual(yield* complete(dirs, ['-p', '--output-format', '']), ['text', 'json', 'stream-json'])
        assert.include(yield* complete(dirs, ['threads', 'list', '--l']), '--limit')
        assert.include(yield* complete(dirs, ['guide', '']), 'headless')
        const help = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['--help'] })
        assert.notMatch(help.stdout, /^\s+__complete\b/m, 'the hidden command is not listed')
      }),
    bootsRuntime,
  )

  live(
    'thread, run and agent ids come from live queries',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const created = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['threads', 'new', 'complete me', '--json'] })
        const thread = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({ id: Schema.String })))(created.stdout)
        assert.deepStrictEqual(yield* complete(dirs, ['threads', 'show', '']), [thread.id])
        assert.deepStrictEqual(yield* complete(dirs, ['-p', '--resume', thread.id.slice(0, 4)]), [thread.id])
        assert.deepStrictEqual(yield* complete(dirs, ['runs', 'show', '']), [])
        // The role profiles (`roleProfiles`) and `didi`, the built-in Discord reply profile, listed after the default agent.
        assert.deepStrictEqual(yield* complete(dirs, ['agents', 'show', '']), [
          'default',
          'designer',
          'drawer',
          'executor',
          'planner',
          'qa-tester',
          'researcher',
          'reviewer',
          'didi',
        ])
        assert.deepStrictEqual(yield* complete(dirs, ['agents', 'show', 'def']), ['default'])
      }),
    bootsRuntime,
  )
})
