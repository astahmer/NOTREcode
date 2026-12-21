import { assert, describe, it } from '@effect/vitest'
import { renderOutput } from '@notrecode/runtime-contracts/render'
import { desktopNotifierAdvice, type SharingStatus } from '../src/contracts.ts'
import { sharingStatusRender } from '../src/plugin.ts'

/**
 * `notre sharing status` names the macOS desktop notifier (M62): on a shared Mac the owner decides a browser's sign-in
 * request, and the popup that lets them do it is an opt-in plugin, off until they turn it on. It is listed only where it
 * applies, so a Linux installation's status is exactly what it was. Its note promises only what turning it on changes:
 * the notifier pops `web.access-request` alone by default, so a join request stays in the inbox either way.
 */

const entry = { id: 'notification-os', name: 'OS notifications', description: 'OS notifications with one-click Approve / Deny.' }

const solo: SharingStatus = {
  on: false,
  reason: 'solo',
  summary: 'Solo: only you use this installation',
  adds: [],
  mode: 'solo',
  profile: null,
  holds: [],
}

const lines = (status: SharingStatus) => (renderOutput({ spec: sharingStatusRender, output: status, now: 0 })?.lines ?? []).map(line => line.text)

describe('the desktop notifier in sharing.status (M62)', () => {
  it('lists the notifier on macOS while it is off, with the command that turns it on', () => {
    assert.deepStrictEqual(desktopNotifierAdvice({ platform: 'darwin', entry, enabled: false }), [
      {
        id: 'notification-os',
        name: 'OS notifications',
        note: 'a browser’s sign-in request reaches the inbox only, not a macOS notification',
        command: 'notre plugins enable notification-os',
      },
    ])
  })

  it('lists nothing on Linux, once it is on, or when this build does not ship it', () => {
    assert.deepStrictEqual(desktopNotifierAdvice({ platform: 'linux', entry, enabled: false }), [])
    assert.deepStrictEqual(desktopNotifierAdvice({ platform: 'darwin', entry, enabled: true }), [])
    assert.deepStrictEqual(desktopNotifierAdvice({ platform: 'darwin', entry: undefined, enabled: false }), [])
  })

  it('prints one line for it, and none when the status carries no advice', () => {
    const advice = desktopNotifierAdvice({ platform: 'darwin', entry, enabled: false })
    assert.include(
      lines({ ...solo, optional: advice }),
      '  OS notifications (notification-os) is off: a browser’s sign-in request reaches the inbox only, not a macOS notification. Turn it on: `notre plugins enable notification-os`',
    )
    assert.deepStrictEqual(lines(solo), ['Solo: only you use this installation'])
  })
})
