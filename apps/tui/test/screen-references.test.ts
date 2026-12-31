import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, expect, it } from '@effect/vitest'
import { localConnection } from '@notrecode/sdk'
import { threadsCreate } from '@notrecode/threads/contracts'
import { Effect, Fiber, FileSystem, Path, type Scope } from 'effect'
import * as Terminal from 'effect/Terminal'
import { runTui } from '../src/runtime.ts'
import { makeFrames, makeTestTerminal, scratchHome, type Seen } from './harness.ts'
import { atScratch, frameMatching } from './screen-frames.ts'

/**
 * The References screen (VISION, the TUI half of the ported references plugin): `/references` lists the named outside
 * directories and clones an agent may read, marks the ones attached to the open thread, `a` attaches the highlighted
 * one, `d` detaches it and `x` removes it after a second press. Nothing is mocked: the real references plugin answers
 * over SQLite, and the directories below are saved, attached and removed through the same operations the keys call.
 */

/**
 * The two referenced directories, under a scoped temp root in TMPDIR that is removed with the test's scope (its finalizer
 * runs last). A row prints the reference's path, so each snapshot folds the root to `<scratch>` before layout.
 */
const scratch = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-tui-refs-' })
  const upstream = path.join(root, 'src', 'upstream')
  const vendor = path.join(root, 'src', 'vendor', 'api')
  yield* fs.makeDirectory(path.join(upstream, 'lib'), { recursive: true })
  yield* fs.makeDirectory(path.join(vendor, 'rest'), { recursive: true })

  return { root, upstream, vendor }
})

const snapshot = (name: string, seen: Seen, root: string) =>
  Effect.promise(() => expect(atScratch(seen, root)).toMatchFileSnapshot(`./__screens__/flow-${name}-${seen.model.width}x${seen.model.height}.txt`))

const settled = (seen: Seen) => seen.model.connection === 'ready'
const rowsOf = (seen: Seen) => (seen.model.overlay._tag === 'Screen' ? seen.model.overlay.rows : [])
const inScreen = (seen: Seen) =>
  seen.model.overlay._tag === 'Screen' && seen.model.overlay.id === 'references' && seen.model.overlay.rows.length >= 1 && settled(seen)
/** The two saved rows, none of them attached yet. */
const listed = (seen: Seen) => inScreen(seen) && rowsOf(seen).length === 2
const shows = (seen: Seen, operation: string, text: string) =>
  seen.model.overlay._tag === 'OpResult' && seen.model.overlay.operation === operation && seen.text.includes(text) && settled(seen)

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), timeout)

const config = { plugins: { builtin: { inbox: { enabled: false }, references: { enabled: true } } } }

describe('the references screen', () => {
  live(
    'lists the saved references, attaches and detaches one to the open thread, and removes one after a second press',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const home = yield* scratchHome(config)
        const connection = localConnection({
          home,
          project: null,
          capabilities: ['models', 'agent-loop'],
          scripted: [{ text: ['Ready.'] }],
        })
        yield* Effect.addFinalizer(() => connection.close)
        // Two saved references, written through the operation `notre references save` and the screen's key both call.
        yield* connection.invokeEncoded('references.save', { name: 'upstream', source: dirs.upstream })
        yield* connection.invokeEncoded('references.save', { name: 'vendor', source: dirs.vendor })
        const thread = yield* connection.invoke(threadsCreate, { title: 'Read the upstream source' })
        /** The names attached to the open thread, read through the operation the screen itself reads. */
        const attached = () =>
          Effect.map(
            connection.invokeEncoded('references.list', { threadId: thread.id }),
            // SAFETY: `references.list` answers `{ references, attached }`; this test reads the attached names.
            listed => (listed as { readonly attached: ReadonlyArray<string> }).attached,
          )

        const term = yield* makeTestTerminal({ columns: 80, rows: 24 })
        const frames = yield* makeFrames
        const tui = yield* runTui({ connection, color: '256', onFrame: frames.onFrame }).pipe(
          Effect.provideService(Terminal.Terminal, term.terminal),
          Effect.forkScoped,
        )
        yield* frameMatching(frames, seen => settled(seen) && seen.text.includes('Read the upstream'), 'the sidebar thread')

        // Two shift+tabs reach the sidebar; Enter opens the thread the `a` and `d` keys act on.
        yield* term.press('shift+tab', 'shift+tab', 'return')
        yield* frameMatching(frames, seen => seen.model.selected === thread.id, 'the opened thread')

        yield* term.type('/references')
        // The palette and the slash rows need the exposed operations, which arrive after the first frame.
        yield* frameMatching(frames, seen => seen.text.includes('/references') && seen.model.focus === 'composer', 'the slash row')
        yield* term.press('return')
        const opened = yield* frameMatching(frames, listed, 'the saved references')
        assert.include(opened.text, 'References · 2', 'the header counts the saved references')
        assert.include(opened.text, '○ upstream', 'a reference no thread reads is a hollow dot')
        assert.include(atScratch(opened, dirs.root), 'folder · <scratch>/src/upstream', 'the row says what the reference is and where it lives')
        assert.include(opened.text, '○ vendor')
        assert.include(opened.text, '[a] Attach  [d] Detach  [x] Remove twice  [esc] close', 'every key the screen answers is in the footer')
        yield* snapshot('references', opened, dirs.root)

        // `a` attaches the highlighted row to the open thread and reloads: the row fills its dot.
        yield* term.type('a')
        const attachedFrame = yield* frameMatching(frames, seen => inScreen(seen) && seen.text.includes('● upstream'), 'the attached row')
        assert.deepStrictEqual(yield* attached(), ['upstream'], 'the open thread reads the reference the key attached')
        yield* snapshot('references-attached', attachedFrame, dirs.root)

        // `d` detaches it again: the mark goes back and the thread reads nothing.
        yield* term.type('d')
        yield* frameMatching(frames, seen => inScreen(seen) && seen.text.includes('○ upstream'), 'the detached row')
        assert.deepStrictEqual(yield* attached(), [], 'the detach left the saved reference in place and the thread empty')

        // `x` asks once, runs nothing on the first press, and removes the reference on the second.
        yield* term.type('x')
        const armed = yield* frameMatching(
          frames,
          seen => inScreen(seen) && seen.model.overlay._tag === 'Screen' && seen.model.overlay.confirming?.action === 'x',
          'the armed removal',
        )
        assert.include(armed.text, 'press x again to run it · any other key cancels')
        assert.deepStrictEqual(yield* attached(), [], 'the first press removed nothing')
        yield* snapshot('references-armed', armed, dirs.root)

        yield* term.type('x')
        const removed = yield* frameMatching(frames, seen => shows(seen, 'references.remove', 'removed: no thread reads it any more'), 'the removal result')
        assert.include(removed.text, 'references.remove', 'the result names the operation it ran')
        yield* snapshot('references-removed', removed, dirs.root)

        // Esc goes back to the list, which reloads without the reference the removal reported.
        yield* term.press('escape')
        const shortened = yield* frameMatching(
          frames,
          seen => inScreen(seen) && rowsOf(seen).length === 1 && seen.text.includes('○ vendor'),
          'the list without the removed reference',
        )
        assert.deepStrictEqual(
          rowsOf(shortened).map(row => row.key),
          ['reference:vendor'],
          'the removed reference left the screen and the other one stayed, under its namespaced key',
        )

        // The last one goes too, through the same two presses: an installation with nothing saved says how to save one.
        yield* term.type('x')
        yield* frameMatching(
          frames,
          seen => inScreen(seen) && seen.model.overlay._tag === 'Screen' && seen.model.overlay.confirming?.action === 'x',
          'the armed removal again',
        )
        yield* term.type('x')
        yield* frameMatching(frames, seen => shows(seen, 'references.remove', 'removed: no thread reads it any more'), 'the second removal result')
        yield* term.press('escape')
        const empty = yield* frameMatching(frames, seen => inScreen(seen) && seen.text.includes('No saved reference yet'), 'the empty screen')
        assert.include(empty.text, 'notre references save <name> <dir-or-git-url>', 'an empty screen names the command that saves the first one')
        assert.include(empty.text, 'References · 1', 'the empty state is one row, not a blank list')
        yield* snapshot('references-empty', empty, dirs.root)

        // A screen whose list is wider than 80 columns still fits the row on one line at 120x40.
        yield* term.resize(120, 40)
        const wide = yield* frameMatching(frames, seen => inScreen(seen) && seen.model.width === 120, 'the wide frame')
        yield* snapshot('references-wide', wide, dirs.root)

        yield* term.press('escape', 'ctrl+q')
        yield* Fiber.join(tui)
      }),
    60_000,
  )

  live(
    'lists every saved reference with no thread open, and says what to do before a attaches one',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const home = yield* scratchHome(config)
        const connection = localConnection({
          home,
          project: null,
          capabilities: ['models', 'agent-loop'],
          scripted: [{ text: ['Ready.'] }],
        })
        yield* Effect.addFinalizer(() => connection.close)
        yield* connection.invokeEncoded('references.save', { name: 'upstream', source: dirs.upstream })

        const term = yield* makeTestTerminal({ columns: 80, rows: 24 })
        const frames = yield* makeFrames
        const tui = yield* runTui({ connection, color: '256', onFrame: frames.onFrame }).pipe(
          Effect.provideService(Terminal.Terminal, term.terminal),
          Effect.forkScoped,
        )
        // No thread exists, so nothing is selected: the list is the installation's, and no row carries a mark.
        yield* frameMatching(frames, seen => settled(seen) && seen.text.includes('no threads yet'), 'the ready runtime')

        yield* term.type('/references')
        yield* frameMatching(frames, seen => seen.text.includes('/references') && seen.model.focus === 'composer', 'the slash row')
        yield* term.press('return')
        const opened = yield* frameMatching(frames, seen => inScreen(seen) && seen.text.includes('○ upstream'), 'the saved reference')
        assert.include(opened.text, 'References · 1', 'a screen opened with no thread still lists what is saved')
        yield* snapshot('references-no-thread', opened, dirs.root)

        // `a` runs nothing: it names the one thing missing instead of failing on a thread that is not there.
        yield* term.type('a')
        const refused = yield* frameMatching(
          frames,
          seen => inScreen(seen) && seen.model.overlay._tag === 'Screen' && seen.model.overlay.error !== '',
          'the refusal',
        )
        assert.include(refused.text, 'no thread is open: open one from the sidebar first')
        yield* snapshot('references-no-thread-refused', refused, dirs.root)

        yield* term.press('escape', 'ctrl+q')
        yield* Fiber.join(tui)
      }),
    60_000,
  )
})
