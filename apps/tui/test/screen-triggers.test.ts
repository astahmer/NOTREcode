import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, expect, it } from '@effect/vitest'
import { localConnection } from '@notrecode/sdk'
import { Effect, Fiber, Schema, type Scope } from 'effect'
import * as Terminal from 'effect/Terminal'
import { runTui } from '../src/runtime.ts'
import { makeFrames, makeTestTerminal, scratchHome, type Seen } from './harness.ts'
import { frameMatching } from './screen-frames.ts'

/**
 * The Triggers screen (`/triggers`, the TUI half of the channel-parity rank the web covers in Settings › Triggers):
 * every trigger with the source it watches and when it last fired, Enter for its history (`triggers.history`), `e`/`d`
 * for enable/disable, `f` to fire one now (`triggers.runNow`) and `x` to remove it — each after a second press. Nothing is
 * mocked: the real triggers plugin creates the triggers below and records the fires its pipeline runs, so the row's fire
 * count and the history are the store's own.
 */

const snapshot = (name: string, seen: Seen) =>
  Effect.promise(() => expect(seen.text).toMatchFileSnapshot(`./__screens__/flow-${name}-${seen.model.width}x${seen.model.height}.txt`))

const settled = (seen: Seen) => seen.model.connection === 'ready'
const inScreen = (seen: Seen) => seen.model.overlay._tag === 'Screen' && seen.model.overlay.id === 'triggers' && settled(seen)
const onRow = (seen: Seen, key: string) => inScreen(seen) && seen.model.overlay._tag === 'Screen' && seen.model.overlay.rowKey === key
const armedWith = (seen: Seen, key: string) => inScreen(seen) && seen.model.overlay._tag === 'Screen' && seen.model.overlay.confirming?.action === key
/** The row is in the list, on the cursor or not: a reload keeps the row it was on, not always the one it changed. */
const listed = (seen: Seen, key: string) => inScreen(seen) && seen.model.overlay._tag === 'Screen' && seen.model.overlay.rows.some(row => row.key === key)
const shows = (seen: Seen, text: string) => seen.model.overlay._tag === 'OpResult' && seen.text.includes(text) && settled(seen)

/** A real clock: the TUI loop and its frame waits run on it, so `it.live` is what the frames need. */
const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), timeout)

const config = { plugins: { builtin: { inbox: { enabled: false } } } }

/** What `triggers.create` answers, as far as the test reads it: the id its keys then act through. */
const Created = Schema.Struct({ id: Schema.String })

/** A timer trigger whose action invokes a read: firing it spends nothing and runs no agent. */
const timerTrigger = (name: string, config: { readonly every?: string; readonly after?: string }, enabled: boolean) => ({
  name,
  source: { type: 'timer', config },
  action: { _tag: 'Invoke' as const, operation: 'triggers.list', input: {} },
  enabled,
})

describe('the triggers screen', () => {
  live(
    'lists the triggers with their source and last fire, shows one history with Enter, disables it, fires it and removes it after a second press',
    () =>
      Effect.gen(function* () {
        const home = yield* scratchHome(config)
        const connection = localConnection({
          home,
          project: null,
          capabilities: ['models', 'agent-loop'],
          scripted: [{ text: ['Ready.'] }],
        })
        yield* Effect.addFinalizer(() => connection.close)

        // Two real triggers: a repeating timer that is on and a one-shot that is off, so the screen has both sections.
        yield* connection.invokeEncoded('triggers.create', timerTrigger('digest', { after: '1h' }, false))
        // The encoded answer is JSON; the test decodes the one id its keys act on.
        const tick = Schema.decodeUnknownSync(Created)(yield* connection.invokeEncoded('triggers.create', timerTrigger('tick', { every: '30m' }, true)))
        // One real fire before the screen opens: the row's fire count and the history are what the store recorded.
        yield* connection.invokeEncoded('triggers.runNow', { id: tick.id })

        const term = yield* makeTestTerminal({ columns: 80, rows: 24 })
        const frames = yield* makeFrames
        const tui = yield* runTui({ connection, color: '256', onFrame: frames.onFrame }).pipe(
          Effect.provideService(Terminal.Terminal, term.terminal),
          Effect.forkScoped,
        )
        yield* frameMatching(frames, seen => settled(seen) && seen.model.selected === null, 'the ready runtime')

        // `/triggers` reads `triggers.list`: one row per trigger, its section whether it is on, newest first.
        yield* term.type('/triggers')
        yield* term.press('return')
        const opened = yield* frameMatching(
          frames,
          seen => inScreen(seen) && seen.model.overlay._tag === 'Screen' && seen.model.overlay.rows.length === 2,
          'the trigger rows',
        )
        assert.include(opened.text, 'Triggers · enabled · 2', 'the title names the section the cursor is in and the row count')
        assert.include(opened.text, '› ● tick', 'the enabled trigger comes first, as the newest')
        assert.include(opened.text, 'timer · every 30 minutes · 1 fire · last just now', 'the row names the source, its own words and the last fire')
        assert.include(opened.text, '○ digest')
        assert.include(opened.text, 'after 1 hour · never fired', 'a trigger that never fired says so instead of a date')
        assert.include(opened.text, '[⏎] History')
        assert.include(opened.text, '[e] Enable twice')
        yield* snapshot('triggers', opened)

        // Tab reaches the disabled section; the row it lands on says how to turn it on.
        yield* term.press('tab')
        yield* frameMatching(frames, seen => inScreen(seen) && seen.model.overlay._tag === 'Screen' && seen.model.overlay.section === 1, 'the disabled section')
        yield* term.press('shift+tab')
        yield* frameMatching(frames, seen => inScreen(seen) && seen.model.overlay._tag === 'Screen' && seen.model.overlay.section === 0, 'the enabled section')

        // Enter shows the history: `triggers.history` answered with the fire the pipeline recorded above.
        yield* term.press('return')
        const history = yield* frameMatching(frames, seen => shows(seen, 'fired · just now · timer: test fire'), 'the fire history')
        assert.include(history.text, 'triggers.history')
        yield* snapshot('triggers-history', history)

        // Esc goes back to the list, still on the row that was picked.
        yield* term.press('escape')
        yield* frameMatching(frames, seen => onRow(seen, tick.id), 'the list again')

        // `d` asks first, then disables it: the row moves to the disabled section with a hollow dot.
        yield* term.type('d')
        const arming = yield* frameMatching(frames, seen => armedWith(seen, 'd'), 'the armed disable')
        assert.include(arming.text, 'press d again to run it · any other key cancels')
        yield* snapshot('triggers-armed', arming)
        yield* term.type('d')
        const disabled = yield* frameMatching(
          frames,
          seen => inScreen(seen) && seen.model.overlay._tag === 'Screen' && seen.text.includes('○ tick'),
          'the disabled trigger',
        )
        assert.include(disabled.text, 'timer · every 30 minutes · 1 fire', 'disabling it changes nothing else')
        yield* snapshot('triggers-disabled', disabled)

        // `e` turns it back on: the same row is a filled dot again.
        yield* term.type('e')
        yield* frameMatching(frames, seen => armedWith(seen, 'e'), 'the armed enable')
        yield* term.type('e')
        yield* frameMatching(frames, seen => listed(seen, tick.id) && seen.text.includes('● tick'), 'the enabled trigger again')

        // `f` fires it now through `triggers.runNow`: the answer is the fire the pipeline recorded.
        yield* term.type('f')
        yield* frameMatching(frames, seen => armedWith(seen, 'f'), 'the armed fire')
        yield* term.type('f')
        const fired = yield* frameMatching(frames, seen => shows(seen, 'fired · timer: test fire'), 'the test fire')
        assert.include(fired.text, 'triggers.runNow')
        yield* snapshot('triggers-fired', fired)

        // Back on the list, the row counts the second fire too.
        yield* term.press('escape')
        const refired = yield* frameMatching(
          frames,
          seen => inScreen(seen) && seen.model.overlay._tag === 'Screen' && seen.text.includes('2 fires'),
          'the row with both fires',
        )
        assert.include(refired.text, 'last just now')
        yield* snapshot('triggers-refired', refired)

        // `x` removes it after a second press, and the row leaves the list.
        yield* term.type('x')
        yield* frameMatching(frames, seen => armedWith(seen, 'x'), 'the armed removal')
        yield* term.type('x')
        const removed = yield* frameMatching(
          frames,
          seen => inScreen(seen) && seen.text.includes('Triggers · disabled · 1'),
          'the list without the fired trigger',
        )
        assert.notInclude(removed.text, 'tick')
        // SAFETY: `triggers.list` answers a Trigger[]; this test reads how many remain.
        const left = (yield* connection.invokeEncoded('triggers.list', {})) as ReadonlyArray<{ readonly name: string }>
        assert.deepStrictEqual(
          left.map(trigger => trigger.name),
          ['digest'],
          'the removal deleted the trigger, not its history',
        )
        yield* snapshot('triggers-removed', removed)

        // The same list at a wider terminal: both sizes are the recorded evidence.
        yield* term.resize(120, 40)
        const wide = yield* frameMatching(frames, seen => inScreen(seen) && seen.model.width === 120, 'the wide frame')
        yield* snapshot('triggers-wide', wide)

        yield* term.press('escape', 'ctrl+q')
        yield* Fiber.join(tui)
      }),
    // Boots a runtime with SQLite and the triggers plugin and runs the TUI's real loop: about 4 s here.
    30_000,
  )
})
