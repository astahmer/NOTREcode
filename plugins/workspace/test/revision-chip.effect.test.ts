// @vitest-environment happy-dom
import { PreviewCard, PreviewCardEvents } from '@effect/ui-kit'
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { IslandEvents } from '@notrecode/web-plugin'
import { Effect } from 'effect'
import RevisionChipIsland, { LoadGraph, Message, ReadParams, Resolve, RevisionChipNoDeps } from '../src/ui/revision-chip.ts'
import { slotWhenHolds } from '@notrecode/runtime-contracts/slot-when'
import { revisionChip, revisionCodeChip, revisionCommitChip } from '../src/ui-metadata.ts'
import type { VcsRevision } from '../src/vcs-contracts.ts'
import { layoutGraph } from '../src/vcs-graph.ts'

/**
 * DSH's revision reference (owner round 5, r5-img1): `jj:<change id>` in a message is a chip naming the revision's first
 * line; its card shows the commit and change ids and the graph around it with the History panel's own rows, the named
 * one marked; a click opens the Version control panel on it. A ref no revision answers is its raw text, muted, and its
 * card says it was not found.
 */

const found = { root: '/work/app', vcs: 'jj' as const, changeId: 'mtkznkrwxttuabcd', commitId: '66db976e3f00aa11', title: "feat(web): DSH's turn rail" }

type Unplaced = Omit<VcsRevision, 'graph'>
const revision = (fields: Pick<Unplaced, 'changeId' | 'commitId' | 'parents' | 'description'> & Partial<Unplaced>): Unplaced => ({
  shortId: fields.changeId.slice(0, 4),
  uniquePrefix: fields.changeId.slice(0, 1),
  empty: false,
  author: 'Ada',
  timestamp: 0,
  bookmarks: [],
  tags: [],
  workspaces: [],
  workingCopy: false,
  conflict: false,
  immutable: false,
  ...fields,
})

/** Three revisions around the named one, laid out by the plugin's own graph, as `vcs.log` answers them. */
const rows: ReadonlyArray<VcsRevision> = (() => {
  const unplaced = [
    revision({
      changeId: 'pvxlpvxl',
      commitId: 'c-child',
      parents: ['66db976e3f00aa11'],
      description: 'feat(web): queue',
      workspaces: [{ name: 'default', label: 'default', thread: null }],
    }),
    revision({
      changeId: found.changeId,
      commitId: found.commitId,
      parents: ['c-base'],
      description: found.title,
      bookmarks: [{ name: 'r3-c7-rail', remote: null }],
    }),
    revision({
      changeId: 'oqtkoqtk',
      commitId: 'c-base',
      parents: [],
      description: 'feat(web-plugin): SelectField',
      bookmarks: [{ name: 'main', remote: null }],
    }),
  ]
  const laid = layoutGraph(unplaced.map(entry => ({ commitId: entry.commitId, parents: entry.parents, bookmarks: [] })))
  return unplaced.map((entry, index) => ({
    ...entry,
    graph: laid[index]?.graph ?? { lane: 0, color: 0, laneCount: 1, incoming: [], passing: [], outgoing: [] },
  }))
})()

const chip = Locator.attr('data-revision-chip')

/** The chip as a message draws it: the slot handed it `jj:mtkz` in thread t1. */
const drawn = () =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(RevisionChipNoDeps, {})

    s.resolve(ReadParams, Message.Params({ ref: 'mtkz', thread: 't1', scheme: 'jj' }))
    s.expectExact(Resolve.make({ ref: 'mtkz', thread: 't1' }))
    return s
  })

const hover = PreviewCardEvents.RequestedOpen({ triggerId: null, reason: 'trigger-hover' })

describe('the revision chip', () => {
  it('fills the timeline’s `markdown.inline:jj` slot with its own island', () => {
    assert.deepStrictEqual([revisionChip.slot, revisionChip.source.module], ['markdown.inline:jj', '@notrecode/workspace/ui/revision-chip'])
    assert.strictEqual(RevisionChipIsland.events, IslandEvents)
  })

  it.effect('names the revision, shows the graph around it on hover, and opens Version control on it', () =>
    Effect.gen(function* () {
      const s = yield* drawn()
      s.expect(chip).toHaveAttribute('data-revision-chip', 'loading')
      s.resolve(Resolve, Message.Resolved({ found }))
      s.expect(chip).toHaveAttribute('data-revision-chip', found.changeId)
      s.expect(chip).toHaveText(found.title)
      s.childEmit(PreviewCard, 'revision-card', hover)
      s.expectExact(LoadGraph.make({ root: found.root, vcs: 'jj', changeId: found.changeId, commitId: found.commitId }))
      s.expect(Locator.attr('data-revision-card', 'mtkz')).toHaveText(/Revision graph · 66db976e3/)
      s.expect(Locator.attr('data-revision-card', 'mtkz')).toHaveText(/Commit ID: 66db976e.*Change ID: mtkznkrwxttu/)
      s.resolve(LoadGraph, Message.GraphLoaded({ rows }))
      s.expect(Locator.attr('data-revision-graph', '3')).toExist()
      s.expect(Locator.attr('aria-current', 'true')).toHaveAttribute('data-vcs-revision', found.changeId)
      s.expect(Locator.attr('data-bookmark', 'r3-c7-rail')).toExist()
      s.expect(Locator.attr('data-graph-lane')).toHaveCount(3)
      // A second hover reads nothing again: the graph is the card's until the chip leaves.
      s.childEmit(PreviewCard, 'revision-card', PreviewCardEvents.RequestedClose({ reason: 'trigger-hover' }))
      s.childEmit(PreviewCard, 'revision-card', hover)
      s.expectNone()
      s.click(chip).emitted(IslandEvents.OpenPanel({ kind: 'vcs-history', params: { threadId: 't1', revision: found.changeId } }))
    }),
  )

  it.effect('an unknown ref stays its raw text, muted, and its card says it was not found', () =>
    Effect.gen(function* () {
      const s = yield* drawn()
      s.resolve(Resolve, Message.Missing())
      s.expect(chip).toHaveAttribute('data-revision-chip', 'missing')
      s.expect(chip).toHaveText('jj:mtkz')
      s.childEmit(PreviewCard, 'revision-card', hover)
      s.expectNone()
      s.expect(Locator.attr('data-revision-missing')).toHaveText("No revision mtkz in this thread's repository.")
    }),
  )

  // Owner, 2026-12-15: `a8c03454` in an answer stayed plain code. A bare code span shaped like a revision is offered the
  // same chip (`markdown.inline:code`); one no revision answers stays code, so an ordinary word never becomes a link.
  it('draws from bare code spans shaped like a jj change id or a commit id, never from words, numbers or operations', () => {
    assert.strictEqual(revisionCodeChip.slot, 'markdown.inline:code')
    assert.strictEqual(revisionCodeChip.source.module, revisionChip.source.module)
    const draws = (value: string) => slotWhenHolds({ when: revisionCodeChip.when, params: { value } })
    for (const value of ['a8c03454', 'kxqpmzvw', '66db976e3f00aa11']) assert.isTrue(draws(value), value)
    for (const value of ['cancelled', 'runs.list', '12345678', 'deadbeef', 'kxqp', 'thread-1', 'jj:kxqpmzvw']) assert.isFalse(draws(value), value)
  })

  it.effect('a bare code span stays code while it reads and when no revision answers it, and is the chip once one does', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(RevisionChipNoDeps, {})
      s.resolve(ReadParams, Message.Params({ ref: 'a8c03454', thread: 't1', scheme: 'code' }))
      s.expectExact(Resolve.make({ ref: 'a8c03454', thread: 't1' }))
      s.expect(Locator.tag('code')).toHaveText('a8c03454')
      s.resolve(Resolve, Message.Missing())
      s.expect(Locator.tag('code')).toHaveText('a8c03454')
      s.expect(chip).toHaveAttribute('data-revision-chip', 'missing')
      s.expect(Locator.text('jj:a8c03454')).toBeAbsent()
      const known = yield* HtmlScene.make(RevisionChipNoDeps, {})
      known.resolve(ReadParams, Message.Params({ ref: '66db976e', thread: 't1', scheme: 'code' }))
      known.expectExact(Resolve.make({ ref: '66db976e', thread: 't1' }))
      known.resolve(Resolve, Message.Resolved({ found }))
      known.expect(chip).toHaveText(found.title)
    }),
  )

  // Owner, 2026-12-18: an agent names a commit as `commit:8e4eb474`; the same chip draws it, and one no revision answers
  // keeps the `commit:` it was written with.
  it.effect('draws `commit:<hex>` and keeps that prefix when no revision answers it', () =>
    Effect.gen(function* () {
      assert.strictEqual(revisionCommitChip.slot, 'markdown.inline:commit')
      const draws = (value: string) => slotWhenHolds({ when: revisionCommitChip.when, params: { value } })
      for (const value of ['8e4eb474', '66db976e3f00']) assert.isTrue(draws(value), value)
      for (const value of ['8e4eb4', 'kxqpmzvw', '8E4EB474']) assert.isFalse(draws(value), value)
      const s = yield* HtmlScene.make(RevisionChipNoDeps, {})
      s.resolve(ReadParams, Message.Params({ ref: '8e4eb474', thread: 't1', scheme: 'commit' }))
      s.expectExact(Resolve.make({ ref: '8e4eb474', thread: 't1' }))
      s.resolve(Resolve, Message.Missing())
      s.expect(chip).toHaveText('commit:8e4eb474')
    }),
  )
})
