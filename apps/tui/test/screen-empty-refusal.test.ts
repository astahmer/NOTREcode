import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { localConnection } from '@notrecode/sdk'
import { skillsPlugin } from '@notrecode/skills'
import { Effect, Path, type Scope } from 'effect'
import * as Terminal from 'effect/Terminal'
import { runTui } from '../src/runtime.ts'
import { makeFrames, makeTestTerminal, scratchHome, type Seen } from './harness.ts'
import { frameMatching } from './screen-frames.ts'

/**
 * A key pressed on an empty screen's own row (quality session L21, the TUI on Linux): `/skills` and `/config` list one
 * row that says what to do when they hold nothing, and their keys act on it. Today that row decodes to nothing, so the
 * answer under the list is `the operation output does not match the screen: SchemaError(Missing key …)` — kernel jargon
 * that names no next step. Each key answers with the sentence a person can act on instead.
 */

const settled = (seen: Seen) => seen.model.connection === 'ready'
const errorOf = (seen: Seen, id: string): string | null =>
  seen.model.overlay._tag === 'Screen' && seen.model.overlay.id === id ? seen.model.overlay.error : null
const inScreen = (seen: Seen, id: string) =>
  seen.model.overlay._tag === 'Screen' && seen.model.overlay.id === id && !seen.model.overlay.loading && seen.model.tools !== null && settled(seen)
const showsError = (seen: Seen, id: string) => inScreen(seen, id) && (errorOf(seen, id) ?? '') !== ''

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), timeout)

const config = { plugins: { builtin: { inbox: { enabled: false }, skills: { enabled: false } } } }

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

describe('a key pressed on a screen that holds nothing', () => {
  live(
    'the skills screen answers `x` with what to do, not with a decode error',
    () =>
      Effect.gen(function* () {
        const home = yield* scratchHome(config)
        const path = yield* Path.Path
        const otherHarnesses = path.join(home, 'harness-home')
        // The built-in skills plugin always lists the shipped pack, so an empty screen needs the plugin over empty
        // folders: the installation's own and the other harnesses', all under this scratch home.
        const connection = localConnection({
          home,
          project: null,
          capabilities: ['models', 'agent-loop'],
          plugins: [skillsPlugin({ installed: path.join(home, 'skills'), project: [], harnessHome: otherHarnesses })],
        })
        yield* Effect.addFinalizer(() => connection.close)

        const term = yield* makeTestTerminal({ columns: 80, rows: 24 })
        const frames = yield* makeFrames
        yield* runTui({ connection, color: '256', onFrame: frames.onFrame }).pipe(Effect.provideService(Terminal.Terminal, term.terminal), Effect.forkScoped)
        yield* open(term, frames, 'skills')
        yield* frameMatching(frames, seen => inScreen(seen, 'skills'), 'the skills screen')

        // `x` asks twice: the first press arms the row, the second runs it.
        yield* term.type('x')
        yield* term.type('x')
        const answered = yield* frameMatching(frames, seen => showsError(seen, 'skills'), 'the answer under the list')
        const error = errorOf(answered, 'skills') ?? ''
        assert.notInclude(error, 'does not match the screen', 'the answer is not the decoder talking')
        assert.include(error, 'no skill', 'it says there is no skill yet')
        assert.include(error, 'press i', 'and names the key that brings one in')
      }),
    15000,
  )

  live(
    'the config screen answers `u` with what to do, not with a decode error',
    () =>
      Effect.gen(function* () {
        // No setting changed: the screen lists the one row it shows when everything is at its default.
        const home = yield* scratchHome({})
        // `config: true` is what `notre tui` boots: the settings registry plugin, last, over every other built-in.
        const connection = localConnection({ home, project: null, capabilities: ['models', 'agent-loop'], config: true })
        yield* Effect.addFinalizer(() => connection.close)

        const term = yield* makeTestTerminal({ columns: 80, rows: 24 })
        const frames = yield* makeFrames
        yield* runTui({ connection, color: '256', onFrame: frames.onFrame }).pipe(Effect.provideService(Terminal.Terminal, term.terminal), Effect.forkScoped)
        yield* open(term, frames, 'config')
        yield* frameMatching(frames, seen => inScreen(seen, 'config'), 'the config screen')

        // The row holds no setting, so `u` answers on its first press instead of asking to confirm ("refuse a screen
        // action before it asks to confirm", 990f3f286).
        yield* term.type('u')
        const answered = yield* frameMatching(frames, seen => showsError(seen, 'config'), 'the answer under the list')
        assert.isNull(answered.model.overlay._tag === 'Screen' ? answered.model.overlay.confirming : null, 'a refused unset never arms')
        const error = errorOf(answered, 'config') ?? ''
        assert.notInclude(error, 'does not match the screen', 'the answer is not the decoder talking')
        assert.include(error, 'there is no setting on this row to unset', 'it says the row holds no setting')
      }),
    15000,
  )
})
