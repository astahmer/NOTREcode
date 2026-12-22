import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { definePlugin } from '@notrecode/kernel/plugin'
import { type DecisionEntry, decisionsRecent } from '@notrecode/decisions/contracts'
import { localConnection } from '@notrecode/sdk'
import { Effect, Fiber, FileSystem, Path, Ref, Schema, type Scope } from 'effect'
import * as Terminal from 'effect/Terminal'
import { darkTheme } from '../src/app/theme.ts'
import { view } from '../src/app/view.ts'
import { Paint } from '../src/render/paint.ts'
import { runTui } from '../src/runtime.ts'
import { makeFrames, makeTestTerminal, scratchHome, type Seen } from './harness.ts'
import { frameMatching } from './screen-frames.ts'

/**
 * The Decisions screen's read-only Details page: the same verdicts the compact overview sorted, as full text, so the whole
 * reason a guard gave stays readable — a refusal's tail included — with the correlation id and the approver each entry was
 * recorded with. The overview keeps its one-line rows; no key on this page decides anything.
 */

interface Call {
  readonly operation: string
  readonly input: Schema.Json
}

/** A refusal long enough to wrap several times over the 72 columns a result row holds at 80x24. */
const longReason =
  'a person publishes a release: an agent may prepare the tarball, tag it and write the notes, but the last step is the user\u2019s, so ask them to run the publish themselves and paste the output back'

/** One refusal that needs its whole reason read, one ask, one defer, and one call a person approved. Newest last. */
const entries: ReadonlyArray<DecisionEntry> = [
  {
    sequence: 6,
    at: 1_700_000_006_000,
    operationId: 'fixture.publish',
    contribution: 'guard-fixture/no-agent-publish',
    verdict: { _tag: 'Deny', reason: longReason },
    correlationId: 'c-6-refusal',
  },
  {
    sequence: 7,
    at: 1_700_000_007_000,
    operationId: 'fixture.spend',
    contribution: 'guard-fixture/ask-spend',
    verdict: { _tag: 'Ask', reason: 'spends money: a person answers' },
    correlationId: 'c-7-ask',
  },
  {
    sequence: 8,
    at: 1_700_000_008_000,
    operationId: 'fixture.rotate',
    contribution: 'guard-fixture/wait-rotate',
    verdict: { _tag: 'Defer' },
    correlationId: 'c-8-defer',
  },
  {
    sequence: 9,
    at: 1_700_000_009_000,
    operationId: 'fixture.release',
    contribution: 'approvals/person',
    verdict: { _tag: 'Allow' },
    correlationId: 'c-9-approved',
    approvedBy: 'mira',
  },
]

/** The real contract, answered from the samples above, recording what the TUI really sent. */
const ringFixture = (calls: Ref.Ref<ReadonlyArray<Call>>) =>
  definePlugin({
    id: 'decisions-fixture',
    version: '0.1.0',
    operations: [decisionsRecent],
    setup: Effect.succeed([
      contribute(decisionsRecent).impl({
        name: 'decisions-fixture',
        run: input =>
          Effect.andThen(
            Ref.update(calls, all => [...all, { operation: 'decisions.recent', input }]),
            Effect.succeed({ entries: entries.slice(-(input.limit ?? entries.length)) }),
          ),
      }),
    ]),
  })

const artifacts = process.env['NOTRECODE_SCREENSHOTS'] === '1'

/** The frames, under the order's own directory: `apps/tui/artifacts/g2-decisions-detail/`. */
const record = (name: string, seen: Seen) =>
  Effect.gen(function* () {
    if (!artifacts) return
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const directory = path.join(import.meta.dirname, '..', 'artifacts', 'g2-decisions-detail')
    yield* fs.makeDirectory(directory, { recursive: true })
    yield* fs.writeFileString(path.join(directory, `${name}-${seen.model.width}x${seen.model.height}.txt`), `${seen.text}\n`)
    const colored = Paint.frame({ previous: undefined, next: view(seen.model, darkTheme).screen, depth: 'truecolor', cursor: null })
    yield* fs.writeFileString(path.join(directory, `${name}-${seen.model.width}x${seen.model.height}.ansi`), `${colored}\n`)
  })

const settled = (seen: Seen) => seen.model.connection === 'ready'
const inScreen = (seen: Seen) => seen.model.overlay._tag === 'Screen' && seen.model.overlay.id === 'decisions' && settled(seen)
const screenRows = (seen: Seen) => (seen.model.overlay._tag === 'Screen' ? seen.model.overlay.rows.length : -1)
const inResult = (seen: Seen) => seen.model.overlay._tag === 'OpResult' && seen.model.overlay.operation === decisionsRecent.id && settled(seen)

/** A real clock: the TUI loop and its frame waits run on it, so `it.live` is what the frames need. */
const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), timeout)

describe('the decisions screen’s details page', () => {
  live(
    'reads a refusal’s whole reason, its correlation id and the approver, and decides nothing',
    () =>
      Effect.gen(function* () {
        const calls = yield* Ref.make<ReadonlyArray<Call>>([])
        // The ring's own plugin stays out: the fixture answers `decisions.recent`, so the verdicts stay the ones written
        // above rather than whatever this machine's guards refused while the test ran.
        const home = yield* scratchHome({ plugins: { builtin: { decisions: { enabled: false }, inbox: { enabled: false } } } })
        const connection = localConnection({
          home,
          project: null,
          capabilities: ['models', 'agent-loop'],
          scripted: [{ text: ['Ready.'] }],
          plugins: [ringFixture(calls)],
        })
        yield* Effect.addFinalizer(() => connection.close)

        const term = yield* makeTestTerminal({ columns: 80, rows: 24 })
        const frames = yield* makeFrames
        const tui = yield* runTui({ connection, color: '256', onFrame: frames.onFrame }).pipe(
          Effect.provideService(Terminal.Terminal, term.terminal),
          Effect.forkScoped,
        )
        yield* frameMatching(frames, seen => seen.model.connection === 'ready', 'the ready connection')

        // `/decisions` keeps its compact rows: one line per verdict, refusals first, and no id on them.
        yield* term.type('/decisions')
        yield* term.press('return')
        const listed = yield* frameMatching(frames, seen => inScreen(seen) && screenRows(seen) === 4, 'the four verdicts')
        assert.include(listed.text, 'Decisions · deny · 4', 'the overview keeps one compact row per verdict')
        assert.include(listed.text, '› ✗ fixture.publish', 'a refusal sorts first')
        assert.include(listed.text, '[⏎] Details', 'the screen names the read-only action that shows the whole reason')
        assert.notInclude(listed.text, 'c-6-refusal', 'a compact row keeps no id')
        assert.deepStrictEqual(yield* Ref.get(calls), [{ operation: 'decisions.recent', input: { limit: 50 } }])
        yield* record('overview', listed)

        // Enter reads the whole ring, and it opens on the row it was pressed on: `j` picks the ask, so the page starts
        // with that verdict and the rest of the ring follows it under a divider.
        yield* term.type('j')
        yield* term.press('return')
        const details = yield* frameMatching(frames, seen => inResult(seen) && seen.text.includes('correlation id: c-7-ask'), 'the details page')
        assert.include(details.text, '? ask · fixture.spend', 'the page opens on the verdict Enter was pressed on')
        assert.isBelow(
          details.text.indexOf('ask · fixture.spend'),
          details.text.indexOf('deny · fixture.publish'),
          'the picked verdict comes first, the rest of the ring after it',
        )
        assert.include(details.text, 'the rest of the ring', 'a divider names what follows the picked entry')
        assert.include(details.text, 'contribution: guard-fixture/no-agent-publish', 'and the ring still holds every verdict it read')
        assert.include(details.text, 'correlation id: c-6-refusal', 'the id the call was recorded with, not a new one')
        assert.include(details.text, 'paste the output back', 'the tail of a long refusal is readable, not cut at the row width')
        assert.notInclude(details.text, '…', 'a wrapped reason is drawn whole, with nothing elided')
        assert.deepStrictEqual(yield* Effect.map(Ref.get(calls), all => all.at(-1)), {
          operation: 'decisions.recent',
          input: { limit: 50 },
        })
        yield* record('details', details)

        // The page scrolls: a result is one view of every entry, so the last one is readable past the first screenful.
        yield* term.press('end')
        const tail = yield* frameMatching(frames, seen => inResult(seen) && seen.text.includes('correlation id: c-9-approved'), 'the last entry')
        assert.include(tail.text, 'approved by: mira', 'an approved call names the approver it was admitted for')
        assert.include(tail.text, 'allow · fixture.release')
        yield* record('details-tail', tail)

        // Nothing on the page acts: Esc returns to the overview, and the ring was only ever read.
        assert.deepStrictEqual(yield* Effect.map(Ref.get(calls), all => all.map(call => call.operation)), ['decisions.recent', 'decisions.recent'])
        yield* term.press('escape')
        yield* frameMatching(frames, seen => inScreen(seen) && screenRows(seen) === 4, 'the overview again')
        yield* term.press('escape', 'ctrl+q')
        yield* Fiber.join(tui)
      }),
    // Boots a runtime with SQLite and runs the TUI's real loop: about 4 s here, more when the machine is loaded.
    30_000,
  )
})
