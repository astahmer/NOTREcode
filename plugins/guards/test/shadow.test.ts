import { assert, describe, it } from '@effect/vitest'
import { makeKernel } from '@notrecode/kernel/kernel'
import { Effect, Ref, type Schema } from 'effect'
import { type GuardSpec, guardsConsult, guardsCreate, guardsObserve, guardsReview } from '../src/contracts.ts'
import { guardsPlugin } from '../src/index.ts'
import { database, fixture } from './harness.ts'

type Json = typeof Schema.Json.Type
type Page = { readonly items: ReadonlyArray<Json>; readonly next: string | null }

/**
 * Plan 32 G7–G9: beside `decide.ask` a guard keeps a journal of what the judge answered at each evidence. The same
 * evidence and question is answered from memory; enough disagreements propose a revision a person makes.
 */
const noDrafts: GuardSpec = {
  objective: 'no open pull request is a draft',
  reads: [{ as: 'prs', op: 'fixture.prs', complete: { _tag: 'Cursor', path: 'next' } }],
  scope: 'prs.items',
  label: 'title',
  clauses: [{ path: 'item.draft', equals: false }],
}

describe('guards shadow journal', () => {
  it.effect('remembers the judge per evidence and question, counts disagreements and proposes a revision at three', () =>
    Effect.gen(function* () {
      const page = yield* Ref.make<Page>({ items: [{ title: 'a', draft: false }], next: null })
      const kernel = yield* makeKernel([fixture(page, yield* Ref.make(0)), guardsPlugin()])
      const guard = yield* kernel.invoke(guardsCreate, noDrafts)
      const first = yield* kernel.invoke(guardsConsult, { id: guard.id, questionHash: 'q1' })
      assert.deepStrictEqual({ status: first.verdict.status, trusted: first.trusted, memo: first.memo }, { status: 'met', trusted: true, memo: null })
      const observe = (questionHash: string, judge: 'pass' | 'fail') =>
        kernel.invoke(guardsObserve, {
          id: guard.id,
          revision: 1,
          evidenceHash: first.verdict.evidenceHash,
          questionHash,
          status: 'met',
          judge,
          reason: `the judge said ${judge} to ${questionHash}`,
        })
      assert.deepStrictEqual(yield* observe('q1', 'fail'), { agree: 0, disagree: 1, proposal: null })
      const remembered = yield* kernel.invoke(guardsConsult, { id: guard.id, questionHash: 'q1' })
      assert.deepStrictEqual(remembered.memo, { verdict: 'fail', reason: 'the judge said fail to q1' })
      assert.isNull((yield* kernel.invoke(guardsConsult, { id: guard.id, questionHash: 'q2' })).memo, 'another question is not remembered')
      yield* observe('q2', 'fail')
      const third = yield* observe('q3', 'fail')
      assert.strictEqual(third.disagree, 3)
      assert.match(third.proposal ?? '', /3 judge disagreements on r1/)
      assert.deepInclude(yield* observe('q4', 'pass'), { agree: 1, disagree: 3 })
      const review = yield* kernel.invoke(guardsReview, { id: guard.id })
      assert.deepStrictEqual(review.shadow, { agree: 1, disagree: 3 })
      assert.match(review.proposal ?? '', /3 judge disagreements on r1/)
      yield* Ref.set(page, { items: [{ title: 'b', draft: false }], next: null })
      assert.isNull((yield* kernel.invoke(guardsConsult, { id: guard.id, questionHash: 'q1' })).memo, 'new evidence is asked again')
    }).pipe(Effect.provide(database)),
  )
})
