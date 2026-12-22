import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, expect, it } from '@effect/vitest'
import { localConnection } from '@notrecode/sdk'
import { Effect, Fiber, Schema, type Scope } from 'effect'
import * as Terminal from 'effect/Terminal'
import { runTui } from '../src/runtime.ts'
import { makeFrames, makeTestTerminal, scratchHome, type Seen } from './harness.ts'
import { frameMatching } from './screen-frames.ts'

/**
 * The Usage screen (`plans/work/ui-parity.md` T2.1): what the recorded model calls cost, with `g` walking the groupings —
 * model, provider, account, project, thread — and `t` reading the same report wide. Nothing is mocked: the test records
 * real `usage.record` entries into the runtime's SQLite store, and the screen reads them back through the real
 * `usage.report`, whose order (by the grouped column) fixes the rows.
 */

const snapshot = (name: string, seen: Seen) =>
  Effect.promise(() => expect(seen.text).toMatchFileSnapshot(`./__screens__/flow-${name}-${seen.model.width}x${seen.model.height}.txt`))

/** No thread is open here, so the frame is settled once the runtime answered: nothing else fills the status line. */
const settled = (seen: Seen) => seen.model.connection === 'ready'
const screenOpen = (seen: Seen) => seen.model.overlay._tag === 'Screen' && seen.model.overlay.id === 'usage' && settled(seen)
const inScreen = (seen: Seen) => screenOpen(seen) && seen.text.includes('claude-sonnet')
/** The screen's rows in one grouping: the title reads `Usage · by <grouping> · <rows>`, which is what a regroup changes first. */
const groupedBy = (by: string) => (seen: Seen) => screenOpen(seen) && seen.text.includes(`Usage · by ${by} ·`)
const shows = (seen: Seen, text: string) => seen.model.overlay._tag === 'OpResult' && seen.text.includes(text) && settled(seen)

/** A real clock: the TUI's own frames are the signal a wait needs, so a timer here only ever bounds a failure. */
const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), timeout)

interface Call {
  readonly provider: string
  readonly model: string
  /** Omitted for a call no account paid for: it groups under `null`, which the screen names instead of inventing one. */
  readonly account?: string
  readonly project?: string
  readonly inputTokens: number
  readonly outputTokens: number
  readonly cachedTokens: number
  readonly costMicros: number
  readonly measured: boolean
}

/** One model call's numbers, as `usage.record` takes them; `measured: false` marks an estimate. */
const call = (change: Partial<Call> = {}) =>
  ({
    provider: 'anthropic',
    model: 'anthropic/claude-sonnet',
    inputTokens: 24_000,
    outputTokens: 1_600,
    cachedTokens: 20_000,
    cacheWriteTokens: 0,
    costMicros: 925_000,
    measured: true,
    ...change,
  }) satisfies Schema.Json

describe('the usage screen', () => {
  live(
    'groups the recorded calls by model, provider, account, project and thread, and reads the same report wide',
    () =>
      Effect.gen(function* () {
        const home = yield* scratchHome({ plugins: { builtin: { inbox: { enabled: false } } } })
        const connection = localConnection({
          home,
          project: null,
          capabilities: ['models', 'agent-loop'],
          scripted: [{ text: ['Ready.'] }],
        })
        yield* Effect.addFinalizer(() => connection.close)

        // Two calls on one model (the first in a thread, both paid by one account in one project) and one estimated call
        // on another provider, with neither recorded: the rows add them up and the nulls get their own row.
        yield* connection.invokeEncoded('usage.record', { ...call(), thread: 't-1', account: 'acct-main', project: '/repo/alpha' })
        yield* connection.invokeEncoded('usage.record', { ...call(), account: 'acct-main', project: '/repo/alpha' })
        yield* connection.invokeEncoded(
          'usage.record',
          call({ provider: 'openai', model: 'openai/gpt-5', inputTokens: 9_000, outputTokens: 900, cachedTokens: 0, costMicros: 240_000, measured: false }),
        )

        const term = yield* makeTestTerminal({ columns: 80, rows: 24 })
        const frames = yield* makeFrames
        const tui = yield* runTui({ connection, color: '256', onFrame: frames.onFrame }).pipe(
          Effect.provideService(Terminal.Terminal, term.terminal),
          Effect.forkScoped,
        )
        yield* frameMatching(frames, seen => settled(seen) && seen.model.selected === null, 'the ready runtime')

        yield* term.type('/usage')
        yield* term.press('return')
        const opened = yield* frameMatching(frames, inScreen, 'the usage rows')
        assert.include(opened.text, 'Usage · by model · 2', 'the title names the row count and the grouping it counts')
        assert.include(opened.text, '› claude-sonnet', 'the report starts with its first model')
        assert.include(opened.text, '2 calls · 48.0k in · 3.2k out · $1.8500')
        assert.include(opened.text, 'gpt-5')
        assert.include(opened.text, '1 call · 9.0k in · 900 out · $0.2400 · est.', 'an estimate says so')
        assert.include(opened.text, '[g] Group by  [t] Details  [esc] close', 'the footer names the key that regroups and the one that widens')
        yield* snapshot('usage', opened)

        // `g` regroups the same entries by provider: one row per provider that served them.
        yield* term.type('g')
        const byProvider = yield* frameMatching(frames, groupedBy('provider'), 'the report grouped by provider')
        assert.include(byProvider.text, 'Usage · by provider · 2')
        assert.include(byProvider.text, '› anthropic')
        assert.include(byProvider.text, '2 calls · 48.0k in · 3.2k out · $1.8500')
        assert.include(byProvider.text, 'openai')
        yield* snapshot('usage-by-provider', byProvider)

        // The grouping belongs to the screen, not to the read: closing and reopening `/usage` keeps it.
        yield* term.press('escape')
        yield* frameMatching(frames, seen => settled(seen) && seen.model.overlay._tag === 'None', 'the composer after esc')
        yield* term.type('/usage')
        yield* term.press('return')
        const reopened = yield* frameMatching(frames, groupedBy('provider'), 'the grouping the screen kept')
        assert.include(reopened.text, 'Usage · by provider · 2', 'the grouping outlives the screen closing')

        // Two more presses: the account that paid, with the calls nobody billed to an account on their own row.
        yield* term.type('g')
        const byAccount = yield* frameMatching(frames, groupedBy('account'), 'the report grouped by account')
        assert.include(byAccount.text, 'Usage · by account · 2')
        assert.include(byAccount.text, '(no account)')
        assert.include(byAccount.text, '1 call · 9.0k in · 900 out · $0.2400 · est.')
        assert.include(byAccount.text, 'acct-main')
        assert.include(byAccount.text, '2 calls · 48.0k in · 3.2k out · $1.8500')
        yield* snapshot('usage-by-account', byAccount)

        yield* term.type('g')
        const byProject = yield* frameMatching(frames, groupedBy('project'), 'the report grouped by project')
        assert.include(byProject.text, 'Usage · by project · 2')
        assert.include(byProject.text, '(no project)')
        assert.include(byProject.text, '/repo/alpha')
        yield* snapshot('usage-by-project', byProject)

        yield* term.type('g')
        const byThread = yield* frameMatching(frames, groupedBy('thread'), 'the report grouped by thread')
        assert.include(byThread.text, 'Usage · by thread · 2')
        assert.include(byThread.text, '(no thread)')
        assert.include(byThread.text, 't-1')
        yield* snapshot('usage-by-thread', byThread)

        // The fifth press wraps back to the model: the cycle is closed, so no key is needed to get out of it.
        yield* term.type('g')
        const wrapped = yield* frameMatching(frames, groupedBy('model'), 'the cycle wrapping back to model')
        assert.include(wrapped.text, 'Usage · by model · 2')
        assert.include(wrapped.text, '› claude-sonnet')

        // `t` reads the same report wide: the cache hit is a share of the prompt, and only fits there.
        yield* term.type('t')
        const details = yield* frameMatching(frames, seen => shows(seen, 'by model · 2 models'), 'the wide report')
        assert.include(details.text, 'by model · 2 models · 3 calls · $2.0900')
        // The wide view wraps at 80 columns, so a line is asserted up to its wrap: the cache hit is what this view adds.
        assert.include(details.text, 'claude-sonnet · 2 calls · 48.0k in · 3.2k out · 83% cached')
        assert.include(details.text, 'gpt-5 · 1 call · 9.0k in · 900 out · 0% cached · $0.2400 · 1')
        yield* snapshot('usage-details', details)

        // Esc goes back to the screen (which reloads its rows), Esc again closes it, then ctrl+q quits.
        yield* term.press('escape')
        yield* frameMatching(frames, inScreen, 'the screen after esc')
        yield* term.press('escape', 'ctrl+q')
        yield* Fiber.join(tui)
      }),
    // Boots a runtime with SQLite and runs the TUI's real loop: about 2 s here, more when the machine is loaded.
    30_000,
  )
})
