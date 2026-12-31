import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import type { ClientSession, ClientsView, HistorySession } from '../src/contracts.ts'
import { ClientsPanelMessage, ClientsPanelNoDeps, Disconnect, LoadHistory, LoadLive, MarkNewDevicesRead, Revoke } from '../src/ui/clients-panel.ts'

/**
 * The Clients panel (`server-clients.clients`): one row per device, the way GitHub's Sessions, Google's "Your devices"
 * and Tailscale's Machines list them. Live devices first with what they do in their threads, past sessions folded into
 * a device's count until it is expanded, Disconnect and Revoke… (after a confirm) on a live row, and two panels that
 * expand and confirm on their own (writing plugins, rule 7).
 */

const now = 1_766_000_000_000
const hour = 3_600_000

const session = (over: Partial<ClientSession> & Pick<ClientSession, 'id'>): ClientSession => ({
  transport: 'relay',
  participant: { id: 'alice', kind: 'human', installation: null },
  via: 'device',
  client: { kind: 'web', name: 'NOTREcode web', host: 'mac-studio' },
  name: null,
  remoteAddress: 'relay:did:a',
  remote: true,
  openedAt: now - hour,
  lastSeenAt: now,
  closedAt: null,
  calls: 4,
  inFlight: [],
  self: false,
  login: null,
  ...over,
})

const past = (id: string, openedAt: number): HistorySession => ({
  id,
  transport: 'websocket',
  participant: { id: 'alice', kind: 'human', installation: null },
  via: 'token',
  client: { kind: 'web', name: 'NOTREcode web', platform: 'iPhone' },
  remoteAddress: '100.64.0.23',
  remote: true,
  openedAt,
  lastSeenAt: openedAt + 60_000,
  closedAt: openedAt + 60_000,
  calls: 2,
})

const view = (over: Partial<ClientsView> = {}): ClientsView => ({
  serving: true,
  hint: null,
  clients: [],
  remote: 0,
  activeTurns: 0,
  threadTitles: {},
  ...over,
})

/** A paired Mac running a turn, a paired build box, a CLI on a server token, and this browser on its login. */
const live = view({
  clients: [
    session({ id: 'relay-a', inFlight: [{ requestId: 's1', operation: 'agent.run', kind: 'invoke', thread: 't1', since: now }] }),
    session({
      id: 'relay-b',
      participant: { id: 'bob', kind: 'human', installation: null },
      client: { kind: 'cli', name: 'notre', host: 'worker-a' },
      remoteAddress: 'relay:did:b',
    }),
    session({ id: 'c7', transport: 'websocket', via: 'token', client: { kind: 'cli', name: 'notre', host: 'laptop' }, remoteAddress: '100.64.0.7' }),
    session({
      id: 'here',
      transport: 'websocket',
      via: 'token',
      client: { kind: 'web', name: 'NOTREcode web', host: 'mac' },
      remoteAddress: '127.0.0.1',
      remote: false,
      self: true,
      login: 'web-mac',
    }),
  ],
  remote: 3,
  activeTurns: 1,
  threadTitles: { t1: 'Fix the login redirect' },
})

/** Five one-minute sockets a phone left behind, and the row this browser's own live session already wrote. */
const history: ReadonlyArray<HistorySession> = [
  ...['p1', 'p2', 'p3', 'p4', 'p5'].map((id, index) => past(id, now - (index + 2) * hour)),
  { ...past('here', now - hour), client: { kind: 'web', name: 'NOTREcode web', host: 'mac' }, remoteAddress: '127.0.0.1', closedAt: null },
]

const device = (key: string) => Locator.attr('data-server-device', key)
const phone = 'alice|web|NOTREcode web|iPhone|100.64.0.23'
const studio = 'alice|web|NOTREcode web||mac-studio'
const buildBox = 'bob|cli|notre||worker-a'
const laptop = 'alice|cli|notre||laptop'
const browser = 'alice|web|NOTREcode web||mac'
const confirm = Locator.attr('data-client-revoke-confirm', '')

/** A panel after its first reads and the first answer of `server.activity`. */
const loaded = (answer: ClientsView = live, sessions: ReadonlyArray<HistorySession> = history) =>
  HtmlScene.start(ClientsPanelNoDeps, {})
    .resolve(MarkNewDevicesRead, ClientsPanelMessage.Noted())
    .subscription('activity', ClientsPanelMessage.Seen({ view: answer, now }))
    .resolve(LoadHistory, ClientsPanelMessage.HistorySeen({ sessions }))

describe('the Clients panel', () => {
  it('follows the live list, reads the history and marks the new-device notices read, drawing a loading state meanwhile', () => {
    const s = HtmlScene.start(ClientsPanelNoDeps, {})
    assert.include(s.subscriptions, 'activity')
    s.expectHas(LoadHistory.make())
    s.expectHas(MarkNewDevicesRead.make())
    s.expect(Locator.attr('data-panel-loading', '')).toExist()
  })

  it('asks nothing more while nothing changes; Refresh reads the live list and the history again', () => {
    const s = loaded()
    s.expectNone()
    s.click(Locator.text('Refresh'))
    s.expectHas(LoadLive.make())
    s.expectHas(LoadHistory.make())
  })

  it('lists one row per device, live first, and folds the closed sessions of one phone into a count', () => {
    const s = loaded()
    s.expect(Locator.attr('data-server-clients-state', 'count')).toHaveText('4 devices connected · 1 turn running')
    s.expect(Locator.inside(Locator.attr('data-device-group', 'live'), Locator.attr('data-server-device'))).toHaveCount(4)
    s.expect(Locator.inside(Locator.attr('data-device-group', 'recent'), Locator.attr('data-server-device'))).toHaveCount(1)
    s.expect(Locator.inside(device(phone), Locator.text('NOTREcode web on iPhone'))).toExist()
    s.expect(Locator.inside(device(phone), Locator.attr('data-device-toggle', phone))).toHaveText('▸ 5 sessions · 10 calls')
    s.expect(Locator.attr('data-server-session')).toHaveCount(0)
    // What a live device does, in words; the browser holding this page carries its badge.
    s.expect(Locator.inside(device(studio), Locator.attr('data-call-thread', 't1'))).toHaveText('Fix the login redirectRunning a turn')
    s.expect(Locator.inside(device(browser), Locator.text('This browser'))).toExist()
    // A public address is the one detail drawn in another colour; a tailnet address is not.
    s.expect(Locator.attr('data-address-warning')).toHaveCount(0)
  })

  it('two panels expand on their own: one lists the phone’s sessions, the other stays folded', () => {
    const one = loaded()
    const two = loaded()
    one.click(Locator.attr('data-device-toggle', phone))
    one.expect(Locator.inside(device(phone), Locator.attr('data-server-session'))).toHaveCount(5)
    one.expect(Locator.attr('data-device-toggle', phone)).toHaveAttribute('aria-expanded', 'true')
    two.expect(Locator.attr('data-server-session')).toHaveCount(0)
    two.expect(Locator.attr('data-device-toggle', phone)).toHaveAttribute('aria-expanded', 'false')
    two.click(Locator.inside(device(buildBox), Locator.attr('data-client-revoke', '')))
    two.expect(confirm).toExist()
    one.expect(confirm).toBeAbsent()
  })

  it('disconnects a CLI on a server token, which has nothing to revoke, and says what it did', () => {
    const s = loaded()
    s.expect(Locator.inside(device(laptop), Locator.attr('data-client-revoke', ''))).toBeAbsent()
    s.click(Locator.inside(device(laptop), Locator.attr('data-client-disconnect', '')))
    s.expectHas(Disconnect.make({ sessions: ['c7'] }))
    s.resolve(Disconnect, ClientsPanelMessage.Acted({ notice: 'Disconnected.' }))
    s.expect(Locator.attr('data-client-action-notice', '')).toHaveText('Disconnected.')
    s.expectHas(LoadHistory.make())
  })

  it('asks in an alert dialog before revoking a paired device, and Cancel revokes nothing', () => {
    const s = loaded()
    s.click(Locator.inside(device(buildBox), Locator.attr('data-client-revoke', '')))
    s.expect(confirm).toHaveAttribute('role', 'alertdialog')
    s.expect(
      Locator.inside(
        confirm,
        Locator.text('Revoke notre on worker-a (did:b)? Its token stops working and its sessions close; pair it again to restore access.'),
      ),
    ).toExist()
    s.click(Locator.attr('data-client-revoke-cancel', ''))
    s.expect(confirm).toBeAbsent()
    s.click(Locator.inside(device(buildBox), Locator.attr('data-client-revoke', '')))
    s.click(Locator.attr('data-client-revoke-button', ''))
    s.expectHas(Revoke.make({ session: 'relay-b', self: false }))
    s.resolve(Revoke, ClientsPanelMessage.Acted({ notice: 'Device revoked. Pair it again to let it back in.' }))
    s.expect(confirm).toBeAbsent()
    s.expect(Locator.attr('data-client-action-notice', '')).toHaveText('Device revoked. Pair it again to let it back in.')
  })

  it('signs this browser out only through its own confirm, and never offers to disconnect it', () => {
    const s = loaded()
    s.expect(Locator.inside(device(browser), Locator.attr('data-client-disconnect', ''))).toBeAbsent()
    s.click(Locator.inside(device(browser), Locator.attr('data-client-revoke', '')))
    s.expect(Locator.attr('data-client-revoke-button', '')).toHaveText('Sign out this browser')
    s.click(Locator.attr('data-client-revoke-button', ''))
    s.expectHas(Revoke.make({ session: 'here', self: true }))
    s.resolve(Revoke, ClientsPanelMessage.Acted({ notice: 'Login revoked. Sign in again with a link from notre web sign-in.' }))
  })

  it('says how to recover when the read is refused, instead of an empty list', () => {
    const s = HtmlScene.start(ClientsPanelNoDeps, {})
      .resolve(MarkNewDevicesRead, ClientsPanelMessage.Noted())
      .subscription(
        'activity',
        ClientsPanelMessage.Failed({ message: 'Add "@admin" to server.expose for this token, or run notre server clients on the server.' }),
      )
    s.expect(Locator.attr('data-server-clients-state', 'error')).toHaveText(
      'Add "@admin" to server.expose for this token, or run notre server clients on the server.',
    )
  })

  it('names the command that reaches a server when this process serves none and none ever connected', () => {
    const s = loaded(view({ serving: false, hint: 'No server runs in this process; start it with notre serve' }), [])
    s.expect(Locator.attr('data-server-clients-no-server', '')).toExist()
    s.expect(Locator.text('No server runs in this process; start it with notre serve')).toExist()
    s.expect(Locator.attr('data-server-device')).toHaveCount(0)
  })
})
