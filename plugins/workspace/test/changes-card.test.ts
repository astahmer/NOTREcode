import { assert, describe, it } from '@effect/vitest'
import { ContextCards } from '@notrecode/runtime-contracts/context-cards'
import { changesCard, landCommand } from '../src/ui-metadata.ts'

describe('the Changes card head', () => {
  it('opens Review and the VCS graph with one plain button each, no places caret beside the icon', () => {
    // Owner 2026-12-19: an icon beside a places caret read as an odd, unlabelled button group.
    assert.deepStrictEqual(
      changesCard.actions.filter(action => action.head === true && action.primary !== true).map(action => [action.id, action.places, action.quiet]),
      [
        ['review', false, true],
        ['graph', false, true],
      ],
    )
  })
})

describe('the Changes card while jj is busy', () => {
  const answer = { workspace: 'w', base: 'main', branch: null, ahead: 0, files: 0, conflicted: false }
  const view = (late?: { readonly minutes: number | null; readonly age: string }) =>
    ContextCards.view({ now: 0, card: changesCard, answer: late === undefined ? answer : { ...answer, late }, threadId: 't' })
  const counts = (late?: { readonly minutes: number | null; readonly age: string }) => view(late)?.facts.find(fact => fact.label === 'Counts')?.value

  it('says how old its counts can be, so a new edit does not read as no changes', () => {
    assert.strictEqual(counts({ minutes: 1, age: '1m old' }), 'Up to 1 minute old: jj is busy')
    assert.strictEqual(counts({ minutes: 4, age: '4m old' }), 'Up to 4 minutes old: jj is busy')
    assert.strictEqual(counts({ minutes: null, age: 'maybe old' }), 'May miss the latest edits: jj is busy')
    assert.isUndefined(counts(), 'and nothing when they are fresh')
  })

  it('says it on the folded card too', () => {
    assert.strictEqual(view({ minutes: 4, age: '4m old' })?.summary, '4m old · 0 to land')
    assert.strictEqual(view({ minutes: null, age: 'maybe old' })?.summary, 'maybe old · 0 to land')
    assert.strictEqual(view()?.summary, '0 to land')
  })
})

describe('the Changes card of a workspace its base moved past', () => {
  const view = (over: { readonly ahead: number; readonly behind?: number; readonly branch?: string }) =>
    ContextCards.view({
      now: 0,
      card: changesCard,
      answer: { workspace: 'w', base: 'main', branch: null, files: 0, conflicted: false, ...over },
      threadId: 't',
    })
  const toLand = (over: Parameters<typeof view>[0]) => view(over)?.facts.find(fact => fact.label === 'To land')?.value

  it('says how far behind it is, and never that it is up to date', () => {
    assert.strictEqual(toLand({ ahead: 3, behind: 5 }), '3 into main · 5 behind')
    assert.strictEqual(toLand({ ahead: 0, behind: 1 }), 'Nothing · 1 behind main')
    assert.strictEqual(toLand({ ahead: 3 }), '3 revisions into main')
    assert.strictEqual(toLand({ ahead: 0 }), 'Up to date with main')
  })

  it('says it on the folded card and the phone strip too', () => {
    assert.strictEqual(view({ ahead: 3, behind: 5 })?.summary, '3 to land · 5 behind')
    // A phone cuts the end off, and a git workspace's own branch is this long: the counts come before it.
    const branch = 'thread-fe54e5be-bbf1-46be-ab58-53d966dca00b'
    assert.strictEqual(view({ ahead: 3, behind: 5, branch })?.summary, `3 to land · 5 behind · ${branch}`)
    assert.strictEqual(view({ ahead: 3, behind: 5, branch: 'fix' })?.summary, '3 to land · 5 behind · fix')
    assert.strictEqual(view({ ahead: 3, branch: 'fix' })?.summary, '3 to land · fix')
  })
})

describe('page.workspace.land', () => {
  it('queues the focused thread through landing.enqueue', () => {
    assert.deepStrictEqual(landCommand.run, { _tag: 'Operation', operation: 'landing.enqueue', input: { source: 'thread', thread: '{threadId}' } })
  })
})
