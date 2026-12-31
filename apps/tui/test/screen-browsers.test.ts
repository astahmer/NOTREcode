import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, expect, it } from '@effect/vitest'
import { localConnection } from '@notrecode/sdk'
import type { Connection } from '@notrecode/sdk/client'
import { Effect, Fiber, Schema, type Scope } from 'effect'
import * as Terminal from 'effect/Terminal'
import { runTui } from '../src/runtime.ts'
import { makeFrames, makeTestTerminal, scratchHome, type Seen } from './harness.ts'
import { frameMatching } from './screen-frames.ts'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'

/**
 * The Browsers screen (the TUI half of the served UI's Settings › Sessions): `/browsers` lists the browser sessions
 * `web.sessions` answers — the device, when it signed in, when it was last seen, when it ends and whether an idle window
 * closes it — `e` extends the picked one by a day after a second press (`web.extend`) and `x` ends it after a second
 * press (`web.revoke`). Nothing is mocked: the real web-auth built-in answers over a scratch installation's SQLite, and
 * the sessions are minted the way a browser gets one, by redeeming a login link. A session's token is never listed, so
 * nothing here can print one.
 */

const day = 24 * 60 * 60 * 1000

const moment = (when: number): string => new Date(when).toISOString().slice(0, 16).replace('T', ' ')

/**
 * Every time in the frame is this machine's clock, so the snapshots keep the frame's shape with the moments folded to one
 * fixed placeholder of the same width — the row's columns and the frame's border stay where a reader sees them. A row the
 * frame cuts short can end mid-moment (`2026-11-30 13…`), and keeps its own cut.
 */
const placeholder = '2026-01-01 00:00'
const clean = (text: string) =>
  text.replace(/\d{4}-\d{2}-\d{2}(?: \d{2}(?::\d{2}|…))?/gu, match =>
    match.endsWith('…') ? `${placeholder.slice(0, match.length - 1)}…` : placeholder.slice(0, match.length),
  )

const snapshot = (name: string, seen: Seen) =>
  Effect.promise(() => expect(clean(seen.text)).toMatchFileSnapshot(`./__screens__/flow-${name}-${seen.model.width}x${seen.model.height}.txt`))

const settled = (seen: Seen) => seen.model.connection === 'ready'
const rowsOf = (seen: Seen) => (seen.model.overlay._tag === 'Screen' ? seen.model.overlay.rows : [])
const inScreen = (seen: Seen, rows: number) =>
  seen.model.overlay._tag === 'Screen' && seen.model.overlay.id === 'browsers' && rowsOf(seen).length === rows && settled(seen)
const shows = (seen: Seen, operation: string) => seen.model.overlay._tag === 'OpResult' && seen.model.overlay.operation === operation && settled(seen)
/** What the rows say, joined: the screen's own words, without the frame's chrome around them. */
const said = (seen: Seen) =>
  rowsOf(seen)
    .map(row => `${row.label} ${row.detail}`)
    .join('\n')

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), timeout)

/** A session as `web.sessions` answers it: the fields this test reads back, never the token. */
const Session = Schema.Struct({
  id: Schema.String,
  userAgent: Schema.NullOr(Schema.String),
  lastSeenAt: Schema.NullOr(Schema.Number),
  expiresAt: Schema.Number,
  revokedAt: Schema.NullOr(Schema.Number),
})
const Listed = Schema.Struct({ sessions: Schema.Array(Session) })
const login = (connection: Connection, sessionDays: number) =>
  connection
    .invokeEncoded('web.signIn', { origin: 'http://localhost:3000', sessionDays })
    .pipe(Effect.map(Schema.decodeUnknownSync(Schema.Struct({ link: Schema.String }))))
const codeOf = (link: string): string => {
  const marker = '#login='
  const at = link.indexOf(marker)
  return at === -1 ? '' : link.slice(at + marker.length)
}
const sessions = (connection: Connection, includeRevoked: boolean) =>
  connection.invokeEncoded('web.sessions', { includeRevoked }).pipe(Effect.map(Schema.decodeUnknownSync(Listed)))

/** One browser signing in: a login link minted here, redeemed with the agent and address a browser reports. */
const signIn = (connection: Connection, userAgent: string, sessionDays: number) =>
  Effect.gen(function* () {
    const minted = yield* login(connection, sessionDays)
    return yield* connection.invokeEncoded('web.redeem', { code: codeOf(minted.link), userAgent, address: '203.0.113.9' })
  })

describe('the browsers screen', () => {
  live(
    'lists the signed-in browsers, extends the picked one by a day after a second press and ends it after two more',
    () =>
      Effect.gen(function* () {
        // An idle window of eight hours is what makes a row say when it closes; 30 days is the ceiling an extension
        // may reach, so the one-day extension below is a person's own call and asks nobody.
        const home = yield* scratchHome({
          plugins: { builtin: { inbox: { enabled: false }, 'web-auth': { config: { sessionDays: 1, sessionMaxDays: 30, sessionIdleHours: 8 } } } },
        })
        const connection = localConnection({ home, project: null })
        yield* Effect.addFinalizer(() => connection.close)
        // One browser signed in, the way the served page signs in: a login link, redeemed once.
        yield* signIn(connection, 'test-browser', 1)
        const before = yield* sessions(connection, false)
        assert.strictEqual(before.sessions.length, 1, 'the redeemed link minted the one session the screen lists')

        const term = yield* makeTestTerminal({ columns: 80, rows: 24 })
        const frames = yield* makeFrames
        const tui = yield* runTui({ connection, color: '256', onFrame: frames.onFrame }).pipe(
          Effect.provideService(Terminal.Terminal, term.terminal),
          Effect.forkScoped,
        )
        yield* frameMatching(frames, seen => settled(seen) && seen.model.selected === null, 'the ready runtime')

        // `/browsers` is the plugin's own screen, listed from its manifest row: the palette names it and its first read.
        yield* term.type('/browsers')
        const listed = yield* frameMatching(frames, seen => seen.text.includes('/browsers') && seen.model.focus === 'composer', 'the slash row')
        assert.include(listed.text, 'Signed-in browsers · web.sessions', 'the slash list carries the plugin screen and the operation it loads')

        yield* term.press('return')
        const opened = yield* frameMatching(frames, seen => inScreen(seen, 1), 'the browsers screen')
        assert.include(opened.text, 'Signed-in browsers · 1', 'one row: the one browser that signed in')
        // The row says the device, when it signed in and was last seen, when it ends and when idleness closes it.
        const row = said(opened)
        assert.include(row, '● test-browser', 'the row is the device the browser reported, never a token')
        assert.include(row, 'signed in ', 'the row says when the session was minted')
        assert.include(row, 'last seen ', 'the row says when it last authenticated a call')
        assert.include(row, 'ends ', 'the row says when the session expires')
        assert.include(row, 'idle until ', 'the row says when the configured idle window closes it')
        assert.notInclude(row, 'mws_', 'no row carries a session token')
        assert.include(opened.text, '[e] Extend twice  [x] Sign out twice  [esc] close', 'every key the screen answers is in the footer')
        yield* snapshot('browsers', opened)

        yield* term.resize(120, 40)
        const wide = yield* frameMatching(frames, seen => inScreen(seen, 1) && seen.model.width === 120, 'the wide frame')
        yield* snapshot('browsers', wide)

        // `e` asks first and extends nothing until the second press: `web.extend` is measured from now, by a day.
        yield* term.type('e')
        const armed = yield* frameMatching(
          frames,
          seen => inScreen(seen, 1) && seen.model.overlay._tag === 'Screen' && seen.model.overlay.confirming?.action === 'e',
          'the armed extend',
        )
        assert.include(armed.text, 'press e again to run it · any other key cancels')
        const untouched = yield* sessions(connection, false)
        assert.strictEqual(untouched.sessions[0]?.expiresAt, before.sessions[0]?.expiresAt, 'the first press extended nothing')
        yield* snapshot('browsers-extend-armed', armed)

        yield* term.type('e')
        const extended = yield* frameMatching(frames, seen => shows(seen, 'web.extend'), 'the extend result')
        assert.isFalse(extended.model.overlay._tag === 'OpResult' && extended.model.overlay.isError, 'the extension is under the ceiling, so it ran')
        assert.include(extended.text, 'now ends ', 'the result says when the session ends now')
        const later = yield* sessions(connection, false)
        const moved = later.sessions[0]
        assert.isDefined(moved, 'the session is still the one the screen listed')
        // The extension is measured from now, not from the old expiry: a day from this call, not from the sign-in.
        assert.isAtLeast((moved?.expiresAt ?? 0) - WallClock.currentTimeMillis(), day - 60_000, 'the session now ends a day from the extension')
        assert.isAtMost((moved?.expiresAt ?? 0) - WallClock.currentTimeMillis(), day + 60_000)
        yield* snapshot('browsers-extended', extended)
        // The list behind the result is read again: the row carries the new expiry.
        yield* term.press('escape')
        const reloaded = yield* frameMatching(frames, seen => inScreen(seen, 1), 'the list after the extension')
        assert.include(said(reloaded), `ends ${moment(moved?.expiresAt ?? 0)}`, 'the row shows the expiry the extension answered')

        // `x` asks first, runs nothing on the first press, and ends the session on the second.
        yield* term.type('x')
        const asking = yield* frameMatching(
          frames,
          seen => inScreen(seen, 1) && seen.model.overlay._tag === 'Screen' && seen.model.overlay.confirming?.action === 'x',
          'the armed revoke',
        )
        assert.include(asking.text, 'press x again to run it · any other key cancels')
        const still = yield* sessions(connection, false)
        assert.strictEqual(still.sessions.length, 1, 'the first press revoked nothing')
        yield* snapshot('browsers-revoke-armed', asking)

        yield* term.type('x')
        const revoked = yield* frameMatching(frames, seen => shows(seen, 'web.revoke'), 'the revoke result')
        assert.isFalse(revoked.model.overlay._tag === 'OpResult' && revoked.model.overlay.isError, 'the revoke ran once, on the second press')
        assert.include(revoked.text, 'is signed out', 'the result says the browser is signed out')
        assert.include(revoked.text, 'notre web sign-in', 'the result names how a browser signs back in')
        assert.strictEqual((yield* sessions(connection, false)).sessions.length, 0, 'a revoked session is no live session')
        const ended = yield* sessions(connection, true)
        assert.strictEqual(ended.sessions.length, 1, 'the session is still recorded, as ended')
        assert.isNotNull(ended.sessions[0]?.revokedAt)
        yield* snapshot('browsers-revoked', revoked)

        // Esc goes back to the list, read again: no live session left, so the screen names the way to sign one in.
        yield* term.press('escape')
        const empty = yield* frameMatching(frames, seen => inScreen(seen, 1) && seen.text.includes('No browsers signed in.'), 'the empty screen')
        assert.include(said(empty), 'notre web sign-in', 'the empty screen names how a browser signs in')
        yield* snapshot('browsers-empty', empty)

        yield* term.press('escape', 'ctrl+q')
        yield* Fiber.join(tui)
      }),
    // Boots a runtime with SQLite and the web-auth built-in and runs the TUI's real loop: two scripted presses each way.
    60_000,
  )

  live(
    'shows the refusal a person must approve when an extension reaches past the ceiling, with its hint',
    () =>
      Effect.gen(function* () {
        // The ceiling is lower than the session's own lifetime, so any extension reaches past it: `web.extend` then asks
        // a person instead of granting the longer door into this server.
        const home = yield* scratchHome({
          plugins: { builtin: { inbox: { enabled: false }, 'web-auth': { config: { sessionMaxDays: 1 } } } },
        })
        const connection = localConnection({ home, project: null })
        yield* Effect.addFinalizer(() => connection.close)
        yield* signIn(connection, 'test-browser', 30)

        const term = yield* makeTestTerminal({ columns: 100, rows: 24 })
        const frames = yield* makeFrames
        const tui = yield* runTui({ connection, color: '256', onFrame: frames.onFrame }).pipe(
          Effect.provideService(Terminal.Terminal, term.terminal),
          Effect.forkScoped,
        )
        yield* frameMatching(frames, seen => settled(seen) && seen.model.selected === null, 'the ready runtime')

        yield* term.type('/browsers')
        yield* frameMatching(frames, seen => seen.text.includes('/browsers') && seen.model.focus === 'composer', 'the slash row')
        yield* term.press('return')
        const opened = yield* frameMatching(frames, seen => inScreen(seen, 1), 'the browsers screen')
        assert.include(said(opened), 'idle until', 'an installation that configured no idle window shows the default one')

        yield* term.type('e')
        yield* frameMatching(
          frames,
          seen => inScreen(seen, 1) && seen.model.overlay._tag === 'Screen' && seen.model.overlay.confirming?.action === 'e',
          'the armed extend',
        )
        yield* term.type('e')
        const refused = yield* frameMatching(frames, seen => shows(seen, 'web.extend'), 'the refused extend')
        assert.isTrue(refused.model.overlay._tag === 'OpResult' && refused.model.overlay.isError, 'past the ceiling the extension is refused')
        assert.include(refused.text, 'web.extend failed', 'the result view is the refusal, not an extension')
        assert.include(refused.text, 'A person must approve this exact call of web.extend', 'the refusal says a person decides this one')
        assert.include(refused.text, 'runs.approve', 'the refusal carries the hint that says how a person approves it')
        yield* snapshot('browsers-refused', refused)

        // The refusal changed nothing: esc leaves the result for the list, and the list for the terminal.
        yield* term.press('escape')
        yield* frameMatching(frames, seen => inScreen(seen, 1), 'the list after the refusal')
        yield* term.press('escape')
        yield* frameMatching(frames, seen => seen.model.overlay._tag === 'None' && settled(seen), 'the composer')
        yield* term.press('ctrl+q')
        yield* Fiber.join(tui)
      }),
    // The same real boot as the flow above, with one press each way.
    60_000,
  )
})
