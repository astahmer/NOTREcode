import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Option, Schema, type Scope } from 'effect'
import { runCliIn } from '@notrecode/cli-testing'
import { scratch, type Scratch } from '@notrecode/cli-testing/scratch'

/**
 * `notre -r` with no id off a terminal, `notre repl -c` and a short id prefix (QA 2026-11-26): `-r` alone was "Missing value
 * for flag --resume", `notre repl -c` was "Unrecognized flag: -c", and `--resume` only took the whole id.
 */

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout?: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), timeout)

// Each seeded `notre` boot loads the full CLI profile; the REPL runs after them still in-process.
const boots = 60_000

const idOf = (output: string): string => /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/u.exec(output)?.[0] ?? ''

/** What `threads list --json` prints: the first thread is the most recently updated one. */
const ThreadsPage = Schema.Struct({ threads: Schema.Array(Schema.Struct({ id: Schema.String })) })
const decodeThreadsPage = Schema.decodeUnknownOption(Schema.fromJsonString(ThreadsPage))

/** One thread with one message, created through the CLI another process would use. */
const create = (dirs: Scratch, title: string, text: string) =>
  Effect.gen(function* () {
    const created = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['threads', 'new', title] })
    assert.isTrue(created.success, created.output)
    const id = idOf(created.stdout)
    assert.notStrictEqual(id, '')
    const sent = yield* runCliIn({
      home: dirs.home,
      project: dirs.project,
      args: ['ops', 'run', 'messages.send', JSON.stringify({ thread: id, parts: [{ _tag: 'Text', text }] }), '--json'],
    })

    assert.isTrue(sent.success, sent.output)
    return id
  })

/** Two threads in this project and the one `threads list` puts first. */
const seed = (dirs: Scratch) =>
  Effect.gen(function* () {
    const older = yield* create(dirs, 'older thread', 'older question')
    const newest = yield* create(dirs, 'newest thread', 'new question')
    const listed = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['threads', 'list', '--json'] })

    const latest = Option.match(decodeThreadsPage(listed.stdout), { onNone: () => '', onSome: page => page.threads[0]?.id ?? '' })
    assert.notStrictEqual(latest, '', listed.stdout)
    return { older, newest, latest }
  })

const repl = (dirs: Scratch, args: ReadonlyArray<string>) => runCliIn({ home: dirs.home, project: dirs.project, args, lines: ['/exit'] })

describe('notre --resume without an id, and the repl flags', () => {
  live(
    'off a terminal, -r with no id continues the most recent thread and says so in one line',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const seeded = yield* seed(dirs)
        const resumed = yield* repl(dirs, ['repl', '-r'])
        assert.isTrue(resumed.success, resumed.output)
        const fallback = resumed.stderr.split('\n').filter(line => line.includes('no terminal'))
        assert.strictEqual(fallback.length, 1, `one line says a terminal was missing, not the picker: ${resumed.stderr}`)
        assert.include(fallback[0], seeded.latest)
        assert.include(resumed.stderr, `thread ${seeded.latest}`)
        assert.include(resumed.stdout, seeded.latest === seeded.newest ? 'new question' : 'older question')
      }),
    boots,
  )

  live(
    'notre repl -c continues the most recent thread of the project',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const seeded = yield* seed(dirs)
        const continued = yield* repl(dirs, ['repl', '-c'])
        assert.isTrue(continued.success, continued.output)
        assert.include(continued.stderr, `thread ${seeded.latest}`)
        assert.include(continued.stdout, seeded.latest === seeded.newest ? 'new question' : 'older question')
        assert.notInclude(continued.stderr, 'unrecognized', 'repl -c is a known flag')
      }),
    boots,
  )

  live(
    'notre repl --resume takes the short id prefix the REPL prompt prints',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const seeded = yield* seed(dirs)
        const resumed = yield* repl(dirs, ['repl', '--resume', seeded.older.slice(0, 8)])
        assert.isTrue(resumed.success, resumed.output)
        assert.include(resumed.stderr, `thread ${seeded.older}`)
        assert.include(resumed.stdout, 'older question')
      }),
    boots,
  )

  live(
    'a bare notre -r parses as help off a terminal, not as a missing flag value',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const bare = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['-r'] })
        assert.isTrue(bare.success, bare.output)
        assert.include(bare.stdout, 'USAGE')
        assert.notInclude(bare.output, 'Missing value')
      }),
    boots,
  )

  live(
    'repl refuses -c together with --resume, like the root command',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const seeded = yield* seed(dirs)
        const conflict = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['repl', '-c', '-r', seeded.older] })
        assert.isFalse(conflict.success)
        assert.strictEqual(conflict.failure?.message, '-c and --resume both pick a thread')
        assert.strictEqual(conflict.exitCode, 2)
      }),
    boots,
  )
})
