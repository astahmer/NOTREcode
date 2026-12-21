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

describe('accounts list --brief', () => {
  const now = Date.UTC(2026, 11, 19, 12)
  const briefOf = (output: ReadonlyArray<unknown>) => {
    const entry = entries.find(exposure => exposure._tag === 'Tool' && exposure.operation === 'accounts.list')
    const spec = entry?._tag === 'Tool' ? entry.brief : undefined
    return spec === undefined ? [] : (renderOutput({ spec, output, now })?.lines ?? []).map(line => line.text)
  }
  const account = { id: 'claude-lm', kind: 'claude', host: 'local', enabled: true }

  it('prints one line per account: what is left of the session and the week, when each resets, and a hold', () => {
    const [read, held, unread] = briefOf([
      {
        account,
        auth: null,
        quota: { ...quota, checkedAt: now - 5 * 60_000 },
        left: { session: { percent: 79, resetsAt: now + 2 * 3_600_000 }, week: { percent: 40.5, resetsAt: now + 3 * 86_400_000 } },
      },
      {
        account: { ...account, id: 'codex-alex2', enabled: false },
        auth: null,
        quota: { ...quota, exhausted: true, exhaustedUntil: now + 3_600_000, checkedAt: now - 5 * 60_000 },
        left: { session: { percent: 0, resetsAt: null }, week: null },
      },
      { account: { ...account, id: 'mistral-1' }, auth: null, quota: null },
    ])
    assert.strictEqual(read, 'claude-lm          on  session 79% in 2h · week 40.5% in 3d · read 5m ago')
    assert.strictEqual(held, 'codex-alex2        off session 0% · week - · exhausted · back in 1h · read 5m ago')
    assert.strictEqual(unread, 'mistral-1          on  session - · week - · never read')
  })
})
