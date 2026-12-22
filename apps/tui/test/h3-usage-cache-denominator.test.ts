import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { localConnection } from '@notrecode/sdk'
import { Effect, Fiber, FileSystem, Path, Schema, type Scope } from 'effect'
import * as Terminal from 'effect/Terminal'
import { runTui } from '../src/runtime.ts'
import { makeFrames, makeTestTerminal, scratchHome, type Seen } from './harness.ts'
import { frameMatching } from './screen-frames.ts'

/**
 * The Usage screen's wide report, where a cache hit reads as a share of the prompt: a group with no prompt tokens at all
 * — an output-only call, which a CLI can record — has no share to show, so it says so instead of claiming `0% cached`.
 * A real zero share, a rounded one and a capped one keep their number: only the missing denominator changes what the
 * terminal claims it can calculate. Nothing is mocked: the calls go through `usage.record` into the runtime's SQLite
 * store and the report comes back through the real `usage.report`.
 */

interface Call {
  readonly provider?: string
  readonly model: string
  readonly inputTokens: number
  readonly outputTokens: number
  readonly cachedTokens: number
  readonly costMicros: number
  readonly measured?: boolean
}

/** One recorded model call: the matrix below changes only the tokens each group totals. */
const call = (change: Call): Schema.Json => ({ provider: 'vendor', cacheWriteTokens: 0, measured: true, ...change })

/** The group the report cannot compute a share for: no prompt tokens, a positive output count. */
const noPrompt = call({ model: 'vendor/no-prompt', inputTokens: 0, outputTokens: 640, cachedTokens: 0, costMicros: 10_000 })

/** The same report, once the shares that do exist are recorded beside it. */
const shares: ReadonlyArray<Schema.Json> = [
  // The existing 83%-cache fixture: 20 000 of a 24 000-token prompt.
  call({ provider: 'anthropic', model: 'anthropic/claude-sonnet', inputTokens: 24_000, outputTokens: 1_600, cachedTokens: 20_000, costMicros: 925_000 }),
  // A real zero share: a prompt was reported, the cache served none of it.
  call({ model: 'vendor/zero-cache', inputTokens: 9_000, outputTokens: 900, cachedTokens: 0, costMicros: 240_000 }),
  // A rounded share: 1 000 of 3 000 rounds to 33.
  call({ model: 'vendor/rounded', inputTokens: 3_000, outputTokens: 120, cachedTokens: 1_000, costMicros: 80_000 }),
  // A count a CLI can report outside the prompt: the share is capped, never above 100.
  call({ model: 'vendor/over-reported', inputTokens: 1_000, outputTokens: 100, cachedTokens: 5_000, costMicros: 60_000 }),
]

const artifacts = process.env['NOTRECODE_SCREENSHOTS'] === '1'

/** The frames the order owns, one flat file: the Details view at 80x24 and at 120x40, in that order. */
const record = (frames: ReadonlyArray<{ readonly name: string; readonly seen: Seen }>) =>
  Effect.gen(function* () {
    if (!artifacts) return
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const file = path.join(import.meta.dirname, '..', 'artifacts', 'h3-usage-cache-denominator.txt')
    const text = frames.map(({ name, seen }) => `${name} · ${seen.model.width}x${seen.model.height}\n${seen.text}`).join('\n\n')
    yield* fs.writeFileString(file, `${text}\n`)
  })

const settled = (seen: Seen) => seen.model.connection === 'ready'
const screenOpen = (seen: Seen) => seen.model.overlay._tag === 'Screen' && seen.model.overlay.id === 'usage' && settled(seen)
const inScreen = (seen: Seen) => screenOpen(seen) && seen.text.includes('no-prompt')
const inDetails = (seen: Seen) => seen.model.overlay._tag === 'OpResult' && seen.model.overlay.operation === 'usage.report' && settled(seen)

/** A real clock: the TUI's own frames are the signal a wait needs, so a timer here only ever bounds a failure. */
const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), timeout)

describe('the usage screen’s cache denominator', () => {
  live(
    'says no prompt tokens when there are none, and keeps every share that can be measured',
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
        yield* connection.invokeEncoded('usage.record', noPrompt)

        const term = yield* makeTestTerminal({ columns: 80, rows: 24 })
        const frames = yield* makeFrames
        const tui = yield* runTui({ connection, color: '256', onFrame: frames.onFrame }).pipe(
          Effect.provideService(Terminal.Terminal, term.terminal),
          Effect.forkScoped,
        )
        yield* frameMatching(frames, seen => settled(seen) && seen.model.selected === null, 'the ready runtime')

        // One group with no prompt tokens: the Details view says so rather than reporting a 0% share of nothing.
        yield* term.type('/usage')
        yield* term.press('return')
        const opened = yield* frameMatching(frames, inScreen, 'the usage rows')
        assert.include(opened.text, 'Usage · by model · 1')
        yield* term.type('t')
        const narrow = yield* frameMatching(frames, seen => inDetails(seen) && seen.text.includes('no-prompt'), 'the narrow details')
        assert.include(narrow.text, 'no-prompt · 1 call · 0 in · 640 out · no prompt tokens', 'the narrow view names the missing denominator')
        assert.notInclude(narrow.text, '0% cached', 'nothing was measured, so no share is claimed')

        // The same words at 120x40: a wider frame has more room, not a different answer.
        yield* term.resize(120, 40)
        const wide = yield* frameMatching(frames, seen => inDetails(seen) && seen.model.width === 120, 'the wide details')
        assert.include(wide.text, 'no-prompt · 1 call · 0 in · 640 out · no prompt tokens')
        assert.notInclude(wide.text, '0% cached')

        // Back to the screen, which reloads its rows, and record the shares that can be measured beside the first group.
        yield* term.press('escape')
        yield* frameMatching(frames, inScreen, 'the screen after esc')
        yield* Effect.forEach(shares, share => connection.invokeEncoded('usage.record', share), { discard: true })

        // The wide report again: every measurable share keeps its number, and the missing one keeps its words.
        yield* term.type('t')
        const matrix = yield* frameMatching(
          frames,
          seen => inDetails(seen) && seen.text.includes('claude-sonnet') && seen.text.includes('over-reported'),
          'the recorded shares',
        )
        assert.include(matrix.text, 'by model · 5 models · 5 calls')
        assert.include(matrix.text, 'claude-sonnet · 1 call · 24.0k in · 1.6k out · 83% cached', 'the 83%-cache fixture is unchanged')
        assert.include(matrix.text, 'zero-cache · 1 call · 9.0k in · 900 out · 0% cached', 'a measured zero share is still a share')
        assert.include(matrix.text, 'rounded · 1 call · 3.0k in · 120 out · 33% cached', 'a measured share still rounds')
        assert.include(matrix.text, 'over-reported · 1 call · 1.0k in · 100 out · 100% cached', 'a count outside the prompt stays capped')
        assert.include(matrix.text, 'no-prompt · 1 call · 0 in · 640 out · no prompt tokens', 'and the group with no denominator still says so')

        // The same matrix at 80x24: wrapping moves the words, it does not change them.
        yield* term.resize(80, 24)
        const narrowMatrix = yield* frameMatching(frames, seen => inDetails(seen) && seen.model.width === 80, 'the narrow matrix')
        assert.include(narrowMatrix.text, '83% cached')
        assert.include(narrowMatrix.text, '0% cached')
        assert.include(narrowMatrix.text, '33% cached')
        assert.include(narrowMatrix.text, '100% cached')
        assert.include(narrowMatrix.text, 'no prompt tokens')
        yield* record([
          { name: 'details', seen: matrix },
          { name: 'details', seen: narrowMatrix },
        ])

        // Esc goes back to the screen, Esc again closes it, then ctrl+q quits from the composer.
        yield* term.press('escape')
        yield* frameMatching(frames, inScreen, 'the screen before quitting')
        yield* term.press('escape', 'ctrl+q')
        yield* Fiber.join(tui)
      }),
    // Boots a runtime with SQLite and runs the TUI's real loop: about 3 s here, more when the machine is loaded.
    30_000,
  )
})
