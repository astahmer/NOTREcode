import { assert, describe, it } from '@effect/vitest'
import { FleetLinks } from '../src/ui/fleet-link.ts'

/**
 * The link to the machine an open fleet thread lives on (`src/ui/fleet-link.ts`): when it counts as down, and the
 * sentence the composer's place shows instead of a send that would only fail.
 */
describe('fleet link', () => {
  const offline = { host: 'build-box', status: 'connecting', lastSeenAt: 1_000, readAt: 1_000 + 3 * 60_000 }

  it('is down while offline or redialing, and not for a thread of this server', () => {
    assert.isFalse(FleetLinks.down(null), 'a thread of this server has no link to lose')
    assert.isTrue(FleetLinks.down(offline))
    assert.isTrue(FleetLinks.down({ ...offline, status: 'offline' }))
    assert.isFalse(FleetLinks.down({ ...offline, status: 'online' }))
  })

  it('says since when, and never "just now" of a machine that stopped answering', () => {
    assert.strictEqual(FleetLinks.sentence(offline), 'build-box is offline · last answered 3m ago')
    assert.strictEqual(
      FleetLinks.sentence({ host: 'build-box', status: 'offline', lastSeenAt: 1_000, readAt: 1_500 }),
      'build-box is offline · last answered <1m ago',
    )
    assert.strictEqual(FleetLinks.sentence({ host: 'build-box', status: 'offline', lastSeenAt: null, readAt: 1_500 }), 'build-box is offline')
  })
})
