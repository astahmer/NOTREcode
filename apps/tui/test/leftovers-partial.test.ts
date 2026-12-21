import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { definePlugin } from '@notrecode/kernel/plugin'
import { type KindReport, type Leftover, leftoversList, leftoversRemove } from '@notrecode/leftovers/contracts'
import { localConnection } from '@notrecode/sdk'
import { Effect, Fiber, FileSystem, Path, Ref, Schema, type Scope } from 'effect'
import * as Terminal from 'effect/Terminal'
import { runTui } from '../src/runtime.ts'
import { makeFrames, makeTestTerminal, scratchHome, type Seen } from './harness.ts'
import { callsUntil, frameMatching } from './screen-frames.ts'

/**
 * A partial leftovers preview: one kind could not be read, so `/leftovers` shows that kind as its own diagnostic row,
 * first, beside the one item it did list. The diagnostic names no id, so `x` on it removes nothing at all; the healthy
 * row under it keeps its id and its two-press removal.
 */

interface Call {
  readonly operation: string
  readonly input: Schema.Json
}

const listed: ReadonlyArray<Leftover> = [
  {
    id: 'run:r1',
    kind: 'run',
    title: 'agent run r1',
    detail: 'parked since then',
    since: null,
    removable: true,
    blocker: null,
    owner: null,
    ownerGone: false,
  },
]

/** One kind read cleanly, one could not be read: what a preview looks like when a part of it is missing. */
const kinds: ReadonlyArray<KindReport> = [
  { kind: 'run', state: 'ok', count: 1, message: null },
  {
    kind: 'artifact',
    state: 'failed',
    count: 0,
    message: 'unreadable: fix its permissions, or drop the kind.',
  },
]

/** The real contracts, with an implementation that answers the samples above and records what the TUI really sent. */
const fixture = (calls: Ref.Ref<ReadonlyArray<Call>>, items: Ref.Ref<ReadonlyArray<Leftover>>) => {
  const record = (operation: string, input: Schema.Json) => Ref.update(calls, all => [...all, { operation, input }])
  return definePlugin({
    id: 'leftovers-partial-fixture',
    version: '0.1.0',
    operations: [leftoversList, leftoversRemove],
    setup: Effect.succeed([
      contribute(leftoversList).impl({
        name: 'leftovers-partial-fixture',
        run: input =>
          Effect.andThen(
            record('leftovers.list', input),
            Effect.map(Ref.get(items), current => ({ items: current, kinds, overBudget: [], asOf: 0, cached: false })),
          ),
      }),
      contribute(leftoversRemove).impl({
        name: 'leftovers-partial-fixture',
        run: input =>
          Effect.gen(function* () {
            yield* record('leftovers.remove', input)
            yield* Ref.update(items, all => all.filter(item => !input.ids.includes(item.id)))

            return { outcomes: input.ids.map(id => ({ id, removed: true, message: 'Cancelled.' })) }
          }),
      }),
    ]),
  })
}

/**
 * Frames are evidence next to the feature (golden rule 9): written only with `NOTRECODE_SCREENSHOTS=1`, at 80×24 and
 * 120×40, so a plain run never rewrites them.
 */
const record = (name: string, seen: Seen) =>
  Effect.gen(function* () {
    if (process.env['NOTRECODE_SCREENSHOTS'] !== '1') return
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const directory = path.join(import.meta.dirname, '..', 'artifacts', 'e2-leftovers')
    yield* fs.makeDirectory(directory, { recursive: true })
    yield* fs.writeFileString(path.join(directory, `${name}-${seen.model.width}x${seen.model.height}.txt`), `${seen.text}\n`)
  })

const settled = (seen: Seen) => seen.model.connection === 'ready'
const inScreen = (seen: Seen) => seen.model.overlay._tag === 'Screen' && seen.model.overlay.id === 'leftovers' && settled(seen)
const showing = (seen: Seen, text: string) => inScreen(seen) && seen.text.includes(text)
const armed = (seen: Seen) => seen.model.overlay._tag === 'Screen' && seen.model.overlay.confirming?.action === 'x'

/** A real clock: the TUI loop and its frame waits run on it, so `it.live` is what the frames need. */
const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), timeout)

/** Opens `/leftovers` over the fixture, at `columns` × `rows`. */
const open = (columns: number, rows: number) =>
  Effect.gen(function* () {
    const calls = yield* Ref.make<ReadonlyArray<Call>>([])
    const items = yield* Ref.make<ReadonlyArray<Leftover>>(listed)
    const home = yield* scratchHome({ plugins: { builtin: { inbox: { enabled: false } } } })
    const connection = localConnection({
      home,
      project: null,
      capabilities: ['models', 'agent-loop'],
      scripted: [{ text: ['Ready.'] }],
      plugins: [fixture(calls, items)],
    })
    yield* Effect.addFinalizer(() => connection.close)

    const term = yield* makeTestTerminal({ columns, rows })
    const frames = yield* makeFrames
    const tui = yield* runTui({ connection, color: '256', onFrame: frames.onFrame }).pipe(
      Effect.provideService(Terminal.Terminal, term.terminal),
      Effect.forkScoped,
    )
    yield* frameMatching(frames, settled, 'the ready connection')
    yield* term.type('/leftovers')
    yield* term.press('return')

    return { calls, term, frames, tui }
  })

describe('a partial leftovers preview', () => {
  live(
    'gives the kind it could not read its own row, and removes nothing from it',
    () =>
      Effect.gen(function* () {
        const { calls, term, frames, tui } = yield* open(80, 24)
        const opened = yield* frameMatching(frames, seen => showing(seen, '? artifact'), 'the diagnostic row')
        assert.include(opened.text, 'Leftovers · not checked · 2', 'the preview opens on what it could not check, before the items')
        assert.include(opened.text, '› ? artifact', 'the first row is the kind that could not be read, and it is the picked one')
        assert.include(opened.text, 'the read failed', 'the row says which state the kind is in')
        assert.include(opened.text, 'unreadable', 'the reason leftovers.list reported is on the row')
        assert.include(opened.text, '● agent run r1', 'the item the read did list keeps its row')
        yield* record('preview', opened)

        // `x` on a diagnostic names no id: both presses run nothing, and nothing stays armed.
        const before = (yield* Ref.get(calls)).length
        yield* term.type('x')
        yield* term.type('x')
        const refused = yield* frameMatching(
          frames,
          seen => inScreen(seen) && seen.model.overlay._tag === 'Screen' && seen.model.overlay.error !== '' && !armed(seen),
          'the refusal on a diagnostic row',
        )
        assert.strictEqual((yield* Ref.get(calls)).length, before, 'a kind that could not be checked removes nothing')
        assert.include(refused.text, 'nothing to remove: artifact could not be checked', 'the refusal names the kind and why')
        yield* record('refused', refused)

        // The healthy row keeps its own id and its two-press removal.
        yield* term.press('down')
        yield* frameMatching(frames, seen => showing(seen, '› ● agent run r1'), 'the item under the diagnostic')
        yield* term.type('x')
        yield* frameMatching(frames, seen => inScreen(seen) && armed(seen), 'the armed removal of the item')
        yield* term.type('x')
        yield* callsUntil(calls, before + 1, 'leftovers.remove')
        assert.deepStrictEqual((yield* Ref.get(calls)).slice(before), [{ operation: 'leftovers.remove', input: { ids: ['run:r1'], confirm: true } }])
        yield* frameMatching(
          frames,
          seen => seen.model.overlay._tag === 'OpResult' && seen.text.includes('removed run:r1: Cancelled.') && settled(seen),
          'the removal result',
        )

        // Esc reopens the screen, which reloads: the one item is gone, the diagnostic row stays.
        yield* term.press('escape')
        const reloaded = yield* frameMatching(
          frames,
          seen => showing(seen, '› ? artifact') && !seen.text.includes('● agent run r1'),
          'the preview without the removed item',
        )
        assert.include(reloaded.text, 'Leftovers · not checked · 1', 'the kind that could not be read is still what the preview leads with')

        yield* term.press('escape', 'ctrl+q')
        yield* Fiber.join(tui)
      }),
    // Boots a runtime with SQLite and runs the TUI's real loop: about 4 s here, more when the machine is loaded.
    30_000,
  )

  live(
    'shows the same two rows at 120×40, where the whole reason and its recovery fit',
    () =>
      Effect.gen(function* () {
        const { term, frames, tui } = yield* open(120, 40)
        const opened = yield* frameMatching(frames, seen => showing(seen, '? artifact'), 'the wide diagnostic row')
        assert.include(opened.text, '› ? artifact')
        assert.include(opened.text, 'the read failed · unreadable: fix its permissions, or drop the kind.', 'the wide row is the whole reason')
        assert.include(opened.text, '● agent run r1')
        yield* record('preview-wide', opened)

        yield* term.press('escape', 'ctrl+q')
        yield* Fiber.join(tui)
      }),
    // The same boot as above, and the same real loop.
    90_000,
  )
})
