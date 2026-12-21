import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, expect, it } from '@effect/vitest'
import { Effect, Fiber } from 'effect'
import * as Terminal from 'effect/Terminal'
import type { PluginScenes } from '@notrecode/cli-plugin/testing/scenes/contracts'
import { SceneIndex, type SceneIndexEntry } from '@notrecode/cli-plugin/testing/scenes/discovery'
import { SceneKernel } from '@notrecode/cli-plugin/testing/scenes/kernel'
import draftsScenes from '../../../plugins/drafts/ui/scenes.ts'
import memoryScenes from '../../../plugins/memory/ui/scenes.ts'
import sideChatScenes from '../../../plugins/side-chat/ui/scenes.ts'
import triggersScenes from '../../../plugins/triggers/ui/scenes.ts'
import watchtowerScenes from '../../../plugins/watchtower/ui/scenes.ts'
import { sceneConnection } from '../sandbox/connection.ts'
import { runTui } from '../src/runtime.ts'
import { makeFrames, makeTestTerminal } from './harness.ts'

/**
 * The Memory, Triggers, Drafts, Side chat and Watchtower screens from their scenes (`plans/sandbox.md` §4.6, §5C): the
 * real TUI, the real `ScreenSpec` of each plugin, and the `-empty` and `-populated` scenes each declaration holds behind
 * the fake kernel — the same scenes `node --run sandbox:tui` opens and a feature's `evidence.tui` names. A screen whose
 * plugin declares no scene opens on nothing, so this file is what keeps those five from going dark, and the snapshots are
 * the renderer's own text at 80x24 and 120x40: a layout change shows up as a diff of a file no hand wrote.
 */

const root = new URL('../../../', import.meta.url).pathname

/** The two states a terminal scene proves: the state a first installation meets, and the one it reaches. */
const states = ['empty', 'populated'] as const
type State = (typeof states)[number]

/**
 * One screen this order covers: the plugin that owns it, the slash that opens it (the plugin's own `notre` tui row), the
 * operation prefix the screen calls and must therefore answer from its own fixtures, and one line each of its two scenes
 * that no other screen draws.
 */
interface TerminalScreen {
  readonly plugin: string
  readonly slash: string
  readonly prefix: string
  /** The declaration itself: imported so its fixtures are typechecked, and so discovery is proved to return this one. */
  readonly scenes: PluginScenes
  /** A line the `-empty` scene draws: what a first installation reads. */
  readonly empty: string
  /** A line the `-populated` scene draws: the state a person meets once the plugin holds something. */
  readonly populated: string
}

const screens: ReadonlyArray<TerminalScreen> = [
  {
    plugin: 'memory',
    slash: 'memory',
    prefix: 'memory.',
    scenes: memoryScenes,
    empty: 'press n to write one',
    populated: 'Explain the fix before applying it',
  },
  { plugin: 'triggers', slash: 'triggers', prefix: 'triggers.', scenes: triggersScenes, empty: 'No trigger yet', populated: 'every 60 minutes' },
  { plugin: 'drafts', slash: 'drafts', prefix: 'drafts.', scenes: draftsScenes, empty: 'press n to create one', populated: 'Release notes 0.9' },
  { plugin: 'side-chat', slash: 'side', prefix: 'threads.side.', scenes: sideChatScenes, empty: 'about the nightly sweep', populated: '1 part(s)' },
  { plugin: 'watchtower', slash: 'watchtower', prefix: 'watchtower.', scenes: watchtowerScenes, empty: 'never scanned', populated: '1 project has' },
]

/** The line a screen draws from that scene, which is what proves the overlay on screen is the one the fixtures fed. */
const expected = (screen: TerminalScreen, state: State): string => (state === 'empty' ? screen.empty : screen.populated)

const entryOf = (index: ReadonlyArray<SceneIndexEntry>, screen: TerminalScreen): SceneIndexEntry => {
  const entry = index.find(each => each.scenes.plugin === screen.plugin)
  assert.isDefined(entry, `${SceneIndex.fileOf(screen.plugin)} is discovered: without it \`node --run sandbox:tui\` opens ${screen.plugin} on nothing`)
  assert.strictEqual(entry.file, SceneIndex.fileOf(screen.plugin), `${screen.plugin} declares its scenes beside its own UI`)
  // The index is what the picker and this file read: it must carry the declaration itself, not a copy.
  assert.deepStrictEqual(entry.scenes, screen.scenes, `the discovered ${screen.plugin} entry is ${SceneIndex.fileOf(screen.plugin)}`)
  return entry
}

/** The scene a screen draws, read from the repository index: never a second fixture copy for the test. */
const sceneOf = (index: ReadonlyArray<SceneIndexEntry>, screen: TerminalScreen, state: State) => {
  const id = `${screen.plugin}-${state}`
  const scene = entryOf(index, screen).scenes.scenes.find(each => each.id === id)
  assert.isDefined(scene, `${SceneIndex.fileOf(screen.plugin)} declares ${id}`)
  return scene
}

/**
 * One scene at one size: the slash typed into the composer, the real screen opened on the scene's fixtures, and what the
 * renderer drew — compared with its snapshot, and with the calls the scene refused, which must be none of its own.
 */
const render = (screen: TerminalScreen, state: State, columns: number, rows: number) =>
  Effect.gen(function* () {
    const index = yield* SceneIndex.discover(root)
    const scene = sceneOf(index, screen, state)
    const kernel = yield* SceneKernel.make({ scene: scene.id, fixtures: scene.fixtures })
    const term = yield* makeTestTerminal({ columns, rows })
    const frames = yield* makeFrames
    const tui = yield* runTui({ connection: sceneConnection({ kernel }), color: '256', onFrame: frames.onFrame }).pipe(
      Effect.provideService(Terminal.Terminal, term.terminal),
      Effect.forkScoped,
    )
    yield* frames.until(seen => seen.model.connection === 'ready')
    yield* term.type(`/${screen.slash}`)
    yield* term.press('return')
    const opened = yield* frames.until(
      seen => seen.model.overlay._tag === 'Screen' && seen.model.overlay.id === screen.plugin && seen.text.includes(expected(screen, state)),
    )
    // The scene answers the plugin's own operations: a refusal here means a row the screen wanted is missing from it.
    const refused = kernel.refusedCalls().filter(call => call.operation.startsWith(screen.prefix))
    assert.deepStrictEqual(refused, [], `scene ${scene.id} answers every ${screen.prefix}* call the screen makes`)
    yield* Effect.promise(() => expect(opened.text).toMatchFileSnapshot(`./__screens__/scene-${scene.id}-${columns}x${rows}.txt`))
    yield* term.press('escape', 'ctrl+q')
    yield* Fiber.join(tui)
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie)

describe('the terminal screens from their scenes', () => {
  it.effect('declares an empty and a busy scene for every screen the picker lists', () =>
    Effect.gen(function* () {
      const index = yield* SceneIndex.discover(root)
      for (const screen of screens) {
        const ids = entryOf(index, screen).scenes.scenes.map(scene => scene.id)
        // The contract requires all four entry states; the two this file draws are the empty and the busy one.
        for (const state of ['empty', 'loading', 'error', 'populated'] as const)
          assert.include(ids, `${screen.plugin}-${state}`, `${SceneIndex.fileOf(screen.plugin)} declares ${screen.plugin}-${state}`)
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  for (const screen of screens)
    for (const state of states)
      for (const size of [
        { columns: 80, rows: 24 },
        { columns: 120, rows: 40 },
      ] as const)
        it.live(`draws ${screen.plugin}-${state} at ${size.columns}x${size.rows}`, () => render(screen, state, size.columns, size.rows), 30_000)
})
