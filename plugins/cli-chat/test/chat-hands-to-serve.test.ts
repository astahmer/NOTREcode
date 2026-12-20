import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Duration, Effect, FileSystem, Option, Path, Schedule, Schema, type Scope } from 'effect'
import { runCliIn, startCli } from '@notrecode/cli-plugin/testing'
import { scratch, type Scratch } from '@notrecode/cli-plugin/testing/scratch'

/**
 * VISION §6 item 10: a turn `notre chat` started in a one-shot process died with it, even while this home's `notre serve`
 * (which keeps every runtime the turn needs) was running. The command now hands the turn to that serve: it streams the
 * answer as before, and Ctrl-C only stops watching, with a line saying where to follow it. Without a serve, or with
 * `--local`, the turn runs here as it always did, and the command says it stops with it.
 */

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout?: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), timeout)

/** Polls `read` until it answers something, bounded: a command's progress is read, never waited for with a timer. */
const eventually = <A, E, R>(read: Effect.Effect<A | undefined, E, R>, message: string, timeout: Duration.Input = '60 seconds') =>
  read.pipe(
    Effect.repeat({ schedule: Schedule.spaced('100 millis'), until: (value): value is A => value !== undefined }),
    Effect.timeoutOption(timeout),
    Effect.flatMap(found => (Option.isSome(found) && found.value !== undefined ? Effect.succeed(found.value) : Effect.fail(new Error(message)))),
  )

const RunList = Schema.fromJsonString(Schema.Array(Schema.Struct({ runId: Schema.String, state: Schema.String })))

/**
 * A home whose tools run unasked (the turn reaches its shell command instead of parking on an approval), with one scripted
 * conversation per message: `outlive-me` blocks on a gate file this test creates only after the command detached.
 */
const servedHome = (dirs: Scratch, gate: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    yield* fs.writeFileString(path.join(dirs.home, 'config.json'), JSON.stringify({ approvals: { mode: 'full-access' } }))
    const script = path.join(dirs.root, 'turns.json')
    yield* fs.writeFileString(
      script,
      JSON.stringify([
        { match: 'stream-me', text: ['Streamed from the serve.'] },
        { match: 'outlive-me', toolCalls: [{ name: 'shell_run', params: { command: `until [ -f '${gate}' ]; do sleep 0.1; done; echo released` } }] },
        { match: 'outlive-me', text: ['Outlived the command.'] },
        { match: 'local-me', text: ['Answered in this process.'] },
      ]),
    )

    return { NOTRECODE_SCRIPTED_MODEL: script }
  })

describe('notre chat hands its turn to this home’s notre serve', () => {
  live(
    'streams a turn the serve runs, detaches on Ctrl-C leaving it running there, and `--local` keeps it here',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const dirs = yield* scratch
        const gate = path.join(dirs.root, 'gate')
        const env = yield* servedHome(dirs, gate)
        const notre = (args: ReadonlyArray<string>) => runCliIn({ home: dirs.home, project: dirs.project, args, env })
        const serve = yield* startCli({ home: dirs.home, project: dirs.project, args: ['serve', '--port', '0'], env })
        const url = yield* serve.nextLine
        yield* Effect.addFinalizer(() => serve.stop)

        // Streams until done, as a turn run here does: the answer on stdout, the hand-off and the end on stderr.
        const streamed = yield* notre(['chat', 'stream-me'])
        assert.isTrue(streamed.success, streamed.output)
        assert.include(streamed.stdout, 'Streamed from the serve.')
        assert.include(streamed.stderr, `[handed to notre serve at ${url}`, streamed.stderr)
        assert.include(streamed.stderr, ': completed', streamed.stderr)

        // Ctrl-C while the serve runs the turn's tool: the command leaves, the turn does not.
        const chat = yield* startCli({ home: dirs.home, project: dirs.project, args: ['chat', 'outlive-me'], env })
        const threadId = yield* eventually(
          Effect.map(chat.stderr, text => /\[handed to notre serve at \S+: thread (\S+)/u.exec(text)?.[1]),
          `the command never said it handed the turn to the serve`,
        )
        const runs = (thread: string) =>
          notre(['runs', 'list', '--thread', thread, '--json']).pipe(
            Effect.flatMap(listed => Schema.decodeUnknownEffect(RunList)(listed.stdout)),
            Effect.orElseSucceed(() => []),
          )
        yield* eventually(
          Effect.map(runs(threadId), all => (all.some(run => run.state === 'running') ? true : undefined)),
          'the handed turn never started running on the serve',
        )
        const stopped = yield* chat.stop
        assert.match(stopped.stderr, /\[detached: run \S+ keeps running on notre serve at /u, stopped.stderr)
        assert.include(stopped.stderr, `notre chat ${threadId} --follow`, 'the line says how to follow it')
        assert.include(stopped.stderr, `${url}/?thread=${threadId}`, 'and where to watch it in the browser')

        yield* fs.writeFileString(gate, '')
        const done = yield* eventually(
          Effect.map(runs(threadId), all => all.find(run => run.state === 'completed')),
          'the turn the command handed off never completed after the command left',
        )
        assert.strictEqual(done.state, 'completed')
        const tail = yield* notre(['threads', 'messages', threadId])
        assert.include(tail.output, 'Outlived the command.', tail.output)

        // `--local` keeps today's behaviour, and says so.
        const local = yield* notre(['chat', 'local-me', '--local'])
        assert.isTrue(local.success, `${local.failure?.message ?? ''}\n${local.failure?.hint ?? ''}\n${local.output}`)
        assert.include(local.stdout, 'Answered in this process.')
        assert.notInclude(local.stderr, '[handed to notre serve')
        assert.include(local.stderr, 'runs in this process and stops with it', local.stderr)
      }),
    // One serve (full CLI profile, SQLite, every capability), then three turns, one of them held by a gate.
    240_000,
  )

  live(
    'without a serve the turn runs in this process, and the command says it stops with it',
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path
        const dirs = yield* scratch
        const env = yield* servedHome(dirs, path.join(dirs.root, 'gate'))
        const alone = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['chat', 'local-me'], env })
        assert.isTrue(alone.success, alone.output)
        assert.include(alone.stdout, 'Answered in this process.')
        assert.include(alone.stderr, 'runs in this process and stops with it', alone.stderr)
        assert.include(alone.stderr, '`notre serve`', 'it names what keeps a turn running')
      }),
    120_000,
  )
})
