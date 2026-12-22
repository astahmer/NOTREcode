import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, expect, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { definePlugin } from '@notrecode/kernel/plugin'
import { type Portal, type PortalListed, portalsList } from '@notrecode/portals/contracts'
import { threadsCreate } from '@notrecode/threads/contracts'
import { makeNodeHttpServer } from '@notrecode/transport'
import { Clock, Effect, Fiber, Ref, type Scope, Schema, Schedule } from 'effect'
import { HttpServer } from 'effect/http'
import * as Terminal from 'effect/Terminal'
import { runTui, Lists, Slash, makeFrames, makeTestTerminal, scratchHome, type Seen, frameMatching, localConnection } from '@notrecode/cli-plugin/testing/tui'

/**
 * The Portals screen (`plans/tui-ux.md` chunk A): the open thread's `portals.list`, read-only. It opens from `/portals`
 * and from the palette, reads the selected thread's portals through the real plugin, and refuses to exist while its
 * operation is not exposed or no thread is open. Acting on a portal (extend, close, browser ticket) starts or widens an
 * exposure, so it stays on `portals.*` in the palette until a permissions-aware action exists.
 */

interface Call {
  readonly operation: string
  readonly input: Schema.Json
}

const portal = (change: Partial<Portal> & Pick<Portal, 'id'>): Portal => ({
  thread: 't-1',
  owner: 'local',
  port: 5173,
  process: 'dev',
  title: 'Web dev server',
  createdAt: 1_700_000_000_000,
  expiresAt: 1_700_028_800_000,
  closedAt: null,
  status: 'open',
  ...change,
})

/** Newest first, as `portals.list` answers: two open portals and one that a manager closed. */
const portals: ReadonlyArray<Portal> = [
  portal({ id: 'ptl_b', title: 'Storybook', port: 6006, process: null }),
  portal({ id: 'ptl_a' }),
  portal({ id: 'ptl_c', title: 'Old docs', status: 'closed', closedAt: 1_700_000_050_000 }),
]

/** What a reader without the `manage` right sees: every field but the owner's port and process name. */
const redacted = ({ port, process, ...listed }: Portal): PortalListed => {
  void port
  void process
  return listed
}

/** The real contract, with an implementation that answers the samples above and records which thread the TUI asked for. */
const fixture = (calls: Ref.Ref<ReadonlyArray<Call>>, listed: ReadonlyArray<PortalListed>) =>
  definePlugin({
    id: 'portals-fixture',
    version: '0.1.0',
    operations: [portalsList],
    setup: Effect.succeed([
      contribute(portalsList).impl({
        name: 'portals-fixture',
        run: input =>
          Effect.andThen(
            Ref.update(calls, all => [...all, { operation: 'portals.list', input }]),
            Effect.succeed(listed),
          ),
      }),
    ]),
  })

const snapshot = (name: string, seen: Seen) =>
  Effect.promise(() => expect(seen.text).toMatchFileSnapshot(`./__screens__/flow-${name}-${seen.model.width}x${seen.model.height}.txt`))

/** No thread prompt, so the frame is settled once the runtime answered: nothing else fills the status line. */
const settled = (seen: Seen) => seen.model.connection === 'ready'
const inScreen = (seen: Seen) =>
  seen.model.overlay._tag === 'Screen' && seen.model.overlay.id === 'portals' && seen.model.overlay.rows.length > 0 && settled(seen)

/**
 * A real loopback listener on a free port, closed when the test scope closes: `portals.open` probes the port first. It is
 * not lazy: the listener has to be bound before the TUI's runtime boots, and a lazy scope at 80x24 is swapped out first.
 */
const listenerPort = Effect.map(makeNodeHttpServer({ port: 0, host: '127.0.0.1' }), server => Number(new URL(HttpServer.formatAddress(server.address)).port))

/**
 * Opens a screen from its `/slash` name: a leading `/` loads the exposed operations (`Slash.rows` needs them), then the
 * rest narrows the menu to the screen's own row, picked by name — `/portals` ranks `/portals.list` above the screen row
 * — and Enter runs the selected row.
 */
const openSlash = (
  term: Effect.Success<ReturnType<typeof makeTestTerminal>>,
  frames: Effect.Success<typeof makeFrames>,
  name: string,
  opened: (seen: Seen) => boolean,
) =>
  Effect.gen(function* () {
    yield* term.press('ctrl+a', 'backspace')
    yield* frameMatching(frames, seen => seen.model.composer.text === '', 'the empty composer')
    yield* term.type('/')
    yield* frameMatching(frames, seen => (seen.model.tools ?? []).some(tool => tool.operation.startsWith(`${name}.`)), 'the exposed operations')
    yield* term.type(name)
    yield* frameMatching(frames, seen => seen.model.composer.text === `/${name}` && Slash.isOpen(seen.model), `the /${name} slash menu`)
    for (let step = 0; step < 12; step++) {
      const seen = yield* frames.latest
      if (seen === null) return yield* Effect.die(new Error('no frame yet'))
      const rows = Slash.rows(seen.model)
      const target = rows.findIndex(row => row.name === name && row.action._tag === 'Screen')
      const index = Math.min(seen.model.slash.index, Math.max(0, rows.length - 1))
      if (target === -1) return yield* Effect.die(new Error(`the /${name} screen row left the menu:\n${seen.text}`))
      if (target === index) {
        yield* term.press('return')
        return yield* frameMatching(frames, opened, 'the screen the command opens')
      }
      yield* term.press(target > index ? 'down' : 'up')
      yield* frameMatching(frames, latest => latest.model.slash.index !== index, 'the moved slash selection')
    }
    return yield* Effect.die(new Error(`could not pick /${name} in the slash menu`))
  })

/** Opens a thread from the sidebar: Ctrl+F puts the focus there without filtering, the rows move, Enter opens it. */
const openThreadInSidebar = (term: Effect.Success<ReturnType<typeof makeTestTerminal>>, frames: Effect.Success<typeof makeFrames>, id: string) =>
  Effect.gen(function* () {
    yield* term.press('ctrl+f')
    const start = yield* frameMatching(frames, seen => seen.model.focus === 'sidebar', 'the sidebar focus')
    if (start.model.overlay._tag !== 'None') yield* term.press('escape')
    const threads = Lists.sidebarThreads(start.model)
    const wanted = threads.findIndex(thread => thread.id === id)
    for (let step = 0; step < 20; step++) {
      const index = (yield* frames.latest)?.model.sidebar.index ?? 0
      if (index === wanted) break
      yield* term.press(wanted > index ? 'down' : 'up')
      yield* frameMatching(frames, seen => seen.model.sidebar.index !== index, 'the moved sidebar selection')
    }
    yield* term.press('return')
    return yield* frameMatching(frames, seen => seen.model.selected === id, 'the opened thread')
  })

/** The palette rows once the typed query settles: the Portals screen is only one when its operation is exposed. */
const paletteLabels = (seen: Seen) =>
  seen.model.overlay._tag === 'Palette' ? Lists.palette(seen.model, seen.model.overlay.query.text).map(row => row.label) : []

/** Types a query in the palette and waits for it to land: the rows are computed from the model, not read off the screen. */
const typePalette = (term: Effect.Success<ReturnType<typeof makeTestTerminal>>, frames: Effect.Success<typeof makeFrames>, query: string) =>
  Effect.gen(function* () {
    // A screen owns Esc and drops keys it does not handle: Esc leaves it back on its rows, a second one returns to the composer.
    yield* term.press('escape', 'escape')
    yield* frameMatching(frames, seen => seen.model.overlay._tag === 'None', 'the composer before the palette')
    yield* term.press('ctrl+p')
    yield* frameMatching(frames, seen => seen.model.overlay._tag === 'Palette', 'the palette')
    yield* term.type(query)
    return yield* frameMatching(frames, seen => seen.model.overlay._tag === 'Palette' && seen.model.overlay.query.text === query, `the palette query ${query}`)
  })

/** A real clock: the TUI drew a frame, which is the signal a wait needs, so no timer here races it. */
const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), timeout)

/**
 * The next wall-clock millisecond after `at`. `threads.list` lists `updatedAt` newest first with the id as its documented
 * tie-break (`page-merge.ts`), and a thread id is a random UUID: two threads made in one millisecond listed in id order,
 * which is neither creation order nor something a snapshot can pin — the sidebar's two rows swapped there on main's
 * check of 7624e1e9488d (2026-12-22). So the fixture gives each row a distinct time.
 */
const laterThan = (at: number) => Clock.currentTimeMillis.pipe(Effect.repeat({ schedule: Schedule.spaced('1 millis'), until: now => now > at }))

describe('the portals screen', () => {
  live(
    'opens from the slash name and the palette on the selected thread only, and hands no portal action of its own',
    () =>
      Effect.gen(function* () {
        const calls = yield* Ref.make<ReadonlyArray<Call>>([])
        const home = yield* scratchHome({ plugins: { builtin: { inbox: { enabled: false }, portals: { enabled: true } } } })
        const connection = localConnection({
          home,
          project: null,
          capabilities: ['models', 'agent-loop'],
          scripted: [{ text: ['Ready.'] }],
          plugins: [fixture(calls, portals)],
        })
        yield* Effect.addFinalizer(() => connection.close)
        const thread = yield* connection.invoke(threadsCreate, { title: 'Portals screen' })
        yield* laterThan(yield* Clock.currentTimeMillis)
        const other = yield* connection.invoke(threadsCreate, { title: 'No portals here' })

        const term = yield* makeTestTerminal({ columns: 80, rows: 24 })
        const frames = yield* makeFrames
        const tui = yield* runTui({ connection, color: '256', onFrame: frames.onFrame }).pipe(
          Effect.provideService(Terminal.Terminal, term.terminal),
          Effect.forkScoped,
        )
        yield* frameMatching(frames, seen => settled(seen) && seen.text.includes('Portals screen'), 'the sidebar threads')

        yield* openThreadInSidebar(term, frames, thread.id)

        const opened = yield* openSlash(term, frames, 'portals', inScreen)
        assert.include(opened.text, 'Portals · open · 3', 'the title names the section Tab is in and the row count')
        assert.include(opened.text, '● Web dev server', 'an open portal comes first')
        assert.include(opened.text, 'open · 127.0.0.1:5173 · expires 2023-11-15 06:13')
        assert.include(opened.text, '■ Old docs', 'a closed portal is in its own section')
        assert.include(opened.text, 'closed · 127.0.0.1:5173 · until 2023-11-14 22:14', 'a closed portal reads the moment it closed')
        assert.include(opened.text, '[esc] close', 'a read-only screen offers nothing that changes a portal')
        assert.notInclude(opened.text, '[x]', 'closing a portal is not one keystroke away here')
        assert.deepStrictEqual(
          yield* Ref.get(calls),
          [{ operation: 'portals.list', input: { thread: thread.id } }],
          'the selected thread, as the contract names it',
        )
        yield* snapshot('portals', opened)

        // The palette offers the same screen, and it reads the same thread.
        const palette = yield* typePalette(term, frames, 'Open Portals')
        assert.include(paletteLabels(palette), 'Open Portals', 'the palette names the screen')
        yield* term.press('return')
        yield* frameMatching(frames, seen => seen.model.overlay._tag === 'Screen' && seen.model.overlay.id === 'portals', 'the screen from the palette')
        yield* frameMatching(frames, inScreen, 'the palette-loaded rows')
        assert.deepStrictEqual((yield* Ref.get(calls)).at(-1), { operation: 'portals.list', input: { thread: thread.id } })
        yield* snapshot('portals-palette', yield* frameMatching(frames, inScreen, 'the palette rows'))

        // Another thread's screen reads that thread: the rows are what its own `portals.list` answered.
        yield* term.press('escape')
        yield* frameMatching(frames, seen => seen.model.overlay._tag === 'None', 'the screen after the palette')
        yield* openThreadInSidebar(term, frames, other.id)
        yield* openSlash(term, frames, 'portals', inScreen)
        yield* frameMatching(frames, inScreen, 'the second thread rows')
        assert.deepStrictEqual((yield* Ref.get(calls)).at(-1), { operation: 'portals.list', input: { thread: other.id } })

        yield* term.press('escape', 'ctrl+q')
        yield* Fiber.join(tui)
      }),
    // Boots a runtime with SQLite, creates two threads and runs the TUI's real loop: about 9 s here, more when loaded.
    30_000,
  )

  live(
    'leaves out the owner’s port and process for a reader, and names where a portal ends instead of a missing address',
    () =>
      Effect.gen(function* () {
        const calls = yield* Ref.make<ReadonlyArray<Call>>([])
        const listed = [
          redacted(portal({ id: 'ptl_r', title: 'Storybook', port: 6006, process: null })),
          redacted(portal({ id: 'ptl_e', title: 'Old docs', port: 4000, status: 'expired' })),
        ]
        const home = yield* scratchHome({ plugins: { builtin: { inbox: { enabled: false }, portals: { enabled: true } } } })
        const connection = localConnection({
          home,
          project: null,
          capabilities: ['models', 'agent-loop'],
          scripted: [{ text: ['Ready.'] }],
          plugins: [fixture(calls, listed)],
        })
        yield* Effect.addFinalizer(() => connection.close)
        const thread = yield* connection.invoke(threadsCreate, { title: 'Redacted portals' })

        const term = yield* makeTestTerminal({ columns: 80, rows: 24 })
        const frames = yield* makeFrames
        const tui = yield* runTui({ connection, color: '256', onFrame: frames.onFrame }).pipe(
          Effect.provideService(Terminal.Terminal, term.terminal),
          Effect.forkScoped,
        )
        yield* frameMatching(frames, seen => settled(seen) && seen.text.includes('Redacted portals'), 'the sidebar thread')
        yield* openThreadInSidebar(term, frames, thread.id)
        const opened = yield* openSlash(term, frames, 'portals', inScreen)
        assert.include(opened.text, '○ Old docs', 'a portal past its expiry reads hollow')
        assert.include(opened.text, 'expired · local · expires 2023-11-15 06:13', 'a reader gets the owner where the port would be')
        assert.notInclude(opened.text, '6006', 'a reader never learns the owner’s port')
        assert.notInclude(opened.text, 'dev', 'a reader never learns the owner’s process')
        yield* snapshot('portals-redacted', opened)

        yield* term.press('escape', 'ctrl+q')
        yield* Fiber.join(tui)
      }),
    // Boots a runtime with SQLite and runs the TUI's real loop: about 6 s here, more when the machine is loaded.
    30_000,
  )

  live(
    'reads the real portals plugin: the portal this thread opened, and nothing of another thread’s',
    () =>
      Effect.gen(function* () {
        const home = yield* scratchHome({ plugins: { builtin: { inbox: { enabled: false }, portals: { enabled: true } } } })
        const connection = localConnection({
          home,
          project: null,
          capabilities: ['models', 'agent-loop'],
          scripted: [{ text: ['Ready.'] }],
        })
        yield* Effect.addFinalizer(() => connection.close)
        const mine = yield* connection.invoke(threadsCreate, { title: 'Serves a portal' })
        const theirs = yield* connection.invoke(threadsCreate, { title: 'Serves none' })
        // A portal carries the port a real listener answers on: probed by `portals.open`, the test's own loopback server.
        const port = yield* listenerPort
        const opened = yield* Schema.decodeUnknownEffect(Schema.Struct({ id: Schema.String }))(
          yield* connection.invokeEncoded('portals.open', { thread: mine.id, port, title: 'Web dev server' }),
        )
        assert.match(opened.id, /^ptl_/, 'the real plugin opened a portal for this thread')

        const term = yield* makeTestTerminal({ columns: 80, rows: 24 })
        const frames = yield* makeFrames
        const tui = yield* runTui({ connection, color: '256', onFrame: frames.onFrame }).pipe(
          Effect.provideService(Terminal.Terminal, term.terminal),
          Effect.forkScoped,
        )
        yield* frameMatching(frames, seen => settled(seen) && seen.text.includes('Serves a portal'), 'the sidebar thread')
        yield* openThreadInSidebar(term, frames, mine.id)
        const row = yield* openSlash(term, frames, 'portals', inScreen)
        assert.include(row.text, '● Web dev server')
        assert.include(row.text, `open · 127.0.0.1:${port}`, 'a manager reads the port it opened')

        // The thread that opened nothing shows no row: a portal is listed under the thread that opened it.
        yield* term.press('escape')
        yield* frameMatching(frames, seen => seen.model.overlay._tag === 'None', 'the screen after esc')
        yield* openThreadInSidebar(term, frames, theirs.id)
        const empty = yield* openSlash(
          term,
          frames,
          'portals',
          seen => seen.model.overlay._tag === 'Screen' && seen.model.overlay.id === 'portals' && settled(seen),
        )
        assert.strictEqual(empty.model.overlay._tag === 'Screen' ? empty.model.overlay.rows.length : -1, 0, 'no row of the other thread’s')
        assert.notInclude(empty.text, 'Web dev server')

        yield* term.press('escape', 'ctrl+q')
        yield* Fiber.join(tui)
      }),
    // Boots the real portals plugin (SQLite, a gateway listener) and runs the TUI's real loop: about 10 s here.
    30_000,
  )

  live(
    'is listed on a local install while `portals.list` is not exposed, and opening it says what is missing',
    () =>
      Effect.gen(function* () {
        // The real portals plugin is configured but off: it registers `portals.list` as its own tool (an operation id,
        // which every client sees) while nothing marks `portals.list` exposed, so the screen can read no rows.
        const home = yield* scratchHome({ plugins: { builtin: { inbox: { enabled: false }, portals: { enabled: false } } } })
        const connection = localConnection({
          home,
          project: null,
          capabilities: ['models', 'agent-loop'],
          scripted: [{ text: ['Ready.'] }],
        })
        yield* Effect.addFinalizer(() => connection.close)
        const thread = yield* connection.invoke(threadsCreate, { title: 'No exposed portals' })
        const exposed = yield* Schema.decodeUnknownEffect(Schema.Struct({ tools: Schema.Array(Schema.Struct({ operation: Schema.String })) }))(
          yield* connection.invokeEncoded('tools.list', {}),
        )
        assert.isFalse(
          exposed.tools.some(tool => tool.operation === 'portals.list'),
          'the fixture premise: `portals.list` is not exposed, so the screen row stays out',
        )

        const term = yield* makeTestTerminal({ columns: 80, rows: 24 })
        const frames = yield* makeFrames
        const tui = yield* runTui({ connection, color: '256', onFrame: frames.onFrame }).pipe(
          Effect.provideService(Terminal.Terminal, term.terminal),
          Effect.forkScoped,
        )
        yield* frameMatching(frames, seen => settled(seen) && seen.text.includes('No exposed portals'), 'the sidebar thread')
        yield* openThreadInSidebar(term, frames, thread.id)

        // A local install runs the same plugins as `notre portals`, so the screen is listed from the first frame (no
        // `nothing matches` while `tools.list` is in flight) and says what its plugin needs instead of failing silently.
        assert.include(paletteLabels(yield* typePalette(term, frames, 'Open Portals')), 'Open Portals')
        yield* term.press('return')
        const opened = yield* frameMatching(
          frames,
          seen => seen.model.overlay._tag === 'Screen' && seen.model.overlay.id === 'portals' && seen.model.overlay.error !== '',
          'the portals screen saying why it read no rows',
        )
        assert.match(opened.text, / ! /u, 'the screen says what is missing instead of showing an empty list')
        assert.include(opened.text, 'portals.list is not registered', 'the error names the operation, not a stack')

        yield* term.press('escape', 'ctrl+q')
        yield* Fiber.join(tui)
      }),
    // Boots a runtime with SQLite and runs the TUI's real loop: about 6 s here, more when the machine is loaded.
    30_000,
  )
})
