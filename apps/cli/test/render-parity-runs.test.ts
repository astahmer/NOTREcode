import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Schema } from 'effect'
import { scratch, withScript } from '@notrecode/cli-testing/scratch'
import { notre, parityRecorder } from './parity.ts'

/**
 * Parity of the retired commands that read a thread and its runs, beside `render-parity.test.ts` and
 * `render-parity-triggers.test.ts`: three files, so a gate runs them on three workers.
 */

/** Read a file, then edit it: a turn that parks on the edit's approval unless `--yes`. */
const editScript = JSON.stringify([
  { text: ['Reading.'], toolCalls: [{ name: 'fs_read', params: { path: 'notes.txt' } }] },
  { toolCalls: [{ name: 'fs_edit', params: { path: 'notes.txt', edits: [{ old: 'hello', new: 'goodbye' }] } }] },
  { text: ['Done.'] },
])

describe('the second wave of retired commands prints what the hand-written ones printed', () => {
  it.live(
    'threads, runs, checkpoints, agents, trust, code, mcp, watchtower and workspaces',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* dirs.write('notes.txt', 'hello world\n')
        yield* dirs.write('readme.txt', 'plain text\n')
        const env = yield* withScript(dirs, editScript)
        const parity = yield* parityRecorder(dirs, env)
        const check = parity.check
        // `processes list` and `ps` below start this home's supervisor: stop it before the temporary home goes away.
        yield* Effect.addFinalizer(() => Effect.ignore(notre(dirs, ['ops', 'run', 'processes.shutdown', '{"confirm":true}'])))

        yield* check('threads-list-empty', ['threads', 'list'])
        const created = yield* notre(dirs, ['threads', 'new', 'parity thread'])
        const thread = created.stdout.split('\n')[0] ?? ''
        yield* check('threads-rename', ['threads', 'rename', thread, 'renamed parity thread'])
        yield* check('threads-search', ['threads', 'search', 'turn'])
        yield* check('threads-search-none', ['threads', 'search', 'zzzunmatched'])
        yield* check('threads-fork', ['threads', 'fork', thread])
        yield* check('threads-export', ['threads', 'export', thread])
        yield* check('threads-archive', ['threads', 'archive', thread])
        yield* check('threads-list', ['threads', 'list'])
        yield* check('threads-list-all', ['threads', 'list', '--all', '--limit', '1'])
        yield* check('threads-unarchive-env', ['threads', 'unarchive'], { NOTRE_THREAD_ID: thread })
        yield* check('threads-archive-missing', ['threads', 'archive', 'no-such-thread'])

        const done = yield* notre(dirs, ['chat', 'new', 'rename hello', '--yes', '--json'], env)
        assert.isTrue(done.success, done.output)
        const turn = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({ threadId: Schema.String, runId: Schema.String })))(done.stdout)
        yield* dirs.write('notes.txt', 'hello world\n')
        const parked = yield* notre(dirs, ['chat', 'new', 'rename hello again'], env)
        assert.isFalse(parked.success, parked.output)
        const runs = Schema.decodeUnknownSync(
          Schema.fromJsonString(Schema.Array(Schema.Struct({ runId: Schema.String, state: Schema.String, threadId: Schema.NullOr(Schema.String) }))),
        )((yield* notre(dirs, ['runs', 'list', '--json'])).stdout)
        const waitingRun = runs.find(run => run.state === 'waitingApproval')
        const waiting = waitingRun?.runId ?? '<none>'

        // Not parity: `runs list` switched to the `runs.list` Table every channel draws (recorded after the switch).
        yield* check('runs-list', ['runs', 'list'])
        yield* check('runs-list-waiting', ['runs', 'list', '--state', 'waitingApproval', '--thread', waitingRun?.threadId ?? '<none>'])
        yield* check('runs-list-none', ['runs', 'list', '--kind', 'nope'])
        // Not parity: `runs show` prints the `runs.get` Text report every channel draws now (recorded after the switch).
        yield* check('runs-show', ['runs', 'show', turn.runId])
        yield* check('runs-show-env', ['runs', 'show'], { NOTRE_RUN_ID: turn.runId })
        yield* check('runs-pause', ['runs', 'pause', waiting])
        yield* check('runs-reject', ['runs', 'reject', waiting, '--reason', 'not now'])
        // Not parity: `runs approve` shows the call it binds to and asks first, so a pipe without --yes is refused (multiplayer M6).
        yield* check('runs-approve-answered', ['runs', 'approve', waiting])
        yield* check('runs-retry', ['runs', 'retry', waiting])
        yield* check('runs-stop', ['runs', 'stop', waiting, '--yes'])
        yield* check('runs-resume-cancelled', ['runs', 'resume', waiting])
        yield* check('runs-show-missing', ['runs', 'show', 'no-such-run'])

        const listed = yield* notre(dirs, ['checkpoints', 'list', turn.threadId, '--json'])
        const checkpoint = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(Schema.Struct({ id: Schema.String }))))(listed.stdout)[0]?.id ?? '<none>'
        yield* check('checkpoints-list', ['checkpoints', 'list', turn.threadId])
        yield* check('checkpoints-list-env', ['checkpoints', 'list'], { NOTRE_THREAD_ID: thread })
        // The baseline starts from a checkpoint id flag: the thread is the command's positional now, so `since` can
        // resolve the same way (`notre checkpoints diff <thread> --since-message <id>`).
        yield* check('checkpoints-diff', ['checkpoints', 'diff', '--checkpoint', checkpoint])

        yield* check('agents-show', ['agents', 'show', 'default'])
        yield* check('agents-show-missing', ['agents', 'show', 'nobody'])
        yield* check('trust-status', ['trust', 'status'])
        yield* check('code-diagnostics', ['code', 'diagnostics', 'readme.txt'])
        yield* check('mcp-list', ['mcp', 'list'])
        yield* check('mcp-refresh', ['mcp', 'refresh'])
        yield* check('watchtower-diff', ['watchtower', 'diff'])
        yield* check('workspaces-path-missing', ['workspaces', 'path', turn.threadId])
        yield* check('workspaces-status-missing', ['workspaces', 'status', turn.threadId])
        yield* check('processes-list', ['processes', 'list'])
        yield* check('ps', ['ps'])
        yield* check('processes-stop-missing', ['processes', 'stop', 'nothing'])
        assert.deepStrictEqual(parity.mismatches, [])
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // About forty in-process boots of the full CLI profile and two scripted turns.
    120_000,
  )
})
