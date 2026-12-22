import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { definePlugin } from '@notrecode/kernel/plugin'
import { type HealthEntry, healthList } from '@notrecode/health/contracts'
import healthScreen from '@notrecode/health/tui/health'
import { localConnection } from '@notrecode/sdk'
import { Effect, Fiber, FileSystem, Path, type Scope } from 'effect'
import * as Terminal from 'effect/Terminal'
import { runTui } from '../src/runtime.ts'
import { makeFrames, makeTestTerminal, scratchHome, type Seen } from './harness.ts'
import { frameMatching } from './screen-frames.ts'

/**
 * A background failure a person can fix is only as useful as the step that fixes it. The row printed the problem first
 * and the hint after it, so on an 80-column terminal a long problem filled the row and the recovery step — the whole
 * reason the hint exists — was clipped to `…`. A hint that leads the row survives any problem length, and an entry whose
 * hint is empty (a failure the harness has no advice for) prints its problem alone instead of a divider with nothing
 * after it. The last test opens the real screen over a real kernel and records the frame, which is what proves the
 * ordering on a terminal rather than in a string.
 */

/** The row the screen draws for one `health.list` entry, its detail the cell that carries the problem and the hint. */
const detail = (entry: { problem: string; hint: string }): string => {
  const [row] = healthScreen.rows({
    entries: [{ key: 'usage.record', source: 'usage.record', state: 'failing', count: 1, ...entry }],
  })
  assert.isDefined(row, 'the screen draws a row for the entry it read')
  return row.detail
}

describe('a health row with a long problem', () => {
  it('the hint leads the row', () => {
    const problem = 'the usage write failed: ' + 'x'.repeat(156)
    const text = detail({ problem, hint: 'Run `notre doctor`' })
    assert.isTrue(text.startsWith('Run `notre doctor` — the usage write failed'), `the recovery step comes first: ${text}`)
  })

  it('an empty hint shows only the problem', () => {
    assert.strictEqual(detail({ problem: 'short problem', hint: '' }), 'short problem')
  })
})

const at = 1_766_000_000_000

/** The failure the frame shows: a problem longer than any row, with the one step that repairs it after it. */
const failure: HealthEntry = {
  key: 'usage.record|the usage write failed',
  source: 'usage.record',
  problem: 'the usage write failed: ' + 'x'.repeat(156),
  hint: 'Run `notre doctor`',
  state: 'failing',
  count: 3,
  firstAt: at - 86_400_000,
  lastAt: at - 60_000,
  lastError: 'SqlError: database is locked',
  notifiedAt: at - 86_000_000,
}

/** The real contract, answered by the entry above: the frame is drawn from what `health.list` says. */
const fixture = definePlugin({
  id: 'health-fixture',
  version: '0.1.0',
  operations: [healthList],
  setup: Effect.succeed([
    // The store's own read, replaced for this frame: the entry it must draw is longer than any row it would ever store.
    contribute(healthList).impl({
      name: 'health-fixture',
      overrides: ['health/store'],
      run: () => Effect.succeed({ entries: [failure] }),
    }),
  ]),
})

const artifacts = globalThis.process?.env['NOTRECODE_SCREENSHOTS'] === '1'

/** The order's evidence: the `/health` frame at 80x24, written on `NOTRECODE_SCREENSHOTS=1` and compared otherwise. */
const record = (seen: Seen) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const file = path.join(import.meta.dirname, '..', 'artifacts', 'h3-health-hint.txt')
    const text = `$ notre tui, scratch home, scripted model; /health at 80x24, one failure whose problem is 178 characters\n${seen.text}\n`
    if (artifacts) return yield* fs.writeFileString(file, text)
    assert.strictEqual(yield* fs.readFileString(file), text, 'apps/tui/artifacts/h3-health-hint.txt drifted; refresh it with NOTRECODE_SCREENSHOTS=1')
  })

/** A real clock: the TUI loop and its frame waits run on it, so `it.live` is what the frame needs. */
const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), timeout)

live(
  'the frame at 80 columns keeps the recovery step',
  () =>
    Effect.gen(function* () {
      const home = yield* scratchHome({ plugins: { builtin: { inbox: { enabled: false } } } })
      const connection = localConnection({
        home,
        project: null,
        capabilities: ['models', 'agent-loop'],
        scripted: [{ text: ['Ready.'] }],
        plugins: [fixture],
      })
      yield* Effect.addFinalizer(() => connection.close)

      const term = yield* makeTestTerminal({ columns: 80, rows: 24 })
      const frames = yield* makeFrames
      const tui = yield* runTui({ connection, color: '256', onFrame: frames.onFrame }).pipe(
        Effect.provideService(Terminal.Terminal, term.terminal),
        Effect.forkScoped,
      )
      yield* frameMatching(frames, seen => seen.model.connection === 'ready', 'the ready connection')

      yield* term.type('/health')
      yield* term.press('return')
      const opened = yield* frameMatching(
        frames,
        seen => seen.model.overlay._tag === 'Screen' && seen.model.overlay.id === 'health' && seen.text.includes('✗ usage.record · 3×'),
        'the health screen',
      )
      // The step that repairs the failure: printed first, so the row's clip lands on the problem instead.
      assert.include(opened.text, 'Run `notre doctor` — the usage write failed', 'the hint leads the row the long problem would fill')
      yield* record(opened)

      yield* term.press('escape', 'ctrl+q')
      yield* Fiber.join(tui)
    }),
  // Boots a runtime with SQLite and runs the TUI's real loop: about 4 s here, more when the machine is loaded.
  30_000,
)
