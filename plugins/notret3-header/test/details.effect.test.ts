// @vitest-environment happy-dom
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { IslandEvents } from '@notrecode/web-plugin'
import { Effect } from 'effect'
import { threadDetails } from '../src/ui-metadata.ts'
import { DetailsMessage, lineCounts, LoadDetails, StartDetails, ThreadDetailsNoDeps } from '../src/ui/details.ts'

const row = (name: string) => Locator.attr('data-details-row', name)

const facts = {
  where: { machine: 'devbox', folder: '/work/ledger', name: 'ledger', editor: 'VS Code' },
  script: { id: 'dev', name: 'Dev' },
  changes: { branch: 'feat/totals', base: 'main', added: 15, removed: 2 },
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
      s.resolve(StartDetails, DetailsMessage.Started({ threadId: 't1' }))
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
      s.resolve(StartDetails, DetailsMessage.Started({ threadId: 't1' }))
      s.resolve(LoadDetails, DetailsMessage.Loaded({ facts: { where: { ...facts.where, machine: null, editor: null }, script: null, changes: null } }))
      s.expect(row('host')).toHaveText('This machine')
      s.expect(row('editor')).toHaveAttribute('disabled', '')
      s.expect(row('script')).toBeAbsent()
      s.expect(row('branch')).toBeAbsent()
    }),
  )
})
