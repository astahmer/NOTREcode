import { assert, describe, it } from '@effect/vitest'
import type { Device } from '../src/contracts.ts'
import { deviceLines } from '../src/cli/relay.ts'
import devicesScreen from '../src/tui/devices.ts'

/**
 * D122: a phone paired from a person's invitation is that invitation's guest, not one of the owner's devices, and every
 * device list says so in the same words, "guest · <invitation label>": `notre devices list` and the TUI's Devices screen
 * here, the web view in `devices-ui.effect.test.ts`.
 */

const at = 1_750_000_000_000

const bea: Device = {
  id: 'dev_bea',
  did: 'did:key:z6Mkbea',
  name: 'Bea phone',
  expose: ['@guest'],
  expiresAt: at + 3_600_000,
  approve: false,
  owner: false,
  ownerGrantedAt: null,
  ownerGrantedBy: null,
  confirmedAt: at,
  sas: null,
  createdAt: at,
  lastSeenAt: null,
  revokedAt: null,
  guest: 'guest:inv_bea:1',
  invite: 'inv_bea',
  guestLabel: 'Bea',
}

describe('a guest phone in a device list', () => {
  it('notre devices list gives its standing as the invitation it is a guest of, and a waiting one points at invites approve', () => {
    const lines = deviceLines(bea, at)
    assert.isTrue(
      lines.some(line => line.includes('standing') && line.includes('guest · Bea')),
      lines.join('\n'),
    )
    assert.isFalse(lines.some(line => line.includes('paired device')))

    const waiting = deviceLines({ ...bea, confirmedAt: null, sas: 'ABCD-EFGH' }, at)
    assert.include(waiting.join('\n'), 'notre invites approve ABCD-EFGH')
    assert.notInclude(waiting.join('\n'), 'notre devices confirm')
  })

  it('the TUI Devices screen says the same in the row detail', () => {
    const rows = devicesScreen.rows({ devices: [bea] })
    const row = rows.find(each => each.key === 'device:dev_bea')
    assert.include(row?.detail ?? '', 'guest · Bea')
  })
})
