import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { Popover, PopoverEvents } from '@effect/ui-kit'
import { assert, describe, it } from '@effect/vitest'
import { IslandEvents } from '@notrecode/web-plugin'
import type { ClientSession, ClientsView } from '../src/contracts.ts'
import { ClientsChipMessage, ClientsChipNoDeps, RenameSelf, RetryLater, SelectRenameField } from '../src/ui/clients-chip.ts'

/**
 * The status-bar chip (`statusbar.items`): "2 remote clients · 1 turn running" while someone else is connected or a turn
 * runs, nothing otherwise, and nothing for good once the caller may not ask or no server runs here. A press opens the
 * kit's popover: who is connected and what each one runs, a thread opened from its row, the Clients panel from the foot,
 * and the row of this page renamed in place (`clients.rename`).
 */

const now = 1_766_000_000_000

const session = (over: Partial<ClientSession> & Pick<ClientSession, 'id'>): ClientSession => ({
  transport: 'relay',
  participant: { id: 'alice', kind: 'human', installation: null },
  via: 'device',
  client: { kind: 'web', name: 'NOTREcode web', host: 'mac-studio' },
  name: null,
  remoteAddress: 'relay:did:a',
  remote: true,
  openedAt: now - 90_000,
  lastSeenAt: now,
  closedAt: null,
  calls: 4,
  inFlight: [],
  self: false,
  login: null,
  ...over,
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

/** Two remote sessions (one runs a turn in `t1`, one watches a thread the caller may not read) and this page, on loopback. */
const busy = view({
  clients: [
    session({
      id: 'relay-a',
      inFlight: [
        { requestId: 's1', operation: 'agent.run', kind: 'invoke', thread: 't1', since: now },
        { requestId: 's2', operation: 'runs.watch', kind: 'stream', thread: null, since: now },
      ],
    }),
    session({
      id: 'relay-b',
      participant: { id: 'bob', kind: 'human', installation: null },
      client: { kind: 'cli', name: 'notre', host: 'worker-a' },
      remoteAddress: 'relay:did:b',
      inFlight: [{ requestId: 'w1', operation: 'messages.watch', kind: 'stream', thread: 'gone1234-0000', since: now }],
    }),
    session({
      id: 'page',
      transport: 'websocket',
      via: 'token',
      client: { kind: 'web', name: 'NOTREcode web' },
      remoteAddress: '127.0.0.1',
      remote: false,
      self: true,
      login: 'web-mac',
    }),
  ],
  remote: 2,
  activeTurns: 1,
  threadTitles: { t1: 'Fix the login redirect' },
})

const chip = Locator.attr('data-server-clients', 'chip')
const hidden = Locator.attr('data-server-clients', 'hidden')
const list = Locator.attr('data-server-clients-list', '')
const row = (id: string) => Locator.attr('data-server-client', id)
const pressed = PopoverEvents.RequestedOpen({ triggerId: 'server-clients-chip', reason: 'trigger-press' })

/** The chip after one answer of `server.activity` with the popover open. */
const opened = () =>
  HtmlScene.start(ClientsChipNoDeps, {})
    .subscription('activity', ClientsChipMessage.Seen({ view: busy, now }))
    .childEmit(Popover, 'server-clients-list', pressed)

describe('the connected-clients chip', () => {
  it('follows server.activity with no timer, and stays hidden with nothing remote or running', () => {
    const s = HtmlScene.start(ClientsChipNoDeps, {})
    // An idle page asks nothing: the follow sends an answer only when a session or a call opens or closes.
    s.expectNone()
    assert.include(s.subscriptions, 'activity')
    s.subscription('activity', ClientsChipMessage.Seen({ view: view({ clients: [session({ id: 'page', remote: false, remoteAddress: '127.0.0.1' })] }), now }))
    s.expect(hidden).toExist()
    s.expect(chip).toBeAbsent()
    s.expectNone()
  })

  it('says "2 remote clients · 1 turn running" and names every session on its tip', () => {
    const s = HtmlScene.start(ClientsChipNoDeps, {})
    s.subscription('activity', ClientsChipMessage.Seen({ view: busy, now }))
    s.expect(chip).toHaveText('2 remote clients · 1 turn running')
    s.expect(Locator.attr('id', 'server-clients-chip')).toHaveAttribute(
      'data-tip',
      'NOTREcode web on mac-studio, notre on worker-a, NOTREcode web on 127.0.0.1',
    )
    s.expect(list).toBeAbsent()
  })

  it('lists each session with the threads it holds by title, a short id for one it may not read, and its other live updates counted', () => {
    const s = opened()
    s.expect(list).toExist()
    s.expect(Locator.attr('data-server-client')).toHaveCount(3)
    s.expect(Locator.inside(row('relay-a'), Locator.attr('data-call-thread', 't1'))).toHaveText('Fix the login redirectRunning a turn')
    s.expect(Locator.inside(row('relay-a'), Locator.attr('data-live-updates', '1'))).toHaveText('1 live update')
    s.expect(Locator.inside(row('relay-b'), Locator.attr('data-call-thread', 'gone1234-0000'))).toHaveText('gone1234Watching')
    // What a session does, in words: never the operation names its calls carry.
    s.expect(Locator.text('agent.run')).toBeAbsent()
    s.expect(Locator.inside(row('page'), Locator.text('This page'))).toExist()
    // Open, the list shows each session's calls; closed, the chip follows sessions and turns only.
    assert.include(s.subscriptions, 'activity-calls')
    assert.notInclude(s.subscriptions, 'activity')
  })

  it('opens a thread from its row and the Clients panel from the foot, closing the list each time', () => {
    const s = opened()
    s.click(Locator.attr('data-open-thread', 't1'))
    s.emitted(IslandEvents.OpenPanel({ kind: 'thread', params: { threadId: 't1' } }))
    s.expect(list).toBeAbsent()
    s.childEmit(Popover, 'server-clients-list', pressed)
    s.click(Locator.attr('data-open-clients-panel', ''))
    s.emitted(IslandEvents.OpenPanel({ kind: 'server-clients.clients', params: {} }))
    s.expect(list).toBeAbsent()
  })

  it('closes when the kit asks (the chip again, a press outside, Escape)', () => {
    const s = opened()
    s.expect(list).toExist()
    s.childEmit(Popover, 'server-clients-list', PopoverEvents.RequestedClose({ reason: 'escape-key' }))
    s.expect(list).toBeAbsent()
  })

  it('hides for good, following nothing, when the token may not ask or no server runs here', () => {
    const refused = HtmlScene.start(ClientsChipNoDeps, {})
    refused.subscription('activity', ClientsChipMessage.Failed({ denied: true }))
    refused.expect(Locator.attr('role', 'status')).toHaveAttribute('data-server-clients', 'hidden')
    refused.expectNone()
    assert.deepStrictEqual(refused.subscriptions, [])

    const idle = HtmlScene.start(ClientsChipNoDeps, {})
    idle.subscription('activity', ClientsChipMessage.Seen({ view: view({ serving: false, hint: 'No server runs in this process' }), now }))
    idle.expect(Locator.attr('role', 'status')).toHaveAttribute('data-server-clients', 'hidden')
    idle.expectNone()
    assert.deepStrictEqual(idle.subscriptions, [])
  })

  it('follows again after a pause when the follow fails for any other reason', () => {
    const s = HtmlScene.start(ClientsChipNoDeps, {})
    s.subscription('activity', ClientsChipMessage.Failed({ denied: false }))
    s.expect(hidden).toExist()
    assert.deepStrictEqual(s.subscriptions, [])
    s.resolve(RetryLater, ClientsChipMessage.Retried())
    assert.include(s.subscriptions, 'activity')
  })

  it('renames the row of this page in place: Escape leaves it, Enter keeps the new name on the server', () => {
    const s = opened()
    s.expect(Locator.inside(row('relay-a'), Locator.attr('data-rename-self', ''))).toBeAbsent()
    s.click(Locator.inside(row('page'), Locator.attr('data-rename-self', '')))
    s.expectMount(SelectRenameField({}))
    s.type(Locator.attr('data-rename-field', ''), 'Typo')
    s.keydown(Locator.attr('data-rename-field', ''), 'Escape')
    s.expect(Locator.attr('data-rename-field', '')).toBeAbsent()
    s.expect(Locator.text('Typo')).toBeAbsent()

    s.click(Locator.inside(row('page'), Locator.attr('data-rename-self', '')))
    s.expect(Locator.attr('data-rename-field', '')).toHaveValue('NOTREcode web')
    s.expectMount(SelectRenameField({}))
    s.type(Locator.attr('data-rename-field', ''), '  Alex’s phone ')
    s.keydown(Locator.attr('data-rename-field', ''), 'Enter')
    s.expectHas(RenameSelf.make({ name: 'Alex’s phone' }))
    s.resolve(RenameSelf, ClientsChipMessage.Renamed({ session: 'page', name: 'Alex’s phone' }))
    s.expect(Locator.attr('data-rename-field', '')).toBeAbsent()
    s.expect(Locator.inside(row('page'), Locator.text('Alex’s phone'))).toExist()
  })

  it('says why a rename was refused, in the server’s words, and an empty name goes back to what the client reports', () => {
    const s = opened()
    s.click(Locator.inside(row('page'), Locator.attr('data-rename-self', '')))
    s.expectMount(SelectRenameField({}))
    s.type(Locator.attr('data-rename-field', ''), '   ')
    s.keydown(Locator.attr('data-rename-field', ''), 'Enter')
    s.expectHas(RenameSelf.make({ name: null }))
    s.resolve(RenameSelf, ClientsChipMessage.RenameFailed({ message: 'this call comes from no session this server tracks. Rename from the page.' }))
    s.expect(Locator.attr('data-rename-error', '')).toHaveText('this call comes from no session this server tracks. Rename from the page.')
    s.expect(Locator.attr('data-rename-field', '')).toExist()
  })
})
