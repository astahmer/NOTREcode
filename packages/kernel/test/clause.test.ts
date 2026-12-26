import { assert, describe, it } from '@effect/vitest'
import { type Clause, Clauses } from '@notrecode/kernel/clause'
import { readClauses } from '@notrecode/kernel/clause-reader'
import { Effect, Schema } from 'effect'

/**
 * The one predicate language (plan 32 §6.4 G2): the triggers' `where`, extended with comparisons and quantifiers, read
 * two-valued for a trigger and three-valued for a guard, where a missing path is `unknown`, never `false`.
 */
type Json = typeof Schema.Json.Type

const now = Date.parse('2026-12-19T12:00:00Z')
const value: Json = {
  count: 3,
  title: 'ship it',
  openedAt: '2026-12-19T09:00:00Z',
  prs: [
    { number: 1, state: 'open', draft: false },
    { number: 2, state: 'open', draft: true },
    { number: 3, state: 'closed' },
  ],
}

const reader = (clauses: ReadonlyArray<Clause>) => Effect.runPromise(readClauses(clauses))
const guard = async (clauses: ReadonlyArray<Clause>, root: Json = value) => (await reader(clauses)).check({ value: root, now, missing: 'unknown' })
const trigger = async (clauses: ReadonlyArray<Clause>, root: Json = value) => (await reader(clauses)).check({ value: root, now, missing: 'fails' })

describe('clauses', () => {
  it('compares numbers and dates, and reads an age against the evaluation time, never the wall clock', async () => {
    assert.strictEqual((await guard([{ path: 'count', lt: 4 }])).status, 'holds')
    assert.strictEqual((await guard([{ path: 'count', gt: 3 }])).status, 'fails')
    assert.strictEqual((await guard([{ path: 'openedAt', before: '2026-12-19T10:00:00Z' }])).status, 'holds')
    assert.strictEqual((await guard([{ path: 'openedAt', olderThan: '2 hours' }])).status, 'holds')
    assert.strictEqual((await guard([{ path: 'openedAt', olderThan: '4 hours' }])).status, 'fails')
    assert.strictEqual(
      (await reader([{ path: 'openedAt', olderThan: '2 hours' }])).check({ value, missing: 'unknown' }).status,
      'unknown',
      'no evaluation time',
    )
    assert.strictEqual((await guard([{ path: 'title', lt: 4 }])).status, 'fails', 'a text is not a number')
  })

  it('each needs every element; count bounds how many hold', async () => {
    assert.strictEqual((await guard([{ each: 'prs', where: [{ path: 'number', gt: 0 }] }])).status, 'holds')
    const notAllClosed = await guard([{ each: 'prs', where: [{ path: 'state', equals: 'closed' }] }])
    assert.strictEqual(notAllClosed.status, 'fails')
    assert.include(notAllClosed.reason ?? '', 'prs.0')
    assert.strictEqual((await guard([{ count: 'prs', where: [{ path: 'state', equals: 'open' }], equals: 2 }])).status, 'holds')
    assert.strictEqual((await guard([{ count: 'prs', lt: 3 }])).status, 'fails')
    assert.strictEqual((await guard([{ each: 'missing', where: [{ path: 'state', equals: 'open' }] }])).status, 'unknown')
    assert.strictEqual((await guard([{ each: 'title', where: [{ path: 'state', equals: 'open' }] }])).status, 'fails', 'a text is not a list')
  })

  it('a count is decided only when every element was: an unknown element widens the range it can take', async () => {
    const rows = { prs: [{ draft: true }, {}, { draft: false }] }
    assert.strictEqual((await guard([{ count: 'prs', where: [{ path: 'draft', equals: true }], lt: 3 }], rows)).status, 'holds', 'at most 2')
    assert.strictEqual((await guard([{ count: 'prs', where: [{ path: 'draft', equals: true }], gt: 0 }], rows)).status, 'holds', 'at least 1')
    assert.strictEqual((await guard([{ count: 'prs', where: [{ path: 'draft', equals: true }], equals: 1 }], rows)).status, 'unknown', '1 or 2')
    assert.strictEqual((await guard([{ count: 'prs', where: [{ path: 'draft', equals: true }], equals: 3 }], rows)).status, 'fails', 'never 3')
  })

  it('three-valued: a missing path is unknown, not inverts only a known answer, and a confirmed failure wins', async () => {
    assert.strictEqual((await guard([{ path: 'absent', equals: 'x' }])).status, 'unknown')
    assert.strictEqual((await guard([{ path: 'absent', equals: 'x', not: true }])).status, 'unknown')
    assert.strictEqual((await guard([{ path: 'absent', exists: false }])).status, 'holds', 'existence is always known')
    assert.strictEqual(
      (
        await guard([
          { path: 'absent', equals: 'x' },
          { path: 'count', equals: 9 },
        ])
      ).status,
      'fails',
    )
    assert.strictEqual(
      (
        await guard([
          {
            any: [
              { path: 'absent', equals: 'x' },
              { path: 'count', equals: 9 },
            ],
          },
        ])
      ).status,
      'unknown',
    )
    assert.strictEqual(
      (
        await guard([
          {
            any: [
              { path: 'absent', equals: 'x' },
              { path: 'count', equals: 3 },
            ],
          },
        ])
      ).status,
      'holds',
    )
  })

  it('two-valued for a trigger: a missing path fails, so a negated test on it holds, as before', async () => {
    assert.deepStrictEqual(await trigger([{ path: 'absent', equals: 'x' }]), { status: 'fails', reason: 'absent is empty, not x' })
    assert.deepStrictEqual(await trigger([{ path: 'absent', equals: 'x', not: true }]), { status: 'holds', reason: null })
    assert.strictEqual((await trigger([{ each: 'absent', where: [{ path: 'state', equals: 'open' }] }])).status, 'fails')
  })

  it('a pattern starting with (?i) ignores case, as other regular expression engines read it', async () => {
    assert.strictEqual((await trigger([{ path: 'state', matches: '(?i)^OPEN$' }], { state: 'open' })).status, 'holds')
    assert.strictEqual((await trigger([{ path: 'state', matches: '^OPEN$' }], { state: 'open' })).status, 'fails')
    assert.isNull((await reader([{ path: 'state', matches: '(?i)verdict|refused' }])).refused)
    assert.strictEqual((await reader([{ path: 'state', matches: '(?i)(' }])).refused?.path, 'state')
  })

  it('a pattern that would hold the built-in engine for hours answers on a long text', async () => {
    const line = `${'a'.repeat(5_000)}!`
    assert.strictEqual((await trigger([{ path: 'line', matches: '^(a+)+$' }], { line })).status, 'fails')
    assert.strictEqual((await trigger([{ path: 'line', matches: '(a|aa)+!$' }], { line })).status, 'holds')
  })

  it('a pattern that cannot run decides nothing: not under `not`, in `any`, over an empty list or beside a clause that holds', async () => {
    const refused = { path: 'title', matches: '^(?!draft)' }
    const lists: ReadonlyArray<ReadonlyArray<Clause>> = [
      [refused],
      [{ ...refused, not: true }],
      [{ any: [{ path: 'count', equals: 3 }, refused] }],
      [{ each: 'none', where: [{ ...refused, not: true }] }],
      [{ count: 'none', where: [refused], equals: 0 }],
      [{ path: 'count', equals: 3 }, refused],
    ]
    for (const clauses of lists) {
      const read = await reader(clauses)
      for (const missing of ['fails', 'unknown'] as const) {
        const outcomes = read.each({ value: { ...value, none: [] }, now, missing })
        assert.isTrue(
          outcomes.every(outcome => outcome.status === 'unknown'),
          JSON.stringify(clauses),
        )
        assert.strictEqual(read.check({ value: { ...value, none: [] }, now, missing }).status, 'unknown', JSON.stringify(clauses))
      }
    }
    assert.match((await guard([refused])).reason ?? '', /^title: .*`\(\?!` looks ahead or behind.*not: true/u)
  })

  it('decodes every shape a trigger stored before, and refuses a duration it cannot read', () => {
    const decode = Schema.decodeUnknownExit(Schema.Array(Clauses.Clause))
    assert.isTrue(decode([{ path: 'data.state', equals: 'failed' }, { any: [{ path: 'summary', matches: 'x' }] }])._tag === 'Success')
    assert.isTrue(
      decode([
        { each: 'prs', where: [{ path: 'state', in: ['open'] }] },
        { count: 'prs', gt: 1 },
      ])._tag === 'Success',
    )
    assert.isTrue(decode([{ path: 'openedAt', olderThan: 'a while' }])._tag === 'Failure')
  })
})
