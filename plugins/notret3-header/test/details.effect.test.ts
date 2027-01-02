// @vitest-environment happy-dom
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { IslandEvents } from '@notrecode/web-plugin'
import { Effect } from 'effect'
import { threadDetails } from '../src/ui-metadata.ts'
import { ageOf, askedAtMost, DetailsMessage, lineCounts, LoadDetails, noFacts, StartDetails, ThreadDetailsNoDeps } from '../src/ui/details.ts'

const asking = 'notret3-details-pending'
const row = (name: string) => Locator.attr('data-details-row', name)

const facts = {
  where: { machine: 'devbox', folder: '/work/ledger', name: 'ledger', editor: 'VS Code' },
  script: { id: 'dev', name: 'Dev' },
  changes: { branch: 'feat/totals', base: 'main', added: 15, removed: 2 },
  project: '',
  pending: false,
  ageMinutes: null,
}

describe("NOTREt3's thread details card", () => {
  it("fills the thread's context region with one island item", () => {
    assert.strictEqual(threadDetails.slot, 'thread.context')
    assert.strictEqual(threadDetails.source.module, '@notrecode/notret3-header/ui/details')
  })

  it('sums the lines each revision added and removed against the base', () => {
    assert.deepStrictEqual(lineCounts({ revisions: [{ stats: { additions: 10, deletions: 2 } }, {}, { stats: { additions: 5, deletions: 0 } }] }), {
      added: 15,
      removed: 2,
    })
  })

  it.effect("reads t3code's rows: the machine, the checkout, Open in editor, Dev, the branch and its changes vs the base", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ThreadDetailsNoDeps, {})
      s.resolve(StartDetails, DetailsMessage.Started({ threadId: 't1', project: '' }))
      s.resolve(LoadDetails, DetailsMessage.Loaded({ facts }))
      s.expect(row('host')).toHaveText('devbox')
      s.expect(row('checkout')).toHaveText('Local checkout')
      s.expect(row('checkout')).toHaveAttribute('data-tip', '/work/ledger')
      s.expect(row('editor')).toHaveText('Open in editor')
      s.expect(row('script')).toHaveText('Dev')
      s.expect(row('branch')).toHaveText('feat/totals')
      s.expect(row('changes')).toHaveText('Changesvs main+15-2')
      s.click(row('editor')).emitted(IslandEvents.RunCommand({ command: 'hostopen.open', input: {} }))
      s.click(row('script')).emitted(IslandEvents.RunCommand({ command: 'projectscripts.run', input: { id: 'dev' } }))
      s.click(row('changes')).emitted(IslandEvents.OpenPanel({ kind: 'review', params: { thread: 't1' } }))
    }),
  )

  it.effect('a read the server cannot answer leaves its rows out, and a machine with no editor cannot press Open in editor', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ThreadDetailsNoDeps, {})
      s.resolve(StartDetails, DetailsMessage.Started({ threadId: 't1', project: '' }))
      s.resolve(LoadDetails, DetailsMessage.Loaded({ facts: { ...facts, where: { ...facts.where, machine: null, editor: null }, script: null, changes: null } }))
      s.expect(row('host')).toHaveText('This machine')
      s.expect(row('editor')).toHaveAttribute('disabled', '')
      s.expect(row('script')).toBeAbsent()
      s.expect(row('branch')).toBeAbsent()
    }),
  )

  it("says how old a project's figures are", () => {
    assert.deepStrictEqual([0, 4, 59, 61, 180].map(ageOf), ['just now', '4 min ago', '59 min ago', '1 h ago', '3 h ago'])
  })

  it.effect("on the New page reads the picked project: its rows press the project's commands and its figures carry their age", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ThreadDetailsNoDeps, {})
      s.resolve(StartDetails, DetailsMessage.Started({ threadId: '', project: '/work/ledger' }))
      s.resolve(LoadDetails, DetailsMessage.Loaded({ facts: { ...facts, project: '/work/ledger', ageMinutes: 4 } }))
      s.expect(row('branch')).toHaveText('feat/totals')
      s.expect(row('changes')).toHaveText('Changesvs main+15-2')
      s.expect(row('changes')).toHaveAttribute('data-tip', 'Read 4 min ago')
      s.click(row('editor')).emitted(IslandEvents.RunCommand({ command: 'hostopen.project', input: { project: '/work/ledger' } }))
      s.click(row('script')).emitted(IslandEvents.RunCommand({ command: 'projectscripts.project', input: { id: 'dev', project: '/work/ledger' } }))
    }),
  )

  it.effect('on the New page says the changes are not known yet while the first read goes on, and hides a card with nothing to say', () =>
    Effect.gen(function* () {
      const empty = yield* HtmlScene.make(ThreadDetailsNoDeps, {})
      empty.resolve(StartDetails, DetailsMessage.Started({ threadId: '', project: '' }))
      empty.resolve(LoadDetails, DetailsMessage.Loaded({ facts: noFacts }))
      empty.expect(Locator.attr('data-part', 'notret3-details')).toHaveAttribute('hidden', '')
      empty.expect(row('host')).toBeAbsent()

      const s = yield* HtmlScene.make(ThreadDetailsNoDeps, {})
      s.resolve(StartDetails, DetailsMessage.Started({ threadId: '', project: '' }))
      s.resolve(LoadDetails, DetailsMessage.Loaded({ facts: { ...noFacts, where: facts.where, project: '/work/ledger', pending: true } }))
      s.expect(row('changes')).toHaveText('Changesnot known yet')
      s.expect(row('branch')).toBeAbsent()
    }),
  )

  it.effect('stops asking when git or jj never answers, and says so', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ThreadDetailsNoDeps, {})
      const waiting = DetailsMessage.Loaded({ facts: { ...noFacts, where: facts.where, project: '/work/ledger', pending: true } })
      s.resolve(StartDetails, DetailsMessage.Started({ threadId: '', project: '/work/ledger' }))
      s.resolve(LoadDetails, waiting)
      s.expect(row('changes')).toHaveText('Changesnot known yet')
      for (let asked = 1; asked < askedAtMost; asked++) {
        assert.include(s.subscriptions, asking)
        s.subscription(asking, DetailsMessage.Changed())
        s.resolve(LoadDetails, waiting)
      }
      s.expect(row('changes')).toHaveText('Changesnot known: git or jj did not answer')
      assert.notInclude(s.subscriptions, asking)
    }),
  )

  it.effect('a folder whose read fails settles with no changes row and asks nothing more', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ThreadDetailsNoDeps, {})
      s.resolve(StartDetails, DetailsMessage.Started({ threadId: '', project: '/work/plain' }))
      s.resolve(LoadDetails, DetailsMessage.Loaded({ facts: { ...noFacts, where: facts.where, project: '/work/plain', pending: true } }))
      assert.include(s.subscriptions, asking)
      s.subscription(asking, DetailsMessage.Changed())
      s.resolve(LoadDetails, DetailsMessage.Loaded({ facts: { ...noFacts, where: facts.where, project: '/work/plain' } }))
      s.expect(row('checkout')).toHaveText('Local checkout')
      s.expect(row('changes')).toBeAbsent()
      assert.deepStrictEqual(s.subscriptions, [])
    }),
  )
})
