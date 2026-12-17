import { assert, describe, it } from '@effect/vitest'
import { Lineage } from '../src/ui/breadcrumb.ts'

/**
 * Owner 2026-12-12: the thread header had no breadcrumb (dshfiles shows `Parent / Sub-thread ⌄`), so a sub-thread did not
 * say where it sits and its siblings were out of reach.
 */
const node = (id: string, parent: string | null) => ({
  id,
  title: `T ${id}`,
  parent,
  forkSeq: null,
  archived: false,
  model: null,
  state: 'idle' as const,
  host: '',
  startedAt: null,
  endedAt: null,
})
const family = [node('root', null), node('a', 'root'), node('b', 'root'), node('a1', 'a'), node('a1x', 'a1'), node('a1y', 'a1')]

describe('the thread breadcrumb model reads', () => {
  // Owner 2026-12-17: the page's socket sent threads.model for twenty threads on every open of the family list.
  it('asks for the current thread every time and for another one only until it is known', () => {
    assert.deepStrictEqual(Lineage.modelReads({ ids: ['a', 'root', 'b', 'a1'], current: 'a', known: new Set(['a', 'root', 'b']) }), ['a', 'a1'])
  })
})

describe('the thread breadcrumb state reads', () => {
  // Owner 2026-12-17: a root with 199 sub-threads listed none, only "Show all · 199 more": the states of all but the first
  // twenty were never read, so the ones running read as idle and the running filter dropped them.
  it('reads the state of every thread the list holds, at most a hundred per read', () => {
    const ids = ['root', ...Array.from({ length: 199 }, (_, index) => `child-${String(index)}`)]
    const batches = Lineage.factReads({ ids: [...ids, 'root'] })
    assert.deepStrictEqual(batches.flat(), ids)
    assert.isTrue(batches.every(batch => batch.length <= 100))
  })
})

describe('the thread breadcrumb lineage', () => {
  it('names a sub-thread’s parent, its siblings and its own sub-threads', () => {
    const lineage = Lineage.of(family, 'a')
    assert.deepStrictEqual(
      lineage?.ancestors.map(each => each.id),
      ['root'],
    )
    assert.deepStrictEqual(
      lineage?.siblings.map(each => each.id),
      ['a', 'b'],
    )
    assert.deepStrictEqual(
      lineage?.children.map(each => each.id),
      ['a1'],
    )
  })

  it('keeps the root and the parent of a deep thread and folds the generations between them', () => {
    const lineage = Lineage.of(family, 'a1x')
    assert.deepStrictEqual(
      lineage?.crumbs.map(each => each.id),
      ['root', 'a1'],
    )
    assert.strictEqual(lineage?.folded, 1)
  })

  it('gives a root its sub-threads and no parent', () => {
    const lineage = Lineage.of(family, 'root')
    assert.lengthOf(lineage?.ancestors ?? [1], 0)
    assert.deepStrictEqual(
      lineage?.children.map(each => each.id),
      ['a', 'b'],
    )
  })

  // Council 2026-12-12: the same model name on every row read as noise.
  it('names the models only when the family runs on more than one', () => {
    const on = (model: string) => ({ model, provider: 'anthropic' })
    const one = family.map(each => ({ ...each, model: on('claude-opus-5-5') }))
    assert.isFalse(Lineage.of(one, 'a')?.modelsDiffer)
    const mixed = one.map(each => (each.id === 'b' ? { ...each, model: on('claude-haiku-4-5') } : each))
    assert.isTrue(Lineage.of(mixed, 'a')?.modelsDiffer)
  })

  it('is nothing for a thread outside the tree', () => {
    assert.isNull(Lineage.of(family, 'elsewhere'))
  })

  // Owner 2026-12-14: the "N sub-threads" list named titles only; DSH's switcher says each one's state and how long it worked.
  it('lists the running sub-threads by default, says how many it hides, and every one when asked', () => {
    const kids = [
      { ...node('run', 'root'), state: 'working' as const, startedAt: 1_000 },
      { ...node('asks', 'root'), state: 'waiting' as const, startedAt: 2_000 },
      { ...node('done', 'root'), startedAt: 1_000, endedAt: 66_000 },
      { ...node('broke', 'root'), state: 'failed' as const, startedAt: 1_000, endedAt: 3_000 },
      node('never', 'root'),
    ]
    const running = Lineage.filtered({ nodes: kids, current: 'root', showAll: false })
    assert.deepStrictEqual(
      running.shown.map(each => each.id),
      ['run', 'asks'],
    )
    assert.strictEqual(running.hidden, 3)
    assert.deepStrictEqual(
      Lineage.filtered({ nodes: kids, current: 'root', showAll: true }).shown.map(each => each.id),
      ['run', 'asks', 'done', 'broke', 'never'],
    )
    // The thread you are on stays listed, whatever it does.
    assert.include(
      Lineage.filtered({ nodes: kids, current: 'done', showAll: false }).shown.map(each => each.id),
      'done',
    )
    assert.deepStrictEqual(
      kids.map(each => Lineage.status(each)),
      ['working', 'waiting', 'done', 'failed', 'idle'],
    )
    // Running: to now; settled: start to end; nothing on record: no duration at all.
    assert.deepStrictEqual(
      kids.map(each => Lineage.duration(each, 126_000)),
      ['2m 05s', '2m 04s', '1m 05s', '2s', ''],
    )
  })
})
