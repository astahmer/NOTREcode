import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { type IntegrationEntry, IntegrationNotCancellable, integrationsCancel, integrationsList, isSettled } from '@notrecode/integration-queue/contracts'
import { contribute } from '@notrecode/kernel/contribution'
import { definePlugin } from '@notrecode/kernel/plugin'
import { localConnection } from '@notrecode/sdk'
import { Effect, Fiber, FileSystem, Path, Ref, Schema, type Scope } from 'effect'
import * as Terminal from 'effect/Terminal'
import { darkTheme } from '../src/app/theme.ts'
import { view } from '../src/app/view.ts'
import { Paint } from '../src/render/paint.ts'
import { runTui } from '../src/runtime.ts'
import { makeFrames, makeTestTerminal, scratchHome, type Seen } from './harness.ts'
import { callsUntil, frameMatching } from './screen-frames.ts'

/**
 * `t` on a settled Landing queue entry (work order GG18): the screen answers with the entry's own state and the way back
 * into the line, instead of asking the kernel to cancel a landing that already happened. `integrations.cancel` refuses a
 * settled entry itself and keeps doing so — a row can settle between the two presses, so the screen's answer is the first
 * guard, never the only one. A queued row keeps the two-press cancel the screen had: one press asks, the second calls it.
 *
 * The rows come from a fixture standing in for the store, as in `screen-queue.test.ts` (`batch.system.test.ts` proves the
 * real store against real jj repositories); what this test pins is the screen's own answer and the calls its key makes.
 */

interface Call {
  readonly operation: string
  readonly input: Schema.Json
}

/** An entry as `integrations.list` answers it: the plugin's own `IntegrationEntry`, not this test's copy of it. */
type Entry = IntegrationEntry

/** Fixed, so the frames read the same on any day this suite runs: a row older than a day prints that date. */
const queuedAt = 1_767_225_600_000

/** The entry that already landed: its landing happened, so there is nothing left for `t` to call off. */
const landed: Entry = {
  id: 'int_1a2b3c4d5e6f7g8h',
  thread: '6b1d0f2a-1c3e-4f5a-8b7c-9d0e1f2a3b4c',
  project: 'acme',
  base: 'main',
  target: 'acme#main',
  status: 'landed',
  attempts: 1,
  runId: 'run-4f5a6b7c-8d9e',
  description: null,
  requestedBy: { id: 'alice', kind: 'human', installation: null },
  enqueuedAt: queuedAt,
  startedAt: queuedAt + 60_000,
  settledAt: queuedAt + 900_000,
  checkRunId: 'check-1',
  conflicts: [],
  failedChecks: [],
  note: null,
}

/** The entry still in line: the two-press cancel stays, and its second press names exactly this id. */
const waiting: Entry = {
  ...landed,
  id: 'int_2b3c4d5e6f7g8h9a',
  thread: 'aa11bb22-cc33-4d44-8e55-ff66aa77bb88',
  status: 'queued',
  attempts: 0,
  runId: null,
  enqueuedAt: queuedAt + 120_000,
  startedAt: null,
  settledAt: null,
  checkRunId: null,
}

const entries = [landed, waiting]

/**
 * The plugin's own two contracts over the entries a store holds, every call recorded: what the test asserts is the calls
 * the screen made, so the fixture answers a cancel the way the plugin does — a settled entry is refused with the state it
 * settled in — rather than the way the screen's answer would read if the store agreed with the row it loaded.
 */
const queueFixture = (calls: Ref.Ref<ReadonlyArray<Call>>, store: Ref.Ref<ReadonlyArray<Entry>>) => {
  const record = (operation: string, input: Schema.Json) => Ref.update(calls, all => [...all, { operation, input }])
  return definePlugin({
    id: 'queue-fixture',
    version: '0.1.0',
    operations: [integrationsList, integrationsCancel],
    setup: Effect.succeed([
      contribute(integrationsList).impl({
        name: 'queue-fixture',
        run: input => Effect.andThen(record('integrations.list', input), Ref.get(store)),
      }),
      contribute(integrationsCancel).impl({
        name: 'queue-fixture',
        run: input =>
          Effect.gen(function* () {
            yield* record('integrations.cancel', input)
            const held = yield* Ref.get(store)
            const entry = held.find(entry => entry.id === input.id) ?? waiting
            if (isSettled(entry.status))
              return yield* new IntegrationNotCancellable({
                id: entry.id,
                status: entry.status,
                message: `integration ${input.id} is already ${entry.status}`,
                hint: 'A settled entry is final; enqueue the thread again to try once more.',
              })
            const cancelled: Entry = { ...entry, status: 'cancelled', settledAt: queuedAt + 3_600_000 }
            yield* Ref.update(store, all => all.map(entry => (entry.id === cancelled.id ? cancelled : entry)))

            return cancelled
          }),
      }),
    ]),
  })
}

/** The cancels among the calls: the one thing `/queue` writes, so a count of reads never stands in for it. */
const cancels = (all: ReadonlyArray<Call>) => all.filter(call => call.operation === 'integrations.cancel')

const settled = (seen: Seen) => seen.model.connection === 'ready'
const inScreen = (seen: Seen) =>
  seen.model.overlay._tag === 'Screen' && seen.model.overlay.id === 'queue' && seen.model.overlay.rows.length === entries.length && settled(seen)

const artifacts = process.env['NOTRECODE_SCREENSHOTS'] === '1'

/** The frames, under the order's own directory: `apps/tui/artifacts/g2-queue-cancel/`. */
const capture = (name: string, seen: Seen) =>
  Effect.gen(function* () {
    if (!artifacts) return
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const directory = path.join(import.meta.dirname, '..', 'artifacts', 'g2-queue-cancel')
    yield* fs.makeDirectory(directory, { recursive: true })
    yield* fs.writeFileString(path.join(directory, `${name}-${seen.model.width}x${seen.model.height}.txt`), `${seen.text}\n`)
    const colored = Paint.frame({ previous: undefined, next: view(seen.model, darkTheme).screen, depth: 'truecolor', cursor: null })
    yield* fs.writeFileString(path.join(directory, `${name}-${seen.model.width}x${seen.model.height}.ansi`), `${colored}\n`)
  })

/** The row an armed action points at: the confirmation the screen's first press draws. */
const armedOn = (id: string) => (seen: Seen) => {
  const overlay = seen.model.overlay
  return overlay._tag === 'Screen' && overlay.id === 'queue' && overlay.confirming?.row === id
}

/** The screen with the cursor on the row at `index`: the moves that make a row the one its key acts on. */
const onRow = (index: number) => (seen: Seen) => {
  const overlay = seen.model.overlay
  return overlay._tag === 'Screen' && overlay.id === 'queue' && overlay.index === index
}

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), timeout)

const config = { plugins: { builtin: { inbox: { enabled: false } } } }

describe('the landing queue screen’s cancel key', () => {
  live(
    'refuses a landed entry with its state and the way back into the line, and still cancels a queued one',
    () =>
      Effect.gen(function* () {
        const calls = yield* Ref.make<ReadonlyArray<Call>>([])
        const store = yield* Ref.make<ReadonlyArray<Entry>>(entries)
        const home = yield* scratchHome(config)
        const connection = localConnection({
          home,
          project: null,
          capabilities: ['models', 'agent-loop'],
          scripted: [{ text: ['noted'] }],
          plugins: [queueFixture(calls, store)],
        })
        yield* Effect.addFinalizer(() => connection.close)

        const term = yield* makeTestTerminal({ columns: 80, rows: 24 })
        const frames = yield* makeFrames
        const tui = yield* runTui({ connection, color: '256', onFrame: frames.onFrame }).pipe(
          Effect.provideService(Terminal.Terminal, term.terminal),
          Effect.forkScoped,
        )
        yield* frameMatching(frames, settled, 'the ready connection')

        yield* term.type('/queue')
        yield* frameMatching(frames, seen => seen.text.includes('/queue') && seen.model.focus === 'composer', 'the slash row')
        yield* term.press('return')
        const listed = yield* frameMatching(frames, inScreen, 'the landing queue')
        assert.include(listed.text, '✓ 6b1d0f2a landed', 'the settled entry is the first row')
        assert.include(listed.text, '◌ aa11bb22 queued', 'the queued entry is the second')

        // A queued entry keeps the two-press cancel: the first press only arms, the second calls it for that exact id.
        yield* term.press('down')
        yield* frameMatching(frames, onRow(1), 'the queued row')
        yield* term.type('t')
        const armed = yield* frameMatching(frames, armedOn(waiting.id), 'the cancel confirmation on the queued row')
        assert.deepStrictEqual(cancels(yield* Ref.get(calls)), [], 'the first press on a queued entry cancels nothing')
        yield* capture('queue-queued-cancel-armed', armed)

        yield* term.type('t')
        yield* callsUntil(calls, 2, 'integrations.cancel')
        assert.deepStrictEqual((yield* Ref.get(calls)).at(-1), { operation: 'integrations.cancel', input: { id: waiting.id } })
        const answered = yield* frameMatching(frames, seen => seen.model.overlay._tag === 'OpResult' && seen.text.includes('cancelled'), 'the cancel result')
        assert.include(answered.text, `cancelled ${waiting.id.slice(0, 8)} for thread ${waiting.thread}`)
        yield* capture('queue-queued-cancelled', answered)

        // Back on the list, the cursor sits where it was: up to the settled entry. A cancel there would cancel a landing
        // that already happened, so its first press answers instead of asking to confirm or calling the kernel ("refuse a
        // screen action before it asks to confirm", 990f3f286).
        yield* term.press('escape')
        yield* frameMatching(frames, inScreen, 'the list again')
        yield* term.press('up')
        yield* frameMatching(frames, onRow(0), 'the landed row')
        yield* term.type('t')
        const refused = yield* frameMatching(frames, seen => inScreen(seen) && seen.text.includes('already landed'), 'the landed entry refusal')
        assert.isFalse(armedOn(landed.id)(refused), 'a refused cancel never arms')
        assert.include(refused.text, 'already landed', 'the answer names the state the row settled in')
        assert.include(refused.text, 'notre landing enqueue --thread', 'and the command that queues the thread again')
        assert.deepStrictEqual(
          cancels(yield* Ref.get(calls)),
          [{ operation: 'integrations.cancel', input: { id: waiting.id } }],
          'the only cancel this run sent was the queued one, never the settled row’s',
        )
        yield* capture('queue-settled-cancel-refused', refused)

        // The same refusal at a wider terminal: the reason is one line, and the recorded frames are both sizes. The command
        // it names is the whole one: the row already knows this entry's thread, so the person pastes an id, never a
        // placeholder they would have to fill in from another screen.
        yield* term.resize(120, 40)
        const wide = yield* frameMatching(frames, seen => seen.model.width === 120 && seen.text.includes('already landed'), 'the wide refusal')
        assert.include(
          wide.text,
          `notre landing enqueue --thread ${landed.thread}`,
          'the refusal names the row’s own thread, so queueing it again is one paste',
        )
        yield* capture('queue-settled-cancel-wide', wide)
        yield* term.resize(80, 24)
        yield* frameMatching(frames, seen => seen.model.width === 80 && onRow(0)(seen), 'the narrow screen again')

        // Closing the screen leaves the keys to the composer, and ctrl+q quits there.
        yield* term.press('escape')
        yield* frameMatching(frames, seen => seen.model.overlay._tag === 'None', 'the closed screen')
        yield* term.press('ctrl+q')
        yield* Fiber.join(tui)
      }),
    // Boots a runtime with SQLite and drives the TUI's real loop: a few seconds here, more when the machine is loaded.
    60_000,
  )

  live(
    'a row that settles between the two presses gets the store’s refusal',
    () =>
      Effect.gen(function* () {
        const calls = yield* Ref.make<ReadonlyArray<Call>>([])
        const store = yield* Ref.make<ReadonlyArray<Entry>>(entries)
        const home = yield* scratchHome(config)
        const connection = localConnection({
          home,
          project: null,
          capabilities: ['models', 'agent-loop'],
          scripted: [{ text: ['noted'] }],
          plugins: [queueFixture(calls, store)],
        })
        yield* Effect.addFinalizer(() => connection.close)

        const term = yield* makeTestTerminal({ columns: 80, rows: 24 })
        const frames = yield* makeFrames
        const tui = yield* runTui({ connection, color: '256', onFrame: frames.onFrame }).pipe(
          Effect.provideService(Terminal.Terminal, term.terminal),
          Effect.forkScoped,
        )
        yield* frameMatching(frames, settled, 'the ready connection')

        yield* term.type('/queue')
        yield* frameMatching(frames, seen => seen.model.focus === 'composer', 'the slash row')
        yield* term.press('return')
        yield* frameMatching(frames, inScreen, 'the landing queue')
        yield* term.press('down')
        yield* frameMatching(frames, onRow(1), 'the queued row')
        yield* term.type('t')
        yield* frameMatching(frames, armedOn(waiting.id), 'the cancel confirmation on the queued row')
        assert.deepStrictEqual(cancels(yield* Ref.get(calls)), [], 'the first press on a queued entry cancels nothing')

        // The row settles while the confirmation is open: the screen's rows are the list it loaded, and the store has
        // moved on since. The second press asks anyway, and the operation's own guard is the answer a person gets.
        yield* Ref.update(store, all => all.map(entry => (entry.id === waiting.id ? { ...entry, status: 'landed', settledAt: queuedAt + 1_800_000 } : entry)))
        yield* term.type('t')
        const refused = yield* frameMatching(
          frames,
          seen => seen.model.overlay._tag === 'OpResult' && seen.text.includes('integrations.cancel failed'),
          'the store’s refusal of the cancel',
        )
        assert.include(refused.text, 'A settled entry is final', 'the answer is the operation’s own: the entry settled, so there was nothing to call off')
        assert.include(refused.text, 'enqueue the thread again', 'and it names the way back into the line')
        assert.strictEqual(cancels(yield* Ref.get(calls)).length, 1, 'the second press sent exactly one cancel, and the store turned it down')

        // Closing the result returns to the list, and closing that leaves the keys to the composer.
        yield* term.press('escape')
        yield* frameMatching(frames, inScreen, 'the list behind the refusal')
        yield* term.press('escape')
        yield* frameMatching(frames, seen => seen.model.overlay._tag === 'None', 'the closed screen')
        yield* term.press('ctrl+q')
        yield* Fiber.join(tui)
      }),
    60_000,
  )
})
