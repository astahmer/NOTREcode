import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, expect, it } from '@effect/vitest'
import { localConnection } from '@notrecode/sdk'
import { Effect, Fiber, FileSystem, Path, type Scope } from 'effect'
import * as Terminal from 'effect/Terminal'
import { runTui } from '../src/runtime.ts'
import { makeFrames, makeTestTerminal, scratchHome, type Seen } from './harness.ts'
import { frameMatching } from './screen-frames.ts'

/**
 * `/drafts` narrowed by the filter line (VISION 6.12, the TUI half): a draft past the list's default fifty is one query
 * away, because `drafts.list` applies `search` in SQL before its `limit` instead of reading the newest page and sifting
 * it. The rows the query returns keep their ids, so Enter reads the draft the filter found through the same `drafts.get`
 * the unfiltered list calls. A query that matches nothing says so, which an installation that holds no draft at all says
 * differently: "No draft matches" is a filter with an empty answer, "No draft yet" is an empty store.
 *
 * Nothing is mocked: the real drafts plugin answers over SQLite, the same operations the web composer and the CLI call.
 */

/** Draft ids are minted per run: the snapshots keep the frame's shape, with ids folded to `<id>`. */
const clean = (text: string) =>
  text.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gu, '<id>').replace(/[0-9a-f]{6,}[0-9a-f-]*…/gu, '<id>…')

const snapshot = (name: string, seen: Seen) =>
  Effect.promise(() => expect(clean(seen.text)).toMatchFileSnapshot(`./__screens__/flow-${name}-${seen.model.width}x${seen.model.height}.txt`))

/** Evidence next to the feature (golden rule 9), written only with `NOTRECODE_SCREENSHOTS=1`; a plain run never rewrites it. */
const artifacts = globalThis.process?.env['NOTRECODE_SCREENSHOTS'] === '1'

const record = (name: string, seen: Seen) =>
  Effect.gen(function* () {
    if (!artifacts) return
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const directory = path.join(import.meta.dirname, '..', 'artifacts', 'g2-drafts-search')
    yield* fs.makeDirectory(directory, { recursive: true })
    yield* fs.writeFileString(path.join(directory, `${name}.txt`), `${seen.text}\n`)
  })

const settled = (seen: Seen) => seen.model.connection === 'ready'
const screen = (seen: Seen) => (seen.model.overlay._tag === 'Screen' ? seen.model.overlay : undefined)
const inScreen = (seen: Seen) => screen(seen)?.id === 'drafts' && screen(seen)?.loading === false && settled(seen)
const rows = (seen: Seen) => screen(seen)?.rows ?? []
const query = (seen: Seen) => screen(seen)?.query.text ?? ''
const filtering = (seen: Seen) => screen(seen)?.filtering === true

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), timeout)

// The drafts screen lists shared drafts, which load on a home that shares (multiplayer M34: a fresh one is solo).
const config = { sharing: true, plugins: { builtin: { inbox: { enabled: false } } } }

/** The one draft the query below reaches: its title is the mirrored column `drafts.list` searches. */
const token = 'lanternfish'
const body = 'The body the terminal reads back: one sweep a night.'
/**
 * Fills the newest fifty rows and five more behind them: the draft above is then several rows past the page the plain list
 * draws, so a millisecond shared by two creations (a tie `drafts.list` breaks by id) cannot lift it back into the fifty.
 */
const fillers = Array.from({ length: 55 }, (_, index) => `Filler ${`${index}`.padStart(2, '0')}`)

/** `/drafts` from the slash list, the way a person opens it. */
const openDrafts = (term: Effect.Success<ReturnType<typeof makeTestTerminal>>, frames: Effect.Success<typeof makeFrames>) =>
  Effect.gen(function* () {
    yield* term.type('/drafts')
    yield* frameMatching(frames, seen => seen.text.includes('/drafts') && seen.model.focus === 'composer', 'the slash row')
    yield* term.press('return')
    return yield* frameMatching(frames, seen => inScreen(seen) && rows(seen).length > 0, 'the drafts screen')
  })

/** `/`, the words: the list narrows through `drafts.list`'s own `search`, and an answer names a row. */
const narrow = (term: Effect.Success<ReturnType<typeof makeTestTerminal>>, frames: Effect.Success<typeof makeFrames>, text: string) =>
  Effect.gen(function* () {
    yield* term.type('/')
    yield* frameMatching(frames, filtering, 'the filter line')
    yield* term.type(text)
    // `rowKey` is null until an answer names a row, so waiting on it — not on the row count, which an earlier prefix of the
    // query can already reach — waits for the answer itself.
    return yield* frameMatching(
      frames,
      seen => inScreen(seen) && query(seen) === text && rows(seen).length > 0 && screen(seen)?.rowKey === rows(seen)[0]?.key,
      `the rows ${text} answers`,
    )
  })

describe('the drafts screen filter', () => {
  live(
    'narrows to a draft past the default fifty, reads it, and says when nothing matches',
    () =>
      Effect.gen(function* () {
        const home = yield* scratchHome(config)
        const connection = localConnection({ home, project: null })
        yield* Effect.addFinalizer(() => connection.close)
        // The older draft first, then fifty-five newer ones: `drafts.list` orders by `updated_at` and caps at fifty, so the
        // first draft is one the unfiltered list leaves out.
        yield* connection.invokeEncoded('drafts.create', { title: 'Lanternfish sweep', text: body })
        for (const title of fillers) yield* connection.invokeEncoded('drafts.create', { title, text: title })

        // The premise, from the operation itself: fifty-six drafts stored, fifty listed, and the older one not among them.
        // SAFETY: `drafts.list` answers `{ drafts: DraftSummary[] }`; this test reads ids and titles.
        const capped = (yield* connection.invokeEncoded('drafts.list', {})) as {
          readonly drafts: ReadonlyArray<{ readonly id: string; readonly title: string }>
        }
        assert.strictEqual(capped.drafts.length, 50, 'the default limit caps the list')
        assert.notInclude(
          capped.drafts.map(draft => draft.title),
          'Lanternfish sweep',
          'the draft past the fifty is the one the plain list cannot show',
        )
        // SAFETY: the same read with a query: the search runs before the limit, so the older draft is in its answer.
        const searched = (yield* connection.invokeEncoded('drafts.list', { search: token })) as {
          readonly drafts: ReadonlyArray<{ readonly id: string; readonly title: string }>
        }
        const older = searched.drafts[0]
        assert.isDefined(older, 'the query reaches the draft the default page left out')

        const term = yield* makeTestTerminal({ columns: 80, rows: 24 })
        const frames = yield* makeFrames
        const tui = yield* runTui({ connection, color: '256', onFrame: frames.onFrame }).pipe(
          Effect.provideService(Terminal.Terminal, term.terminal),
          Effect.forkScoped,
        )
        yield* frameMatching(frames, settled, 'the ready runtime')

        const listed = yield* openDrafts(term, frames)
        const page = yield* frameMatching(
          frames,
          seen => inScreen(seen) && rows(seen).length === 51,
          'the fifty newest drafts and the row that says more exist',
        )
        assert.include(listed.text, '[/] filter', 'the footer names the key that narrows the list')
        const recent = rows(page).at(-1)
        assert.strictEqual(recent?.key, 'more', 'the last row is the hint, not a draft')
        assert.strictEqual(recent?.label, 'more drafts than shown', 'it says drafts exist past the page it drew')
        assert.strictEqual(recent?.detail, '/ narrows to any of them', 'and names the key that reaches any of them')
        assert.strictEqual(
          rows(page).filter(row => row.label.startsWith('▤')).length,
          50,
          'the page still draws the fifty newest drafts, the hint takes the next row',
        )
        assert.include(page.text, 'Drafts · 51', 'the header counts the rows it drew: fifty drafts and the hint')

        // The hint row sits past the window the box draws at 80x24, so seeing it is what moving the cursor to the last row
        // does: a person who keeps pressing down reaches the line that tells them the list is a page, not the store.
        yield* term.press(...Array.from({ length: 50 }, () => 'down'))
        const last = yield* frameMatching(frames, seen => inScreen(seen) && seen.text.includes('more drafts than shown'), 'the hint row drawn')
        assert.include(last.text, '/ narrows to any of them', 'the hint names the key that reaches the drafts past the page')

        const narrowed = yield* narrow(term, frames, token)
        assert.strictEqual(rows(narrowed).length, 1, 'the query narrows the list to the one draft it matches')
        assert.include(narrowed.text, 'Drafts · 1', 'the header counts what the query answered')
        assert.include(narrowed.text, '▤ Lanternfish sweep', 'the row is the draft past the default fifty')
        assert.include(narrowed.text, '/ lanternfish', 'the filter line holds the query')
        assert.strictEqual(rows(narrowed)[0]?.key, older?.id, 'the row keeps the draft id, so its keys reach that draft')
        yield* record('filtered', narrowed)
        yield* snapshot('drafts-search', narrowed)

        // The same answered query at a wider terminal, where the filter line and the row it kept are both recorded.
        yield* term.resize(120, 40)
        const wide = yield* frameMatching(
          frames,
          seen => inScreen(seen) && seen.model.width === 120 && rows(seen).length === 1 && query(seen) === token,
          'the wide frame',
        )
        yield* record('filtered-120x40', wide)
        yield* snapshot('drafts-search-wide', wide)
        yield* term.resize(80, 24)
        yield* frameMatching(frames, seen => inScreen(seen) && seen.model.width === 80, 'the narrow frame')

        // Enter keeps the rows the query found and leaves the line, so the screen's own keys act on them again.
        yield* term.press('return')
        const kept = yield* frameMatching(frames, seen => inScreen(seen) && !filtering(seen) && rows(seen).length === 1, 'the kept rows')
        assert.strictEqual(query(kept), token, 'the query stays on screen as what the rows are')

        // Enter on the kept row reads it: the same `drafts.get` the unfiltered list calls, with the id the filter returned.
        yield* term.press('return')
        const read = yield* frameMatching(
          frames,
          seen => seen.model.overlay._tag === 'OpResult' && seen.model.overlay.operation === 'drafts.get' && settled(seen),
          'the draft text',
        )
        assert.include(read.text, 'Lanternfish sweep')
        assert.include(read.text, body, 'the result is the whole body the kernel stored')
        yield* record('read', read)
        yield* snapshot('drafts-search-read', read)

        // Esc goes back to the screen: an answer opened without a query lists the fifty newest again, filter cleared.
        yield* term.press('escape')
        const back = yield* frameMatching(frames, seen => inScreen(seen) && rows(seen).length === 51, 'the whole list again')
        assert.strictEqual(query(back), '', 'the screen opens on its own load, not on the query it was left with')

        // A query nothing matches says so in its own words, not in the empty installation's.
        const nothing = yield* narrow(term, frames, 'no draft holds this')
        assert.include(nothing.text, 'No draft matches', 'the filter answers nothing')
        assert.include(nothing.text, 'esc clears the filter', 'and names the key that gives the list back')
        assert.notInclude(nothing.text, 'No draft yet', 'a query with no answer is not an installation without drafts')
        assert.strictEqual(rows(nothing).length, 1, 'the hint row is the only row the query shows')
        yield* record('no-match', nothing)
        yield* snapshot('drafts-search-none', nothing)

        // Esc while the line is being typed in clears it: a mistyped query is one key from the whole list.
        yield* term.press('escape')
        const cleared = yield* frameMatching(
          frames,
          seen => inScreen(seen) && !filtering(seen) && query(seen) === '' && rows(seen).length === 51,
          'the unfiltered list',
        )
        assert.include(cleared.text, 'Drafts · 51', 'the header counts the rows stored: fifty drafts and the hint that says more exist')

        yield* term.press('escape', 'ctrl+q')
        yield* Fiber.join(tui)
      }),
    // Seeds fifty-six drafts before the frame waits and runs the TUI's real loop: about 8 s here.
    90_000,
  )

  live(
    'says an empty installation holds no draft, where a query with no answer says it matched none',
    () =>
      Effect.gen(function* () {
        const home = yield* scratchHome(config)
        const connection = localConnection({ home, project: null })
        yield* Effect.addFinalizer(() => connection.close)

        const term = yield* makeTestTerminal({ columns: 80, rows: 24 })
        const frames = yield* makeFrames
        const tui = yield* runTui({ connection, color: '256', onFrame: frames.onFrame }).pipe(
          Effect.provideService(Terminal.Terminal, term.terminal),
          Effect.forkScoped,
        )
        yield* frameMatching(frames, settled, 'the ready runtime')

        const listed = yield* openDrafts(term, frames)
        assert.include(listed.text, 'No draft yet', 'an installation with no draft says so')
        assert.include(listed.text, 'press n to create one', 'and names the key that creates the first one')
        yield* record('empty-installation', listed)
        yield* snapshot('drafts-search-empty', listed)

        const nothing = yield* narrow(term, frames, 'anything')
        assert.include(nothing.text, 'No draft matches', 'a query over an empty installation answers its own way')
        assert.notInclude(nothing.text, 'No draft yet', 'and never reads as the installation being empty')

        yield* term.press('escape', 'escape', 'ctrl+q')
        yield* Fiber.join(tui)
      }),
    // Boots a runtime with SQLite and runs the TUI's real loop: about 3 s here.
    60_000,
  )
})
