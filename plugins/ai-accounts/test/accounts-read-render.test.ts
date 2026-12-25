import { assert, describe, it } from '@effect/vitest'
import { renderOutput } from '@notrecode/runtime-contracts/render'
import { accountsAdopt, accountsDetect, accountsQuota, accountsStatus } from '../src/contracts.ts'
import { entries } from '../src/exposures.ts'

/**
 * The text `notre accounts status`, `quota`, `detect` and `adopt` print without `--json`, from the `render` each one
 * declares. Rendering is pure, so no CLI starts here; `apps/cli/test/accounts.test.ts` starts one to prove that a
 * command prints this text, and JSON only on request.
 */

/** The lines an operation's declared `render` prints; none when it declares none and the command would print JSON. */
const textOf = <Output>(operation: string, output: Output) => {
  const entry = entries.find(exposure => exposure._tag === 'Tool' && exposure.operation === operation)
  const spec = entry?._tag === 'Tool' ? entry.render : undefined
  return spec === undefined ? [] : (renderOutput({ spec, output })?.lines ?? []).map(line => line.text)
}

const checkedAt = Date.UTC(2026, 11, 17, 9, 30)

describe('accounts reads print text', () => {
  it('status names the account, its state, how it signs in and why', () => {
    const status: typeof accountsStatus.output.Type = {
      account: 'sample',
      state: 'unauthenticated',
      method: 'api-key',
      detail: 'the secret is not set',
      checkedAt,
    }
    assert.deepStrictEqual(textOf(accountsStatus.id, status), ['sample\tunauthenticated (api-key) — the secret is not set'])
  })

  it('status names when a CLI sign-in ends, says unknown without a date, and says neither for a key', () => {
    const signedIn = { account: 'sample', state: 'authenticated', method: 'claude.ai', detail: 'signed in', checkedAt } as const
    const first = 'sample\tauthenticated (claude.ai) — signed in'
    const endsAt = Date.UTC(2026, 11, 27, 1, 25, 14)
    assert.deepStrictEqual(textOf(accountsStatus.id, { ...signedIn, signInEndsAt: endsAt }), [first, 'sign in again before 2026-12-27T01:25:14.000Z'])
    assert.deepStrictEqual(textOf(accountsStatus.id, { ...signedIn, signInEndsAt: null }), [first, 'when this sign-in ends: unknown'])
    assert.deepStrictEqual(textOf(accountsStatus.id, { ...signedIn, method: 'api-key' }), ['sample\tauthenticated (api-key) — signed in'])
  })

  it('quota names the account and why nothing was read', () => {
    const quota: typeof accountsQuota.output.Type = {
      account: 'sample',
      state: 'unknown',
      windows: [],
      extraUsage: null,
      exhausted: false,
      exhaustedUntil: null,
      remainingPercent: null,
      reason: 'no quota read for this provider',
      checkedAt,
    }
    assert.deepStrictEqual(textOf(accountsQuota.id, quota), [`sample\tunknown · as of ${new Date(checkedAt).toISOString()} — no quota read for this provider`])
  })

  it('detect says that this machine has no CLI login, and what to run', () => {
    const detection: typeof accountsDetect.output.Type = { logins: [], pending: 0, adopted: 0, settled: true }
    assert.deepStrictEqual(textOf(accountsDetect.id, detection), ['no CLI profiles found; run notre setup to add an account'])
  })

  it('adopt says that there was nothing to adopt', () => {
    const adoption: typeof accountsAdopt.output.Type = { adopted: [], skipped: [], runtimesEnabled: false }
    assert.deepStrictEqual(textOf(accountsAdopt.id, adoption), ['no new logins adopted'])
  })
})
