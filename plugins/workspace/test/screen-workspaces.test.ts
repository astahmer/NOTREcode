import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, expect, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { type Workspace, workspaceOperations, workspacesDiff, workspacesList, workspacesRemove, workspacesStatus } from '@notrecode/workspace/contracts'
import { Effect, Fiber, Ref, Schema, type Scope } from 'effect'
import * as Terminal from 'effect/Terminal'
import { callsUntil, frameMatching, bootedConnection, makeFrames, makeTestTerminal, runTui, scratchHome, type Seen } from '@notrecode/cli-plugin/testing/tui'

/**
 * The Workspaces screen (`plans/work/ui-parity.md` T1.2): every thread workspace from `workspaces.list`, Tab between projects,
 * `s` for its status, `d` for its patch, and `i` / `x` to integrate or remove one behind a second press. The frames come
 * from the real TUI loop and the real kernel over a local connection: each key press is one kernel call the real contract
 * validated, recorded by the operation's implementation.
 */

interface Call {
  readonly operation: string
  readonly input: Schema.Json
}

const workspace = (change: Pick<Workspace, 'thread' | 'project' | 'name' | 'path'> & Partial<Workspace>): Workspace => ({
  base: 'main',
  vcs: 'jj',
  createdAt: 1_700_000_000_000,
  repos: [],
  ...change,
})

/** Two projects, so Tab has a second section to move to. */
const workspaces: ReadonlyArray<Workspace> = [
  workspace({ thread: 't-1', project: '/p/notrecode', name: 'thread-t-1', path: '/p/notrecode-threads/thread-t-1' }),
  workspace({ thread: 't-2', project: '/p/atelier', name: 'thread-t-2', path: '/p/atelier-threads/thread-t-2' }),
]

const status = (thread: string) => ({
  workspace:
    workspaces.find(entry => entry.thread === thread) ?? workspace({ thread, project: '/p/notrecode', name: `thread-${thread}`, path: `/p/${thread}` }),
  status: 'The working copy has no changes.',
  revisions: [{ changeId: 'k1abcdefghij', commitId: 'c1abcdefghij', description: 'fix(tui): keep the row on screen', conflicted: false, empty: false }],
  files: [],
  repos: [],
})

const diff = (thread: string) => ({
  thread,
  base: 'main',
  patch: ['diff --git a/apps/tui/src/app/view.ts b/apps/tui/src/app/view.ts', '@@ -1 +1,2 @@', '-old', '+new'].join('\n'),
  truncated: false,
  repos: [],
})

const landingEnqueue = defineOperation({
  id: 'landing.enqueue',
  kind: 'mutation',
  input: Schema.Struct({ source: Schema.Literal('thread'), thread: Schema.String }),
  output: Schema.Struct({ integration: Schema.Struct({ id: Schema.String, status: Schema.String }) }),
})

const queued = (thread: string) => ({ integration: { id: `entry-${thread}`, status: 'queued' } })

const removed = (thread: string) => ({ thread, name: `thread-${thread}`, path: `/p/${thread}`, runId: `run-${thread}` })

/** The real contracts, with an implementation that answers the samples above and records what the TUI really sent. */
const fixture = (calls: Ref.Ref<ReadonlyArray<Call>>) => {
  const record = (operation: string) => (input: Schema.Json) => Ref.update(calls, all => [...all, { operation, input }])
  const answer = <A extends Schema.Json>(operation: string, input: Schema.Json, output: A) => Effect.andThen(record(operation)(input), Effect.succeed(output))
  return definePlugin({
    id: 'workspaces-fixture',
    version: '0.1.0',
    operations: [...workspaceOperations, landingEnqueue],
    setup: Effect.succeed([
      contribute(workspacesList).impl({ name: 'workspaces-fixture', run: input => answer('workspaces.list', input, [...workspaces]) }),
      contribute(workspacesStatus).impl({
        name: 'workspaces-fixture',
        run: input => answer('workspaces.status', input, status(input.thread)),
      }),
      contribute(workspacesDiff).impl({ name: 'workspaces-fixture', run: input => answer('workspaces.diff', input, diff(input.thread)) }),
      contribute(landingEnqueue).impl({
        name: 'workspaces-fixture',
        run: input => answer('landing.enqueue', input, queued(input.thread)),
      }),
      contribute(workspacesRemove).impl({
        name: 'workspaces-fixture',
        run: input => answer('workspaces.remove', input, removed(input.thread)),
      }),
    ]),
  })
}

const snapshot = (name: string, seen: Seen) =>
  Effect.promise(() => expect(seen.text).toMatchFileSnapshot(`./__screens__/flow-${name}-${seen.model.width}x${seen.model.height}.txt`))

/** No thread is open here, so the frame is settled once the runtime answered: nothing else fills the status line. */
const settled = (seen: Seen) => seen.model.connection === 'ready'
const inScreen = (seen: Seen) =>
  seen.model.overlay._tag === 'Screen' && seen.model.overlay.id === 'workspaces' && seen.text.includes('thread-t-1') && settled(seen)
const shows = (seen: Seen, text: string) => seen.model.overlay._tag === 'OpResult' && seen.text.includes(text) && settled(seen)

/** A real clock: the TUI's own frames are the signal a wait needs, so a timer here only ever bounds a failure. */
const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), timeout)

describe('the workspaces screen', () => {
  live(
    'lists every workspace by project, shows one’s status and patch, and lands or removes one after a second press',
    () =>
      Effect.gen(function* () {
        const calls = yield* Ref.make<ReadonlyArray<Call>>([])
        // The screen stands in for the queue's rows and the workspace records: the built-in entry (and the `workspace`
        // and `tools` it requires) stays off here, or the generation is rejected for a second implementation.
        const home = yield* scratchHome({ plugins: { builtin: { inbox: { enabled: false }, 'integration-queue': { enabled: false } } } })
        const connection = yield* bootedConnection({
          home,
          project: null,
          capabilities: ['models', 'agent-loop'],
          scripted: [{ text: ['Ready.'] }],
          plugins: [fixture(calls)],
        })
        yield* Effect.addFinalizer(() => connection.close)

        const term = yield* makeTestTerminal({ columns: 80, rows: 24 })
        const frames = yield* makeFrames
        const tui = yield* runTui({ connection, color: '256', onFrame: frames.onFrame }).pipe(
          Effect.provideService(Terminal.Terminal, term.terminal),
          Effect.forkScoped,
        )
        yield* frameMatching(frames, seen => seen.model.connection === 'ready', 'the ready connection')

        yield* term.type('/workspaces')
        yield* term.press('return')
        const opened = yield* frameMatching(frames, inScreen, 'the workspace rows')
        assert.include(opened.text, 'Workspaces · notrecode · 2', 'the title names the project section Tab is in and the row count')
        assert.include(opened.text, '› thread-t-1 · jj', 'the first project’s workspace is selected')
        assert.include(opened.text, 'thread-t-2 · jj')
        assert.include(opened.text, '[s] Status  [d] Diff  [i] Land twice  [x] Remove twice  [esc] close')
        assert.deepStrictEqual(yield* Ref.get(calls), [{ operation: 'workspaces.list', input: {} }])
        yield* snapshot('workspaces', opened)

        // `s` reads the selected workspace's status: its base, its revisions above it and `jj status`.
        yield* term.type('s')
        const shownStatus = yield* frameMatching(frames, seen => shows(seen, 'k1abcdefghij'), 'the status result')
        assert.include(shownStatus.text, 'thread-t-1 · base main · 1 revision above it')
        assert.include(shownStatus.text, 'The working copy has no changes.')
        yield* snapshot('workspaces-status', shownStatus)
        assert.deepStrictEqual((yield* Ref.get(calls)).at(-1), { operation: 'workspaces.status', input: { thread: 't-1' } })

        // Esc goes back to the screen; Tab moves to the other project's section and selects its first row.
        yield* term.press('escape')
        yield* frameMatching(frames, inScreen, 'the screen after esc')
        yield* term.press('tab')
        const other = yield* frameMatching(
          frames,
          seen => inScreen(seen) && seen.model.overlay._tag === 'Screen' && seen.model.overlay.section === 1,
          'the other project',
        )
        assert.include(other.text, 'Workspaces · atelier · 2')

        yield* term.type('d')
        const shownDiff = yield* frameMatching(frames, seen => shows(seen, 'diff against main'), 'the diff result')
        assert.include(shownDiff.text, '+new')
        assert.deepStrictEqual((yield* Ref.get(calls)).at(-1), { operation: 'workspaces.diff', input: { thread: 't-2' } })
        yield* snapshot('workspaces-diff', shownDiff)

        // `i` arms the land, the second press queues the thread through landing.enqueue and reloads the list.
        yield* term.press('escape')
        yield* frameMatching(frames, inScreen, 'the screen after esc')
        yield* term.type('i')
        const armed = yield* frameMatching(
          frames,
          seen => inScreen(seen) && seen.model.overlay._tag === 'Screen' && seen.model.overlay.confirming?.action === 'i',
          'the armed land',
        )
        assert.include(armed.text, 'press i again to run it')
        const before = (yield* Ref.get(calls)).length
        assert.strictEqual((yield* Ref.get(calls))[before - 1]?.operation, 'workspaces.list', 'the first press runs nothing yet')
        yield* snapshot('workspaces-armed', armed)
        yield* term.type('i')
        yield* callsUntil(calls, before + 2, 'landing.enqueue and the reload')
        assert.deepStrictEqual(
          (yield* Ref.get(calls)).slice(before),
          [
            { operation: 'landing.enqueue', input: { source: 'thread', thread: 't-2' } },
            { operation: 'workspaces.list', input: {} },
          ],
          'land asks nothing more than the thread, then the list reloads',
        )
        const queuedCall = yield* frameMatching(frames, inScreen, 'the reloaded list')
        yield* snapshot('workspaces-integrated', queuedCall)

        // `x` removes the selected workspace, and only the second press carries the confirmation.
        const beforeRemove = (yield* Ref.get(calls)).length
        yield* term.type('x')
        yield* frameMatching(
          frames,
          seen => inScreen(seen) && seen.model.overlay._tag === 'Screen' && seen.model.overlay.confirming?.action === 'x',
          'the armed remove',
        )
        assert.strictEqual((yield* Ref.get(calls)).length, beforeRemove, 'the first press runs nothing')
        yield* term.type('x')
        yield* callsUntil(calls, beforeRemove + 2, 'workspaces.remove and the reload')
        assert.deepStrictEqual((yield* Ref.get(calls)).slice(beforeRemove), [
          { operation: 'workspaces.remove', input: { thread: 't-2', confirm: true } },
          { operation: 'workspaces.list', input: {} },
        ])

        yield* term.press('escape', 'ctrl+q')
        yield* Fiber.join(tui)
      }),
    // Boots a runtime with SQLite and runs the TUI's real loop: about 2 s here, more when the machine is loaded.
    30_000,
  )
})
