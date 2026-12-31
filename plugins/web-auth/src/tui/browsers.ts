import { type ScreenRow, type ScreenSpec, ScreenSpecs } from '@notrecode/cli-plugin/tui'
import { Schema } from 'effect'
import { WebSession, webExtend, webRevoke, webSessions } from '../contracts.ts'

/**
 * The Browsers screen (the TUI half of the served UI's Settings › Sessions, beside `notre web sessions`): the browser
 * sessions `web.sessions` answers — who signed in, when they were last seen, when the session ends and whether an idle
 * window closes it — `e` extends the picked one by a day after a second press (`web.extend`) and `x` ends it after a
 * second press (`web.revoke`).
 *
 * Two presses because both change something a person cannot take back by pressing another key: an extension past the
 * server's ceiling reaches the kernel as `ApprovalRequired`, and the result view shows that refusal with its hint; a
 * revoked session's next call is refused, so the way back in is a fresh `notre web sign-in` link.
 *
 * A row carries what `web.sessions` answers and never a token: the schema has no field for one, and this screen reads
 * nothing the operation did not return.
 */

const Listed = Schema.Struct({ sessions: Schema.Array(WebSession) })

/** What a row's keys take: the session's id, which `web.extend` and `web.revoke` read. */
const RowKey = Schema.Struct({ id: Schema.String })

/** `2026-11-30 04:45` in UTC: the same moment for every reader, and as short as a row can afford. */
const moment = (when: number): string => new Date(when).toISOString().slice(0, 16).replace('T', ' ')

/** The device, as the browser named itself: a session from a client that sent no `User-Agent` says so. */
const deviceOf = (session: WebSession): string => session.userAgent ?? 'an unrecorded client'

/**
 * The columns a person acts on first, in the order they read: when the session ends, when idleness closes it, then when it
 * was last used and signed in. The first two fit a row at 80 columns, so the facts a key changes stay visible there.
 */
const detailOf = (session: WebSession): string =>
  [
    `ends ${moment(session.expiresAt)}`,
    session.paired ? 'paired, ends if unused' : session.idleAt === undefined ? 'no idle window' : `idle until ${moment(session.idleAt)}`,
    `last seen ${session.lastSeenAt === null ? 'never' : moment(session.lastSeenAt)}`,
    `signed in ${moment(session.createdAt)}`,
  ].join(' · ')

const rows = (output: Schema.Json): ReadonlyArray<ScreenRow> => {
  const sessions = ScreenSpecs.decode(Listed, output).sessions
  // No session at all: one row names how a browser signs in, instead of an empty list whose keys do nothing.
  if (sessions.length === 0)
    return [{ key: 'empty', label: 'No browsers signed in.', detail: 'Run notre web sign-in on the server to get a new link.', data: {} }]
  return sessions.map(session => ({
    key: `session:${session.id}`,
    label: `● ${deviceOf(session)}`,
    detail: detailOf(session),
    data: { id: session.id },
  }))
}

/** The id of the session a row names, or the reason this row names none: the empty row is not a session. */
const idOf = (row: ScreenRow): string => {
  if (row.key === 'empty') throw new Error('No browsers signed in. Run notre web sign-in on the server to get a new link.')
  return ScreenSpecs.decode(RowKey, row.data).id
}

/** What the extension answered: when the session ends now, measured from the press, never from the old expiry. */
const extendedText = (output: Schema.Json): string => {
  const session = ScreenSpecs.decode(WebSession, output)
  return `${deviceOf(session)} now ends ${moment(session.expiresAt)}`
}

const revokedText = (output: Schema.Json): string => {
  const session = ScreenSpecs.decode(WebSession, output)
  return `${deviceOf(session)} is signed out.\nIt will need a new link to sign in again: run notre web sign-in on the server.`
}

/** The browsers signed in to this installation's served page: `/browsers` lists them, `e` extends one by a day, `x` ends one. */
const browsersScreen: ScreenSpec = {
  id: 'browsers',
  title: 'Signed-in browsers',
  slash: 'browsers',
  load: { operation: webSessions.id, input: () => ({}) },
  when: model => model.channel === 'local' || (model.tools ?? []).some(tool => tool.operation === webSessions.id),
  rows,
  actions: [
    {
      key: 'e',
      label: 'Extend',
      operation: webExtend.id,
      // A day, the unit `notre web extend` defaults to: past the server's ceiling the kernel asks a person and says so.
      input: row => ({ id: idOf(row), days: 1 }),
      confirm: true,
      after: 'result',
      format: extendedText,
    },
    {
      key: 'x',
      label: 'Sign out',
      operation: webRevoke.id,
      input: row => ({ id: idOf(row), confirm: true }),
      confirm: true,
      after: 'result',
      format: revokedText,
    },
  ],
}

export default browsersScreen
