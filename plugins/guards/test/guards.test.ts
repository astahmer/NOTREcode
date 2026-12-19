import { assert, describe, it } from '@effect/vitest'
import { makeKernel } from '@notrecode/kernel/kernel'
import { Effect, Exit, Ref, type Schema } from 'effect'
import { TestClock } from 'effect/testing'
import { type GuardSpec, guardsCreate, guardsEval, guardsGet, guardsList, guardsRevise } from '../src/contracts.ts'
import { guardsPlugin } from '../src/index.ts'
import { database, fixture } from './harness.ts'

type Json = typeof Schema.Json.Type

/**
 * Plan 32 §6.4: a guard reads query operations and decides its clauses with no model. A read it could not finish makes
 * the verdict `unknown`, never `met`; a violation it did see is `unmet`, with the offending items as the residual.
 */
const prs = (items: ReadonlyArray<Json>, next: string | null = null) => ({ items, next })

const noDrafts: GuardSpec = {
  objective: 'no open pull request is a draft',
  reads: [{ as: 'prs', op: 'fixture.prs', cursor: 'next' }],
  scope: 'prs.items',
  label: 'title',
  satisfies: 'all',
  clauses: [
    {
      any: [
        { path: 'item.draft', equals: false },
        { path: 'item.state', equals: 'closed' },
      ],
    },
  ],
}

const boot = (items: ReadonlyArray<Json>, next: string | null = null) =>
  Effect.gen(function* () {
    const page = yield* Ref.make(prs(items, next))
    const calls = yield* Ref.make(0)
    const kernel = yield* makeKernel([fixture(page, calls), guardsPlugin()])

    return { kernel, page, calls }
  })

describe('guards', () => {
  it.effect('met, then unmet with the offending items as the residual, from the same stored guard', () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(10_000)
      const { kernel, page } = yield* boot([
        { title: 'a', state: 'open', draft: false },
        { title: 'b', state: 'closed', draft: true },
      ])
      const guard = yield* kernel.invoke(guardsCreate, noDrafts)
      assert.strictEqual(guard.revision, 1)
      const met = yield* kernel.invoke(guardsEval, { id: guard.id })
      assert.deepStrictEqual(
        { status: met.status, residual: met.residual, unresolved: met.unresolved, evaluatedAt: met.evaluatedAt },
        {
          status: 'met',
          residual: [],
          unresolved: [],
          evaluatedAt: 10_000,
        },
      )
      yield* Ref.set(
        page,
        prs([
          { title: 'a', state: 'open', draft: false },
          { title: 'c', state: 'open', draft: true },
        ]),
      )
      const unmet = yield* kernel.invoke(guardsEval, { id: guard.id })
      assert.strictEqual(unmet.status, 'unmet')
      assert.strictEqual(unmet.residual.length, 1)
      assert.match(unmet.residual[0] ?? '', /^c: /)
      assert.notStrictEqual(unmet.evidenceHash, met.evidenceHash, 'other evidence, other hash')
    }).pipe(Effect.provide(database)),
  )

  it.effect('an unfinished read is unknown, never met; a violation it did see is still unmet', () =>
    Effect.gen(function* () {
      const { kernel, page } = yield* boot([{ title: 'a', state: 'open', draft: false }], 'page-2')
      const guard = yield* kernel.invoke(guardsCreate, noDrafts)
      const partial = yield* kernel.invoke(guardsEval, { id: guard.id })
      assert.strictEqual(partial.status, 'unknown')
      assert.match(partial.unresolved.join('\n'), /prs: fixture\.prs returned a further page/)
      yield* Ref.set(page, prs([{ title: 'd', state: 'open', draft: true }], 'page-2'))
      assert.strictEqual((yield* kernel.invoke(guardsEval, { id: guard.id })).status, 'unmet')
    }).pipe(Effect.provide(database)),
  )

  it.effect('a missing field or a failed read is unknown', () =>
    Effect.gen(function* () {
      const { kernel } = yield* boot([{ title: 'a', state: 'open' }])
      const missing = yield* kernel.invoke(guardsEval, { id: (yield* kernel.invoke(guardsCreate, noDrafts)).id })
      assert.strictEqual(missing.status, 'unknown')
      assert.match(missing.unresolved.join('\n'), /item\.draft is missing/)
      const broken = yield* kernel.invoke(guardsCreate, {
        objective: 'the upstream is green',
        reads: [{ as: 'up', op: 'fixture.broken' }],
        clauses: [{ path: 'up.state', equals: 'green' }],
      })
      const failed = yield* kernel.invoke(guardsEval, { id: broken.id })
      assert.strictEqual(failed.status, 'unknown')
      assert.match(failed.unresolved.join('\n'), /up: fixture\.broken failed/)
    }).pipe(Effect.provide(database)),
  )

  it.effect('reads only query operations, and refuses a guard reading a mutation, an unknown operation or another guard', () =>
    Effect.gen(function* () {
      const { kernel } = yield* boot([])
      const refused = (op: string) =>
        kernel.invoke(guardsCreate, { objective: 'x', reads: [{ as: 'r', op }], clauses: [{ path: 'r', exists: true }] }).pipe(Effect.exit)
      for (const op of ['fixture.merge', 'fixture.nope', 'guards.list']) assert.isTrue(Exit.isFailure(yield* refused(op)), op)
      const pattern = yield* kernel
        .invoke(guardsCreate, { objective: 'x', reads: [{ as: 'r', op: 'fixture.prs' }], clauses: [{ path: 'r', matches: '(' }] })
        .pipe(Effect.exit)
      assert.isTrue(Exit.isFailure(pattern), 'a broken pattern is refused at create')
    }).pipe(Effect.provide(database)),
  )

  it.effect('olderThan measures from the evaluation time', () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse('2026-12-19T10:00:00Z'))
      const { kernel } = yield* boot([{ title: 'a', openedAt: '2026-12-19T09:00:00Z' }])
      const guard = yield* kernel.invoke(guardsCreate, {
        objective: 'nothing has waited two hours',
        reads: [{ as: 'prs', op: 'fixture.prs' }],
        scope: 'prs.items',
        satisfies: 'none',
        clauses: [{ path: 'item.openedAt', olderThan: '2 hours' }],
      })
      assert.strictEqual((yield* kernel.invoke(guardsEval, { id: guard.id })).status, 'met')
      yield* TestClock.setTime(Date.parse('2026-12-19T12:00:00Z'))
      assert.strictEqual((yield* kernel.invoke(guardsEval, { id: guard.id })).status, 'unmet')
    }).pipe(Effect.provide(database)),
  )

  it.effect('revise appends an immutable revision; the old one stays readable', () =>
    Effect.gen(function* () {
      const { kernel } = yield* boot([])
      const first = yield* kernel.invoke(guardsCreate, noDrafts)
      const second = yield* kernel.invoke(guardsRevise, { id: first.id, expectedRevision: 1, ...noDrafts, objective: 'no drafts at all' })
      assert.strictEqual(second.revision, 2)
      assert.strictEqual((yield* kernel.invoke(guardsGet, { id: first.id })).objective, 'no drafts at all')
      assert.strictEqual((yield* kernel.invoke(guardsGet, { id: first.id, revision: 1 })).objective, noDrafts.objective)
      assert.isTrue(
        Exit.isFailure(yield* kernel.invoke(guardsRevise, { id: first.id, expectedRevision: 1, ...noDrafts }).pipe(Effect.exit)),
        'a stale revision is refused',
      )
      assert.deepStrictEqual(
        (yield* kernel.invoke(guardsList, {})).guards.map(guard => [guard.id, guard.revision]),
        [[first.id, 2]],
      )
    }).pipe(Effect.provide(database)),
  )
})
