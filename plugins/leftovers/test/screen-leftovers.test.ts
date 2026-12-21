import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, expect, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { definePlugin } from '@notrecode/kernel/plugin'
import { type KindReport, type Leftover, leftoversList, leftoversRemove } from '@notrecode/leftovers/contracts'
import { Effect, Fiber, Ref, Schema, type Scope } from 'effect'
import * as Terminal from 'effect/Terminal'
import { runTui, makeFrames, makeTestTerminal, scratchHome, type Seen, callsUntil, frameMatching, localConnection } from '@notrecode/cli-plugin/testing/tui'

/**
 * The Leftovers screen: the plugin's own `tui/leftovers` module, opened through `/leftovers` in the real TUI loop, over a
 * real kernel. Each row sits under whether its owner is gone, whether it can go, or why it is blocked, and `x` removes
 * the picked row after a second press. The frames here are the screen's only rendering proof: the plugin test covers the
 * rows and the action, this one covers what a person sees.
 */

interface Call {
  readonly operation: string
  readonly input: Schema.Json
}

const owner = (since: number) => ({ thread: null, by: { id: 'p1', kind: 'person' }, test: false, pid: null, since })

const leftover = (change: Pick<Leftover, 'id' | 'kind' | 'title'> & Partial<Leftover>): Leftover => ({
  detail: 'a dev server',
  since: null,
  removable: true,
  blocker: null,
  owner: null,
  ownerGone: false,
  ...change,
})

/** One record nobody will come back for, one parked run, one workspace still holding work: one row per section. */
const leftovers: ReadonlyArray<Leftover> = [
  leftover({ id: 'owned:process/web', kind: 'owned', title: 'web', owner: owner(1_700_000_000_000), ownerGone: true }),
  leftover({ id: 'run:r1', kind: 'run', title: 'agent run r1', detail: 'parked since then' }),
  leftover({
    id: 'workspace:t1',
    kind: 'workspace',
    title: 'thread workspace t1',
    removable: false,
    blocker: 'Land its changes first.',
  }),
]

/** The real contracts, with an implementation that answers the samples above and records what the TUI really sent. */
const fixture = (calls: Ref.Ref<ReadonlyArray<Call>>, items: Ref.Ref<ReadonlyArray<Leftover>>) => {
  const record = (operation: string, input: Schema.Json) => Ref.update(calls, all => [...all, { operation, input }])
  return definePlugin({
    id: 'leftovers-fixture',
    version: '0.1.0',
    operations: [leftoversList, leftoversRemove],
    setup: Effect.succeed([
      contribute(leftoversList).impl({
        name: 'leftovers-fixture',
        run: input =>
          Effect.andThen(
            record('leftovers.list', input),
            Effect.map(Ref.get(items), listed => ({
              items: listed,
              kinds: [{ kind: 'owned', state: 'ok', count: listed.filter(item => item.kind === 'owned').length, message: null } satisfies KindReport],
              overBudget: [],
              asOf: 0,
              cached: false,
            })),
          ),
      }),
      contribute(leftoversRemove).impl({
        name: 'leftovers-fixture',
        run: input =>
          Effect.gen(function* () {
            yield* record('leftovers.remove', input)
            yield* Ref.update(items, all => all.filter(item => !input.ids.includes(item.id)))

            return { outcomes: input.ids.map(id => ({ id, removed: true, message: 'Stopped.' })) }
          }),
      }),
    ]),
  })
}

const snapshot = (name: string, seen: Seen) =>
  Effect.promise(() => expect(seen.text).toMatchFileSnapshot(`./__screens__/flow-${name}-${seen.model.width}x${seen.model.height}.txt`))

const settled = (seen: Seen) => seen.model.connection === 'ready'
const inScreen = (seen: Seen) => seen.model.overlay._tag === 'Screen' && seen.model.overlay.id === 'leftovers' && seen.text.includes('› ✗ web') && settled(seen)
const shows = (seen: Seen, text: string) => seen.model.overlay._tag === 'OpResult' && seen.text.includes(text) && settled(seen)

/** A real clock: the TUI loop and its frame waits run on it, so `it.live` is what the frames need. */
const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), timeout)

describe('the leftovers screen', () => {
  live(
    'groups each row under its owner, its removability or its blocker, and removes the picked one after a second press',
    () =>
      Effect.gen(function* () {
        const calls = yield* Ref.make<ReadonlyArray<Call>>([])
        const items = yield* Ref.make<ReadonlyArray<Leftover>>(leftovers)
        const home = yield* scratchHome({ plugins: { builtin: { inbox: { enabled: false } } } })
        const connection = localConnection({
          home,
          project: null,
          capabilities: ['models', 'agent-loop'],
          scripted: [{ text: ['Ready.'] }],
          plugins: [fixture(calls, items)],
        })
        yield* Effect.addFinalizer(() => connection.close)

        const term = yield* makeTestTerminal({ columns: 80, rows: 24 })
        const frames = yield* makeFrames
        const tui = yield* runTui({ connection, color: '256', onFrame: frames.onFrame }).pipe(
          Effect.provideService(Terminal.Terminal, term.terminal),
          Effect.forkScoped,
        )
        yield* frameMatching(frames, seen => seen.model.connection === 'ready', 'the ready connection')

        yield* term.type('/leftovers')
        yield* term.press('return')
        const opened = yield* frameMatching(frames, inScreen, 'the leftover rows')
        assert.include(opened.text, 'Leftovers · owner gone · 3', 'the first section is the one whose owner is gone, with the row count')
        assert.include(opened.text, '› ✗ web', 'a record nobody will come back for comes first')
        assert.include(opened.text, 'owned · its owner is gone · a dev server')
        assert.include(opened.text, '● agent run r1', 'a removable run is in its own section')
        assert.include(opened.text, '! thread workspace t1', 'a blocked workspace is listed, not hidden')
        assert.include(opened.text, 'Land its changes first.')
        assert.include(opened.text, '[x] Remove twice  [esc] close')
        assert.deepStrictEqual(yield* Ref.get(calls), [{ operation: 'leftovers.list', input: {} }])
        yield* snapshot('leftovers', opened)

        // `x` arms the removal and runs nothing; the second press sends the picked row's own id with confirm: true.
        const beforeRemove = (yield* Ref.get(calls)).length
        yield* term.type('x')
        const armed = yield* frameMatching(
          frames,
          seen => inScreen(seen) && seen.model.overlay._tag === 'Screen' && seen.model.overlay.confirming?.action === 'x',
          'the armed removal',
        )
        assert.include(armed.text, 'press x again to run it · any other key cancels')
        assert.strictEqual((yield* Ref.get(calls)).length, beforeRemove, 'the first press runs nothing')
        yield* snapshot('leftovers-armed', armed)

        yield* term.type('x')
        yield* callsUntil(calls, beforeRemove + 1, 'leftovers.remove')
        assert.deepStrictEqual((yield* Ref.get(calls)).slice(beforeRemove), [
          { operation: 'leftovers.remove', input: { ids: ['owned:process/web'], confirm: true } },
        ])
        const removed = yield* frameMatching(frames, seen => shows(seen, 'removed owned:process/web: Stopped.'), 'the removal result')
        assert.include(removed.text, 'leftovers.remove', 'the result names the operation it ran')
        yield* snapshot('leftovers-removed', removed)

        // Esc goes back to the list, which reloads without the row the removal reported.
        yield* term.press('escape')
        const reloaded = yield* frameMatching(
          frames,
          seen =>
            seen.model.overlay._tag === 'Screen' && seen.model.overlay.id === 'leftovers' && seen.text.includes('Leftovers · removable · 2') && settled(seen),
          'the list without the removed row',
        )
        assert.notInclude(reloaded.text, 'owned:process/web', 'the row nobody will come back for is gone')
        assert.deepStrictEqual((yield* Ref.get(calls)).at(-1), { operation: 'leftovers.list', input: {} }, 'the reload is what dropped it')

        yield* term.press('escape', 'ctrl+q')
        yield* Fiber.join(tui)
      }),
    // Boots a runtime with SQLite and runs the TUI's real loop: about 4 s here, more when the machine is loaded.
    30_000,
  )
})
