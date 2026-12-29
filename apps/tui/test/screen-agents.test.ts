import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, expect, it } from '@effect/vitest'
import { type Connection, localConnection } from '@notrecode/sdk'
import { Effect, Fiber, Ref, Schema, type Scope } from 'effect'
import * as Terminal from 'effect/Terminal'
import { runTui } from '../src/runtime.ts'
import { makeFrames, makeTestTerminal, scratchHome, type Seen } from './harness.ts'
import { callsUntil, frameMatching } from './screen-frames.ts'

/**
 * The Agents screen (VISION 3.3, the TUI half): the agent presets this installation has, each with the model, the approval
 * mode and the tools it narrows the agent to, the one the open thread runs marked. Enter shows one (`agentPresets.show`),
 * `u` uses it for the open thread (`agentPresets.set`), the same operation the web thread header's preset picker calls.
 * Nothing is mocked: the real agent-presets plugin answers every call, and every call the screen sends is recorded, so
 * the test reads what it asked the kernel for.
 */

interface Call {
  readonly operation: string
  readonly input: Schema.Json
}

/** Thread ids are minted per run: the snapshots keep the frame's shape, with ids folded to `<id>`. */
const clean = (text: string) => text.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gu, '<id>')

const snapshot = (name: string, seen: Seen) =>
  Effect.promise(() => expect(clean(seen.text)).toMatchFileSnapshot(`./__screens__/flow-${name}-${seen.model.width}x${seen.model.height}.txt`))

/** The real connection, with every call it carries kept: what the screen sent is what the test reads, not a mock. */
const recorded = (inner: Connection, calls: Ref.Ref<ReadonlyArray<Call>>): Connection => ({
  ...inner,
  invokeEncoded: (operation, input) =>
    Effect.andThen(
      Ref.update(calls, all => [...all, { operation, input }]),
      inner.invokeEncoded(operation, input),
    ),
})

/** The calls the screen made to one operation, in the order it made them. */
const callsOf = (calls: Ref.Ref<ReadonlyArray<Call>>, operation: string) =>
  Effect.map(Ref.get(calls), all => all.filter(call => call.operation === operation).map(call => call.input))

const settled = (seen: Seen) => seen.model.connection === 'ready'
const inScreen = (seen: Seen) =>
  seen.model.overlay._tag === 'Screen' && seen.model.overlay.id === 'agents' && seen.model.overlay.rows.length >= 2 && settled(seen)

/** The row under the cursor, which the screen's keys act on. */
const selectedOf = (seen: Seen) => (seen.model.overlay._tag === 'Screen' ? seen.model.overlay.rowKey : null)

const shows = (seen: Seen, text: string) => seen.model.overlay._tag === 'OpResult' && settled(seen) && seen.text.includes(text)

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), timeout)

const config = { plugins: { builtin: { inbox: { enabled: false } } } }

describe('the agents screen', () => {
  live(
    'lists the presets with the one the open thread runs marked, shows one and uses it for the thread',
    () =>
      Effect.gen(function* () {
        const calls = yield* Ref.make<ReadonlyArray<Call>>([])
        const home = yield* scratchHome(config)
        const inner = localConnection({
          home,
          project: null,
          capabilities: ['models', 'agent-loop'],
          config: true,
          scripted: [{ text: ['noted'] }],
        })
        yield* Effect.addFinalizer(() => inner.close)

        // The installation default is `planner`: a thread that chose nothing follows it. The seed runs before the
        // recording starts, so every call the test reads after this is one the screen made.
        yield* inner.invokeEncoded('agentPresets.set', { preset: 'planner' })
        const connection = recorded(inner, calls)

        const term = yield* makeTestTerminal({ columns: 80, rows: 24 })
        const frames = yield* makeFrames
        const tui = yield* runTui({ connection, color: '256', onFrame: frames.onFrame }).pipe(
          Effect.provideService(Terminal.Terminal, term.terminal),
          Effect.forkScoped,
        )

        // A thread is created by its first message, as a person starts one from the composer; it chose no preset.
        yield* frameMatching(frames, seen => settled(seen) && seen.text.includes('no threads yet'), 'the ready runtime')
        yield* term.type('review the storefront change')
        yield* term.press('return')
        const open = yield* frameMatching(
          frames,
          seen => seen.model.selected !== null && settled(seen) && seen.model.run === null && seen.text.includes('✓ done'),
          'the thread and its settled turn',
        )
        const threadId = open.model.selected ?? ''
        assert.notStrictEqual(threadId, '', 'the first message created the thread')
        // `/agents` opens the screen: one row per preset, the eight built-ins in id order.
        yield* term.type('/agents')
        yield* frameMatching(frames, seen => seen.text.includes('/agents') && seen.model.focus === 'composer', 'the slash row')
        yield* term.press('return')
        const shown = yield* frameMatching(frames, inScreen, 'the agents screen')
        assert.include(shown.text, 'Agents · 8', 'the box names the screen and how many presets it lists')
        assert.include(shown.text, '○ reviewer', 'a preset the thread does not run is unmarked')
        assert.include(shown.text, '● planner', 'the preset the open thread follows is marked')
        assert.include(shown.text, 'approvals ask', 'the reviewer row says it asks before every change')
        assert.include(shown.text, '· 13 tools', 'each row counts the tools the preset narrows the agent to')
        yield* snapshot('agents', shown)

        // Enter shows the picked preset: the cursor starts on the first row, `coordinator`; four rows down is `planner`.
        assert.strictEqual(selectedOf(shown), 'coordinator', 'the cursor opens on the first preset')
        yield* term.press('down', 'down', 'down', 'down')
        yield* frameMatching(frames, seen => inScreen(seen) && selectedOf(seen) === 'planner', 'the planner row')
        yield* term.press('return')
        const detail = yield* frameMatching(frames, seen => shows(seen, 'agentPresets.show'), 'the preset detail')
        assert.include(detail.text, 'agentPresets.show', 'the result names the operation it ran')
        assert.include(detail.text, 'Explores the code and answers with a step-by-step plan', 'the detail carries the description')
        assert.include(detail.text, 'steps 30', 'the detail carries the step cap')
        yield* snapshot('agents-show', detail)

        // Esc goes back to the same list; `u` on `reviewer` uses it for the open thread.
        yield* term.press('escape')
        yield* frameMatching(frames, seen => inScreen(seen) && selectedOf(seen) === 'planner', 'the list again')
        yield* term.press('down', 'down', 'down')
        yield* frameMatching(frames, seen => inScreen(seen) && selectedOf(seen) === 'reviewer', 'the reviewer row')
        const before = (yield* Ref.get(calls)).length
        yield* term.type('u')
        yield* callsUntil(calls, before + 1, 'agentPresets.set')
        const used = yield* frameMatching(frames, seen => shows(seen, 'agentPresets.set'), 'the use result')
        assert.deepStrictEqual(yield* callsOf(calls, 'agentPresets.set'), [{ threadId, preset: 'reviewer' }], 'one set, on the open thread')
        yield* snapshot('agents-used', used)

        // The reload after the result reads the choice back: the thread runs `reviewer` itself now, not the default.
        yield* term.press('escape')
        const marked = yield* frameMatching(frames, seen => inScreen(seen) && seen.text.includes('● reviewer'), 'the thread on reviewer')
        assert.include(marked.text, '○ planner', 'the default the thread left is unmarked')
        yield* snapshot('agents-marked', marked)

        // The same rows at a wider terminal: both sizes are the recorded evidence.
        yield* term.resize(120, 40)
        const wide = yield* frameMatching(frames, seen => inScreen(seen) && seen.model.width === 120, 'the wide frame')
        yield* snapshot('agents-wide', wide)

        yield* term.press('escape', 'ctrl+q')
        yield* Fiber.join(tui)
      }),
    60_000,
  )
})
