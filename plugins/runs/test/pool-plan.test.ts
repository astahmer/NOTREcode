import { assert, describe, it } from '@effect/vitest'
import { type PoolInput, planPool, type PoolItem } from '../src/pool.ts'

/**
 * The pool's decision, on its own: the arithmetic `delegation.fill` used to carry (`planFill`), widened to a band between a
 * minimum and a maximum, with the reason word and line every surface shows. Pure, so it needs no session: the counts, the
 * load and the queue are what the caller read.
 *
 * It answers the ids to start, never a number: a count over the filtered queue says nothing about which items are the
 * first N of the caller's list, and a caller that sliced its own list started one nobody asked for.
 */

const item = (id: string, createdBy: PoolItem['createdBy'] = 'human', ask: string | null = null): PoolItem => ({
  id,
  createdBy,
  ask,
  waiting: false,
})

const queue = (count: number, createdBy: PoolItem['createdBy'] = 'human'): ReadonlyArray<PoolItem> =>
  Array.from({ length: count }, (_, index) => item(`item-${index}`, createdBy))

/** One fill as the R1 timer calls it today: keep 12 turns working, at most 6 starts, no ceiling of its own. */
const request = (overrides: Partial<PoolInput> = {}): PoolInput => ({
  trigger: 'request',
  minimum: 12,
  maximum: null,
  occupied: 8,
  working: 8,
  queued: 0,
  cap: 6,
  load: 1,
  loadBelow: 14,
  paused: false,
  diskFreeBytes: 90_000_000_000,
  lowDiskBytes: 5_000_000_000,
  items: queue(10),
  ...overrides,
})

const started = (answer: { readonly start: ReadonlyArray<string> }) => answer.start.length

describe('how many ready items the pool starts', () => {
  it('starts the gap to the minimum, capped by the queue and the call', () => {
    assert.deepStrictEqual(planPool(request()).start, ['item-0', 'item-1', 'item-2', 'item-3'])
    assert.strictEqual(started(planPool(request({ items: queue(3) }))), 3)
    assert.strictEqual(started(planPool(request({ cap: 2 }))), 2)
  })

  it('never starts more than the gap, whatever the queue holds', () => {
    assert.strictEqual(started(planPool(request({ items: queue(40), cap: 20 }))), 4)
  })

  it('starts the ids in the queue order it was given', () => {
    assert.deepStrictEqual(planPool(request({ minimum: 11, items: queue(3) })).start, ['item-0', 'item-1', 'item-2'])
  })
})

describe('the maximum holds, whatever the minimum and the queue say', () => {
  it('caps the start at the places left under the maximum', () => {
    // The lead's example: 15 of 16 places taken, 5 working against a minimum of 10, six items ready.
    const answer = planPool(request({ occupied: 15, maximum: 16, working: 5, minimum: 10, items: queue(6) }))
    assert.deepStrictEqual(answer.start, ['item-0'], 'one place is left, so one item starts')
    assert.strictEqual(15 + started(answer), 16)
  })

  it('never answers a start that would bring occupied past the maximum', () => {
    const occupiedOnes: ReadonlyArray<number> = [0, 1, 3, 7, 12, 20]
    const maximums: ReadonlyArray<number> = [1, 4, 12, 20]
    const workingOnes: ReadonlyArray<number> = [0, 2, 8, 20]
    const minimums: ReadonlyArray<number> = [0, 5, 13]
    const caps: ReadonlyArray<number> = [1, 3, 8]
    const table = occupiedOnes.flatMap(occupied =>
      maximums.flatMap(maximum =>
        workingOnes.flatMap(working =>
          minimums.flatMap(minimum => caps.flatMap(cap => [queue(8), []].map(items => ({ occupied, maximum, working, minimum, cap, items })))),
        ),
      ),
    )

    for (const entry of table) {
      const answer = planPool(request(entry))
      // The answer never adds past the ceiling: what a band already over its maximum holds, no start can undo.
      assert.isAtMost(started(answer), Math.max(0, entry.maximum - entry.occupied), `occupied ${entry.occupied} + ${started(answer)} over ${entry.maximum}`)
      if (answer.idle === 'none') assert.isAtMost(entry.occupied + started(answer), entry.maximum)
    }
  })

  it('says nothing to start while the maximum is full', () => {
    const answer = planPool(request({ occupied: 20, maximum: 20, working: 2, minimum: 10 }))
    assert.deepStrictEqual({ start: started(answer), idle: answer.idle }, { start: 0, idle: 'atMaximum' })
  })
})

describe('when the pool starts nothing, and what it says', () => {
  it('is off when the minimum is 0 and nothing asked for this call', () => {
    const answer = planPool(request({ trigger: 'minimum', minimum: 0 }))
    assert.deepStrictEqual({ start: started(answer), idle: answer.idle }, { start: 0, idle: 'off' })
    assert.include(answer.words, 'nothing starts on its own')
  })

  it('stops at the minimum, saying both numbers', () => {
    const answer = planPool(request({ working: 12 }))
    assert.deepStrictEqual({ start: started(answer), idle: answer.idle }, { start: 0, idle: 'atMinimum' })
    assert.include(answer.words, '12 working, minimum 12')
    // Above it, the same word: the minimum is a floor, not an equality.
    assert.strictEqual(planPool(request({ working: 20 })).idle, 'atMinimum')
  })

  it('stops at the maximum, a parked turn holding a place', () => {
    const answer = planPool(request({ maximum: 20, occupied: 20 }))
    assert.deepStrictEqual({ start: started(answer), idle: answer.idle }, { start: 0, idle: 'atMaximum' })
    assert.include(answer.words, '20 of 20 places are taken')
    // Under it, the smaller of the deficit and the places left decides: 8 places left, 8 working against 12, so 4.
    assert.strictEqual(started(planPool(request({ maximum: 20, occupied: 12 }))), 4)
    // One place left caps it, whatever the deficit says.
    assert.strictEqual(started(planPool(request({ maximum: 20, occupied: 19 }))), 1)
    // Without a ceiling the maximum and its count say nothing.
    assert.strictEqual(started(planPool(request({ maximum: null, occupied: 99 }))), 4)
  })

  it('stops when the host load is at or past the gate', () => {
    const answer = planPool(request({ load: 15 }))
    assert.deepStrictEqual({ start: started(answer), idle: answer.idle }, { start: 0, idle: 'load' })
    assert.include(answer.words, 'Host load 15 is at or above 14')
    assert.strictEqual(planPool(request({ load: 14 })).idle, 'load')
  })

  it('stops when the load could not be read, and says the count is missing', () => {
    const answer = planPool(request({ load: null }))
    assert.deepStrictEqual({ start: started(answer), idle: answer.idle }, { start: 0, idle: 'loadUnknown' })
    assert.include(answer.words, 'could not be read')
    // No gate asked for, no gate enforced: an unreadable load never blocks a call that carries none.
    assert.strictEqual(started(planPool(request({ load: null, loadBelow: null }))), 4)
  })

  it('stops on an empty queue, and on one nobody asked a person for', () => {
    const empty = planPool(request({ items: [] }))
    assert.deepStrictEqual({ start: started(empty), idle: empty.idle }, { start: 0, idle: 'emptyQueue' })
    assert.include(empty.words, 'Nothing in the backlog is ready to start.')

    const unasked = planPool(request({ trigger: 'minimum', minimum: 10, items: queue(3, 'agent') }))
    assert.deepStrictEqual({ start: started(unasked), idle: unasked.idle }, { start: 0, idle: 'blocked' })
    assert.include(unasked.words, '3 backlog tasks need a manual start')
    // Nothing on the board at all is an empty queue, not a queue waiting on a person.
    assert.strictEqual(planPool(request({ trigger: 'minimum', items: queue(2, 'service') })).idle, 'emptyQueue')
  })
})

describe('what the minimum may start, and what a call somebody made may', () => {
  it('a minimum starts what a person made or what an open ask stands behind', () => {
    const items = [item('made-by-person'), item('carrying-an-ask', 'agent', 'yd8exx5m'), item('an-agents-own', 'agent'), item('synced', 'service')]
    const answer = planPool(request({ trigger: 'minimum', minimum: 10, working: 0, cap: 10, items }))
    assert.deepStrictEqual(answer.start, ['made-by-person', 'carrying-an-ask'], 'the person’s item and the one carrying an ask')
    assert.include(answer.words, 'Starting 2 of 2 requested tasks')
  })

  it('answers only the ids it may start, never the first of the caller’s list', () => {
    // The lead's example: an agent's own item first, then a person's. A number over the filtered queue would have started
    // the first one, which nobody asked for.
    const items = [item('an-agents-own', 'agent'), item('made-by-person')]
    assert.deepStrictEqual(planPool(request({ trigger: 'minimum', minimum: 10, working: 0, cap: 10, items })).start, ['made-by-person'])

    const mixed = [item('one', 'service'), item('two', 'agent'), item('three')]
    assert.deepStrictEqual(planPool(request({ trigger: 'minimum', minimum: 10, working: 0, cap: 10, items: mixed })).start, ['three'])
  })

  it('a call somebody made starts an agent’s own item, never a synced one', () => {
    const items = [item('an-agents-own', 'agent'), item('synced', 'service')]
    assert.deepStrictEqual(planPool(request({ minimum: 10, working: 0, cap: 10, items })).start, ['an-agents-own'])
    assert.strictEqual(planPool(request({ minimum: 10, working: 0, cap: 10, items: [items[1]!] })).idle, 'emptyQueue')
  })

  it('an ask that closed behind its item starts nothing on its own', () => {
    // The caller reads the workstream: a closed ask passes null, and the item falls back to who made it.
    const closed = planPool(request({ trigger: 'minimum', minimum: 10, working: 0, items: [item('was-asked-for', 'agent', null)] }))
    assert.strictEqual(closed.idle, 'blocked')
  })
})

it('names the only occupied place in the singular', () => {
  const plan = planPool(request({ minimum: 1, maximum: 1, working: 0, occupied: 1 }))
  assert.equal(plan.words, 'All places are taken.')
})
