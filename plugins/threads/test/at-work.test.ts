import { describe, expect, it } from '@effect/vitest'
import type { StatusRow } from '@notrecode/runtime-contracts/status-items'
import { emptyFacts, type ThreadFacts } from '../src/facts-contracts.ts'
import { AtWork } from '../src/at-work.ts'

/**
 * The threads `threads.atWork` adds when it is asked for a folded rail's list (`includeFailed`): a last turn that failed
 * and nobody answered since. The status bar's own list asks without them, so it stays what runs now. And the order inside
 * Working, where a folded rail draws only four tiles: the threads a person started first, their subagents after.
 */

const facts = (over: Partial<ThreadFacts>): ThreadFacts => ({ ...emptyFacts('t1'), ...over })

const row = (id: string, over: Partial<StatusRow> = {}): StatusRow => ({
  id,
  title: id,
  detail: 'Using Read',
  at: null,
  since: 1_796_490_000_000,
  state: 'working',
  model: '',
  account: '',
  depth: 0,
  parent: '',
  command: null,
  ...over,
})

describe('the failed threads a folded rail is told about', () => {
  it('holds one whose last turn failed and nobody marked done nor answered since', () => {
    expect(AtWork.failedSince(facts({ state: 'failed' }))).toBe(true)
  })

  it('leaves one that was answered, marked done, settled, or never failed', () => {
    expect(AtWork.failedSince(facts({ state: 'failed', done: true }))).toBe(false)
    expect(AtWork.failedSince(facts({ state: 'failed', settled: true }))).toBe(false)
    expect(AtWork.failedSince(facts({ state: 'failed', empty: true }))).toBe(false)
    expect(AtWork.failedSince(facts({ state: 'working' }))).toBe(false)
    expect(AtWork.failedSince(facts({ state: 'waiting', waitingOn: 'question' }))).toBe(false)
  })
})

describe('the order of the failed threads a folded rail is told about', () => {
  it('puts a thread a person started before the failed subagents that work under one', () => {
    // Ten failed subagents of one parent and one failed thread of a person's, all ended at the same moment: a folded rail
    // draws four tiles of this group, so the person's thread must not stand below the fold while they fill them, and the
    // subagents still count in its `+N`.
    const subagents = Array.from({ length: 10 }, (_, at) => ({ group: 'failed' as const, row: row(`sub-${String(at)}`, { parent: 'The parent' }) }))
    const mine = { group: 'failed' as const, row: row('mine') }
    const ordered = AtWork.orderedRows([...subagents, mine], new Map())
    expect(ordered.failed.map(one => one.id)[0]).toBe('mine')
    expect(ordered.failed).toHaveLength(11)
  })
})

describe('the order of the threads at work', () => {
  it('draws a thread a person started before the subagents that work under one', () => {
    const subagent = (at: number) => row(`sub-${String(at)}`, { parent: 'The parent' })
    const mine = row('mine')
    expect(AtWork.startedFirst([subagent(0), subagent(1), mine, subagent(2)]).map(one => one.id)).toEqual(['mine', 'sub-0', 'sub-1', 'sub-2'])
    // Ten subagents and one thread of a person's: a folded rail's four tiles start with the person's thread, and the
    // subagents still count in its `+N`.
    const many = AtWork.startedFirst([...Array.from({ length: 10 }, (_, at) => subagent(at)), mine])
    expect(many.map(one => one.id)[0]).toBe('mine')
    expect(many).toHaveLength(11)
  })
})
