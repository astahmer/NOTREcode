import { assert, describe, it } from '@effect/vitest'
import { renderOutput } from '@notrecode/runtime-contracts/render'
import { entries } from '../src/exposures.ts'

/** What a person reads after flipping `--spend-credit`: only an account whose credit is off says so. */

/** What `accounts.update` answers, reduced to what the line reads. */
interface Row {
  readonly id: string
  readonly spendCredit?: boolean
}

const account = { id: 'mistral-key', kind: 'api', displayName: 'Key', host: 'local', enabled: true, allowExtraUsage: false }

const textOf = (operation: string, output: Row) => {
  const entry = entries.find(exposure => exposure._tag === 'Tool' && exposure.operation === operation)
  assert(entry?._tag === 'Tool' && entry.render !== undefined, `${operation} declares a render`)
  return (renderOutput({ spec: entry.render, output })?.lines ?? []).map(line => line.text).join('\n')
}

describe('an account says when its API credit is off, and only then', () => {
  for (const [spendCredit, off] of [
    [false, true],
    [true, false],
    [undefined, false],
  ] as const)
    it(`spendCredit ${spendCredit ?? 'absent'}`, () => {
      const row = spendCredit === undefined ? account : { ...account, spendCredit }
      assert.strictEqual(textOf('accounts.update', row), `updated mistral-key\tKey\textra usage off${off ? '\tAPI credit off' : ''}`)
    })
})
