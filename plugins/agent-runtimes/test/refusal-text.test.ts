import { assert, describe, it } from '@effect/vitest'
import { refusalOf } from '../src/turn.ts'

/**
 * The refusal a CLI turn reports decides which account a routing fallback skips (plans/17 row A6). The patterns were
 * written from the providers' documented wording, so this names each wording a provider is known to print and the way
 * out it must produce: a plan limit (`quota`, skipped until it resets) versus a lost login (`auth`, healed by a status
 * check). Quota wins when a rate-limit line also offers an upgrade.
 */
describe('a CLI refusal by its text', () => {
  it.each([
    'Claude AI usage limit reached. Your limit will reset at 3pm.',
    'You have hit your limit for the 5-hour window',
    '429 Too Many Requests',
    'rate_limit_error: number of requests exceeded',
    'quota exceeded for this account',
    'insufficient_quota',
    'Out of credits',
    // Claude Code for a Team/Enterprise seat past its overage cap (2026-12-19: 15 children failed on it, none moved).
    "You've hit your individual spend limit · run /usage-credits to ask your admin for a higher limit · your 5-hour limit resets 5:40pm (Europe/Paris)",
  ])('reads %s as a spent plan', text => assert.strictEqual(refusalOf(text), 'quota'))

  it.each(['Invalid API key · Please run /login', 'Not logged in', 'unauthorized', 'authentication failed', '401 Unauthorized', 'login required'])(
    'reads %s as a lost login',
    text => assert.strictEqual(refusalOf(text), 'auth'),
  )

  it('keeps quota ahead of the sign-in an upgrade line suggests', () => {
    assert.strictEqual(refusalOf('You hit your limit. Sign in to upgrade your plan.'), 'quota')
  })

  it('answers nothing for a failure that is neither', () => {
    assert.isNull(refusalOf('Command failed: the workspace directory does not exist'))
    assert.isNull(refusalOf(''))
  })
})
