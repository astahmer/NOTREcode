import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, expect, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { definePlugin } from '@notrecode/kernel/plugin'
import { type Connection } from '@notrecode/sdk'
import { threadsMute, threadsSubscriptions, threadsUnsubscribe } from '@notrecode/thread-notify/contracts'
import { Effect, Fiber, Ref, Schema, type Scope } from 'effect'
import * as Terminal from 'effect/Terminal'
import { runTui } from '../src/runtime.ts'
import { bootedConnection, loadedBuiltins, threadScreenBuiltins } from './booted-connection.ts'
import { makeFrames, makeTestTerminal, scratchHome, type Seen } from './harness.ts'
import { callsUntil, frameMatching } from './screen-frames.ts'

/**
 * The Subscriptions screen (work order RR20, the TUI half of VISION 5.27): the turn-end notices of the open thread, both
 * directions — what it hears under `hears`, who hears it under `heard by` — with whether each pair wakes its subscriber.
 * `m` flips the mute (`threads.mute`) and reloads, `x` unsubscribes after a second press. The frames here are the screen's
 * only rendering proof; the plugin test covers what a mute does to a real turn.
 *
 * A real subscription is recorded by an *agent* creating or watching a thread, and the TUI calls as a person, so this
 * screen is driven by the real contracts answered by a small table that the three operations read and write — the same
 * shape `screen-leftovers` uses, with every call the screen sends still recorded and asserted.
 */

/** The thread screen; this file's fixture answers for the subscriptions. */
const builtins = await loadedBuiltins(threadScreenBuiltins)

interface Call {
  readonly operation: string
  readonly input: Schema.Json
}

/** A fixed instant, so `since` reads the same in every snapshot. */
const since = 1_764_470_400_000

interface Edge {
  readonly subscriber: string
  readonly target: string
  readonly title: string
  readonly source: 'create' | 'prompt'
}

/** The pairs around the open thread: two it hears (one already quiet) and one that hears it. */
const edgesOf = (thread: string): ReadonlyArray<Edge> => [
  { subscriber: thread, target: 'parser-thread', title: 'Fix the parser', source: 'create' },
  { subscriber: thread, target: 'gates-thread', title: 'Run the gates', source: 'prompt' },
  { subscriber: 'lead-thread', target: thread, title: 'Lead', source: 'create' },
]

/** What a mute or a removal did, kept per pair so the reload after a key shows the state the key left. */
interface Rows {
  readonly muted: ReadonlyArray<string>
  readonly stopped: ReadonlyArray<string>
}

const pairKey = (subscriber: string, target: string) => `${subscriber}->${target}`

/** One entry of a read: `thread` is the end the reader does not already hold, as `threads.subscriptions` defines it. */
const entryOf = (edge: Edge, rows: Rows, end: 'subscriber' | 'target') => {
  const key = pairKey(edge.subscriber, edge.target)
  const origin = `${edge.source === 'create' ? 'created' : 'asked to watch'} ${end === 'target' ? 'here' : 'this thread'}`
  const muted = rows.muted.includes(key)
  const state = muted ? ('muted' as const) : null
  return { thread: edge[end], title: edge.title, muted, state, source: edge.source, origin, since, events: ['turn' as const] }
}

/** The three contracts, over one table: the screen reads it, `m` and `x` write it, and the reload reads the result. */
const fixture = (rows: Ref.Ref<Rows>) => {
  const threadOf = (input: Schema.Json) => Schema.decodeUnknownSync(Schema.Struct({ thread: Schema.optionalKey(Schema.String) }))(input).thread ?? ''
  return definePlugin({
    id: 'subscriptions-fixture',
    version: '0.1.0',
    operations: [threadsSubscriptions, threadsMute, threadsUnsubscribe],
    setup: Effect.succeed([
      contribute(threadsSubscriptions).impl({
        name: 'subscriptions-fixture',
        run: input =>
          Effect.gen(function* () {
            const thread = threadOf(input)
            const current = yield* Ref.get(rows)

            const edges = edgesOf(thread).filter(edge => !current.stopped.includes(pairKey(edge.subscriber, edge.target)))
            return {
              thread,
              watching: edges.filter(edge => edge.subscriber === thread).map(edge => entryOf(edge, current, 'target')),
              watchers: edges.filter(edge => edge.target === thread).map(edge => entryOf(edge, current, 'subscriber')),
            }
          }),
      }),
      contribute(threadsMute).impl({
        name: 'subscriptions-fixture',
        run: input =>
          Effect.gen(function* () {
            const key = pairKey(input.thread ?? '', input.target)
            const current = yield* Ref.get(rows)
            yield* Ref.set(rows, {
              ...current,
              muted: input.muted ? [...new Set([...current.muted, key])] : current.muted.filter(each => each !== key),
            })

            return { changed: !current.stopped.includes(key), muted: input.muted }
          }),
      }),
      contribute(threadsUnsubscribe).impl({
        name: 'subscriptions-fixture',
        run: input =>
          Effect.gen(function* () {
            const key = pairKey(input.subscriberThreadId ?? '', input.threadId)
            const current = yield* Ref.get(rows)
            yield* Ref.set(rows, { ...current, stopped: [...new Set([...current.stopped, key])] })

            return { removed: true }
          }),
      }),
    ]),
  })
}

/** The connection the screen talks to, with every call it carries kept: what it sent is what the test reads. */
const recorded = (inner: Connection, calls: Ref.Ref<ReadonlyArray<Call>>): Connection => ({
  ...inner,
  invokeEncoded: (operation, input) =>
    Effect.andThen(
      Ref.update(calls, all => [...all, { operation, input }]),
      inner.invokeEncoded(operation, input),
    ),
})

const callsOf = (calls: Ref.Ref<ReadonlyArray<Call>>, operation: string) =>
  Effect.map(Ref.get(calls), all => all.filter(call => call.operation === operation).map(call => call.input))

const snapshot = (name: string, seen: Seen) =>
  Effect.promise(() => expect(seen.text).toMatchFileSnapshot(`./__screens__/flow-subscriptions-${name}-${seen.model.width}x${seen.model.height}.txt`))

const settled = (seen: Seen) => seen.model.connection === 'ready'
const inScreen = (seen: Seen) =>
  seen.model.overlay._tag === 'Screen' && seen.model.overlay.id === 'subscriptions' && seen.text.includes('Subscriptions ·') && settled(seen)
const keysOf = (seen: Seen) => (seen.model.overlay._tag === 'Screen' ? seen.model.overlay.rows.map(row => row.key) : [])
const selectedOf = (seen: Seen) => (seen.model.overlay._tag === 'Screen' ? seen.model.overlay.rowKey : null)
const on = (seen: Seen, key: string) => inScreen(seen) && selectedOf(seen) === key
const shows = (seen: Seen, text: string) => seen.model.overlay._tag === 'OpResult' && settled(seen) && seen.text.includes(text)

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), timeout)

/** The thread-notify builtin would claim the same three operations: the fixture answers them for this frame instead. */
const config = { plugins: { builtin: { inbox: { enabled: false }, 'thread-notify': { enabled: false } } } }

describe('the subscriptions screen', () => {
  live(
    'lists both directions of the open thread’s watches, mutes one with m and unsubscribes one after two presses of x',
    () =>
      Effect.gen(function* () {
        const calls = yield* Ref.make<ReadonlyArray<Call>>([])
        const rows = yield* Ref.make<Rows>({ muted: [], stopped: [] })
        const home = yield* scratchHome(config)
        const connection = yield* bootedConnection({
          home,
          project: null,
          capabilities: ['models', 'agent-loop'],
          scripted: [{ text: ['Ready.'] }],
          plugins: [fixture(rows)],
          onlyBuiltins: builtins,
        })
        const watched = recorded(connection, calls)
        yield* Effect.addFinalizer(() => connection.close)

        const term = yield* makeTestTerminal({ columns: 80, rows: 24 })
        const frames = yield* makeFrames
        const tui = yield* runTui({ connection: watched, color: '256', onFrame: frames.onFrame }).pipe(
          Effect.provideService(Terminal.Terminal, term.terminal),
          Effect.forkScoped,
        )

        // A thread is created by its first message, as a person starts one from the composer: the screen reads that one.
        yield* frameMatching(frames, seen => settled(seen) && seen.text.includes('no threads yet'), 'the ready runtime')
        yield* term.type('the parser drops the last line')
        yield* term.press('return')
        yield* frameMatching(
          frames,
          seen => seen.model.selected !== null && settled(seen) && seen.model.run === null && seen.text.includes('✓ done'),
          'the thread',
        )
        // SAFETY: `threads.list` answers `{ threads: Thread[] }`; this test reads the one id it created.
        const listed = (yield* connection.invokeEncoded('threads.list', {})) as { readonly threads: ReadonlyArray<{ readonly id: string }> }
        const threadId = listed.threads[0]?.id ?? ''
        assert.notStrictEqual(threadId, '', 'the first message created the thread')
        // The pair the seed quieted is keyed by the thread the screen really holds.
        yield* Ref.set(rows, { muted: [`${threadId}->gates-thread`], stopped: [] })

        yield* term.type('/subscriptions')
        yield* frameMatching(frames, seen => seen.text.includes('/subscriptions') && seen.model.focus === 'composer', 'the slash row')
        yield* term.press('return')
        const opened = yield* frameMatching(frames, seen => inScreen(seen) && keysOf(seen).length === 3, 'the subscription rows')
        assert.deepStrictEqual(
          keysOf(opened),
          [`hears:parser-thread`, `hears:gates-thread`, `heard-by:lead-thread`],
          'what the thread hears first, then who hears it',
        )
        assert.include(opened.text, 'Subscriptions · hears · 3', 'the box names the screen, the section and how many rows it holds')
        assert.include(opened.text, '◉ Fix the parser', 'a woken pair says so in its mark')
        assert.include(opened.text, 'wakes this thread')
        assert.include(opened.text, 'created', 'a row says how the pair was recorded')
        assert.include(opened.text, '◌ Run the gates', 'a quiet pair is listed, not hidden')
        assert.include(opened.text, 'quiet: recorded, not woken')
        assert.include(opened.text, 'asked to watch')
        assert.include(opened.text, '[m] Mute or unmute  [x] Unsubscribe twice  [esc] close', 'both keys are offered, and x says it takes two presses')
        assert.deepStrictEqual(yield* callsOf(calls, 'threads.mute'), [], 'opening the screen writes nothing')
        yield* snapshot('hears', opened)

        // `m` flips the pair under the cursor and reloads: the row shows the state the key left, and one mute was sent.
        yield* term.type('m')
        const muted = yield* frameMatching(frames, seen => on(seen, 'hears:parser-thread') && seen.text.includes('◌ Fix the parser'), 'the quieted pair')
        assert.deepStrictEqual(yield* callsOf(calls, 'threads.mute'), [{ thread: threadId, target: 'parser-thread', muted: true }])
        assert.include(muted.text, 'quiet: recorded, not woken')
        yield* snapshot('muted', muted)

        // The same key unmutes it: the mute is a state, not a one-way switch.
        yield* term.type('m')
        yield* frameMatching(frames, seen => on(seen, 'hears:parser-thread') && seen.text.includes('◉ Fix the parser'), 'the woken pair again')
        assert.deepStrictEqual(
          yield* callsOf(calls, 'threads.mute'),
          [
            { thread: threadId, target: 'parser-thread', muted: true },
            { thread: threadId, target: 'parser-thread', muted: false },
          ],
          'the second press is the mute coming off',
        )

        // Tab takes the other direction: the thread that hears this one, which this thread may not wake on its behalf.
        yield* term.press('tab')
        const heardBy = yield* frameMatching(
          frames,
          seen => on(seen, 'heard-by:lead-thread') && seen.text.includes('Subscriptions · heard by · 3'),
          'who hears it',
        )
        assert.include(heardBy.text, '◎ Lead')
        assert.include(heardBy.text, 'wakes it')
        yield* snapshot('heard-by', heardBy)

        // The same rows at a wider terminal: both sizes are the recorded evidence.
        yield* term.resize(120, 40)
        const wide = yield* frameMatching(frames, seen => on(seen, 'heard-by:lead-thread') && seen.model.width === 120, 'the wide frame')
        yield* snapshot('heard-by-wide', wide)

        // `x` asks once and then stops the pair: the subscription names both ends, and this thread is the target.
        const beforeRemove = (yield* Ref.get(calls)).length
        yield* term.type('x')
        const armed = yield* frameMatching(
          frames,
          seen => seen.model.overlay._tag === 'Screen' && seen.model.overlay.confirming?.action === 'x',
          'the armed removal',
        )
        assert.include(armed.text, 'press x again to run it · any other key cancels')
        assert.strictEqual((yield* Ref.get(calls)).length, beforeRemove, 'the first press runs nothing')
        yield* term.type('x')
        yield* callsUntil(calls, beforeRemove + 1, 'threads.unsubscribe')
        assert.deepStrictEqual(yield* callsOf(calls, 'threads.unsubscribe'), [{ threadId, subscriberThreadId: 'lead-thread' }])
        const removed = yield* frameMatching(frames, seen => shows(seen, 'the subscription is gone'), 'the removal result')
        assert.include(removed.text, 'threads.unsubscribe', 'the result names the operation it ran')
        yield* snapshot('unsubscribed', removed)

        // Esc goes back to the list, which reloads without the pair that was stopped.
        yield* term.press('escape')
        const reloaded = yield* frameMatching(frames, seen => inScreen(seen) && keysOf(seen).length === 2, 'the list without the stopped pair')
        assert.notInclude(reloaded.text, 'Lead', 'the stopped pair is gone from both directions')

        yield* term.press('escape', 'ctrl+q')
        yield* Fiber.join(tui)
      }),
    // Boots a runtime with SQLite and runs the TUI's real loop: about 4 s here, more when the machine is loaded.
    30_000,
  )
})
