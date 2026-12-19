import { assert, describe, it } from '@effect/vitest'
import { type Clause, Clauses } from '@notrecode/kernel/clause'
import { Schema } from 'effect'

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

const guard = (clauses: ReadonlyArray<Clause>, root: Json = value) => Clauses.check({ clauses, value: root, now, missing: 'unknown' })
const trigger = (clauses: ReadonlyArray<Clause>, root: Json = value) => Clauses.check({ clauses, value: root, now, missing: 'fails' })

describe('clauses', () => {
  it('compares numbers and dates, and reads an age against the evaluation time, never the wall clock', () => {
    assert.strictEqual(guard([{ path: 'count', lt: 4 }]).status, 'holds')
    assert.strictEqual(guard([{ path: 'count', gt: 3 }]).status, 'fails')
    assert.strictEqual(guard([{ path: 'openedAt', before: '2026-12-19T10:00:00Z' }]).status, 'holds')
    assert.strictEqual(guard([{ path: 'openedAt', olderThan: '2 hours' }]).status, 'holds')
    assert.strictEqual(guard([{ path: 'openedAt', olderThan: '4 hours' }]).status, 'fails')
    assert.strictEqual(
      Clauses.check({ clauses: [{ path: 'openedAt', olderThan: '2 hours' }], value, missing: 'unknown' }).status,
      'unknown',
      'no evaluation time',
    )
    assert.strictEqual(guard([{ path: 'title', lt: 4 }]).status, 'fails', 'a text is not a number')
  })

  it('each needs every element; count bounds how many hold', () => {
    assert.strictEqual(guard([{ each: 'prs', where: [{ path: 'number', gt: 0 }] }]).status, 'holds')
    const notAllClosed = guard([{ each: 'prs', where: [{ path: 'state', equals: 'closed' }] }])
    assert.strictEqual(notAllClosed.status, 'fails')
    assert.include(notAllClosed.reason ?? '', 'prs.0')
    assert.strictEqual(guard([{ count: 'prs', where: [{ path: 'state', equals: 'open' }], equals: 2 }]).status, 'holds')
    assert.strictEqual(guard([{ count: 'prs', lt: 3 }]).status, 'fails')
    assert.strictEqual(guard([{ each: 'missing', where: [{ path: 'state', equals: 'open' }] }]).status, 'unknown')
    assert.strictEqual(guard([{ each: 'title', where: [{ path: 'state', equals: 'open' }] }]).status, 'fails', 'a text is not a list')
  })

  it('a count is decided only when every element was: an unknown element widens the range it can take', () => {
    const rows = { prs: [{ draft: true }, {}, { draft: false }] }
    assert.strictEqual(guard([{ count: 'prs', where: [{ path: 'draft', equals: true }], lt: 3 }], rows).status, 'holds', 'at most 2')
    assert.strictEqual(guard([{ count: 'prs', where: [{ path: 'draft', equals: true }], gt: 0 }], rows).status, 'holds', 'at least 1')
    assert.strictEqual(guard([{ count: 'prs', where: [{ path: 'draft', equals: true }], equals: 1 }], rows).status, 'unknown', '1 or 2')
    assert.strictEqual(guard([{ count: 'prs', where: [{ path: 'draft', equals: true }], equals: 3 }], rows).status, 'fails', 'never 3')
  })

  it('three-valued: a missing path is unknown, not inverts only a known answer, and a confirmed failure wins', () => {
    assert.strictEqual(guard([{ path: 'absent', equals: 'x' }]).status, 'unknown')
    assert.strictEqual(guard([{ path: 'absent', equals: 'x', not: true }]).status, 'unknown')
    assert.strictEqual(guard([{ path: 'absent', exists: false }]).status, 'holds', 'existence is always known')
    assert.strictEqual(
      guard([
        { path: 'absent', equals: 'x' },
        { path: 'count', equals: 9 },
      ]).status,
      'fails',
    )
    assert.strictEqual(
      guard([
        {
          any: [
            { path: 'absent', equals: 'x' },
            { path: 'count', equals: 9 },
          ],
        },
      ]).status,
      'unknown',
    )
    assert.strictEqual(
      guard([
        {
          any: [
            { path: 'absent', equals: 'x' },
            { path: 'count', equals: 3 },
          ],
        },
      ]).status,
      'holds',
    )
  })

  it('two-valued for a trigger: a missing path fails, so a negated test on it holds, as before', () => {
    assert.deepStrictEqual(trigger([{ path: 'absent', equals: 'x' }]), { status: 'fails', reason: 'absent is empty, not x' })
    assert.deepStrictEqual(trigger([{ path: 'absent', equals: 'x', not: true }]), { status: 'holds', reason: null })
    assert.strictEqual(trigger([{ each: 'absent', where: [{ path: 'state', equals: 'open' }] }]).status, 'fails')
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
