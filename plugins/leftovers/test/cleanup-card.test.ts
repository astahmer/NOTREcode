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
 * shell draws from the last such answer. No view is loaded, because the card has none of its own.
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
  return ContextCards.view({
    card: threadCleanupCard,
    answer: { known: true, shown: items.length > 0, read: 'today 18:06', items, plan },
    threadId: 't1',
    now: 0,
  })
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

  it('says that nobody has looked yet, and offers the look, instead of reading like nothing to clean up', () => {
    const answer = { known: false, shown: true, read: null, items: [], asOf: null }
    const view = ContextCards.view({ card: threadCleanupCard, answer, threadId: 't1', now: 0 })
    assert.strictEqual(view?.summary, 'Not looked up yet')
    assert.isTrue(view?.unknown, 'the card says so itself, so a place with no button can leave it out')
    assert.isUndefined(cardOf([server])?.unknown)
    assert.isNull(view?.needs)
    assert.deepStrictEqual(view?.facts, [])
    assert.deepStrictEqual(
      view?.actions.map(action => [action.title, action.command, action.input]),
      [['Preview clean-up', 'page.panel.open', { kind: 'leftovers', params: { thread: 't1' } }]],
    )
  })

  it('says what happens to each thing and who started it, in the order it runs, what is kept last', () => {
    const view = cardOf([scratch, server, step, wake, workspace])
    assert.strictEqual(view?.title, 'Clean-up')
    assert.strictEqual(view?.summary, 'Disable 1 · run 1 · stop 1 · delete 1 · keep 1', 'each number counts one kind of thing, in the button’s verbs')
    assert.deepStrictEqual(
      view?.rows.map(each => [each.label, each.value, each.detail]),
      [
        ['Check the deploy', 'Disable', 'can be enabled again'],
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
        ['Looked up', 'today 18:06'],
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
      'If disabling the trigger, a run or a stop fails, nothing is deleted. A failed delete does not stop the others.',
    )
    assert.strictEqual(CleanupPlan.failureOf(CleanupPlan.rowsOf([wake, scratch])), 'If disabling the trigger fails, nothing is deleted.')
    assert.isNull(CleanupPlan.failureOf(CleanupPlan.rowsOf([scratch, workspace])), 'one delete has nothing after it')
  })

  it('says on the confirm button what happens to which things, whatever the number of verbs', () => {
    const gone = (over: Parameters<typeof row>[0]) => row({ removable: true, blocker: null, ownerGone: true, ...over })
    const branch = (name: string) => gone({ id: `owned:bookmark/${name}`, kind: 'owned', title: name, path: '/repo' })
    const answer = (...rows: ReadonlyArray<Leftover>) => CleanupPlan.answerOf(CleanupPlan.rowsOf(rows.map(gone)))
    assert.strictEqual(answer(scratch, branch('a'), step, wake), 'Disable 1 trigger, run 1 step, delete 2 items')
    assert.strictEqual(answer(wake, row({ id: 'workspace:t2', kind: 'workspace', title: 'b', commits: 0 })), 'Disable 1 trigger, delete 1 folder')
    assert.strictEqual(answer(branch('a'), branch('b'), branch('c'), branch('d')), 'Delete 4 branches')
    assert.strictEqual(answer(branch('a')), 'Delete 1 branch')
    // One verb over different things has no shared name.
    assert.strictEqual(answer(branch('a'), scratch), 'Delete 2 items')
  })

  it('says in one line what is gone for good, with a size only when it is worth a word', () => {
    const folder = (id: string, sizeBytes: number | null = null) =>
      row({ id: `owned:tmp//repo/.tmp/${id}`, kind: 'owned', title: id, path: `/repo/.tmp/${id}`, sizeBytes })
    const branch = row({ id: 'owned:bookmark/x', kind: 'owned', title: 'x', path: '/repo' })
    const line = (...rows: ReadonlyArray<Leftover>) => CleanupPlan.finalLineOf(CleanupPlan.rowsOf(rows))
    const gib = 1024 ** 3
    assert.strictEqual(line(folder('a', gib), folder('b', gib), folder('c', gib), wake), 'Deletes 3 scratch folders for good, 3.0 GiB')
    assert.strictEqual(line(folder('a', gib), folder('b')), 'Deletes 2 scratch folders for good, at least 1.0 GiB')
    assert.strictEqual(line(folder('a')), 'Deletes 1 scratch folder for good, size not measured')
    assert.strictEqual(line(folder('a', 8), step), 'Runs 1 step and deletes 1 scratch folder for good')
    assert.isNull(line(branch, wake), 'a landed branch can be made again')
  })

  it('says where the files of a deleted folder are saved, and calls it final only while something is lost', () => {
    const save = '/home/leftovers/rescued/t1-1'
    const folder = (over: Partial<Leftover>) =>
      row({
        id: 'workspace:t1',
        kind: 'workspace',
        title: 'Compare',
        path: '/dev/thread-t1',
        project: '/dev/app',
        removable: true,
        blocker: null,
        gone: true,
        ...over,
      })
    const planned = (over: Partial<Leftover>) => CleanupPlan.rowsOf([folder(over)])
    const saved = planned({ saved: { count: 5, places: [save] }, sizeBytes: 2048 })
    assert.deepStrictEqual([saved[0]?.plan.verb, saved[0]?.plan.why], ['delete', `Deletes its folder; its 5 files are saved in ${save} · 2.0 KiB`])
    // The files come back from their copies; what else the folder held does not, and is said.
    assert.deepStrictEqual(CleanupPlan.finalOf(saved), [])
    assert.strictEqual(CleanupPlan.finalWords(saved), 'deleting the folder of “Compare”, with any build output and caches in it.')
    assert.strictEqual(CleanupPlan.finalLineOf(saved), 'Deletes 1 folder for good, 2.0 KiB')
    // A copy the project's checkout holds was not saved by anyone.
    assert.include(planned({ saved: { count: 1, places: ['/dev/app'] } })[0]?.plan.why ?? '', 'its 1 file is also in /dev/app')
    assert.notInclude(planned({})[0]?.plan.why ?? '', 'gone for good')
    // What would be lost keeps the folder, and is what the row names first.
    const kept = planned({
      removable: false,
      gone: false,
      ignoredFiles: 1,
      brief: 'report.md (no longer matches its saved copy)',
      saved: { count: 4, places: [save] },
    })
    assert.deepStrictEqual(
      [kept[0]?.plan.verb, kept[0]?.plan.why],
      ['keep', `1 unsaved file: report.md (no longer matches its saved copy). The other 4 are saved in ${save}`],
    )
  })

  it('writes the person’s home as ~ in a path, and no other folder that starts alike', () => {
    const why = (place: string) =>
      CleanupPlan.rowsOf(
        [row({ id: 'workspace:t1', kind: 'workspace', title: 'Compare', removable: true, blocker: null, gone: true, saved: { count: 2, places: [place] } })],
        { userHome: '/home/ada' },
      )[0]?.plan.why
    assert.strictEqual(why('/home/ada/.notrecode/leftovers/rescued/t1-1'), 'Deletes its folder; its 2 files are saved in ~/.notrecode/leftovers/rescued/t1-1')
    assert.strictEqual(why('/home/adams/t1-1'), 'Deletes its folder; its 2 files are saved in /home/adams/t1-1')
  })

  it('says what can be got back after the press, and how', () => {
    const saved = row({ id: 'workspace:t1', kind: 'workspace', title: 'a', removable: true, blocker: null, gone: true, saved: { count: 5, places: ['/s'] } })
    const line = (...rows: ReadonlyArray<Leftover>) => CleanupPlan.backLineOf(CleanupPlan.rowsOf(rows))
    assert.strictEqual(line(wake, saved, scratch), '1 trigger, by enabling it again; 5 files, from their copies')
    assert.isNull(line(scratch, step), 'a scratch folder and a call are gone for good')
  })

  it('leaves out a size too small to mean anything', () => {
    const why = (sizeBytes: number) => CleanupPlan.rowsOf([{ ...scratch, path: '/repo/.tmp/x', sizeBytes }])[0]?.plan.why ?? ''
    assert.notInclude(why(8), '8 B')
    assert.include(why(2048), '2.0 KiB')
  })

  it('counts every kind in the header while they fit on its line', () => {
    assert.strictEqual(cardOf([scratch, server, workspace])?.summary, 'Stop 1 · delete 1 · keep 1')
    assert.strictEqual(cardOf([scratch, step, wake, workspace])?.summary, 'Disable 1 · run 1 · delete 1 · keep 1', 'never another word than the review’s')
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
    assert.strictEqual(ready?.needs, 'Stop 1 · keep 1')
    assert.deepStrictEqual(
      ready?.actions.map(action => [action.title, action.primary]),
      [['Review clean-up', true]],
      'its button leads once there is something to confirm',
    )
    const kept = cardOf([gone(workspace, false)])
    assert.isNull(kept?.needs)
    assert.strictEqual(kept?.facts.find(fact => fact.label === 'When')?.value, 'Nothing to do: all is kept')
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
        ['Keep', '1 unsaved file: .tmp/notes.md. Save it and the folder can be deleted'],
        ['Keep', '2 unsaved files. Save them and the folder can be deleted'],
        ['Keep', '2 files to look at first'],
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
      text.filter(line => /^(Keep|Run|Disable|Stop|Delete)/u.test(line)),
      ['Disable: can be enabled again', 'Run: Close a pull request: id 7', 'Stop', 'Delete: scratch files, gone for good', 'Keep: holds 2 unlanded changes'],
    )
  })

  it('prints what the automatic clean-up would remove with each size and the total, and no command that removes it', () => {
    const spec = leftoversExposureEntries.find(each => each.operation === 'leftovers.list')?.render
    assert.isDefined(spec)
    const items = [
      { ...scratch, sizeBytes: 2048 },
      { ...workspace, sizeBytes: null },
    ]
    const linesOf = (output: { readonly items: ReadonlyArray<Leftover>; readonly automatic?: { count: number; bytes: number; unmeasured: number } }) =>
      (renderOutput({ spec, output: { kinds: [], overBudget: [], ...output } })?.lines ?? []).map(line => line.text.trim())
    const listed = linesOf({ items, automatic: { count: 2, bytes: 2048, unmeasured: 1 } })
    assert.deepStrictEqual(
      listed.filter(line => line.startsWith('size ')),
      ['size 2.0 KiB'],
      'a folder nobody measured prints no size',
    )
    assert.strictEqual(listed.at(-1), 'automatic clean-up: 2 would go now, 2.0 KiB measured, 1 not measured. Nothing was removed.')
    assert.notInclude(listed.join('\n'), 'leftovers remove')
    assert.include(linesOf({ items }), 'next: notre leftovers remove <id> --yes', 'the plain list still names the next step')
  })
})
