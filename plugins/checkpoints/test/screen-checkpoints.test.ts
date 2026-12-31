import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, expect, it } from '@effect/vitest'
import {
  type Checkpoint,
  type CheckpointDiffResult,
  checkpointsDiff,
  checkpointsList,
  checkpointsRewind,
  checkpointOperations,
  type RewindResult,
} from '@notrecode/checkpoints/contracts'
import { contribute } from '@notrecode/kernel/contribution'
import { definePlugin } from '@notrecode/kernel/plugin'
import { threadsCreate } from '@notrecode/threads/contracts'
import { Effect, Fiber, Ref, Schema, type Scope } from 'effect'
import * as Terminal from 'effect/Terminal'
import { runTui, makeFrames, makeTestTerminal, scratchHome, type Seen, frameMatching, localConnection } from '@notrecode/cli-plugin/testing/tui'

/**
 * The Checkpoints screen (`plans/work/ui-parity.md` T1.1): one thread's rewind points from `checkpoints.list`, `d` for what
 * changed since one (`checkpoints.diff`), and `r` twice for "Rewind to here" (`checkpoints.rewind`). The frames come from
 * the real TUI loop and the real kernel over a local connection: every key press below is one kernel call whose input
 * the real contract validated, recorded here by the operation's implementation.
 */

interface Call {
  readonly operation: string
  readonly input: Schema.Json
}

const checkpoint = (change: Pick<Checkpoint, 'id' | 'messageSeq' | 'runId' | 'kind' | 'label'> & Partial<Checkpoint>): Checkpoint => ({
  threadId: 't-1',
  project: '/p/notrecode',
  workspacePath: '/p/notrecode-threads/thread-t-1',
  jjOperationId: null,
  jjChangeId: null,
  jjCommitId: null,
  repos: [],
  fileCount: 0,
  byteCount: 0,
  truncated: false,
  createdAt: 1_700_000_000_000,
  ...change,
})

/** Newest first, as `checkpoints.list` answers: one turn checkpoint and one manual file snapshot. */
const checkpoints: ReadonlyArray<Checkpoint> = [
  checkpoint({ id: 'cp2', messageSeq: 4, runId: 'run-2', kind: 'jj', label: null }),
  checkpoint({ id: 'cp1', messageSeq: 1, runId: null, kind: 'blobs', label: 'before the refactor', workspacePath: null, fileCount: 3, byteCount: 512 }),
]

const diff: CheckpointDiffResult = {
  checkpointId: 'cp2',
  threadId: 't-1',
  messageSeq: 4,
  files: [
    { path: 'apps/tui/src/app/screens/checkpoints.ts', change: 'added', additions: 42, deletions: 0 },
    { path: 'apps/tui/src/app/view.ts', change: 'modified', additions: 3, deletions: 1 },
  ],
  truncated: false,
  patch: [
    'diff --git a/apps/tui/src/app/view.ts b/apps/tui/src/app/view.ts',
    '--- a/apps/tui/src/app/view.ts',
    '+++ b/apps/tui/src/app/view.ts',
    '@@ -1 +1,2 @@',
    '-old',
    '+new',
  ].join('\n'),
  patchTruncated: false,
  conversation: { newMessages: 2, latestSeq: 6, truncated: false },
}

const rewind: RewindResult = {
  checkpointId: 'cp2',
  files: { threadId: 't-1', kind: 'jj', workspacePath: '/p/notrecode-threads/thread-t-1', restored: 2, removed: 1, conflicted: false, repos: [] },
  conversation: { sourceThreadId: 't-1', threadId: 't-2', messageSeq: 4 },
}

/** The real contracts, with an implementation that answers the samples above and records what the TUI really sent. */
const fixture = (calls: Ref.Ref<ReadonlyArray<Call>>) => {
  const record = (operation: string) => (input: Schema.Json) => Ref.update(calls, all => [...all, { operation, input }])
  const answer = <A extends Schema.Json>(operation: string, input: Schema.Json, output: A) => Effect.andThen(record(operation)(input), Effect.succeed(output))
  return definePlugin({
    id: 'checkpoints-fixture',
    version: '0.1.0',
    operations: checkpointOperations,
    setup: Effect.succeed([
      contribute(checkpointsList).impl({ name: 'checkpoints-fixture', run: input => answer('checkpoints.list', input, [...checkpoints]) }),
      contribute(checkpointsDiff).impl({ name: 'checkpoints-fixture', run: input => answer('checkpoints.diff', input, diff) }),
      contribute(checkpointsRewind).impl({ name: 'checkpoints-fixture', run: input => answer('checkpoints.rewind', input, rewind) }),
    ]),
  })
}

const snapshot = (name: string, seen: Seen) =>
  Effect.promise(() => expect(seen.text).toMatchFileSnapshot(`./__screens__/flow-${name}-${seen.model.width}x${seen.model.height}.txt`))

/** The status line reads the context percentage once `agent.context` answers: wait for it so a frame is not a race. */
const settled = (seen: Seen) => seen.model.context !== null
const inScreen = (seen: Seen) => seen.model.overlay._tag === 'Screen' && seen.model.overlay.id === 'checkpoints' && seen.text.includes('⟲') && settled(seen)
const shows = (seen: Seen, text: string) => seen.model.overlay._tag === 'OpResult' && seen.text.includes(text) && settled(seen)

/** A real clock: the TUI's own frames are the signal a wait needs, so a timer here only ever bounds a failure. */
const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), timeout)

describe('the checkpoints screen', () => {
  live(
    'lists the open thread’s checkpoints, shows what changed since one, and rewinds after a second press',
    () =>
      Effect.gen(function* () {
        const calls = yield* Ref.make<ReadonlyArray<Call>>([])
        const home = yield* scratchHome({ plugins: { builtin: { inbox: { enabled: false } } } })
        const connection = localConnection({
          home,
          project: null,
          capabilities: ['models', 'agent-loop'],
          scripted: [{ text: ['Ready.'] }],
          plugins: [fixture(calls)],
        })
        yield* Effect.addFinalizer(() => connection.close)
        const thread = yield* connection.invoke(threadsCreate, { title: 'Fix the watcher test' })

        const term = yield* makeTestTerminal({ columns: 80, rows: 24 })
        const frames = yield* makeFrames
        const tui = yield* runTui({ connection, color: '256', onFrame: frames.onFrame }).pipe(
          Effect.provideService(Terminal.Terminal, term.terminal),
          Effect.forkScoped,
        )
        yield* frameMatching(frames, seen => seen.model.connection === 'ready' && seen.text.includes('Fix the watcher test'), 'the sidebar thread')

        // Two shift+tabs reach the sidebar; Enter opens the thread the screen reads its checkpoints from.
        yield* term.press('shift+tab', 'shift+tab', 'return')
        yield* frameMatching(frames, seen => seen.model.selected === thread.id, 'the opened thread')
        yield* term.type('/checkpoints')
        yield* term.press('return')
        const opened = yield* frameMatching(frames, inScreen, 'the checkpoint rows')
        assert.include(opened.text, 'Checkpoints · jj · 2', 'the title names the section Tab is in and the row count')
        assert.include(opened.text, '⟲ turn start · seq 4', 'a turn checkpoint names what it was taken for')
        assert.include(opened.text, '⟲ before the refactor · seq 1', 'a manual checkpoint shows its label')
        assert.include(opened.text, '[d] Changes  [r] Rewind to here twice  [esc] close')
        assert.deepStrictEqual(yield* Ref.get(calls), [{ operation: 'checkpoints.list', input: { threadId: thread.id } }])
        yield* snapshot('checkpoints', opened)

        // `d` reads what changed since the selected checkpoint; the result view shows files, counts and the patch.
        yield* term.type('d')
        const shown = yield* frameMatching(frames, seen => shows(seen, 'apps/tui/src/app/view.ts'), 'the diff result')
        assert.include(shown.text, '2 files, +45 −1 · 2 messages after')
        assert.include(shown.text, '+new')
        yield* snapshot('checkpoints-diff', shown)

        // Esc closes the result; `r` arms the rewind, and only the second press runs it.
        yield* term.press('escape')
        yield* frameMatching(frames, inScreen, 'the screen after esc')
        yield* term.type('r')
        const armed = yield* frameMatching(
          frames,
          seen => inScreen(seen) && seen.model.overlay._tag === 'Screen' && seen.model.overlay.confirming?.action === 'r',
          'the armed rewind',
        )
        assert.include(armed.text, 'press r again to run it')
        assert.deepStrictEqual(yield* Ref.get(calls), [
          { operation: 'checkpoints.list', input: { threadId: thread.id } },
          { operation: 'checkpoints.diff', input: { checkpointId: 'cp2' } },
          // Esc goes back to the screen rather than closing it; it reloads the rows it acts on.
          { operation: 'checkpoints.list', input: { threadId: thread.id } },
        ])
        yield* snapshot('checkpoints-armed', armed)

        yield* term.type('r')
        const rewound = yield* frameMatching(frames, seen => shows(seen, 'files: 2 restored'), 'the rewind result')
        assert.include(rewound.text, 'messages: forked into t-2 at seq 4')
        assert.deepStrictEqual((yield* Ref.get(calls)).at(-1), {
          operation: 'checkpoints.rewind',
          input: { checkpointId: 'cp2', files: true, conversation: true, confirm: true },
        })
        yield* snapshot('checkpoints-rewind', rewound)

        // Esc leaves the result for the screen, Esc again closes it, then ctrl+q quits: a key inside an overlay stays there.
        yield* term.press('escape', 'escape', 'ctrl+q')
        yield* Fiber.join(tui)
      }),
    // Boots a runtime with SQLite and runs the TUI's real loop: about 2 s here, more when the machine is loaded.
    30_000,
  )
})
