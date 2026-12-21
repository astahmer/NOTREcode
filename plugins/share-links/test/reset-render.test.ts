import { assert, describe, it } from '@effect/vitest'
import { renderOutput } from '@notrecode/runtime-contracts/render'
import { shareLinksExposures } from '../src/plugin.ts'

/**
 * `notre share-links reset <id> --yes` printed `expires:` and nothing after it for a link that never expires, because
 * `time` passes a null through: the owner could not tell a page that never expires from a missing answer (M61 review).
 */

const resetLines = (expiresAt: number | null) => {
  const entry = shareLinksExposures.find(each => each._tag === 'Tool' && each.operation === 'shareLinks.reset')
  if (entry?._tag !== 'Tool' || entry.render === undefined) return assert.fail('shareLinks.reset has a render spec')
  return (renderOutput({ spec: entry.render, output: { path: '/share/new-token', share: { id: 'sl_1', expiresAt } } })?.lines ?? []).map(line => line.text)
}

describe('share-links reset in the terminal', () => {
  it('a link that never expires says so', () => {
    assert.include(resetLines(null), 'expires: never')
  })

  it('a link with an expiry prints when', () => {
    const at = Date.UTC(2026, 11, 28, 9)
    assert.include(resetLines(at), `expires: ${new Date(at).toISOString()}`)
  })
})
