import { assert, describe, it } from '@effect/vitest'
import { settingsOf } from '../src/settings.ts'

describe('presence settings', () => {
  it('unset lease windows follow a slower heartbeat', () => {
    const slower = settingsOf({ heartbeatMillis: 60_000 })
    assert.strictEqual(slower.ttlMillis, 180_000, 'a lease outlives three beats')
    assert.strictEqual(slower.staleAfterMillis, 90_000, 'a watcher turns stale after one and a half beats')
  })

  it('unset windows keep the shipped defaults at the default heartbeat', () => {
    assert.deepInclude(settingsOf({}), { heartbeatMillis: 10_000, ttlMillis: 30_000, staleAfterMillis: 15_000 })
  })

  it('a fast heartbeat never shrinks the lease windows below the shipped defaults', () => {
    assert.deepInclude(settingsOf({ heartbeatMillis: 1_000 }), { ttlMillis: 30_000, staleAfterMillis: 15_000 })
  })

  it('explicit lease windows win over the heartbeat', () => {
    const explicit = settingsOf({ ttlMillis: 3_000, staleAfterMillis: 2_000, heartbeatMillis: 60_000 })
    assert.strictEqual(explicit.ttlMillis, 3_000)
    assert.strictEqual(explicit.staleAfterMillis, 2_000)
  })

  it('a derived lease window never passes the schema ceiling', () => {
    assert.deepInclude(settingsOf({ heartbeatMillis: 3_600_000 }), { ttlMillis: 3_600_000, staleAfterMillis: 3_600_000 })
  })

  it('typing lapses five seconds after the last keystroke unless set', () => {
    assert.strictEqual(settingsOf({}).typingMillis, 5_000)
    assert.strictEqual(settingsOf({ typingMillis: 3_000 }).typingMillis, 3_000)
  })
})
