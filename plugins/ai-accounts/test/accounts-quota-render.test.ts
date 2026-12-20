import { assert, describe, it } from '@effect/vitest'
import type { RenderSpec } from '@notrecode/runtime-contracts/exposure-presentation'
import { renderOutput } from '@notrecode/runtime-contracts/render'
import { entries } from '../src/exposures.ts'

/**
 * `notre accounts quota` printed a Mistral reading of 24% left with no date, while Mistral had already said the API
 * credit was gone: the line now says when the reading was taken and, once a provider refusal held the account, until when.
 */

const renderOf = (operation: string): RenderSpec | undefined => {
  const entry = entries.find(exposure => exposure._tag === 'Tool' && exposure.operation === operation)
  return entry?._tag === 'Tool' ? entry.render : undefined
}

const textOf = <Output>(spec: RenderSpec | undefined, output: Output) =>
  spec === undefined ? [] : (renderOutput({ spec, output })?.lines ?? []).map(line => line.text)

const checkedAt = Date.UTC(2026, 11, 17, 9, 30)

const quota = {
  account: 'mistral-1',
  state: 'known',
  windows: [{ id: 'api-credit', label: 'API credit', kind: 'monthly', usedPercent: 75.9, resetsAt: Date.UTC(2027, 0, 1), windowMinutes: null }],
  extraUsage: null,
  exhausted: false,
  exhaustedUntil: null,
  remainingPercent: 24.1,
  reason: null,
  checkedAt,
}

describe('accounts quota says how old its reading is', () => {
  it('the quota line names when it was read', () => {
    const [line] = textOf(renderOf('accounts.quota'), quota)
    assert.include(line, '24.1% left')
    assert.include(line, `as of ${new Date(checkedAt).toISOString()}`)
  })

  it('a held account says until when routing skips it', () => {
    const until = Date.UTC(2027, 0, 1)
    const [line] = textOf(renderOf('accounts.quota'), { ...quota, exhausted: true, exhaustedUntil: until, reason: 'mistral quota is exhausted' })
    assert.include(line, `exhausted until ${new Date(until).toISOString()}`)
  })

  it('the accounts list shows the age beside what is left', () => {
    const view = { account: { id: 'mistral-1', kind: 'api', host: 'local', enabled: true }, auth: null, quota }
    const lines = textOf(renderOf('accounts.list'), [view]).join('\n')
    assert.include(lines, 'AS OF')
    assert.include(lines, new Date(checkedAt).toISOString())
  })
})
