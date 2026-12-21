import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Option, Path, Schema, type Scope } from 'effect'
import { runCliIn, startCli } from '@notrecode/cli-plugin/testing'
import { scratch } from '@notrecode/cli-plugin/testing/scratch'

/**
 * M52 review: `notre chat` and `notre -p` hand their turn to this home's `notre serve`, but `notre runs retry` and `notre
 * runs resume` still drove the run in their own process beside it, so closing the terminal stopped a retried turn the
 * serve would have kept. They now place the run by the same rule (`placement.decide`): the serve drives it when it takes
 * the turn, `--local` keeps it here and says so, and with no serve they run here and print what they always printed.
 *
 * The scripted model tells the two places apart: each boot replays the script from its first turn, so a conversation's
 * first call fails and its second answers. The serve failed the turn once; a retry it drives answers, while a retry this
 * process drives starts the script again and fails.
 */

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout?: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), timeout)

const RunList = Schema.fromJsonString(Schema.Array(Schema.Struct({ runId: Schema.String, state: Schema.String })))
const Summary = Schema.fromJsonString(Schema.Struct({ runId: Schema.String, state: Schema.String }))

describe('notre runs retry and runs resume hand the run to this home’s notre serve', () => {
  live(
    'the serve drives a retried or resumed run; --local keeps it here and says so',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const dirs = yield* scratch
        yield* fs.writeFileString(path.join(dirs.home, 'config.json'), JSON.stringify({ approvals: { mode: 'full-access' } }))
        const script = path.join(dirs.root, 'turns.json')
        yield* fs.writeFileString(
          script,
          JSON.stringify([
            { match: 'retry-me', fail: 'invalid-request' },
            { match: 'retry-me', text: ['Retried on the serve.'] },
          ]),
        )
        const env = { NOTRECODE_SCRIPTED_MODEL: script }
        const notre = (args: ReadonlyArray<string>) => runCliIn({ home: dirs.home, project: dirs.project, args, env })
        const serve = yield* startCli({ home: dirs.home, project: dirs.project, args: ['serve', '--port', '0'], env })
        const url = yield* serve.nextLine
        yield* Effect.addFinalizer(() => serve.stop)

        // The turn goes to the serve, whose first scripted call fails it.
        const failedChat = yield* notre(['chat', 'new', 'retry-me', '--yes'])
        assert.isFalse(failedChat.success, failedChat.output)
        assert.include(failedChat.stderr, `[handed to notre serve at ${url}`, failedChat.stderr)
        const [failed] = Schema.decodeUnknownSync(RunList)((yield* notre(['runs', 'list', '--json'])).stdout)
        assert.strictEqual(failed?.state, 'failed')
        const runId = failed?.runId ?? ''

        // `--local` drives it here: this boot's script starts over, so the retry fails again, and the line says where it ran.
        const local = yield* notre(['runs', 'retry', runId, '--local'])
        assert.isFalse(local.success, local.output)
        assert.include(local.stdout, 'retrying\tfailed')
        assert.include(local.stderr, '[--local: the run runs in this process and stops with it]', local.stderr)
        assert.notInclude(local.stderr, '[handed to notre serve', local.stderr)

        // Without `--local` the serve drives it: its script moves on to the answer, and the run completes.
        const retried = yield* notre(['runs', 'retry', runId])
        assert.isTrue(retried.success, `${retried.failure?.message ?? ''}\n${retried.output}`)
        assert.include(retried.stdout, 'retrying\tcompleted')
        assert.include(retried.stderr, `[handed to notre serve at ${url}: run ${runId} runs there`, retried.stderr)
        const tail = yield* notre(['threads', 'messages', (yield* threadOf(notre, runId)) ?? ''])
        assert.include(tail.output, 'Retried on the serve.', tail.output)

        // `runs resume` follows the same rule; `--json` keeps stdout the one document.
        const resumed = yield* notre(['runs', 'resume', runId, '--json'])
        assert.isTrue(resumed.success, resumed.output)
        assert.deepStrictEqual(Schema.decodeUnknownSync(Summary)(resumed.stdout), { runId, state: 'completed' })
        assert.include(resumed.stderr, `[handed to notre serve at ${url}: run ${runId} runs there`, resumed.stderr)
        const resumedHere = yield* notre(['runs', 'resume', runId, '--local'])
        assert.isTrue(resumedHere.success, resumedHere.output)
        assert.include(resumedHere.stdout, 'resumed\tcompleted')
        assert.include(resumedHere.stderr, '[--local: the run runs in this process and stops with it]', resumedHere.stderr)
      }),
    // One serve (full CLI profile, SQLite, every capability), then six commands that each boot a profile.
    240_000,
  )

  live(
    'without a serve they run here as they always did, with no placement line',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const dirs = yield* scratch
        const script = path.join(dirs.root, 'turns.json')
        yield* fs.writeFileString(script, JSON.stringify([{ fail: 'server' }]))
        const env = { NOTRECODE_SCRIPTED_MODEL: script }
        const notre = (args: ReadonlyArray<string>) => runCliIn({ home: dirs.home, project: dirs.project, args, env })
        assert.isFalse((yield* notre(['chat', 'new', 'fails', '--yes'])).success)
        const [failed] = Schema.decodeUnknownSync(RunList)((yield* notre(['runs', 'list', '--json'])).stdout)
        const resumed = yield* notre(['runs', 'resume', failed?.runId ?? '', '--json'])
        assert.isTrue(resumed.success, resumed.output)
        assert.strictEqual(Schema.decodeUnknownSync(Summary)(resumed.stdout).state, 'failed')
        assert.strictEqual(resumed.stderr, '', 'a run placed where it always ran says nothing')
      }),
    120_000,
  )
})

const Shown = Schema.fromJsonString(Schema.Struct({ threadId: Schema.NullOr(Schema.String) }))

/** The thread a run belongs to, read the way a person would: `runs show --json`. */
const threadOf = (notre: (args: ReadonlyArray<string>) => ReturnType<typeof runCliIn>, runId: string) =>
  Effect.map(notre(['runs', 'show', runId, '--json']), shown => Option.getOrUndefined(Schema.decodeUnknownOption(Shown)(shown.stdout))?.threadId ?? undefined)
