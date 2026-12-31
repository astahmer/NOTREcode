import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { definePlugin } from '@notrecode/kernel/plugin'
import { referencesAttach, referencesDetach, referencesRemove } from '@notrecode/references/contracts'
import { localConnection } from '@notrecode/sdk'
import { threadsCreate } from '@notrecode/threads/contracts'
import { Effect, Fiber, FileSystem, Path, Ref, type Scope } from 'effect'
import * as Terminal from 'effect/Terminal'
import { runTui } from '../src/runtime.ts'
import { makeFrames, makeTestTerminal, scratchHome, type Seen } from './harness.ts'
import { atScratch, callsUntil, frameMatching } from './screen-frames.ts'

/**
 * Dogfood order G15: a saved reference literally named `empty`. `/references` marks an installation with nothing saved
 * with one row of its own, and that row used to be recognized by its key alone (`row.key === 'empty'`), the same string a
 * reference named `empty` produces. So every key on a real reference called `empty` answered "there is no saved reference
 * yet" instead of attaching, detaching or removing it: the name is legal (`ReferenceName`), and the harness told its agent
 * to rename the directory instead. The row's identity is namespaced and its empty state is a variant of the row data, so
 * the two never read alike again. Nothing is mocked: the real references plugin answers over SQLite, the three keys run
 * the real operations, and an observer records the input each command really carried.
 */

const artifacts = process.env['NOTRECODE_SCREENSHOTS'] === '1'

/**
 * The directory behind the reference named `empty`; it is read in place, so the plugin never deletes it. A scoped temp
 * root under TMPDIR, removed with the test's scope.
 */
const scratch = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-tui-ref-sentinel-' })
  const outside = path.join(root, 'outside')
  yield* fs.makeDirectory(path.join(outside, 'lib'), { recursive: true })

  return { root, outside }
})

interface Call {
  readonly operation: string
  readonly name: string
}

/** The input the screen's key really sent, recorded on the operations the three keys run. Observe only: nothing changes. */
const callsPlugin = (calls: Ref.Ref<ReadonlyArray<Call>>) => {
  const record = (operation: string, input: { readonly name: string }) => Ref.update(calls, all => [...all, { operation, name: input.name }])
  return definePlugin({
    id: 'reference-sentinel-calls',
    version: '1.0.0',
    setup: Effect.succeed([
      contribute(referencesAttach).observe({
        name: 'calls',
        tap: event => (event._tag === 'Succeeded' ? record('references.attach', event.input) : Effect.void),
      }),
      contribute(referencesDetach).observe({
        name: 'calls',
        tap: event => (event._tag === 'Succeeded' ? record('references.detach', event.input) : Effect.void),
      }),
      contribute(referencesRemove).observe({
        name: 'calls',
        tap: event => (event._tag === 'Succeeded' ? record('references.remove', event.input) : Effect.void),
      }),
    ]),
  })
}

/** Evidence next to the feature (golden rule 9), written only with `NOTRECODE_SCREENSHOTS=1`. */
const record = (name: string, seen: Seen) =>
  Effect.gen(function* () {
    if (!artifacts) return
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const directory = path.join(import.meta.dirname, '..', 'artifacts', 'g2-reference-sentinel')
    yield* fs.makeDirectory(directory, { recursive: true })
    yield* fs.writeFileString(path.join(directory, `${name}.txt`), `${seen.text}\n`)
  })

const settled = (seen: Seen) => seen.model.connection === 'ready'
const rowsOf = (seen: Seen) => (seen.model.overlay._tag === 'Screen' ? seen.model.overlay.rows : [])
const keysOf = (seen: Seen) => rowsOf(seen).map(row => row.key)
const inScreen = (seen: Seen) => seen.model.overlay._tag === 'Screen' && seen.model.overlay.id === 'references' && !seen.model.overlay.loading && settled(seen)
const errorOf = (seen: Seen) => (seen.model.overlay._tag === 'Screen' ? seen.model.overlay.error : '')
const shows = (seen: Seen, operation: string, text: string) =>
  seen.model.overlay._tag === 'OpResult' && seen.model.overlay.operation === operation && seen.text.includes(text) && settled(seen)

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), timeout)

const config = { plugins: { builtin: { inbox: { enabled: false }, references: { enabled: true } } } }

describe('a saved reference named `empty`', () => {
  live(
    'attaches, detaches and is removed under its own name, while an empty list keeps its own row',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const calls = yield* Ref.make<ReadonlyArray<Call>>([])
        const home = yield* scratchHome(config)
        const connection = localConnection({
          home,
          project: null,
          capabilities: ['models', 'agent-loop'],
          scripted: [{ text: ['Ready.'] }],
          plugins: [callsPlugin(calls)],
        })
        yield* Effect.addFinalizer(() => connection.close)
        // The name a person types: `ReferenceName` permits it, so the screen has to keep it apart from its own empty row.
        yield* connection.invokeEncoded('references.save', { name: 'empty', source: dirs.outside })
        const thread = yield* connection.invoke(threadsCreate, { title: 'Read the outside source' })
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
        yield* frameMatching(frames, seen => settled(seen) && seen.text.includes('Read the outside so'), 'the sidebar thread')

        // Two shift+tabs reach the sidebar; Enter opens the thread the `a` and `d` keys act on.
        yield* term.press('shift+tab', 'shift+tab', 'return')
        yield* frameMatching(frames, seen => seen.model.selected === thread.id, 'the opened thread')

        yield* term.type('/references')
        yield* frameMatching(frames, seen => seen.text.includes('/references') && seen.model.focus === 'composer', 'the slash row')
        yield* term.press('return')
        const opened = yield* frameMatching(frames, seen => inScreen(seen) && keysOf(seen).length === 1, 'the saved reference')
        assert.include(opened.text, '○ empty', 'the row is the saved reference, marked as not attached')
        assert.include(atScratch(opened, dirs.root), 'folder · <scratch>/outside', 'the row says what the reference is and where it lives')
        assert.include(opened.text, 'References · 1', 'one saved reference, not the empty list')
        yield* record('sentinel-listed-80x24', opened)

        // `a` attaches it: the operation takes the name `empty`, and the row fills its dot. The empty row is the other
        // answer here, so the wait accepts either and the assertion names which one came.
        yield* term.type('a')
        const answered = yield* frameMatching(frames, seen => inScreen(seen) && (seen.text.includes('● empty') || errorOf(seen) !== ''), 'the attach answer')
        assert.strictEqual(errorOf(answered), '', 'the row is a saved reference, so `a` attaches it instead of saying nothing is saved')
        assert.deepStrictEqual(keysOf(answered), ['reference:empty'], 'a saved reference’s key is namespaced, so it never reads as the empty state')
        yield* callsUntil(calls, 1, 'references.attach call')
        assert.deepStrictEqual(yield* attached(), ['empty'], 'the open thread reads the reference the key attached')
        yield* record('sentinel-attached-80x24', answered)

        // `d` detaches it again: the saved reference stays and the thread reads nothing.
        yield* term.type('d')
        yield* frameMatching(frames, seen => inScreen(seen) && seen.text.includes('○ empty'), 'the detached row')
        const afterDetach = yield* callsUntil(calls, 2, 'references.detach call')
        assert.deepStrictEqual(yield* attached(), [], 'the detach left the saved reference in place and the thread empty')
        assert.deepStrictEqual(
          afterDetach.map(call => call.operation),
          ['references.attach', 'references.detach'],
          'the two keys ran the two operations, in that order',
        )

        // `x` asks once, runs nothing on the first press, and removes the reference on the second.
        yield* term.type('x')
        const armed = yield* frameMatching(
          frames,
          seen => inScreen(seen) && seen.model.overlay._tag === 'Screen' && seen.model.overlay.confirming?.action === 'x',
          'the armed removal',
        )
        assert.include(armed.text, 'press x again to run it · any other key cancels')
        yield* record('sentinel-armed-80x24', armed)

        yield* term.type('x')
        const removed = yield* frameMatching(frames, seen => shows(seen, 'references.remove', 'removed: no thread reads it any more'), 'the removal result')
        assert.deepStrictEqual(
          removed.model.overlay._tag === 'OpResult' ? removed.model.overlay.input : null,
          { name: 'empty', confirm: true },
          'the removal ran under the reference’s own name',
        )
        yield* callsUntil(calls, 3, 'references.remove call')
        yield* record('sentinel-removed-80x24', removed)
        const fs = yield* FileSystem.FileSystem
        assert.isTrue(yield* fs.exists(dirs.outside), 'a directory reference is read in place: removing it never deletes the directory')

        // Back on the list, nothing is saved: the empty row is back, and `a` answers with the setup hint, not a thread.
        yield* term.press('escape')
        const empty = yield* frameMatching(frames, seen => inScreen(seen) && seen.text.includes('No saved reference yet'), 'the empty screen')
        assert.deepStrictEqual(keysOf(empty), ['empty'], 'the empty state is its own row, and only when nothing is saved')
        assert.include(empty.text, 'notre references save <name> <dir-or-git-url>', 'an empty screen names the command that saves the first one')
        yield* record('sentinel-empty-80x24', empty)

        yield* term.type('a')
        const refused = yield* frameMatching(frames, seen => inScreen(seen) && errorOf(seen) !== '', 'the refusal on the empty row')
        assert.include(refused.text, 'there is no saved reference yet', 'the empty row keeps its own hint')
        assert.notInclude(refused.text, 'no thread is open', 'and does not blame the thread, which is open')
        yield* record('sentinel-empty-refused-80x24', refused)
        assert.deepStrictEqual(
          (yield* Ref.get(calls)).map(call => call.name),
          ['empty', 'empty', 'empty'],
          'every command the screen ran carried the reference’s name, never the empty state',
        )

        yield* term.press('escape', 'ctrl+q')
        yield* Fiber.join(tui)
      }),
    60_000,
  )
})
