import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, expect, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { Effect, Fiber, Ref, Schema, type Scope } from 'effect'
import * as Terminal from 'effect/Terminal'
import { runTui } from '../src/runtime.ts'
import { bootedConnection } from './booted-connection.ts'
import { makeFrames, makeTestTerminal, scratchHome, type Seen } from './harness.ts'
import { callsUntil, frameMatching } from './screen-frames.ts'

/**
 * The Landing queue screen (work order NN1): the queue plugin's own `tui/queue` module, opened through `/queue` in the
 * real TUI loop over a real kernel. Its rows are `integrations.list` grouped by target, with each entry's state, its age
 * and the failing gate's one-line reason; `t` asks once and then cancels the picked entry. The fixture below stands in
 * for the SQLite store a landing needs a repository per entry to fill (`batch.system.test.ts` proves the store against
 * real jj repositories); what this test pins is the screen the person reads and the one call its key makes.
 */

interface Call {
  readonly operation: string
  readonly input: Schema.Json
}

/** One entry as `integrations.list` answers it: a queued thread, a landed one, and a culprit a bisection named. */
const Entry = Schema.Struct({
  id: Schema.String,
  thread: Schema.String,
  project: Schema.String,
  base: Schema.String,
  target: Schema.String,
  status: Schema.Literals(['queued', 'running', 'landed', 'conflicted', 'refused', 'skipped', 'failed', 'cancelled']),
  attempts: Schema.Int,
  runId: Schema.NullOr(Schema.String),
  description: Schema.NullOr(Schema.String),
  requestedBy: Schema.Struct({ id: Schema.String, kind: Schema.String, installation: Schema.NullOr(Schema.String) }),
  enqueuedAt: Schema.Int,
  startedAt: Schema.NullOr(Schema.Int),
  settledAt: Schema.NullOr(Schema.Int),
  checkRunId: Schema.NullOr(Schema.String),
  conflicts: Schema.Array(Schema.String),
  failedChecks: Schema.Array(Schema.String),
  note: Schema.NullOr(Schema.String),
})
type Entry = Schema.Schema.Type<typeof Entry>

/**
 * The moment every entry was queued, fixed: a row older than a day prints that date, so the frames stay the same on any
 * day this suite runs (the relative ages are the HTML scenes' and the live app's to show).
 */
const queuedAt = 1_767_225_600_000

const waiting: Entry = {
  id: 'int_2b3c4d5e6f7g8h9a',
  thread: 'aa11bb22-cc33-4d44-8e55-ff66aa77bb88',
  project: 'acme',
  base: 'main',
  target: 'acme#main',
  status: 'queued',
  attempts: 0,
  runId: null,
  description: null,
  requestedBy: { id: 'alice', kind: 'human', installation: null },
  enqueuedAt: queuedAt,
  startedAt: null,
  settledAt: null,
  checkRunId: null,
  conflicts: [],
  failedChecks: [],
  note: null,
}

const landed: Entry = {
  ...waiting,
  id: 'int_1a2b3c4d5e6f7g8h',
  thread: '6b1d0f2a-1c3e-4f5a-8b7c-9d0e1f2a3b4c',
  status: 'landed',
  attempts: 1,
  runId: 'run-4f5a6b7c-8d9e',
  enqueuedAt: queuedAt + 60_000,
  startedAt: queuedAt + 120_000,
  settledAt: queuedAt + 900_000,
  checkRunId: 'check-1',
}

/** The culprit of a batch of three: its gate's name in the state and the gate's own first failing line below it. */
const blamed: Entry = {
  ...waiting,
  id: 'int_9z8y7x6w5v4u3t2s',
  thread: 'd21b3e44-5a6f-4b7c-8d9e-0f1a2b3c4d5e',
  project: 'beta',
  target: 'beta#main',
  status: 'refused',
  attempts: 1,
  runId: 'run-1a2b3c4d',
  enqueuedAt: queuedAt,
  startedAt: queuedAt + 60_000,
  settledAt: queuedAt + 240_000,
  checkRunId: 'check-2',
  failedChecks: ['no-bad'],
  note: 'no-bad failed in a batch of 3: bad.txt is in the stacked tree',
}

const entries = [landed, waiting, blamed]

/** The real contracts, with the store a landing needs a repository per entry to fill, recorded call by call. */
const queueFixture = (calls: Ref.Ref<ReadonlyArray<Call>>) => {
  const record = (operation: string, input: Schema.Json) => Ref.update(calls, all => [...all, { operation, input }])
  return definePlugin({
    id: 'queue-fixture',
    version: '0.1.0',
    operations: [integrationsList, integrationsCancel],
    setup: Effect.succeed([
      contribute(integrationsList).impl({
        name: 'queue-fixture',
        run: input => Effect.andThen(record('integrations.list', input), Effect.succeed([...entries])),
      }),
      contribute(integrationsCancel).impl({
        name: 'queue-fixture',
        run: input =>
          Effect.andThen(record('integrations.cancel', input), Effect.succeed({ ...waiting, status: 'cancelled' as const, settledAt: queuedAt + 3_600_000 })),
      }),
    ]),
  })
}

const integrationsList = defineOperation({
  id: 'integrations.list',
  kind: 'query',
  description: 'Queued and settled integrations in queue order. Read-only.',
  input: Schema.Struct({
    thread: Schema.optionalKey(Schema.String),
    target: Schema.optionalKey(Schema.String),
    status: Schema.optionalKey(Schema.Array(Schema.String)),
    limit: Schema.optionalKey(Schema.Int),
  }),
  output: Schema.Array(Entry),
})

const integrationsCancel = defineOperation({
  id: 'integrations.cancel',
  kind: 'mutation',
  description: 'Cancels one queued or running integration. Runs only when the person asked.',
  input: Schema.Struct({ id: Schema.String }),
  output: Entry,
})

const snapshot = (name: string, seen: Seen) =>
  Effect.promise(() => expect(seen.text).toMatchFileSnapshot(`./__screens__/flow-${name}-${seen.model.width}x${seen.model.height}.txt`))

const settled = (seen: Seen) => seen.model.connection === 'ready'
const inScreen = (seen: Seen) =>
  seen.model.overlay._tag === 'Screen' && seen.model.overlay.id === 'queue' && seen.model.overlay.rows.length === entries.length && settled(seen)
const shows = (seen: Seen, text: string) => seen.model.overlay._tag === 'OpResult' && seen.text.includes(text) && settled(seen)

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), timeout)

// The landing queue ships on, and it requires `workspace`, which requires `tools`. This screen stands in for the queue
// itself (its own `integrations.list` and `integrations.cancel`), so the built-in entry stays off in this home.
const config = { plugins: { builtin: { inbox: { enabled: false }, 'integration-queue': { enabled: false } } } }

describe('the landing queue screen', () => {
  live(
    'groups the queue by target with each entry state, and asks once before it cancels the picked entry',
    () =>
      Effect.gen(function* () {
        const calls = yield* Ref.make<ReadonlyArray<Call>>([])
        const home = yield* scratchHome(config)
        const connection = yield* bootedConnection({
          home,
          project: null,
          capabilities: ['models', 'agent-loop'],
          scripted: [{ text: ['noted'] }],
          plugins: [queueFixture(calls)],
        })
        yield* Effect.addFinalizer(() => connection.close)

        const term = yield* makeTestTerminal({ columns: 80, rows: 24 })
        const frames = yield* makeFrames
        const tui = yield* runTui({ connection, color: '256', onFrame: frames.onFrame }).pipe(
          Effect.provideService(Terminal.Terminal, term.terminal),
          Effect.forkScoped,
        )
        yield* frameMatching(frames, settled, 'the ready connection')

        // `/queue` opens the screen: the rows are the entries, grouped under the target they land on.
        yield* term.type('/queue')
        yield* frameMatching(frames, seen => seen.text.includes('/queue') && seen.model.focus === 'composer', 'the slash row')
        yield* term.press('return')
        const listed = yield* frameMatching(frames, inScreen, 'the landing queue')
        assert.include(listed.text, 'Landing queue · acme#main · 3', 'the header names the target whose rows are picked')
        assert.include(listed.text, '◌ aa11bb22 queued', 'a queued entry says where it stands')
        assert.include(listed.text, '✓ 6b1d0f2a landed', 'a landed entry is the record of what went in')
        // The row is clipped at 80 columns; the wide frame below and the section header carry the rest.
        assert.include(listed.text, '! d21b3e44 not landed: no-bad failed', 'the gate the bisection blamed is named on the row')
        assert.include(listed.text, '[t] Remove the entry', 'the one write is offered with its key')
        assert.deepStrictEqual(yield* Ref.get(calls), [{ operation: 'integrations.list', input: { limit: 200 } }])
        yield* snapshot('queue', listed)

        // `t` asks first: the footer says the action is pressed twice, and nothing was called yet.
        yield* term.press('down')
        yield* term.type('t')
        const asked = yield* frameMatching(frames, seen => seen.text.includes('any key cancels'), 'the cancel confirmation')
        yield* snapshot('queue-confirm', asked)
        assert.deepStrictEqual((yield* Ref.get(calls)).length, 1, 'asking cancels nothing')

        // The second `t` runs it, once, for the entry the row names.
        yield* term.type('t')
        yield* callsUntil(calls, 2, 'integrations.cancel')
        assert.deepStrictEqual((yield* Ref.get(calls)).at(-1), { operation: 'integrations.cancel', input: { id: waiting.id } })
        const answered = yield* frameMatching(frames, seen => shows(seen, 'cancelled'), 'the cancel result')
        assert.include(answered.text, `cancelled ${waiting.id.slice(0, 8)} for thread ${waiting.thread}`)
        yield* snapshot('queue-cancelled', answered)

        // Tab moves to the next target: the parked entry's section, with the gate's own first failing line as its reason.
        yield* term.press('escape')
        yield* frameMatching(frames, inScreen, 'the list again')
        yield* term.press('tab')
        const other = yield* frameMatching(frames, seen => seen.text.includes('Landing queue · beta#main'), 'the next target')
        assert.include(other.text, 'bad.txt is in the stacked tree', 'the gate prints its first failing line')
        yield* snapshot('queue-blamed', other)

        // The same rows at a wider terminal: both sizes are the recorded evidence.
        yield* term.resize(120, 40)
        const wide = yield* frameMatching(frames, seen => inScreen(seen) && seen.model.width === 120, 'the wide frame')
        yield* snapshot('queue-wide', wide)

        yield* term.press('escape', 'ctrl+q')
        yield* Fiber.join(tui)
      }),
    // Boots a runtime with SQLite and drives the TUI's real loop: a few seconds here, more when the machine is loaded.
    60_000,
  )
})
