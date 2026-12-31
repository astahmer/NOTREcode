import { assert, describe, it } from '@effect/vitest'
import type { Leftover } from '../src/contracts.ts'
import { Actions } from '../src/actions.ts'
import { Reasons } from '../src/reason.ts'
import { Receipts } from '../src/receipt.ts'

/** One leftover with every fact a row draws, so a test states only what it is about. */
const leftover = (over: Partial<Leftover> & Pick<Leftover, 'id'>): Leftover => ({
  kind: 'workspace',
  title: `title ${over.id}`,
  detail: `detail ${over.id}`,
  since: 1_700_000_000_000,
  removable: true,
  blocker: null,
  owner: null,
  ownerGone: true,
  ...over,
})

const safeCopy = leftover({ id: 'workspace:t1', path: '/dev/w/t1', project: '/dev', sizeBytes: 2_000_000_000 })
const holdingWork = leftover({
  id: 'jj-workspace:/dev|agent-x',
  kind: 'jj-workspace',
  path: '/dev/w/x',
  project: '/dev',
  commits: 3,
  sizeBytes: 1_000_000_000,
  removable: false,
  blocker: 'Land its changes first.',
})
const holdingFiles = leftover({ id: 'jj-workspace:/dev|agent-y', kind: 'jj-workspace', path: '/dev/w/y', project: '/dev', ignoredFiles: 2, sizeBytes: 500 })
const inUse = leftover({ id: 'workspace:t2', path: '/dev/w/t2', inUse: { by: 'node', pid: 4321 }, sizeBytes: 10 })
const both = leftover({ id: 'workspace:t3', path: '/dev/w/t3', commits: 2, ignoredFiles: 1, sizeBytes: 300 })

describe('what a leftover needs decided', () => {
  it('reads safe as the absence of every reason, and lists the rest most protecting first', () => {
    assert.deepStrictEqual(Reasons.of(safeCopy), [])
    assert.strictEqual(Reasons.isSafe(safeCopy), true)
    assert.deepStrictEqual(Reasons.of(inUse), ['in-use'])
    // Work is shown even while something holds the copy: the reason groups, it never hides a fact (round 2).
    assert.deepStrictEqual(Reasons.of({ ...inUse, commits: 3 }), ['in-use', 'unlanded'])
    assert.deepStrictEqual(Reasons.of(both), ['unlanded', 'ignored-files'])
    assert.strictEqual(Reasons.primary(both), 'unlanded')
  })

  it('pictures nobody is known to have looked at keep an item, and the note says what to do', () => {
    const pictured = leftover({ id: 'owned:scratch/a', removable: false, pictures: 2, blocker: 'It holds 2 pictures.' })
    assert.deepStrictEqual(Reasons.of(pictured), ['pictures'])
    assert.deepStrictEqual([Actions.judgeOf('remove', pictured).outcome, Actions.judgeOf('remove', pictured).note], ['blocked', 'It holds 2 pictures.'])
  })

  it('a kind that could not read its item is a doubt, never safe', () => {
    const unreadable = leftover({ id: 'workspace:t9', removable: false, blocker: 'its folder could not be read' })
    assert.deepStrictEqual(Reasons.of(unreadable), ['unreadable'])
    assert.strictEqual(Reasons.isSafe(unreadable), false)
  })
})

describe('the receipt', () => {
  it('answers each action per item, and blocks what the action cannot do', () => {
    const items = [safeCopy, holdingWork, holdingFiles, inUse]
    const remove = Actions.receiptOf({ action: 'remove', ids: items.map(item => item.id), items })
    assert.deepStrictEqual(
      remove.items.map(item => [item.id, item.outcome]),
      [
        ['workspace:t1', 'will'],
        ['jj-workspace:/dev|agent-x', 'blocked'],
        ['jj-workspace:/dev|agent-y', 'blocked'],
        ['workspace:t2', 'blocked'],
      ],
    )
    assert.strictEqual(remove.counts.will, 1)
    assert.strictEqual(remove.bytes, 2_000_000_000)
    assert.match(remove.items[1]?.note ?? '', /land or abandon them first/u)
    assert.strictEqual(Actions.judgeOf('land', holdingWork).outcome, 'will')
    assert.strictEqual(Actions.judgeOf('land', inUse).outcome, 'blocked')
    assert.strictEqual(Actions.judgeOf('rescue', holdingFiles).outcome, 'will')
    assert.strictEqual(Actions.judgeOf('abandon', safeCopy).outcome, 'blocked')
  })

  it('names an id that is no longer listed as skipped, and never counts it', () => {
    const receipt = Actions.receiptOf({ action: 'remove', ids: ['workspace:gone'], items: [] })
    assert.strictEqual(receipt.items[0]?.outcome, 'skipped')
    assert.strictEqual(receipt.counts.will, 0)
    assert.strictEqual(receipt.blocked, null)
  })

  it('changes its token when a fact moved, so a write can refuse a stale receipt', () => {
    const before = Actions.receiptOf({ action: 'remove', ids: [safeCopy.id], items: [safeCopy] })
    const after = Actions.receiptOf({ action: 'remove', ids: [safeCopy.id], items: [{ ...safeCopy, sizeBytes: 1 }] })
    const same = Actions.receiptOf({ action: 'remove', ids: [safeCopy.id], items: [safeCopy] })
    assert.notStrictEqual(before.token, after.token)
    assert.strictEqual(before.token, same.token)
    // A selection that grew cannot reuse a receipt minted for one copy.
    const wider = Actions.receiptOf({ action: 'remove', ids: [safeCopy.id, both.id], items: [safeCopy, both] })
    assert.notStrictEqual(before.token, wider.token)
  })

  it('takes the facts the panel froze from its own rows, and refuses them once a fact moved', () => {
    const asked = { action: 'remove', ids: [safeCopy.id] } as const
    const frozen = Receipts.of({ ...asked, items: [safeCopy] }).token
    const now = Actions.receiptOf({ ...asked, items: [safeCopy] })
    assert.strictEqual(Actions.accepts(frozen, now), true)
    assert.strictEqual(Actions.accepts(now.token, now), true)
    assert.strictEqual(Actions.accepts(frozen, Actions.receiptOf({ ...asked, items: [{ ...safeCopy, ignoredFiles: 1 }] })), false)
    assert.strictEqual(Actions.accepts('', now), false)
  })

  it('a refused receipt names the row that changed, and the files that would have been lost', () => {
    const wake = leftover({ id: 'trigger:w', kind: 'trigger', title: 'Check the build' })
    const saved = leftover({ id: 'workspace:t4', title: 'Compare', path: '/dev/w/t4', saved: { count: 5, places: ['/s'] } })
    const ids = [wake.id, saved.id]
    const expected = Actions.receiptOf({ action: 'remove', ids, items: [wake, saved] }).token
    const said = (now: Partial<Leftover>) => Actions.staleOf({ expected, action: 'remove', ids, items: [wake, { ...saved, ...now }] })
    assert.strictEqual(
      said({ removable: false, ignoredFiles: 1, brief: 'report.md (no longer matches its saved copy)' }),
      'Nothing was deleted, and nothing else was changed. “Compare” now holds 1 unsaved file: report.md (no longer matches its saved copy). Save it, then retry.',
    )
    assert.strictEqual(
      said({ removable: false, commits: 2 }),
      'Nothing was done: “Compare” changed after you were asked: It holds 2 commit(s) nothing durable keeps: land or abandon them first.',
    )
    // A change that keeps nothing back (another size) names no row.
    assert.strictEqual(said({ sizeBytes: 1 }), 'Nothing was done: something changed after you were asked. Check the list and retry.')
  })

  it('sums the bytes of the items it will act on, and says unknown rather than zero', () => {
    const unknown = Actions.receiptOf({
      action: 'remove',
      ids: [leftover({ id: 'workspace:t8', path: '/dev/w/t8' }).id],
      items: [leftover({ id: 'workspace:t8', path: '/dev/w/t8' })],
    })
    assert.strictEqual(unknown.bytes, null)
    assert.strictEqual(unknown.items[0]?.bytes, null)
  })

  it('keeps a rescue only for the ignored files a copy holds', () => {
    assert.strictEqual(Actions.judgeOf('rescue', holdingFiles).outcome, 'will')
    assert.strictEqual(Actions.judgeOf('rescue', safeCopy).outcome, 'blocked')
  })
})

describe('the sizes a row draws', () => {
  it('never turns a missing measurement into zero', () => {
    const unmeasured = leftover({ id: 'workspace:t7', path: '/dev/w/t7' })
    assert.strictEqual(Reasons.primary(unmeasured), 'safe')
    const receipt = Actions.receiptOf({ action: 'remove', ids: [unmeasured.id], items: [unmeasured] })
    assert.strictEqual(receipt.bytes, null)
  })
})
