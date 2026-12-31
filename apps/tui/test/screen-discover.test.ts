import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, expect, it } from '@effect/vitest'
import { localConnection } from '@notrecode/sdk'
import { Effect, Fiber, type Scope } from 'effect'
import * as Terminal from 'effect/Terminal'
import { runTui } from '../src/runtime.ts'
import { makeFrames, makeTestTerminal, scratchHome, type Seen } from './harness.ts'
import { frameMatching } from './screen-frames.ts'

/**
 * The Discover screen (public discovery, the TUI half): what this installation publishes (`discovery.list`), a search
 * across the peers it knows (`discovery.search`, on the typed filter) and `r` — pressed twice — withdrawing one
 * publication (`discovery.revoke`). Publishing stays a command: this screen never publishes. Nothing is mocked: the real
 * discovery plugin answers over the scratch home's own index and installation key.
 */

/**
 * An entry's id and expiry are minted when it is published, so the snapshots keep the frame's shape with both folded: the
 * rows' labels, sections and counts stay exactly what the run drew. A narrow row crops the stamp itself, so the whole
 * stamp, a cut time (or none left after the date) and a cut date each fold, and the ellipsis the terminal drew is kept.
 */
const clean = (text: string) =>
  text
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gu, '<id>')
    .replace(/\d{4}-\d\d-\d\d \d\d:\d\d UTC/gu, '<at>')
    .replace(/\d{4}-\d\d-\d\d [\d:]* ?[UTC]*…/gu, '<at>…')
    .replace(/\d{4}(?:-\d{0,2}){0,2}…/gu, '<at>…')

const snapshot = (name: string, seen: Seen) =>
  Effect.promise(() => expect(clean(seen.text)).toMatchFileSnapshot(`./__screens__/flow-${name}-${seen.model.width}x${seen.model.height}.txt`))

const settled = (seen: Seen) => seen.model.connection === 'ready'
const screen = (seen: Seen) => (seen.model.overlay._tag === 'Screen' ? seen.model.overlay : undefined)
const inScreen = (seen: Seen) => screen(seen)?.id === 'discover' && screen(seen)?.loading === false && settled(seen)
const shows = (seen: Seen) => inScreen(seen) && seen.text.includes('Discover ·')
/** The rows as `key` values, the way the list shows them in order. */
const keys = (seen: Seen) => (screen(seen)?.rows ?? []).map(row => row.key)
const inResult = (seen: Seen) => seen.model.overlay._tag === 'OpResult' && settled(seen)

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), timeout)

/** Discovery is off by default: the two kinds this installation offers are the opt-in the screen reads. */
const installed = { plugins: { builtin: { inbox: { enabled: false }, 'federation-discovery': { enabled: true, config: { publish: ['agent', 'skill'] } } } } }

describe('the discover screen', () => {
  live(
    'lists what this installation publishes, narrows it through discovery.search, and revokes one after a second press',
    () =>
      Effect.gen(function* () {
        const home = yield* scratchHome(installed)
        const connection = localConnection({ home, project: null, capabilities: ['models', 'agent-loop'], scripted: [{ text: ['Ready.'] }] })
        yield* Effect.addFinalizer(() => connection.close)
        // Two entries published through the real operation before the screen opens: one agent, one skill.
        yield* connection.invokeEncoded('discovery.publish', {
          kind: 'agent',
          name: 'reviewer',
          description: 'reviews diffs',
          ref: 'reviewer',
          tags: ['review'],
          operations: ['messages.send'],
        })
        yield* connection.invokeEncoded('discovery.publish', {
          kind: 'skill',
          name: 'release-notes',
          description: 'writes the changelog',
          ref: 'release-notes',
        })

        const term = yield* makeTestTerminal({ columns: 80, rows: 24 })
        const frames = yield* makeFrames
        const tui = yield* runTui({ connection, color: '256', onFrame: frames.onFrame }).pipe(
          Effect.provideService(Terminal.Terminal, term.terminal),
          Effect.forkScoped,
        )

        yield* frameMatching(frames, seen => settled(seen) && seen.model.selected === null, 'the ready runtime')
        // `/discover` from the slash list, the way a person finds it: the row needs the exposed operations, which arrive
        // after the first frame.
        yield* term.type('/discover')
        yield* frameMatching(frames, seen => seen.text.includes('/discover') && seen.model.focus === 'composer', 'the slash row')
        yield* term.press('return')

        // One row per published entry, a section per kind: the agent above the skill, both verified.
        const opened = yield* frameMatching(frames, shows, 'the published entries')
        assert.deepStrictEqual(
          keys(opened).map(key => key.length),
          [36, 36],
          'one row per entry, keyed by the entry id the revocation names',
        )
        assert.match(opened.text, /Discover · agent · 2/u, 'the title names the first section and the count')
        assert.include(opened.text, '› ✓ agent · reviewer', 'the first row is the agent, marked verified by its glyph')
        assert.include(opened.text, '✓ skill · release-notes', 'the skill is its own section, below the agent')
        assert.include(opened.text, 'ref reviewer', 'a row says what local id the entry points at')
        assert.include(opened.text, 'until ', 'a row says when the entry expires')
        assert.include(opened.text, '[r] Revoke this publication twice', 'a withdrawal says it takes two presses')
        assert.include(opened.text, '/ filter', 'the filter key is on screen, not only in the help')
        yield* snapshot('discover', opened)

        // `/` narrows the rows through `discovery.search`: one word of a name keeps the one entry it matches.
        yield* term.type('/')
        yield* frameMatching(frames, seen => inScreen(seen) && screen(seen)?.filtering === true, 'the filter line')
        yield* term.type('notes')
        const narrowed = yield* frameMatching(frames, seen => inScreen(seen) && seen.text.includes('/ notes') && keys(seen).length === 1, 'the filtered rows')
        assert.include(narrowed.text, '✓ skill · release-notes', 'the typed query kept the entry it matches')
        assert.match(narrowed.text, /Discover · skill · 1/u, 'the count and the section follow the filter')
        assert.notInclude(narrowed.text, 'agent · reviewer', 'the entry the query does not match is gone')
        yield* snapshot('discover-filtered', narrowed)

        // A query that matches nothing names the way back instead of showing an empty box.
        yield* term.press('escape')
        yield* frameMatching(frames, seen => shows(seen) && keys(seen).length === 2, 'the whole list again')
        yield* term.type('/')
        yield* term.type('nothing-matches-this')
        const none = yield* frameMatching(
          frames,
          seen => inScreen(seen) && seen.text.includes('/ nothing-matches-this') && keys(seen).length === 1 && keys(seen)[0] === 'no-match',
          'the no-match row',
        )
        assert.include(none.text, 'esc clears the filter', 'the row names the key that brings the list back')
        yield* snapshot('discover-nomatch', none)

        // Esc clears the filter instead of closing the screen, so a mistyped query is one key from the whole list.
        yield* term.press('escape')
        yield* frameMatching(frames, seen => shows(seen) && keys(seen).length === 2, 'the whole list after the filter')

        // `r` asks for confirmation, then revokes the highlighted entry: a publication is never one keystroke away.
        yield* term.type('r')
        const asked = yield* frameMatching(frames, seen => inScreen(seen) && seen.text.includes('press r again to run it'), 'the revoke confirmation')
        assert.strictEqual(screen(asked)?.confirming?.row, keys(asked)[0], 'the armed row is the highlighted one')
        yield* term.type('r')
        const revokedResult = yield* frameMatching(frames, seen => inResult(seen) && seen.text.includes('discovery.revoke'), 'the revoke result')
        assert.include(revokedResult.text, 'other installations drop it on their next search', 'the result says what the withdrawal does')
        assert.notInclude(revokedResult.text, 'failed')
        yield* snapshot('discover-revoke', revokedResult)

        // Back to the screen, reloaded: the entry stays in the list, marked revoked, and the peer row is untouched.
        yield* term.press('escape')
        const revoked = yield* frameMatching(frames, seen => shows(seen) && seen.text.includes('✗ agent · reviewer'), 'the list with the revoked entry')
        assert.include(revoked.text, '✗ agent · reviewer (revoked)', 'the row says the publication was withdrawn')
        assert.include(revoked.text, '✓ skill · release-notes', 'the other entry is still published')
        assert.strictEqual(keys(revoked).length, 2, 'a revoked entry stays listed: the list reads with includeRevoked')
        yield* snapshot('discover-revoked', revoked)

        // The same rows at a wider terminal: both sizes are the recorded evidence.
        yield* term.resize(120, 40)
        const wide = yield* frameMatching(frames, seen => inScreen(seen) && seen.model.width === 120, 'the wide frame')
        assert.deepStrictEqual(
          keys(wide).map(key => key.length),
          [36, 36],
          'the wide frame holds the same two rows',
        )
        // A row's whole detail is what the frame fits and crops; the row itself says what it points at, when it expires and
        // how much it offers.
        const details = (screen(wide)?.rows ?? []).map(row => row.detail)
        assert.include(details[0], 'ref reviewer')
        assert.include(details[0], 'until ')
        assert.include(details[0], '1 tag · 1 operation', 'the agent counts what it offers, in the singular where it is one')
        assert.include(details[0], 'revoked ', 'the withdrawn row says when it was revoked')
        assert.include(details[1], '0 tags · 0 operations', 'the skill offers neither, and the row says so')
        yield* snapshot('discover-wide', wide)

        // `r` on a row that is already revoked refuses, and names the next step instead of revoking it twice.
        yield* term.type('r')
        yield* term.type('r')
        const refused = yield* frameMatching(frames, seen => inScreen(seen) && seen.text.includes('is revoked already'), 'the refusal')
        assert.include(refused.text, 'discovery.publish', 'the refusal names what publishes it again')
        assert.isNull(screen(refused)?.confirming, 'a refused action leaves nothing armed')

        yield* term.press('escape', 'ctrl+q')
        yield* Fiber.join(tui)
      }),
    // Boots a runtime with SQLite and runs the TUI's real loop: about 2 s here, more when the machine is loaded.
    60_000,
  )

  live(
    'a fresh installation lists one row naming what publishes the first entry, and r on it refuses with that sentence',
    () =>
      Effect.gen(function* () {
        // Discovery enabled, nothing allowed yet: what `notre plugins enable federation-discovery` alone leaves a person with.
        const home = yield* scratchHome({ plugins: { builtin: { inbox: { enabled: false }, 'federation-discovery': { enabled: true } } } })
        const connection = localConnection({ home, project: null, capabilities: ['models', 'agent-loop'], scripted: [{ text: ['Ready.'] }] })
        yield* Effect.addFinalizer(() => connection.close)

        const term = yield* makeTestTerminal({ columns: 80, rows: 24 })
        const frames = yield* makeFrames
        const tui = yield* runTui({ connection, color: '256', onFrame: frames.onFrame }).pipe(
          Effect.provideService(Terminal.Terminal, term.terminal),
          Effect.forkScoped,
        )

        yield* frameMatching(frames, seen => settled(seen) && seen.model.selected === null, 'the ready runtime')
        yield* term.type('/discover')
        yield* frameMatching(frames, seen => seen.text.includes('/discover') && seen.model.focus === 'composer', 'the slash row')
        yield* term.press('return')

        // The empty list is a row that fills the frame, not an empty box: it carries both commands that publish.
        const empty = yield* frameMatching(frames, seen => inScreen(seen) && keys(seen)[0] === 'nothing-published', 'the empty list')
        assert.include(empty.text, '○ nothing published', 'the row says the list is empty rather than showing nothing')
        assert.include(empty.text, 'nothing is published by this installation yet', 'the row says what to do first')
        yield* snapshot('discover-empty', empty)

        // `r` on the empty row answers on its first press, before any confirmation is asked ("refuse a screen action
        // before it asks to confirm", 990f3f286), with the same sentence the row carries.
        yield* term.type('r')
        const refused = yield* frameMatching(
          frames,
          seen => inScreen(seen) && screen(seen)?.error.includes('notre config set federation-discovery.publish') === true,
          'the empty row refusing',
        )
        // The sentence is the row's own, whole on the row's data; the frame crops both it and the refusal line at 80 columns.
        const refusal = screen(refused)?.error ?? ''
        assert.include(refusal, 'notre config set federation-discovery.publish', 'the refusal names the opt-in that comes first')
        assert.include(refusal, 'notre tool discovery.publish', 'and the command that publishes one')
        assert.include(refused.text, 'nothing is published by this installation yet', 'the visible part says what is missing')
        assert.isNull(screen(refused)?.confirming, 'a refused action leaves nothing armed')
        yield* snapshot('discover-empty-refused', refused)

        yield* term.press('escape', 'ctrl+q')
        yield* Fiber.join(tui)
      }),
    60_000,
  )
})
