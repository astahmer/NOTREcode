import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { localConnection } from '@notrecode/sdk'
import { Effect, type Scope } from 'effect'
import * as Terminal from 'effect/Terminal'
import { runTui } from '../src/runtime.ts'
import { makeFrames, makeTestTerminal, scratchHome, type Seen } from './harness.ts'
import { frameMatching } from './screen-frames.ts'

/**
 * The first note and the first draft on an installation that has neither (quality session L21, the TUI on Linux): `/memory`
 * and `/drafts` each answer `nothing yet` and their own create key — `n` — is what a reader reaches for. The key is the
 * screen's, not a row's, so it has to work before a row exists; the empty screen names the next step instead of leaving a
 * reader with a list that does not answer.
 */

const settled = (seen: Seen) => seen.model.connection === 'ready'
const inScreen = (seen: Seen, id: string) =>
  seen.model.overlay._tag === 'Screen' && seen.model.overlay.id === id && !seen.model.overlay.loading && seen.model.tools !== null && settled(seen)
/** The form the create key opens, holding the operation the row's key names and the input it would run. */
const inForm = (seen: Seen, operation: string) => seen.model.overlay._tag === 'OpForm' && seen.model.overlay.tool.operation === operation && settled(seen)

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), timeout)

// The drafts screen lists shared drafts, which load on a home that shares (multiplayer M34: a fresh one is solo).
const config = { sharing: true, plugins: { builtin: { inbox: { enabled: false } } } }

/** Opens one screen by its `/slash` name, from the composer of a runtime that has settled. */
type Term = Effect.Success<ReturnType<typeof makeTestTerminal>>
type Frames = Effect.Success<typeof makeFrames>

/** Opens one screen by its `/slash` name, from the composer of a runtime that has settled. */
const open = (term: Term, frames: Frames, slash: string) =>
  Effect.gen(function* () {
    yield* frameMatching(frames, settled, 'the ready runtime')
    yield* term.type(`/${slash}`)
    yield* frameMatching(frames, seen => seen.text.includes(`/${slash}`) && seen.model.focus === 'composer', 'the slash row')
    yield* term.press('return')
  })

describe('the first row of a screen that has none', () => {
  live(
    'the memory screen says there is no note yet and `n` still opens the note form',
    () =>
      Effect.gen(function* () {
        const home = yield* scratchHome(config)
        const connection = localConnection({ home, project: null, capabilities: ['memory'] })
        yield* Effect.addFinalizer(() => connection.close)

        const term = yield* makeTestTerminal({ columns: 80, rows: 24 })
        const frames = yield* makeFrames
        yield* runTui({ connection, color: '256', onFrame: frames.onFrame }).pipe(Effect.provideService(Terminal.Terminal, term.terminal), Effect.forkScoped)
        yield* open(term, frames, 'memory')
        const empty = yield* frameMatching(frames, seen => inScreen(seen, 'memory') && seen.model.tools !== null, 'the memory screen')
        assert.include(empty.text, 'No note yet', 'the empty screen says there is no note yet')
        assert.include(empty.text, 'press n', 'and names the key that writes the first one')

        // The key belongs to the screen: it must answer before a row exists, or a fresh installation cannot write a note.
        yield* term.type('n')
        const form = yield* frameMatching(frames, seen => inForm(seen, 'memory.note'), 'the note form')
        assert.include(form.text, 'memory.note', 'the form runs the operation the key names')
      }),
    15000,
  )

  live(
    'the drafts screen says there is no draft yet and `n` still opens the create form',
    () =>
      Effect.gen(function* () {
        const home = yield* scratchHome(config)
        const connection = localConnection({ home, project: null })
        yield* Effect.addFinalizer(() => connection.close)

        const term = yield* makeTestTerminal({ columns: 80, rows: 24 })
        const frames = yield* makeFrames
        yield* runTui({ connection, color: '256', onFrame: frames.onFrame }).pipe(Effect.provideService(Terminal.Terminal, term.terminal), Effect.forkScoped)
        yield* open(term, frames, 'drafts')
        const empty = yield* frameMatching(frames, seen => inScreen(seen, 'drafts') && seen.model.tools !== null, 'the drafts screen')
        assert.include(empty.text, 'No draft yet', 'the empty screen says there is no draft yet')
        assert.include(empty.text, 'press n', 'and names the key that creates the first one')

        yield* term.type('n')
        const form = yield* frameMatching(frames, seen => inForm(seen, 'drafts.create'), 'the draft form')
        assert.include(form.text, 'drafts.create', 'the form runs the operation the key names')
      }),
    15000,
  )
})
