import { assert, describe, it } from '@effect/vitest'
import accountsScreen from '../src/tui/accounts.ts'

const checkedAt = Date.UTC(2026, 11, 25, 9, 30)

/** What the terminal prints after `s` on a signed-in account. */
const printed = (fields: { readonly signInEndsAt?: number | null }) =>
  accountsScreen.actions
    ?.find(action => action.key === 's')
    ?.format?.({ account: 'claude-1', state: 'authenticated', method: 'claude.ai', detail: 'signed in', checkedAt, ...fields })

describe('the terminal’s account status', () => {
  it('says when the sign-in ends, and unknown when the CLI names no date', () => {
    assert.include(printed({ signInEndsAt: Date.UTC(2026, 11, 27, 1, 25, 14) }), 'sign in again before 2026-12-27 01:25')
    assert.include(printed({ signInEndsAt: null }), 'when this sign-in ends: unknown')
    assert.notInclude(printed({}), 'sign-in ends')
  })
})
