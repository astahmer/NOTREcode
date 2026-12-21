import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, expect, it } from '@effect/vitest'
import { Effect, Fiber } from 'effect'
import * as Terminal from 'effect/Terminal'
import { SceneIndex, type SceneIndexEntry } from '@notrecode/cli-plugin/testing/scenes/discovery'
import { SceneKernel } from '@notrecode/cli-plugin/testing/scenes/kernel'
import { sceneConnection } from '../sandbox/connection.ts'
import { runTui } from '../src/runtime.ts'
import { makeFrames, makeTestTerminal } from './harness.ts'
import { frameMatching } from './screen-frames.ts'

/**
 * The `/health` screen from its scenes (`plans/sandbox.md` §4.6, §5C): the real TUI, the real `health` {@link ScreenSpec},
 * and the `health-populated` declaration's fixtures behind the fake kernel — the same scene the terminal viewer opens and
 * the web showcase renders. The snapshots are the renderer's own text at the two sizes the plan names, so a layout change
 * shows up as a diff of a file no hand wrote.
 */

const root = new URL('../../../', import.meta.url).pathname

/** The declaration the viewer and this test both open: discovered from the repository, never a second fixture copy. */
const populated = (index: ReadonlyArray<SceneIndexEntry>) => {
  const found = index.find(entry => entry.scenes.plugin === 'health')?.scenes.scenes.find(scene => scene.id === 'health-populated')
  assert.isDefined(found, 'plugins/observability/ui/scenes.ts declares health-populated')
  return found
}

/** The real screen at one size: `/health` typed into the composer, its rows from the scene, compared with its snapshot. */
const render = (columns: number, rows: number) =>
  Effect.gen(function* () {
    const index = yield* SceneIndex.discover(root)
    const scene = populated(index)
    const kernel = yield* SceneKernel.make({ scene: scene.id, fixtures: scene.fixtures })
    const term = yield* makeTestTerminal({ columns, rows })
    const frames = yield* makeFrames
    const tui = yield* runTui({ connection: sceneConnection({ kernel }), color: '256', onFrame: frames.onFrame }).pipe(
      Effect.provideService(Terminal.Terminal, term.terminal),
      Effect.forkScoped,
    )
    yield* frameMatching(frames, seen => seen.model.connection === 'ready', 'the ready connection')
    yield* term.type('/health')
    yield* term.press('return')
    const opened = yield* frameMatching(
      frames,
      seen => seen.model.overlay._tag === 'Screen' && seen.model.overlay.id === 'health' && seen.text.includes('✗ usage.record · 3×'),
      'the health rows from the scene',
    )
    assert.include(opened.text, '✓ inbox.observer', 'the recovered entry is in its own section')
    yield* Effect.promise(() => expect(opened.text).toMatchFileSnapshot(`./__screens__/screen-health-${columns}x${rows}.txt`))
    yield* term.press('escape', 'ctrl+q')
    yield* Fiber.join(tui)
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie)

describe('the health screen from its scenes', () => {
  it.live('draws the populated scene at 80x24', () => render(80, 24), 20_000)
  it.live('draws the populated scene at 120x40', () => render(120, 40), 20_000)
})
