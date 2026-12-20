import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, expect, it } from '@effect/vitest'
import { localConnection } from '@notrecode/sdk'
import { Effect, Fiber, type Scope } from 'effect'
import * as Terminal from 'effect/Terminal'
import { runTui } from '../src/runtime.ts'
import { makeFrames, makeTestTerminal, scratchHome, type Seen } from './harness.ts'
import { frameMatching } from './screen-frames.ts'

/**
 * The Drafts screen (VISION 3.24, the TUI half): the shared drafts this installation keeps. `/drafts` lists them, Enter
 * shows the selected draft's text, `n` creates one from the text typed into its form and `x` removes one after a second
 * press. Nothing is mocked: the real drafts plugin answers over SQLite and Yjs, the same operations the CLI and the web
 * composer call. Co-editing one draft with someone else stays the web's, where carets and merges are visible.
 */

/** Draft ids are minted per run: the snapshots keep the frame's shape, with ids folded to `<id>`. */
const clean = (text: string) =>
  text.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gu, '<id>').replace(/[0-9a-f]{6,}[0-9a-f-]*…/gu, '<id>…')

const snapshot = (name: string, seen: Seen) =>
  Effect.promise(() => expect(clean(seen.text)).toMatchFileSnapshot(`./__screens__/flow-${name}-${seen.model.width}x${seen.model.height}.txt`))

const settled = (seen: Seen) => seen.model.connection === 'ready'
const inScreen = (seen: Seen) =>
  seen.model.overlay._tag === 'Screen' && seen.model.overlay.id === 'drafts' && seen.model.overlay.rows.length >= 1 && settled(seen)
const shows = (seen: Seen, operation: string) => seen.model.overlay._tag === 'OpResult' && seen.model.overlay.operation === operation && settled(seen)
const inForm = (seen: Seen, operation: string) => seen.model.overlay._tag === 'OpForm' && seen.model.overlay.tool.operation === operation && settled(seen)

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), timeout)

// The drafts screen lists shared drafts, which load on a home that shares (multiplayer M34: a fresh one is solo).
const config = { sharing: true, plugins: { builtin: { inbox: { enabled: false } } } }

/** The older draft, listed second; the newer one's title sorts first too, so a tie on the millisecond cannot reorder them. */
const parser = 'Read line buffering, not the parser.\nThe last line stays whole.'
const sweep = 'One sweep a night keeps the update log small.'
/** What the create form holds: `drafts.create` labels the draft from the text's first line, so this is also its row. */
const typed = 'Draft from the terminal, one sweep a night.'

describe('the drafts screen', () => {
  live(
    'lists the shared drafts, shows the picked one, creates one from the form and removes one after a second press',
    () =>
      Effect.gen(function* () {
        const home = yield* scratchHome(config)
        const connection = localConnection({ home, project: null })
        yield* Effect.addFinalizer(() => connection.close)
        // Two drafts made through the operation the form calls: the screen lists what `drafts.list` answers.
        yield* connection.invokeEncoded('drafts.create', { title: 'Parser notes', text: parser })
        yield* connection.invokeEncoded('drafts.create', { title: 'A sweep a night', text: sweep })

        const term = yield* makeTestTerminal({ columns: 80, rows: 24 })
        const frames = yield* makeFrames
        const tui = yield* runTui({ connection, color: '256', onFrame: frames.onFrame }).pipe(
          Effect.provideService(Terminal.Terminal, term.terminal),
          Effect.forkScoped,
        )

        yield* frameMatching(frames, settled, 'the ready runtime')
        yield* term.type('/drafts')
        // The slash row needs the exposed operations, which arrive after the first frame.
        yield* frameMatching(frames, seen => seen.text.includes('/drafts') && seen.model.focus === 'composer', 'the slash row')
        yield* term.press('return')
        const shown = yield* frameMatching(frames, seen => inScreen(seen) && seen.model.tools !== null, 'the drafts screen')
        assert.include(shown.text, 'Drafts · 2', 'the header counts the drafts')
        assert.include(shown.text, '▤ A sweep a night', 'the most recently edited draft opens the list')
        assert.include(shown.text, '▤ Parser notes')
        assert.include(shown.text, 'characters · seq ', 'each row says how big the draft is and its log position')
        assert.include(shown.text, '[⏎] Read  [n] New draft  [x] Remove twice  [/] filter  [esc] close', 'every key the screen answers is in the footer')
        yield* snapshot('drafts', shown)

        // Enter shows the picked draft's text, as `drafts.get` answers it: no CRDT, no bytes, just what it says.
        yield* term.press('return')
        const read = yield* frameMatching(frames, seen => shows(seen, 'drafts.get'), 'the draft text')
        assert.include(read.text, sweep, 'the result is the draft body the kernel stored')
        assert.include(read.text, '0 · 45 characters', 'the result names where it was read')
        yield* snapshot('drafts-read', read)

        // `n` opens the create form on the real operation; Enter runs it once and the draft it wrote is listed.
        yield* term.press('escape')
        yield* frameMatching(frames, seen => inScreen(seen) && seen.model.overlay._tag === 'Screen', 'the list after the read')
        yield* term.type('n')
        const form = yield* frameMatching(frames, seen => inForm(seen, 'drafts.create'), 'the create form')
        assert.include(form.text, 'drafts.create')
        yield* snapshot('drafts-create-form', form)
        // The caret opens at the first brace; end then two lefts puts it inside the empty text.
        yield* term.press('end', 'left', 'left')
        yield* term.type(typed)
        yield* term.press('return')
        const created = yield* frameMatching(frames, seen => shows(seen, 'drafts.create'), 'the create result')
        assert.isFalse(created.model.overlay._tag === 'OpResult' && created.model.overlay.isError, 'the create succeeded')

        // One invocation, once: a second press would have made a fourth draft, and the text is exactly what was typed.
        // SAFETY: `drafts.list` answers `{ drafts: DraftSummary[] }`; this test counts them and reads one title.
        const listed = (yield* connection.invokeEncoded('drafts.list', {})) as {
          readonly drafts: ReadonlyArray<{ readonly id: string; readonly title: string }>
        }
        assert.strictEqual(listed.drafts.length, 3, 'the form created one draft')
        const made = listed.drafts.find(draft => draft.title === typed)
        assert.isDefined(made, 'drafts.create labelled the draft from the text it was given')
        // SAFETY: the same operation the screen's Enter calls; this test reads the body it stored.
        const document = (yield* connection.invokeEncoded('drafts.get', { draftId: made?.id ?? '' })) as { readonly text: string }
        assert.strictEqual(document.text, typed, 'the draft holds the text the form was given, whole')

        // The create result closes to the composer (a form's answer belongs to no screen), so `/drafts` lists it again.
        yield* term.press('escape')
        yield* frameMatching(frames, seen => seen.model.overlay._tag === 'None' && settled(seen), 'the composer')
        yield* term.type('/drafts')
        yield* frameMatching(frames, seen => seen.text.includes('/drafts') && seen.model.focus === 'composer', 'the slash row again')
        yield* term.press('return')
        const three = yield* frameMatching(
          frames,
          seen => inScreen(seen) && seen.model.overlay._tag === 'Screen' && seen.model.overlay.rows.length === 3,
          'the three drafts',
        )
        assert.include(three.text, 'Drafts · 3')
        assert.include(three.text, '▤ Draft from the terminal', 'the draft just created is the newest row')
        yield* snapshot('drafts-created', three)

        // `x` asks first, runs nothing on the first press, and removes the draft on the second.
        yield* term.type('x')
        const armed = yield* frameMatching(
          frames,
          seen => inScreen(seen) && seen.model.overlay._tag === 'Screen' && seen.model.overlay.confirming?.action === 'x',
          'the armed remove',
        )
        assert.include(armed.text, 'press x again to run it · any other key cancels')
        // SAFETY: the same `drafts.list` output, read before the second press: nothing was removed yet.
        const before = (yield* connection.invokeEncoded('drafts.list', {})) as { readonly drafts: ReadonlyArray<unknown> }
        assert.strictEqual(before.drafts.length, 3, 'the first press removed nothing')
        yield* snapshot('drafts-remove-armed', armed)

        yield* term.type('x')
        const removed = yield* frameMatching(frames, seen => shows(seen, 'drafts.remove'), 'the remove result')
        assert.include(removed.text, 'removed Draft from the terminal', 'the result names the draft it removed')
        yield* snapshot('drafts-removed', removed)

        // Esc goes back to the list, reloaded without the draft the removal reported.
        yield* term.press('escape')
        const shorter = yield* frameMatching(
          frames,
          seen => inScreen(seen) && seen.model.overlay._tag === 'Screen' && seen.model.overlay.rows.length === 2,
          'the list without the removed draft',
        )
        assert.notInclude(shorter.text, 'Draft from the terminal', 'the removed draft left the screen')
        // SAFETY: the same `drafts.list` output, read once more: the draft is gone from the store, not just the frame.
        const after = (yield* connection.invokeEncoded('drafts.list', {})) as { readonly drafts: ReadonlyArray<{ readonly title: string }> }
        assert.deepStrictEqual(after.drafts.map(draft => draft.title).toSorted(), ['A sweep a night', 'Parser notes'], 'the other two drafts are untouched')

        // The same rows at a wider terminal: both sizes are the recorded evidence.
        yield* term.resize(120, 40)
        const wide = yield* frameMatching(frames, seen => inScreen(seen) && seen.model.width === 120, 'the wide frame')
        yield* snapshot('drafts-wide', wide)

        yield* term.press('escape', 'ctrl+q')
        yield* Fiber.join(tui)
      }),
    60_000,
  )
})
