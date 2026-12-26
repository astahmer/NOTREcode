import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, expect, it } from '@effect/vitest'
import type { Connection } from '@notrecode/sdk/client'
import { Effect, Fiber, Schema, type Scope, Stream } from 'effect'
import * as Terminal from 'effect/Terminal'
import { runTui } from '../src/runtime.ts'
import { bootedConnection, loadedBuiltins, threadScreenBuiltins } from './booted-connection.ts'
import { makeFrames, makeTestTerminal, scratchHome, type Seen } from './harness.ts'
import { frameMatching } from './screen-frames.ts'
import { RunStates } from '@notrecode/runs/contracts'

/**
 * The Subagents screen (`agent.children` in the TUI): `/subagents` lists the subagents the open thread delegated to —
 * the task, the agent that ran it, the run state its turn reached and, once it reported, the answer it reported back —
 * `r` reads the children again, and Enter on a child row opens that child's thread, the command a sidebar row's own
 * Enter runs (`tui.thread.select`).
 *
 * Nothing is mocked: the real delegation plugin records the children, the real agent loop runs the child's turn on the
 * scripted model, and `delegation.report` — the operation the wake trigger invokes — posts the child's answer back to
 * the coordinator, which is what a settled child's row shows.
 */

/** The thread screen and the delegation it lists. */
const builtins = await loadedBuiltins([...threadScreenBuiltins, 'delegation'])

/** Thread ids are minted per run: the snapshots keep the frame's shape, with ids folded to `<id>`. */
const clean = (text: string) =>
  text
    .replace(/●/gu, ' ')
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gu, '<id>')
    .replace(/[0-9a-f]{6,}[0-9a-f-]*…/gu, '<id>…')

const snapshot = (name: string, seen: Seen) =>
  Effect.promise(() => expect(clean(seen.text)).toMatchFileSnapshot(`./__screens__/flow-${name}-${seen.model.width}x${seen.model.height}.txt`))

const settled = (seen: Seen) => seen.model.connection === 'ready'
const inScreen = (seen: Seen) => seen.model.overlay._tag === 'Screen' && seen.model.overlay.id === 'subagents' && !seen.model.overlay.loading && settled(seen)
const errorOf = (seen: Seen) => (seen.model.overlay._tag === 'Screen' && seen.model.overlay.id === 'subagents' ? seen.model.overlay.error : '')
const rowCount = (seen: Seen) => (seen.model.overlay._tag === 'Screen' ? seen.model.overlay.rows.length : -1)

/**
 * The open thread's cards landed, including the one a finished subagent adds above the composer (`Subagents · 1
 * finished`). A frame taken before that card arrives draws the room two rows taller, with the transcript at its first
 * row: it matches every other wait below, so a snapshot of it is a frame the next machine cannot reproduce.
 */
const cardsLanded = (seen: Seen) =>
  seen.model.cards !== null &&
  seen.model.cards.thread === seen.model.selected &&
  seen.model.cards.views.some(view => view.title === 'Subagents' && view.summary !== null)

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), timeout)

const config = { plugins: { builtin: { inbox: { enabled: false } } } }

/** The states a run never leaves: a child in one of them has settled, so its row shows its outcome. */

/** One `agent.delegate` answer: the child thread and the run its turn runs under. */
const Delegated = Schema.Struct({
  children: Schema.Array(Schema.Struct({ threadId: Schema.String, runId: Schema.String, title: Schema.String })),
  triggerId: Schema.String,
  note: Schema.String,
})

const decodeDelegated = (output: unknown) => Schema.decodeUnknownEffect(Delegated)(output).pipe(Effect.orDie)

/** One child as `agent.children` answers it: enough of the row to know it settled and what it answered. */
const ChildRow = Schema.Struct({
  threadId: Schema.String,
  runId: Schema.String,
  title: Schema.String,
  state: Schema.String,
  reported: Schema.Boolean,
  result: Schema.NullOr(Schema.String),
})
const decodeChildren = Schema.decodeUnknownEffect(Schema.Array(ChildRow))

/** A `runs.watch` event, as far as this test reads it: the state a lifecycle event carries. */
const RunLifecycle = Schema.Struct({ event: Schema.Struct({ _tag: Schema.String, state: Schema.optionalKey(Schema.String) }) })
const decodeLifecycle = Schema.decodeUnknownEffect(RunLifecycle)

/**
 * The one child of the coordinator once its run settled: `runs.watch` on the child's run is the readiness signal, then
 * `agent.children` — the same read the screen makes — answers its row.
 */
const childSettled = (connection: Connection, input: { readonly threadId: string; readonly runId: string }) =>
  Effect.gen(function* () {
    yield* connection.streamEncoded('runs.watch', { runId: input.runId }).pipe(
      Stream.mapEffect(event => decodeLifecycle(event)),
      Stream.filter(each => each.event._tag === 'Lifecycle' && RunStates.isTerminal(each.event.state ?? '')),
      Stream.runHead,
    )
    const children = yield* decodeChildren(yield* connection.invokeEncoded('agent.children', { threadId: input.threadId }))
    const settledRow = children.find(child => child.runId === input.runId)
    if (settledRow === undefined) return yield* Effect.die(new Error(`agent.children has no row for run ${input.runId}`))

    return settledRow
  })

/** The one thread the composer's first message created. */
const listedThread = (connection: Connection) =>
  Effect.gen(function* () {
    // SAFETY: `threads.list` answers `{ threads: Thread[] }`; this test reads the one id it created.
    const listed = (yield* connection.invokeEncoded('threads.list', {})) as { readonly threads: ReadonlyArray<{ readonly id: string }> }

    return listed.threads[0]?.id ?? ''
  })

describe('the subagents screen', () => {
  live(
    'lists the open thread’s children, shows what a settled one reported, and Enter opens its thread',
    () =>
      Effect.gen(function* () {
        const home = yield* scratchHome(config)
        const connection = yield* bootedConnection({
          home,
          project: null,
          capabilities: ['models', 'agent-loop'],
          // The coordinator's turn, the child's answer, then the turn the report wakes.
          scripted: [{ text: ['Ready.'] }, { text: ['apples: 3'] }, { text: ['Both answered.'] }],
          onlyBuiltins: builtins,
        })
        yield* Effect.addFinalizer(() => connection.close)

        const term = yield* makeTestTerminal({ columns: 80, rows: 24 })
        const frames = yield* makeFrames
        const tui = yield* runTui({ connection, color: '256', onFrame: frames.onFrame }).pipe(
          Effect.provideService(Terminal.Terminal, term.terminal),
          Effect.forkScoped,
        )

        // A thread is created by its first message, as a person starts one from the composer.
        yield* frameMatching(frames, seen => settled(seen) && seen.text.includes('no threads yet'), 'the ready runtime')
        yield* term.type('split the counting between subagents')
        yield* term.press('return')
        yield* frameMatching(
          frames,
          seen => seen.model.selected !== null && settled(seen) && seen.model.run === null && seen.text.includes('✓ done'),
          'the thread and its settled turn',
        )
        const threadId = yield* listedThread(connection)
        assert.notStrictEqual(threadId, '', 'the first message created the thread')

        // `/subagents` before anything was delegated: one row names what starts a child, and a key on it says the same.
        yield* term.type('/subagents')
        yield* frameMatching(frames, seen => seen.text.includes('/subagents') && seen.model.focus === 'composer', 'the slash row')
        yield* term.press('return')
        const empty = yield* frameMatching(frames, seen => inScreen(seen) && rowCount(seen) === 1, 'the empty subagents screen')
        assert.include(empty.text, 'no subagent yet', 'the empty screen says there is no child')
        assert.include(empty.text, 'agent.delegate', 'and names the operation that starts one')
        yield* snapshot('subagents-empty', empty)

        yield* term.type('r')
        const refused = yield* frameMatching(frames, seen => inScreen(seen) && errorOf(seen) !== '', 'the refusal under the empty row')
        assert.include(errorOf(refused), 'nothing to read again yet', 'a key on the empty row answers with the next step')

        // Esc leaves the screen back to the composer, where the delegation is asked for.
        yield* term.press('escape')
        yield* frameMatching(frames, seen => seen.model.overlay._tag === 'None' && settled(seen), 'the composer again')

        // A coordinator delegating: the operation an agent's own tool call runs.
        const delegated = yield* decodeDelegated(
          yield* connection.invokeEncoded('agent.delegate', { threadId, tasks: [{ task: 'count the apples', title: 'apples' }] }),
        )
        const child = delegated.children[0]
        assert.notStrictEqual(child, undefined, 'the delegation started one child')
        if (child === undefined) return yield* Effect.die(new Error('the delegation started no child'))
        const settledChild = yield* childSettled(connection, { threadId, runId: child.runId })
        assert.strictEqual(settledChild.runId, child.runId, 'the child settled under the run the delegation recorded')
        assert.strictEqual(settledChild.state, 'completed', 'the child’s turn completed')
        assert.strictEqual(settledChild.result, 'apples: 3', 'and answered with what the scripted model said')

        // The wake trigger's own operation, invoked as it invokes it: the child's answer reaches the coordinator thread.
        yield* connection.invokeEncoded('delegation.report', { parentThreadId: threadId, runIds: [child.runId] })

        // The screen again, now that the child settled and reported.
        yield* term.type('/subagents')
        yield* frameMatching(frames, seen => seen.text.includes('/subagents') && seen.model.focus === 'composer', 'the slash row again')
        yield* term.press('return')
        // The report wakes the coordinator for one more turn: the frame waits for its answer, because no run is active before that turn starts either.
        const listed = yield* frameMatching(
          frames,
          seen => inScreen(seen) && seen.model.run === null && rowCount(seen) === 1 && cardsLanded(seen) && seen.text.includes('Both answered.'),
          'the child row',
        )
        assert.include(listed.text, 'apples', 'the row names the child’s task title')
        assert.include(listed.text, 'completed', 'and the state its run reached')
        assert.include(listed.text, 'reported', 'and that it reported back')
        assert.include(listed.text, 'apples: 3', 'the report it carried shows on the row')
        yield* snapshot('subagents', listed)

        // `r` reads the children again — the screen's own refresh, with no timer behind it.
        yield* term.type('r')
        const refreshed = yield* frameMatching(
          frames,
          seen => inScreen(seen) && errorOf(seen) === '' && cardsLanded(seen) && seen.text.includes('apples: 3'),
          'the re-read rows',
        )
        assert.include(refreshed.text, 'reported', 'the re-read kept what the first read showed')

        // The same row at a wider terminal: both sizes are the recorded evidence.
        yield* term.resize(120, 40)
        const wide = yield* frameMatching(
          frames,
          seen => inScreen(seen) && seen.model.width === 120 && cardsLanded(seen) && seen.text.includes('apples'),
          'the wide frame',
        )
        yield* snapshot('subagents-wide', wide)

        // Enter opens the child's thread: the sidebar row's own command, `tui.thread.select`.
        yield* term.press('return')
        // The selection moves before the child's transcript loads: the frame waits for the task the child was given.
        yield* frameMatching(
          frames,
          seen => seen.model.selected === child.threadId && settled(seen) && seen.text.includes('count the apples'),
          'the child thread holding the task it was given',
        )

        yield* term.press('ctrl+q')
        yield* Fiber.join(tui)
      }),
    60_000,
  )
})
