import { type Cause, Deferred, Effect, Exit, Fiber, Queue, Stream } from 'effect'
import type { FileSystem, Path, PlatformError } from 'effect'
import * as Terminal from 'effect/Terminal'
import { SceneIndex, type SceneIndexEntry, type SceneIndexError } from '@notrecode/cli-plugin/testing/scenes/discovery'
import { SceneKernel } from '@notrecode/cli-plugin/testing/scenes/kernel'

export { SceneIndex, SceneKernel }
import type { Model } from '../src/app/model.ts'
import { ScreenRegistry } from '../src/app/screens/index.ts'
import type { Frame } from '../src/app/view.ts'
import { makeRawDecoder } from '../src/input/raw.ts'
import type { ColorDepth } from '../src/render/style.ts'
import { runTui } from '../src/runtime.ts'
import { sceneConnection } from './connection.ts'
import { Sandbox, type SandboxScene } from './model.ts'

/**
 * The terminal scene browser (`plans/sandbox.md` §4.6, §5C): every TUI core screen this connection can open, with the
 * scenes its plugin declares, the arrows to pick one, and `enter` to open the real screen on the scene's fixtures through
 * the same fake kernel the web showcase and the `.effect` tests use. `esc` closes the screen and hands the terminal back to
 * the picker, `q` leaves the picker.
 *
 * It is a repository script, never a `notre` command: it lives outside `apps/tui/src`, no shipped entry imports it, and
 * `apps/tui/test/sandbox.test.ts` proves both bundles stay free of it. The real runtime, the real screen specs and the
 * real renderer do the work; this file only chooses a scene and forwards keys.
 */

const hideCursor = '\u001b[?25l'
const showCursor = '\u001b[?25h'
const clear = '\u001b[2J\u001b[H'

export interface SandboxOptions {
  /** The repository root: scene declarations are discovered from its `plugins/<id>/ui/scenes.ts`. */
  readonly root: string
  readonly terminal: Terminal.Terminal
  /** The raw stdin chunks the picker and the opened TUI read, in order: a key already read is never replayed. */
  readonly input: Stream.Stream<string>
  readonly color: ColorDepth
  /** Called with each picker frame's text, after it was drawn: a test's readiness signal instead of a sleep. */
  readonly onPicker?: ((text: string) => Effect.Effect<void>) | undefined
  /** Every frame of the opened screen, for a test: the picker draws its own text and reports it through the terminal. */
  readonly onFrame?: ((frame: Frame, model: Model) => Effect.Effect<void>) | undefined
}

/** Whether a screen's scene leaves a call open: a `loading` scene shows the real screen waiting on a read nothing answers. */
const parks = (scene: PluginScene): ((operation: string) => boolean) => {
  return operation => scene.state === 'loading' && !scene.fixtures.some(fixture => fixture.operation === operation)
}

type PluginScene = SandboxScene['scene']

/**
 * Opens one scene: the real TUI, its real screen spec, the scene's fake kernel behind an SDK `Connection`, and the slash
 * command the screen's own key opens it with. Esc closes the screen — the overlay is gone from the frame the runtime
 * drew — and ctrl+q ends the TUI; either way the picker gets the terminal back.
 */
const openScene = (options: SandboxOptions & { readonly chunks: Queue.Queue<string, Cause.Done> }) => (item: SandboxScene) =>
  Effect.gen(function* () {
    const scene = item.scene
    const park = parks(scene)
    const kernel = yield* SceneKernel.make({ scene: scene.id, fixtures: scene.fixtures, park })
    const closed = yield* Deferred.make<void>()
    let inside = false
    const tui = runTui({
      connection: sceneConnection({ kernel, park }),
      color: options.color,
      // The screen opens by its own slash command, typed into the composer as a person would; the keys after it are the
      // ones the terminal still has queued, so the screen reacts to its normal keys and the picker takes none.
      input: Stream.concat(Stream.make(`/${item.screen.slash}`, '\r'), Stream.fromQueue(options.chunks)),
      onFrame: (frame, model) =>
        Effect.gen(function* () {
          if (model.overlay._tag === 'Screen' && model.overlay.id === item.screen.id) inside = true
          else if (inside && model.overlay._tag === 'None') yield* Deferred.succeed(closed, undefined)
          if (options.onFrame !== undefined) yield* options.onFrame(frame, model)
        }),
    }).pipe(Effect.provideService(Terminal.Terminal, options.terminal))
    yield* Effect.scoped(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkScoped(tui)
        yield* Effect.raceFirst(Deferred.await(closed), Fiber.join(fiber))
        yield* Fiber.interrupt(fiber)
      }),
    )
  })

/** What the picker returns: the scene `enter` chose, or nothing when `q` left it. */
const pick = (options: SandboxOptions & { readonly chunks: Queue.Queue<string, Cause.Done>; readonly index: ReadonlyArray<SceneIndexEntry> }) =>
  Effect.gen(function* () {
    // A scene opens its screen by that screen's own slash command, so a screen this connection refuses takes the picker
    // nowhere: it is left out rather than offered as a row that does nothing.
    // The plugin screens a scene declaration names, loaded to list them; opening one registers it, as the palette does,
    // so the picker leaves no screen in the shared registry that nothing opened.
    const declared = yield* Effect.forEach(
      options.index,
      entry => {
        const load = ScreenRegistry.loader(entry.scenes.plugin)
        return load === undefined ? Effect.succeed([]) : Effect.map(Effect.promise(load), spec => [spec])
      },
      { concurrency: 'unbounded' },
    )
    const screens = Sandbox.screens({
      screens: Sandbox.openable(declared.flat(), { channel: 'local', selected: null, tools: null }),
      index: options.index,
    })
    const rows = Sandbox.rows(screens)
    const decode = makeRawDecoder()
    let selected = 0
    let quit = false
    while (!quit) {
      const columns = yield* options.terminal.columns
      const height = yield* options.terminal.rows
      const text = Sandbox.draw({ screens, selected, columns, rows: height })
      yield* options.terminal.display(`${clear}${hideCursor}${text}\n`)
      if (options.onPicker !== undefined) yield* options.onPicker(text)
      const taken = yield* Effect.exit(Queue.take(options.chunks))
      // The terminal's input ended (stdin closed): there is nobody left to pick, so the viewer ends with it.
      if (Exit.isFailure(taken)) return
      let chosen: SandboxScene | undefined
      for (const event of decode.push(taken.value)) {
        if (event._tag !== 'Key') continue
        if (event.key.id === 'up') selected = Sandbox.move(rows, selected, -1)
        else if (event.key.id === 'down') selected = Sandbox.move(rows, selected, 1)
        else if (event.key.id === 'return') chosen = Sandbox.selectedScene(screens, selected)
        else if (event.key.id === 'ctrl+c' || (event.key.id === 'char' && event.key.text === 'q')) quit = true
      }
      if (chosen !== undefined) yield* openScene(options)(chosen)
    }
  })

/** The viewer: discover the declarations, list every screen with them, and open the picked scene until `q`. */
export const runSandbox = (options: SandboxOptions): Effect.Effect<void, SceneIndexError | PlatformError.PlatformError, FileSystem.FileSystem | Path.Path> =>
  Effect.scoped(
    Effect.gen(function* () {
      const index = yield* SceneIndex.discover(options.root)
      // One queue for the whole session: a chunk the picker read is gone, and the keys after it are still the screen's.
      const chunks = yield* Queue.unbounded<string, Cause.Done>()
      yield* options.input.pipe(
        Stream.runForEach(chunk => Queue.offer(chunks, chunk)),
        Effect.ensuring(Queue.end(chunks)),
        Effect.forkScoped,
      )
      yield* Effect.ensuring(pick({ ...options, chunks, index }), options.terminal.display(`${clear}${showCursor}`).pipe(Effect.ignore))
    }),
  )
