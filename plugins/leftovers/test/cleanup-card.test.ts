import { assert, describe, it } from '@effect/vitest'
import { ContextCards } from '@notrecode/runtime-contracts/context-cards'
import { renderOutput } from '@notrecode/runtime-contracts/render'
import { UiContribution } from '@notrecode/runtime-contracts/ui-contribution'
import { Schema } from 'effect'
import type { Leftover } from '../src/contracts.ts'
import { leftoversExposureEntries } from '../src/exposures.ts'
import { CleanupPlan } from '../src/plan.ts'
import { leftoversPanel, threadCleanupCard } from '../src/ui-metadata.ts'

/**
 * The Clean-up card beside a thread, as data: what `leftovers.list { thread }` plans for each row, and the card the
 * shell draws from that answer. No view is loaded, because the card has none of its own.
 */

const row = (over: Partial<Leftover> & Pick<Leftover, 'id' | 'kind' | 'title'>): Leftover => ({
  detail: 'made by the thread',
  since: 0,
  removable: false,
  blocker: 'Thread t1 is not gone: archive it first.',
  keptAfter: null,
  owner: { thread: 't1', by: { id: 'agent:builder', kind: 'agent' }, test: false, pid: null, since: 0 },
  ownerGone: false,
  ...over,
})

const cardOf = (rows: ReadonlyArray<Leftover>, over: { readonly automatic?: boolean; readonly failed?: string } = {}) => {
  const items = CleanupPlan.rowsOf(rows)
  const kinds = over.failed === undefined ? [] : [{ kind: over.failed, state: 'failed' }]
  const plan = CleanupPlan.threadPlanOf({ items, kinds, automatic: over.automatic ?? false, title: null })
  return ContextCards.view({ card: threadCleanupCard, answer: { items, plan }, threadId: 't1', now: 0 })
}

const workspace = row({ id: 'workspace:t1', kind: 'workspace', title: 'This thread’s workspace', commits: 2 })
const server = row({ id: 'process:web', kind: 'process', title: 'web server' })
const wake = row({ id: 'trigger:w1', kind: 'trigger', title: 'Check the deploy' })
const step = row({ id: 'owned:step/close-pr', kind: 'owned', title: 'Close the draft', action: 'calls pr.close {"id":7}', brief: 'Close a pull request: id 7' })
const scratch = row({ id: 'owned:tmp//repo/.tmp/x', kind: 'owned', title: 'scratch folder', brief: 'scratch files' })

describe('the Clean-up card', () => {
  it('decodes as a UI contribution, and its one action opens the review narrowed to this thread', () => {
    assert.isTrue(Schema.is(UiContribution)(threadCleanupCard))
    const view = cardOf([server])
    assert.deepStrictEqual(
      view?.actions.map(action => [action.title, action.command, action.input]),
      [['Preview clean-up', 'page.panel.open', { kind: 'leftovers', params: { thread: 't1' } }]],
    )
    assert.include(leftoversPanel.params, 'thread', 'the panel takes what the card passes')
    assert.isTrue(
      view?.rows.every(each => (each.actions ?? []).length === 0),
      'no row acts from the card',
    )
  })

  it('is not drawn when the thread leaves nothing', () => {
    assert.isNull(cardOf([]))
  })

  it('says what happens to each thing and who started it, in the order it runs, what is kept last', () => {
    const view = cardOf([scratch, server, step, wake, workspace])
    assert.strictEqual(view?.title, 'Clean-up')
    assert.strictEqual(view?.summary, '4 to clean up · 1 keep', 'too long for one line, it still says how many go and how many stay')
    assert.deepStrictEqual(
      view?.rows.map(each => [each.label, each.value, each.detail]),
      [
        ['Check the deploy', 'Turn off', 'will not fire again'],
        ['Close the draft', 'Run', 'Close a pull request: id 7'],
        ['web server', 'Stop', null],
        ['scratch folder', 'Delete', 'scratch files, gone for good'],
        ['This thread’s workspace', 'Keep', 'holds 2 unlanded changes'],
      ],
    )
    assert.deepStrictEqual(
      view?.rows.map(each => each.tone),
      [undefined, undefined, undefined, 'danger', 'warning'],
      'only what deletes reads as danger, and what is kept stands out',
    )
    assert.isTrue(
      view?.rows.every(each => each.wrap === true && each.lead === true),
      'what happens reads first, and a reason is never cut to one line',
    )
    assert.isNull(view?.needs, 'an open thread asks for nothing')
    assert.deepStrictEqual(
      view?.facts.map(fact => [fact.label, fact.value]),
      [
        ['When', 'After you archive and confirm'],
        ['Started by', 'builder'],
      ],
    )
  })

  it('says who started each row only when they differ', () => {
    const other = { ...server, owner: { thread: 't1', by: { id: 'agent:tester', kind: 'agent' as const }, test: false, pid: null, since: 0 } }
    const view = cardOf([scratch, other])
    assert.deepStrictEqual(
      view?.rows.map(each => each.detail),
      ['started by tester', 'scratch files, gone for good · started by builder'],
    )
    assert.isUndefined(view?.facts.find(fact => fact.label === 'Started by'))
  })

  it('says a shared starter once, also beside a row that names nobody', () => {
    const view = cardOf([scratch, server, { ...workspace, owner: null }])
    assert.isTrue(view?.rows.every(each => !(each.detail ?? '').includes('started by')))
    assert.strictEqual(view?.facts.find(fact => fact.label === 'Started by')?.value, 'builder')
  })

  it('names what confirming cannot take back, and what a failure skips, only for the verbs it has', () => {
    const rows = CleanupPlan.rowsOf([
      scratch,
      server,
      step,
      wake,
      workspace,
      row({ id: 'owned:bookmark/x', kind: 'owned', title: 'x', path: '/repo' }),
      row({ id: 'workspace:b', kind: 'workspace', title: 'b', commits: 0 }),
    ])
    assert.deepStrictEqual(
      CleanupPlan.finalOf(rows).map(each => each.title),
      ['Close the draft', 'scratch folder'],
      'a landed branch and an empty workspace can be made again, a call and a scratch folder cannot',
    )
    assert.strictEqual(
      CleanupPlan.failureOf(rows),
      'Runs top to bottom. If turning off, a run or a stop fails, everything after it is skipped. A failed delete does not stop the others.',
    )
    assert.strictEqual(CleanupPlan.failureOf(CleanupPlan.rowsOf([wake, scratch])), 'Runs top to bottom. If turning off fails, everything after it is skipped.')
    assert.isNull(CleanupPlan.failureOf(CleanupPlan.rowsOf([scratch, workspace])), 'one delete has nothing after it')
  })

  it('counts every kind in the header while they fit on its line', () => {
    assert.strictEqual(cardOf([scratch, server, workspace])?.summary, '1 stop · 1 delete · 1 keep')
    assert.strictEqual(cardOf([scratch, step, wake, workspace])?.summary, '3 to clean up · 1 keep', 'never another word than the review’s')
  })

  it('lists the receipt in the order the clean-up runs, whatever order its ids come back in', () => {
    const rows = CleanupPlan.rowsOf([scratch, server, step, wake])
    assert.deepStrictEqual(
      CleanupPlan.inRunOrder(rows.toReversed(), each => each.plan).map(each => each.plan.verb),
      ['turn-off', 'run', 'stop', 'delete'],
    )
  })

  it('asks for the person only once the thread is archived and something can go', () => {
    const gone = (item: Leftover, removable: boolean): Leftover => ({
      ...item,
      ownerGone: true,
      removable,
      blocker: removable ? null : 'Land its changes first.',
    })
    const ready = cardOf([gone(server, true), gone(workspace, false)])
    assert.strictEqual(ready?.needs, '1 stop · 1 keep')
    assert.deepStrictEqual(
      ready?.actions.map(action => [action.title, action.primary]),
      [['Review clean-up', true]],
      'its button leads once there is something to confirm',
    )
    const kept = cardOf([gone(workspace, false)])
    assert.isNull(kept?.needs)
    assert.strictEqual(kept?.facts[0]?.value, 'Nothing to do: all is kept')
  })

  it('keeps what holds ignored files, what is in use, and what its owner refuses, each with its reason', () => {
    const view = cardOf([
      row({ id: 'workspace:a', kind: 'workspace', title: 'a', ignoredFiles: 1, brief: '.tmp/notes.md' }),
      row({ id: 'workspace:c', kind: 'workspace', title: 'c', ignoredFiles: 2 }),
      row({ id: 'owned:scratch/p', kind: 'owned', title: 'p', pictures: 2, keptAfter: 'It holds 2 pictures.' }),
      row({ id: 'trigger:f', kind: 'trigger', title: 'f', keptAfter: 'It comes from a file.' }),
      row({ id: 'workspace:b', kind: 'workspace', title: 'b', ownerGone: true, removable: true, blocker: null, inUse: { by: 'node', pid: 1 } }),
    ])
    assert.deepStrictEqual(
      view?.rows.map(each => [each.value, each.detail]),
      [
        ['Keep', '1 uncommitted file: .tmp/notes.md'],
        ['Keep', '2 uncommitted files'],
        ['Keep', '2 pictures to look at first'],
        ['Keep', 'It comes from a file'],
        ['Keep', 'in use by node'],
      ],
    )
  })

  it('says what makes a delete safe and what it weighs, and says so when nobody measured it', () => {
    const view = cardOf([
      row({ id: 'workspace:a', kind: 'workspace', title: 'a', path: '/w/a', commits: 0, sizeBytes: 2_147_483_648 }),
      row({ id: 'workspace:b', kind: 'workspace', title: 'b', path: '/w/b', commits: 0 }),
      row({ id: 'owned:bookmark/x', kind: 'owned', title: 'x', path: '/repo', brief: 'no commit beyond main' }),
    ])
    assert.deepStrictEqual(
      view?.rows.map(each => each.detail),
      ['no unlanded change, 2.0 GiB', 'no unlanded change, size not measured', 'no commit beyond main'],
    )
  })

  it('names what could not be read instead of claiming the list is whole', () => {
    const facts = cardOf([server], { failed: 'workspace' })?.facts ?? []
    assert.strictEqual(facts.find(fact => fact.label === 'Not read')?.value, 'workspace')
  })

  it('shows a process or a wake once when the thread declared it and its owner lists it too', () => {
    const declared = [
      row({ id: 'owned:process/web', kind: 'owned', title: 'declared web' }),
      row({ id: 'owned:trigger/w1', kind: 'owned', title: 'declared wake' }),
    ]
    assert.deepStrictEqual(
      cardOf([...declared, server, wake])?.rows.map(each => each.label),
      ['declared wake', 'web server'],
    )
  })

  it('prints what happens to every row in the terminal too, with its reason only when there is one', () => {
    const items = CleanupPlan.rowsOf([scratch, server, step, wake, workspace])
    const plan = CleanupPlan.threadPlanOf({ items, kinds: [], automatic: false, title: null })
    const spec = leftoversExposureEntries.find(each => each.operation === 'leftovers.list')?.render
    assert.isDefined(spec)
    const text = (renderOutput({ spec, output: { items, plan, kinds: [], overBudget: [] } })?.lines ?? []).map(line => line.text.trim())
    assert.deepStrictEqual(
      text.filter(line => /^(Keep|Run|Turn off|Stop|Delete)/u.test(line)),
      ['Turn off: will not fire again', 'Run: Close a pull request: id 7', 'Stop', 'Delete: scratch files, gone for good', 'Keep: holds 2 unlanded changes'],
    )
  })
})
