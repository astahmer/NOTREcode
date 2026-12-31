import { assert, describe, it } from '@effect/vitest'
import { secretStoreSummary } from '../src/plugin.ts'

/**
 * `notre doctor`'s secrets line named the store twice on macOS: "new secrets go to the macOS keychain (the macOS keychain
 * (service notrecode-…))", because the probe's location already starts with the backend's own label.
 */
describe('the doctor line naming where a new key goes', () => {
  it('does not repeat a location that already names the backend', () => {
    assert.strictEqual(
      secretStoreSummary('the macOS keychain', 'the macOS keychain (service notrecode-6945ccc0)'),
      'new secrets go to the macOS keychain (service notrecode-6945ccc0)',
    )
  })

  it('keeps the backend label in front of a location that does not name it', () => {
    assert.strictEqual(
      secretStoreSummary('a plain file', '/home/me/.notrecode/secrets.json'),
      'new secrets go to a plain file (/home/me/.notrecode/secrets.json)',
    )
  })
})
