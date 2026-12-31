import { Command, Component, Subscription, UiSchema, type View } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule } from '@notrecode/web-plugin'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { isNotExposed, KernelClient } from '@notrecode/web-plugin/client'
import { describeError } from '@notrecode/web-plugin/errors'
import { panelClasses, PanelParts } from '@notrecode/web-plugin/panel'
import { Clock, Effect, Option, Schema } from 'effect'
import { type ClientSession, clientsDisconnect, clientsRevoke, ClientsView, HistorySession, serverClients, serverHistory } from '../contracts.ts'
import { followClients } from './follow-clients.ts'
import { age, plural, refusalOf, threadsOf } from './session-words.ts'

/**
 * The Clients panel (`server-clients.clients`): one row per device that spoke to this installation's server, the way
 * GitHub's Sessions, Google's "Your devices" and Tailscale's Machines list them. Devices connected now come first, with
 * what each one does in the threads it holds open; devices seen before follow, newest first, each session folded into
 * the row's count until the row is expanded. It follows `server.activity` (nothing while nothing changes), re-reads
 * `server.history` when a session closes, and stops asking when the caller may not reach it or this process serves no server, saying how to
 * recover. A live row disconnects its sessions or revokes the credential behind it, after a confirm (Host's End process).
 */

/** The most `server.history` answers: enough to fold a day of a reconnecting browser into its device. */
const historyLimit = 200
/** Sessions an expanded device lists, newest first. */
const sessionsShown = 50
const denied = 'Add "@admin" to server.expose for this token, or run notre server clients on the server.'

export const ClientsPanelMessage = UiSchema.TaggedEnum({
  Seen: { view: ClientsView, now: Schema.Number },
  HistorySeen: { sessions: Schema.Array(HistorySession) },
  Failed: { message: Schema.String },
  Refreshed: {},
  Toggled: { device: Schema.String },
  DisconnectClicked: { sessions: Schema.Array(Schema.String) },
  RevokeClicked: { device: Schema.String },
  RevokeCancelled: {},
  RevokeConfirmed: { session: Schema.String, self: Schema.Boolean },
  Acted: { notice: Schema.String },
  Noted: {},
})
type ClientsPanelMessage = typeof ClientsPanelMessage.Type

const failureOf = (error: unknown) => (isNotExposed(error) ? denied : describeError(error))

const activity = followClients<ClientsPanelMessage>({
  seen: ClientsPanelMessage.Seen,
  failed: error => ClientsPanelMessage.Failed({ message: failureOf(error) }),
})

/** One ask of `server.clients`: a person's refresh, and the read after their action. */
export class LoadLive extends Command.Service<LoadLive>()('server-clients-panel/LoadLive', {
  args: {},
  success: ClientsPanelMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () =>
        client.invoke(serverClients, {}).pipe(
          Effect.flatMap(view => Effect.map(Clock.currentTimeMillis, now => ClientsPanelMessage.Seen({ view, now }))),
          Effect.match({ onSuccess: seen => seen, onFailure: error => ClientsPanelMessage.Failed({ message: failureOf(error) }) }),
        )
    }),
  )
}

/** One ask of `server.history`: the rows past sessions left. */
export class LoadHistory extends Command.Service<LoadHistory>()('server-clients-panel/LoadHistory', {
  args: {},
  success: ClientsPanelMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () =>
        client.invoke(serverHistory, { limit: historyLimit }).pipe(
          Effect.match({
            onSuccess: history => ClientsPanelMessage.HistorySeen({ sessions: history.sessions }),
            onFailure: error => ClientsPanelMessage.Failed({ message: failureOf(error) }),
          }),
        )
    }),
  )
}

/** Ends each listed session; the notice says how many closed, or the first refusal in the server's words. */
export class Disconnect extends Command.Service<Disconnect>()('server-clients-panel/Disconnect', {
  args: { sessions: Schema.Array(Schema.String) },
  success: ClientsPanelMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ sessions }: { readonly sessions: ReadonlyArray<string> }) =>
        Effect.forEach(sessions, session => client.invoke(clientsDisconnect, { session }), { discard: true }).pipe(
          Effect.match({
            onSuccess: () => ClientsPanelMessage.Acted({ notice: sessions.length === 1 ? 'Disconnected.' : `Disconnected ${sessions.length} connections.` }),
            onFailure: error => ClientsPanelMessage.Acted({ notice: refusalOf(error) }),
          }),
        )
    }),
  )
}

/**
 * Revokes the credential behind one session, a paired device or a browser login: it is refused from now on and its
 * sessions close. `self` is the person's explicit confirm that this very browser signs out.
 */
export class Revoke extends Command.Service<Revoke>()('server-clients-panel/Revoke', {
  args: { session: Schema.String, self: Schema.Boolean },
  success: ClientsPanelMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return (args: { readonly session: string; readonly self: boolean }) =>
        client.invoke(clientsRevoke, args.self ? { session: args.session, confirm: true, self: true } : { session: args.session, confirm: true }).pipe(
          Effect.match({
            onSuccess: answer =>
              ClientsPanelMessage.Acted({
                notice:
                  answer.kind === 'login'
                    ? 'Sign-in revoked. Sign in again with a link from notre web sign-in.'
                    : 'Device revoked. Pair it again to let it back in.',
              }),
            onFailure: error => ClientsPanelMessage.Acted({ notice: refusalOf(error) }),
          }),
        )
    }),
  )
}

const InboxItems = Schema.decodeUnknownOption(Schema.Struct({ items: Schema.Array(Schema.Struct({ id: Schema.String })) }))

/**
 * Opening the panel is reading the "new device" notices its rail badge counts: they are marked read here, so the badge
 * clears the way an inbox row does. The inbox is optional: without it nothing happens.
 */
export class MarkNewDevicesRead extends Command.Service<MarkNewDevicesRead>()('server-clients-panel/MarkNewDevicesRead', {
  args: {},
  success: ClientsPanelMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () =>
        client.invokeById('inbox.list', { kind: 'server-clients.new', limit: 100 }, { readOnly: true }).pipe(
          Effect.flatMap(answer => {
            const ids = Option.match(InboxItems(answer), { onNone: () => [], onSome: inbox => inbox.items.map(item => item.id) })
            return ids.length === 0 ? Effect.void : Effect.asVoid(client.invokeById('inbox.markRead', { ids }))
          }),
          Effect.match({ onSuccess: () => ClientsPanelMessage.Noted(), onFailure: () => ClientsPanelMessage.Noted() }),
        )
    }),
  )
}

const ClientsPanelModel = Schema.Struct({
  live: Schema.NullOr(ClientsView),
  history: Schema.NullOr(Schema.Array(HistorySession)),
  /** When the last live answer arrived, so every age on a draw reads from one clock. */
  now: Schema.Number,
  error: Schema.NullOr(Schema.String),
  /** Device keys whose sessions this instance lists. */
  expanded: Schema.Array(Schema.String),
  /** The device whose Revoke… waits for its confirm, or null. */
  confirming: Schema.NullOr(Schema.String),
  /** A disconnect or revoke is on its way: the buttons wait for it. */
  busy: Schema.Boolean,
  /** What the last disconnect or revoke did, or why it did not. */
  notice: Schema.NullOr(Schema.String),
})
type ClientsPanelModel = typeof ClientsPanelModel.Type

/** A session of a device row: a live one as `server.clients` lists it, a past one with no calls in flight. */
interface DeviceSession extends HistorySession {
  readonly live: boolean
  readonly name: string | null
  readonly inFlight: ClientSession['inFlight']
  readonly self: boolean
  readonly login: string | null
}

interface Device {
  readonly key: string
  readonly sample: DeviceSession
  readonly sessions: ReadonlyArray<DeviceSession>
  readonly open: ReadonlyArray<DeviceSession>
  readonly live: boolean
  readonly self: boolean
  readonly since: number | null
  readonly lastSeen: number
  readonly calls: number
}

/** `MacIntel` → `Mac`: the friendly device name Google's device list shows, from what a browser reports. */
const platformName = (platform: string | undefined) => {
  if (platform === undefined || platform === '') return ''
  if (/iphone/iu.test(platform)) return 'iPhone'
  if (/ipad/iu.test(platform)) return 'iPad'
  if (/^mac|darwin/iu.test(platform)) return 'Mac'
  if (/^win/iu.test(platform)) return 'Windows'
  if (/android/iu.test(platform)) return 'Android'
  if (/linux/iu.test(platform)) return 'Linux'
  return platform
}

/**
 * An address a person should look at twice: neither loopback, a private LAN range, the tailnet's 100.64.0.0/10 nor a
 * relay channel. Tailscale's admin shows these the same way, as the one detail in another colour.
 */
const unexpectedAddress = (address: string | null) => {
  if (address === null || address.startsWith('relay:')) return false
  if (address === '::1' || address.startsWith('127.') || address.startsWith('::ffff:127.')) return false
  const ip = address.replace(/^::ffff:/u, '')
  const [a = Number.NaN, b = Number.NaN] = ip.split('.').map(Number)
  if (Number.isNaN(a) || Number.isNaN(b)) return !/^f[cd]|^fe80/iu.test(ip)
  return !(a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127))
}

/** One device: the sessions that share who, which client, from which machine. Keyed so a reconnect lands on the same row. */
const deviceKeyOf = (session: DeviceSession) =>
  [
    session.participant.id,
    session.client?.kind ?? session.transport,
    session.client?.name ?? '',
    platformName(session.client?.platform),
    session.client?.host ?? session.remoteAddress ?? '',
  ].join('|')

const liveSession = (session: ClientSession): DeviceSession => ({ ...session, live: true })
const pastSession = (session: HistorySession): DeviceSession => ({ ...session, live: false, name: null, inFlight: [], self: false, login: null })

/**
 * Folds the live answer and the history rows into devices: live sessions win over their own history row, devices with a
 * live session come first (the one holding this page on top), the rest newest first.
 */
const devicesOf = (options: { readonly live: ClientsView | null; readonly history: ReadonlyArray<HistorySession> | null }): ReadonlyArray<Device> => {
  const liveSessions = options.live?.clients ?? []
  const known = new Set(liveSessions.map(session => session.id))
  const grouped = new Map<string, Array<DeviceSession>>()
  for (const session of [...liveSessions.map(liveSession), ...(options.history ?? []).filter(each => !known.has(each.id)).map(pastSession)]) {
    const key = deviceKeyOf(session)
    grouped.set(key, [...(grouped.get(key) ?? []), session])
  }
  const lastOf = (session: DeviceSession) => session.closedAt ?? session.lastSeenAt
  return [...grouped.entries()]
    .flatMap(([key, all]) => {
      const sessions = all.toSorted((left, right) => right.openedAt - left.openedAt)
      const sample = all[0]
      if (sample === undefined) return []
      const open = sessions.filter(session => session.live)
      return [
        {
          key,
          sample,
          sessions,
          open,
          live: open.length > 0,
          self: open.some(session => session.self),
          since: open.length === 0 ? null : Math.min(...open.map(session => session.openedAt)),
          lastSeen: Math.max(...sessions.map(lastOf)),
          calls: sessions.reduce((sum, session) => sum + session.calls, 0),
        },
      ]
    })
    .toSorted((left, right) => Number(right.live) - Number(left.live) || Number(right.self) - Number(left.self) || right.lastSeen - left.lastSeen)
}

/**
 * What a person may do to a live device: disconnect its connections (never the one holding this page, which would only
 * dial again), and revoke the credential behind it: a paired device's, else a browser login's. The browser holding this
 * page revokes its own login only through a confirm that says it signs out. HTTP clients hold no connection to end.
 */
const actionsOf = (device: Device) => {
  const paired = device.open.find(session => session.via === 'device' && (session.remoteAddress ?? '').startsWith('relay:'))
  const login = device.open.find(session => session.login !== null)
  const revoke =
    paired !== undefined
      ? { session: paired.id, kind: 'device' as const, target: (paired.remoteAddress ?? '').slice('relay:'.length), self: false }
      : login !== undefined
        ? { session: login.id, kind: 'login' as const, target: login.login ?? '', self: device.self }
        : null
  return { disconnect: device.self ? [] : device.open.filter(session => session.transport !== 'http').map(session => session.id), revoke }
}

/** The words of a device row: a friendly name first, then who, where and how as the quiet line. */
const deviceText = (device: Device, now: number) => {
  const session = device.sample
  // A client that never said what it is (a script over HTTP, an old `notre`) is named by how it connects.
  const client = session.client?.name ?? session.client?.kind ?? `${session.transport === 'http' ? 'HTTP' : session.transport} client`
  const platform = platformName(session.client?.platform)
  const host = session.client?.host
  const named = host !== undefined ? `${client} on ${host}` : platform !== '' ? `${client} on ${platform}` : client
  const live = [
    device.open.length > 1 ? plural({ count: device.open.length, one: 'connection', many: 'connections' }) : '',
    device.sessions.length > device.open.length
      ? plural({ count: device.sessions.length - device.open.length, one: 'earlier session', many: 'earlier sessions' })
      : '',
  ]
    .filter(Boolean)
    .join(' · ')
  return {
    name: device.open.find(each => each.name !== null)?.name ?? named,
    who: session.participant.id === '' ? '' : `as ${session.participant.id}`,
    address: session.remoteAddress ?? 'unknown address',
    how: `${session.transport} via ${session.via}`,
    when: device.live ? `connected ${age(now - (device.since ?? now))}` : `last seen ${age(now - device.lastSeen)} ago`,
    count: device.live
      ? live
      : `${plural({ count: device.sessions.length, one: 'session', many: 'sessions' })} · ${plural({ count: device.calls, one: 'call', many: 'calls' })}`,
  }
}

const styles = {
  // Tailscale's Machines row: a status dot, the name over one quiet line, the time on the right.
  row: css.class({
    display: 'grid',
    gridTemplateColumns: '8px minmax(0, 1fr) auto',
    columnGap: 1.5,
    rowGap: 0.25,
    alignItems: 'baseline',
    paddingBlock: 1.25,
    paddingInline: 1,
    minWidth: 0,
    '& + &': { borderTopWidth: '1px', borderTopStyle: 'solid', borderTopColor: 'border' },
  }),
  live: css.class({ width: '8px', height: '8px', borderRadius: 'round', alignSelf: 'center', backgroundColor: 'success' }),
  gone: css.class({
    width: '8px',
    height: '8px',
    borderRadius: 'round',
    alignSelf: 'center',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'fg-subtle',
  }),
  name: css.class({ display: 'flex', alignItems: 'center', gap: 0.75, minWidth: 0, fontWeight: 'medium', overflowWrap: 'anywhere' }),
  when: css.class({ color: 'fg-subtle', fontSize: 'xs', whiteSpace: 'nowrap' }),
  meta: css.class({ gridColumn: '2 / 4', color: 'fg-muted', fontSize: 'xs', overflowWrap: 'anywhere' }),
  warn: css.class({ color: 'warning-ink' }),
  wide: css.class({ gridColumn: '2 / 4', minWidth: 0 }),
  threads: css.class({ display: 'flex', flexDirection: 'column', marginTop: 0.25, padding: 0, listStyle: 'none', minWidth: 0 }),
  thread: css.class({ display: 'flex', alignItems: 'center', gap: 1, minWidth: 0, fontSize: 'xs', minHeight: '20px' }),
  others: css.class({ display: 'flex', alignItems: 'center', minHeight: '20px', fontSize: 'xs', color: 'fg-subtle' }),
  watching: css.class({ flex: 'none', width: '6px', height: '6px', borderRadius: 'round', backgroundColor: 'fg-subtle' }),
  running: css.class({ flex: 'none', width: '6px', height: '6px', borderRadius: 'round', backgroundColor: 'accent' }),
  threadTitle: css.class({ flex: '1 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }),
  threadState: css.class({ flex: 'none', color: 'fg-subtle' }),
  actions: css.class({ gridColumn: '2 / 4', display: 'flex', flexWrap: 'wrap', gap: 1, marginTop: 0.5 }),
  // Host's End process confirm: one quiet danger strip under the row, its words first, Cancel and the act at the end.
  confirm: css.class({
    gridColumn: '1 / 4',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'flex-end',
    flexWrap: 'wrap',
    gap: 1,
    marginTop: 1,
    marginInline: '-1',
    marginBottom: '-1.25',
    paddingBlock: 1,
    paddingInline: 1,
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: 'border',
    backgroundColor: 'danger-subtle',
    color: 'danger-ink',
    fontSize: 'sm',
  }),
  confirmText: css.class({ marginInlineEnd: 'auto', minWidth: 0, overflowWrap: 'anywhere' }),
  sessions: css.class({
    display: 'flex',
    flexDirection: 'column',
    marginTop: 0.5,
    paddingInlineStart: '10px',
    listStyle: 'none',
    borderInlineStartWidth: '1px',
    borderInlineStartStyle: 'solid',
    borderInlineStartColor: 'border',
  }),
  session: css.class({ display: 'flex', flexWrap: 'wrap', columnGap: 1, color: 'fg-muted', fontSize: 'xs', $raw: { lineHeight: '20px' } }),
}

const started: ClientsPanelModel = { live: null, history: null, now: 0, error: null, expanded: [], confirming: null, busy: false, notice: null }

const liveIds = (view: ClientsView | null) => new Set(view === null ? [] : view.clients.map(session => session.id))

const ClientsPanelDef = Html.component({ name: 'ServerClientsPanel', model: ClientsPanelModel, message: ClientsPanelMessage, events: IslandEvents })

export const ClientsPanelNoDeps = ClientsPanelDef.make({
  init: $ => $.set(started).run(LoadHistory.make(), MarkNewDevicesRead.make()),
  // A refused or failed follow shows its error; Refresh clears it, which follows again.
  subscriptions: ({ model }) => [model.error === null && Subscription.make('activity', activity)],
  update: {
    Seen: ($, { view, now }) => {
      // A session that closed since the last answer left a history row: read it so the device's count follows.
      const before = liveIds($.model.live)
      const after = liveIds(view)
      const closed = $.model.live !== null && [...before].some(id => !after.has(id))
      const next = $.evolve({ live: view, now, error: null })
      return closed ? next.run(LoadHistory.make()) : next
    },
    HistorySeen: ($, { sessions }) => $.evolve({ history: sessions, error: null }),
    Failed: ($, { message }) => $.evolve({ error: message }),
    Refreshed: $ => $.evolve({ error: null }).run(LoadLive.make(), LoadHistory.make()),
    Toggled: ($, { device }) =>
      $.evolve({ expanded: $.model.expanded.includes(device) ? $.model.expanded.filter(key => key !== device) : [...$.model.expanded, device] }),
    DisconnectClicked: ($, { sessions }) => ($.model.busy ? $ : $.evolve({ busy: true, notice: null }).run(Disconnect.make({ sessions }))),
    RevokeClicked: ($, { device }) => $.evolve({ confirming: device, notice: null }),
    RevokeCancelled: $ => $.evolve({ confirming: null }),
    RevokeConfirmed: ($, { session, self }) => ($.model.busy ? $ : $.evolve({ busy: true }).run(Revoke.make({ session, self }))),
    Acted: ($, { notice }) => $.evolve({ busy: false, confirming: null, notice }).run(LoadLive.make(), LoadHistory.make()),
    Noted: $ => $,
  },
  view: (h, model) => {
    const header = PanelParts.header(h, {
      title: 'Clients',
      subtitle: 'Devices connected to this installation\u2019s server, and the ones seen before.',
      actions: [h.button.attr('type', 'button').class(buttonClasses.secondarySm).on('click', ClientsPanelMessage.Refreshed()).children('Refresh')],
    })
    const page = (...children: View.Children<ClientsPanelMessage>) =>
      h.div
        .attr('data-panel-page', '')
        .attr('data-server-clients-panel', '')
        .class(panelClasses.pageLane)
        .children(header, ...children)

    if (model.error !== null) return page(h.div.attr('data-server-clients-state', 'error').children(PanelParts.error(h, { message: model.error })))
    const live = model.live
    if (live === null) return page(PanelParts.loading(h, { label: 'Loading clients…' }))
    if (!live.serving && (model.history === null || model.history.length === 0))
      return page(PanelParts.empty(h, { title: 'No server runs in this process', text: live.hint ?? undefined, marker: 'data-server-clients-no-server' }))

    const devices = devicesOf({ live: live.serving ? live : null, history: model.history })
    const now = devices.filter(device => device.live)
    const before = devices.filter(device => !device.live)

    const threadRows = (device: Device) => {
      const held = threadsOf({ calls: device.open.flatMap(session => session.inFlight), titles: live.threadTitles })
      if (held.threads.length === 0 && held.others === 0) return false
      return h.div.class(styles.wide).children(
        h.ul
          .attr('aria-label', 'Threads open')
          .class(styles.threads)
          .children(
            held.threads.map(thread =>
              h.li
                .key(thread.id)
                .attr('data-call-thread', thread.id)
                .class(styles.thread)
                .children(
                  h.span.attr('aria-hidden', 'true').class(thread.running ? styles.running : styles.watching),
                  h.span.class(styles.threadTitle).attr('data-tip', thread.title).attr('data-tip-when', 'cut').children(thread.title),
                  h.span.class(styles.threadState).children(thread.running ? 'Running a turn' : 'Watching'),
                ),
            ),
            held.others > 0 && h.li.class(styles.others).children(plural({ count: held.others, one: 'live update', many: 'live updates' })),
          ),
      )
    }

    const sessionRows = (device: Device, count: string) => {
      if (count === '') return false
      const open = model.expanded.includes(device.key)
      const shown = device.sessions.slice(0, sessionsShown)
      return h.div.class(styles.wide).children(
        h.button
          .attr('type', 'button')
          .attr('aria-expanded', open ? 'true' : 'false')
          .attr('data-device-toggle', device.key)
          .on('click', ClientsPanelMessage.Toggled({ device: device.key }))
          .class(buttonClasses.ghostSm)
          .children(`${open ? '▾' : '▸'} ${count}`),
        open &&
          h.ul
            .attr('aria-label', 'Sessions')
            .class(styles.sessions)
            .children(
              shown.map(session =>
                h.li
                  .key(session.id)
                  .attr('data-server-session', session.id)
                  .class(styles.session)
                  .children(
                    [
                      `opened ${age(model.now - session.openedAt)} ago`,
                      session.live ? 'open' : `lasted ${age((session.closedAt ?? session.lastSeenAt) - session.openedAt)}`,
                      plural({ count: session.calls, one: 'call', many: 'calls' }),
                    ].join(' · '),
                  ),
              ),
              device.sessions.length > shown.length &&
                h.li.class(styles.session).children(`${device.sessions.length - shown.length} older · notre server history`),
            ),
      )
    }

    const actionRows = (device: Device, name: string) => {
      const actions = actionsOf(device)
      if (!device.live || (actions.disconnect.length === 0 && actions.revoke === null)) return []
      const buttons = h.div.class(styles.actions).children(
        actions.disconnect.length > 0 &&
          h.button
            .attr('type', 'button')
            .attr('data-client-disconnect', '')
            .attr('data-tip', 'Close its connections now; it may connect again')
            .disabled(model.busy)
            .on('click', ClientsPanelMessage.DisconnectClicked({ sessions: actions.disconnect }))
            .class(buttonClasses.secondarySm)
            .children('Disconnect'),
        actions.revoke !== null &&
          h.button
            .attr('type', 'button')
            .attr('data-client-revoke', '')
            .attr('aria-haspopup', 'dialog')
            .disabled(model.busy)
            .on('click', ClientsPanelMessage.RevokeClicked({ device: device.key }))
            .class(buttonClasses.dangerGhost)
            .children('Revoke…'),
      )
      const revoke = actions.revoke
      if (revoke === null || model.confirming !== device.key) return [buttons]
      const words =
        revoke.kind === 'device'
          ? { ask: `Revoke ${name} (${revoke.target})? Its token stops working and its sessions close; pair it again to restore access.`, act: 'Revoke device' }
          : revoke.self
            ? { ask: `${name} is the browser you are using: revoking its sign-in signs it out here.`, act: 'Sign out this browser' }
            : {
                ask: `Revoke the sign-in of ${name}? It signs it out and closes its sessions; a new link from notre web sign-in lets it back in.`,
                act: 'Revoke sign-in',
              }
      return [
        buttons,
        h.div
          .attr('role', 'alertdialog')
          .attr('aria-label', `Revoke ${name}?`)
          .attr('data-client-revoke-confirm', '')
          .class(styles.confirm)
          .children(
            h.span.class(styles.confirmText).children(words.ask),
            h.button
              .attr('type', 'button')
              .attr('data-client-revoke-cancel', '')
              .on('click', ClientsPanelMessage.RevokeCancelled())
              .class(buttonClasses.secondarySm)
              .children('Cancel'),
            h.button
              .attr('type', 'button')
              .attr('data-client-revoke-button', '')
              .disabled(model.busy)
              .on('click', ClientsPanelMessage.RevokeConfirmed({ session: revoke.session, self: revoke.self }))
              .class(buttonClasses.danger)
              .children(words.act),
          ),
      ]
    }

    const deviceRow = (device: Device) => {
      const text = deviceText(device, model.now)
      const warn = unexpectedAddress(device.sample.remoteAddress)
      return h.li
        .key(device.key)
        .attr('data-server-device', device.key)
        .class(styles.row)
        .children(
          h.span.attr('aria-hidden', 'true').class(device.live ? styles.live : styles.gone),
          h.span.class(styles.name).children(h.span.children(text.name), device.self && h.span.class(panelClasses.chip).children('This browser')),
          h.span.class(styles.when).children(text.when),
          h.span
            .class(styles.meta)
            .children(
              text.who !== '' && h.span.children(`${text.who} · `),
              warn
                ? h.span
                    .class(styles.warn)
                    .attr('data-address-warning', '')
                    .attr('data-tip', 'Not a private, tailnet or loopback address')
                    .children(text.address)
                : h.span.children(text.address),
              h.span.children(` · ${text.how}`),
            ),
          threadRows(device),
          sessionRows(device, text.count),
          actionRows(device, text.name),
        )
    }

    const group = (options: { readonly name: string; readonly label: string; readonly devices: ReadonlyArray<Device> }) =>
      h.section
        .attr('data-device-group', options.name)
        .attr('aria-label', options.label)
        .class(panelClasses.section)
        .children(
          h.h2.class(panelClasses.sectionTitle).children(`${options.label} · ${options.devices.length}`),
          h.ul.class(panelClasses.list).children(options.devices.map(deviceRow)),
        )

    const count = [
      live.serving ? `${plural({ count: now.length, one: 'device', many: 'devices' })} connected` : 'No server runs in this process',
      live.activeTurns > 0 ? `${plural({ count: live.activeTurns, one: 'turn', many: 'turns' })} running` : '',
    ]
      .filter(Boolean)
      .join(' · ')

    return page(
      h.p.attr('data-server-clients-state', 'count').class(panelClasses.note).children(count),
      now.length === 0 && before.length === 0 && PanelParts.empty(h, { title: 'Nobody connected yet', marker: 'data-server-clients-empty' }),
      model.notice !== null && h.p.attr('role', 'status').attr('data-client-action-notice', '').class(panelClasses.notice).children(model.notice),
      now.length > 0 && group({ name: 'live', label: 'Connected now', devices: now }),
      before.length > 0 && group({ name: 'recent', label: 'Seen before', devices: before }),
    )
  },
})

export const ClientsPanel = ClientsPanelNoDeps.pipe(
  Component.provide([LoadLive.layer, LoadHistory.layer, Disconnect.layer, Revoke.layer, MarkNewDevicesRead.layer]),
)

export default { component: ClientsPanel, events: IslandEvents } satisfies IslandModule
