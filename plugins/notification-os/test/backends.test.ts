import { assert, describe, it } from '@effect/vitest'
import type { Participant } from '@notrecode/kernel/invocation'
import type { NotificationEvent } from '@notrecode/runtime-contracts/notifications'
import { clickedAction, DesktopAudience, invocationOf } from '../src/index.ts'

const owner: Participant = { id: 'owner', kind: 'human' }

const event: NotificationEvent = {
  schemaVersion: 1,
  eventId: 'e1',
  producer: 'web-app',
  kind: 'web.access-request',
  kindVersion: 1,
  occurredAt: 1,
  severity: 'blocking',
  audience: { _tag: 'Participant', participant: 'owner' },
  subject: { kind: 'web.access-request', id: 'RHEJ1-5Z8S8', label: 'work-jazz' },
  title: '-rf "quoted", [list]',
  body: 'never shown',
  payload: null,
  actions: [
    { id: 'approve', label: 'Approve', operation: 'web.approveAccess', fields: [], style: 'primary' },
    { id: 'deny', label: 'Deny, now', operation: 'web.denyAccess', fields: [], style: 'danger' },
  ],
  groupKey: 'g',
}

describe('OS notification adapters', () => {
  it('only the recipient’s own events of an allowed kind pop up', () => {
    const kinds = new Set(['web.access-request'])
    assert.isTrue(DesktopAudience.deliverable(event, owner, kinds))
    assert.isFalse(DesktopAudience.deliverable({ ...event, audience: { _tag: 'Participant', participant: 'bob' } }, owner, kinds))
    assert.isFalse(DesktopAudience.deliverable({ ...event, kind: 'runs.approval' }, owner, kinds))
  })

  it('terminal-notifier gets escaped values and comma-free buttons, and its stdout names the button', () => {
    const backend = { _tag: 'TerminalNotifier' as const, command: 'terminal-notifier' }
    const call = invocationOf(backend, { title: event.title, message: '[x]', actions: event.actions, timeoutMillis: 120_000 })
    assert.deepStrictEqual(call.args, ['-title', '\\-rf "quoted", [list]', '-message', '\\[x]', '-action', 'Approve,Deny  now', '-timeout', '120'])
    assert.strictEqual(clickedAction(backend, 'Deny  now\n', event.actions)?.id, 'deny')
    assert.isUndefined(clickedAction(backend, '@TIMEOUT', event.actions))
    assert.isUndefined(clickedAction(backend, '@ACTIONCLICKED', event.actions), 'a body click is not a decision')
  })

  it('osascript shows a plain notification with escaped AppleScript strings', () => {
    const call = invocationOf({ _tag: 'Osascript', command: 'osascript' }, { title: 'a "b"', message: 'c\\d\ne', actions: event.actions })
    assert.deepStrictEqual(call.args, ['-e', 'display notification "c\\\\d e" with title "a \\"b\\""'])
  })

  it('a routed inbox category’s sound becomes one AppleScript `sound name`, and a silent category passes none', () => {
    const loud = invocationOf({ _tag: 'Osascript', command: 'osascript' }, { title: 'Approval needed', message: 'ship it', actions: [], sound: 'Glass' })
    assert.deepStrictEqual(loud.args, ['-e', 'display notification "ship it" with title "Approval needed" sound name "Glass"'])
    const silent = invocationOf({ _tag: 'Osascript', command: 'osascript' }, { title: 'Approval needed', message: 'ship it', actions: [], sound: null })
    assert.notInclude(silent.args[1] ?? '', 'sound name')
    const notifier = invocationOf({ _tag: 'TerminalNotifier', command: 'terminal-notifier' }, { title: 't', message: 'm', actions: [], sound: 'Basso' })
    assert.deepStrictEqual(notifier.args, ['-title', 't', '-message', 'm', '-sound', 'Basso'])
  })

  it('a forward command gets the title and the message as whole arguments, substituted once', () => {
    const call = invocationOf(
      { _tag: 'Command', argv: ['ntfy', 'publish', 'topic', '{title} · {message}', '{message}'] },
      { title: '{message} -rf', message: 'work-jazz', actions: event.actions },
    )
    assert.deepStrictEqual(call, { command: 'ntfy', args: ['publish', 'topic', '{message} -rf · work-jazz', 'work-jazz'] })
    assert.isUndefined(clickedAction({ _tag: 'Command', argv: ['ntfy'] }, 'approve', event.actions), 'a forward command has no buttons')
  })

  it('notify-send ends options before the title and escapes body markup', () => {
    const call = invocationOf(
      { _tag: 'NotifySend', command: 'notify-send', actions: false },
      { title: '--help', message: '<b>x</b> & y', actions: event.actions },
    )
    assert.deepStrictEqual(call.args, ['--app-name=notrecode', '--urgency=critical', '--', '--help', '&lt;b&gt;x&lt;/b&gt; &amp; y'])
    assert.isUndefined(clickedAction({ _tag: 'NotifySend', command: 'notify-send', actions: true }, 'unknown', event.actions))
  })
})

describe('the desktop pops only its own person’s rows (PR #82 review follow-up)', () => {
  it('shows the owner’s row and nobody else’s, nor a namesake’s from a peer installation', () => {
    assert.isTrue(DesktopAudience.ownRow({ participant: { id: 'owner', kind: 'human', installation: null } }, owner))
    assert.isFalse(DesktopAudience.ownRow({ participant: { id: 'bob', kind: 'human', installation: null } }, owner))
    assert.isFalse(DesktopAudience.ownRow({ participant: { id: 'owner', kind: 'human', installation: 'did:key:zPeer' } }, owner))
    assert.isFalse(DesktopAudience.ownRow({ participant: { id: 'owner', kind: 'agent', installation: null } }, owner))
  })
})
