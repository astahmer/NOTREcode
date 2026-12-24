import { ReachEdge } from '@notrecode/web-plugin/reach-edge'
import { HtmlCommand } from '@effect/ui/html'
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator, Story } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { Menu, MenuEvents } from '@effect/ui-kit'
import { IslandEvents } from '@notrecode/web-plugin'
import { toasts } from '@notrecode/web-plugin/toast'
import { pageMenuItems } from '@notrecode/web-plugin/menu-items'
import type { MenuItem } from '@notrecode/runtime-contracts/ui'
import { Effect } from 'effect'
import { vcsHistoryPanel } from '../src/ui-metadata.ts'
import VcsHistoryIsland, {
  LoadLog,
  LoadRoots,
  ReadPatch,
  RunRewrite,
  ReadOpening,
  RunWrite,
  ShowRevision,
  VcsHistoryEvents,
  VcsHistoryMessage,
  VcsHistoryNoDeps,
  vcsUrl,
  VcsRowMenu,
} from '../src/ui/vcs-history.ts'
import { PanelUrl } from '@notrecode/web-plugin/url-state'
import { dragTypes } from '../src/ui/revision-rows.ts'
import { RewriteConfirm } from '../src/ui/rewrite-confirm.ts'
import type { VcsKind, VcsLandmark, VcsRevision } from '../src/vcs-contracts.ts'
import { layoutGraph } from '../src/vcs-graph.ts'

/**
 * The VCS graph on Effect UI, against a log laid out by the plugin's own graph layout: the rows draw what `vcs.log`
 * returns (lanes, workspace and bookmark badges, muted empty revisions, ages), the landmark chips select and scroll to
 * their revision and read it with `vcs.show`, every toolbar button is an operation (Push only after a confirmation), a
 * git repository leaves out what git cannot do, a failed read names its next step, and two panels keep their own state.
 */

const root = '/work/app'
/** The moment the log was read: ages are measured from it, so they never depend on the clock running the test. */
const now = 1_800_000_000_000
const minute = 60_000

type Unplaced = Omit<VcsRevision, 'graph'>

const revision = (fields: Partial<Unplaced> & Pick<Unplaced, 'changeId' | 'commitId' | 'parents'>): Unplaced => ({
  shortId: fields.changeId.slice(0, 4),
  uniquePrefix: fields.changeId.slice(0, 1),
  description: '',
  empty: false,
  author: 'Ada',
  timestamp: now - minute,
  bookmarks: [],
  tags: [],
  workspaces: [],
  workingCopy: false,
  conflict: false,
  immutable: false,
  ...fields,
})

/** The `thread-<id>` workspace the fixture's thread answers with a title, and one whose thread is gone. */
const ownedWorkspace = { name: 'thread-4fbbaf05-6a1c-4d3e-9f2b-1c3d5e7f9a0b', label: 'Graph chip titles', thread: '4fbbaf05-6a1c-4d3e-9f2b-1c3d5e7f9a0b' }
const goneWorkspace = { name: 'thread-0f0f0f0f-1111-4222-8333-444455556666', label: '0f0f0f0f', thread: null }

/** main ← a and main ← b, merged; this checkout's working copy on the merge; another workspace's on main. */
const unplaced: ReadonlyArray<Unplaced> = [
  revision({
    changeId: 'wwwwwwww',
    commitId: 'c-wc',
    parents: ['c-merge'],
    workspaces: [{ name: 'default', label: 'default', thread: null }],
    workingCopy: true,
    empty: true,
    timestamp: now - minute,
  }),
  revision({
    changeId: 'oooooooo',
    commitId: 'c-other',
    parents: ['c-main'],
    workspaces: [{ name: 'web-ux', label: 'web-ux', thread: null }],
    empty: true,
    description: 'wip',
    timestamp: now - 5 * minute,
  }),
  revision({ changeId: 'mmmmmmmm', commitId: 'c-merge', parents: ['c-a', 'c-b'], description: 'merge a and b', timestamp: now - 120 * minute }),
  revision({
    changeId: 'aaaaaaaa',
    commitId: 'c-a',
    parents: ['c-main'],
    description: 'feat: a',
    workspaces: [ownedWorkspace, goneWorkspace],
    bookmarks: [
      { name: 'feat-a', remote: null },
      { name: 'feat-a', remote: 'origin' },
    ],
    timestamp: now - 24 * 60 * minute,
  }),
  revision({ changeId: 'bbbbbbbb', commitId: 'c-b', parents: ['c-main'], description: 'fix: b', conflict: true, timestamp: now - 3 * 24 * 60 * minute }),
  revision({
    changeId: 'kkkkkkkk',
    commitId: 'c-main',
    parents: ['c-root'],
    description: 'base',
    bookmarks: [
      { name: 'main', remote: null },
      { name: 'main', remote: 'origin' },
    ],
    immutable: true,
    timestamp: now - 40 * 24 * 60 * minute,
  }),
]

/** The log as `vcs.log` answers it: the same layout the operation runs, so the rows carry real lanes. */
const logOf = (vcs: VcsKind, landmarks: ReadonlyArray<VcsLandmark> = defaultLandmarks) => {
  const byCommit = new Map(unplaced.map(entry => [entry.commitId, entry]))
  const rows = layoutGraph(
    unplaced.map(entry => ({
      commitId: entry.commitId,
      parents: entry.parents,
      bookmarks: entry.bookmarks.flatMap(ref => (ref.remote === null ? [ref.name] : [])),
    })),
  )
  return {
    root,
    vcs,
    revset: 'trunk()..(@ | working_copies())',
    truncated: false,
    landedHidden: 0,
    landmarks: [...landmarks],
    checkout: { kind: 'root' as const, name: 'app', repository: root },
    revisions: rows.flatMap(row => {
      const entry = byCommit.get(row.commitId)
      return entry === undefined ? [] : [{ ...entry, graph: row.graph }]
    }),
  }
}

const defaultLandmarks: ReadonlyArray<VcsLandmark> = [
  { id: 'current', label: 'Current', changeId: 'wwwwwwww' },
  { id: 'trunk-remote', label: 'main@origin', changeId: null },
  { id: 'trunk', label: 'main', changeId: 'kkkkkkkk' },
  { id: 'default', label: 'Default', changeId: 'wwwwwwww' },
]

/** The page's focused thread, which a panel with no thread of its own and no pick follows. */
const thread = 'thread-1'
const follows = { root: '', thread }

/** What a panel opens with: no thread of its own, no pick in the address bar, `thread-1` focused. */
const opening = (fields: Partial<{ revision: string; thread: string; pick: string; query: string; landed: string; focused: string }> = {}) =>
  VcsHistoryMessage.Opened({ revision: '', thread: '', pick: '', query: '', landed: '', focused: thread, ...fields })

/** The panel as it opens: its reads resolved, so each scene drives only the interaction it is about. */
const opened = (vcs: VcsKind = 'jj', log = logOf(vcs)) =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(VcsHistoryNoDeps, {})

    s.expectExact(ReadOpening.make(), LoadRoots.make())
    s.resolve(ReadOpening, opening())
    s.expectHas(LoadLog.make({ ...follows, revset: '', hideEmpty: true, hideLanded: true, limit: 200 }))
    return s
      .resolve(LoadLog, VcsHistoryMessage.Loaded({ log, now }))
      .emitted(IslandEvents.TitleChanged({ title: '' }))
      .resolve(LoadRoots, VcsHistoryMessage.RootsLoaded({ roots: [{ root: '/work/app-threads/thread-1', label: 'thread-1' }], serverProject: null }))
  })

const row = (changeId: string) => Locator.attr('data-vcs-revision', changeId)

describe('VCS graph', () => {
  it('the workspace plugin contributes the panel kind, drawn by its own island, with a rail tab', () => {
    assert.deepStrictEqual(
      [vcsHistoryPanel.id, vcsHistoryPanel.title, vcsHistoryPanel.multiple, vcsHistoryPanel.rail, vcsHistoryPanel.source.module],
      ['vcs-history', 'VCS', true, true, '@notrecode/workspace/ui/vcs-history'],
    )
    assert.isDefined(VcsHistoryIsland.component)
    assert.strictEqual(VcsHistoryIsland.events, VcsHistoryEvents)
    assert.deepStrictEqual(Object.keys(VcsHistoryIsland.urlParams?.fields ?? {}), ['threadId', 'revision'])
  })

  it('the inline confirm: Abandon asks in the danger tone, a new bookmark or a history-neutral write runs at once, a no-op refuses', () => {
    const revisions = logOf('jj').revisions
    const abandon = RewriteConfirm.preview(revisions, { _tag: 'Abandon', revision: 'bbbbbbbb' }, 'jj')
    assert.deepInclude(abandon, { kind: 'abandon', tone: 'danger', verb: 'Abandon', summary: 'Abandon bbbb' })
    assert.isNull(RewriteConfirm.preview(revisions, { _tag: 'Bookmark', name: 'fresh', revision: 'bbbbbbbb' }, 'jj'))
    assert.isNull(RewriteConfirm.preview(revisions, { _tag: 'Edit', revision: 'bbbbbbbb' }, 'jj'))
    assert.strictEqual(RewriteConfirm.preview(revisions, { _tag: 'Bookmark', name: 'main', revision: 'kkkkkkkk' }, 'jj'), 'main already points at kkkk.')
    assert.deepInclude(RewriteConfirm.preview(revisions, { _tag: 'Bookmark', name: 'feat-a', revision: 'kkkkkkkk' }, 'jj'), {
      summary: 'Move feat-a backwards to kkkk',
    })
    assert.deepInclude(RewriteConfirm.preview(revisions, { _tag: 'Bookmark', name: 'feat-a', revision: 'bbbbbbbb' }, 'jj'), {
      summary: 'Move feat-a sideways to bbbb',
    })
    assert.strictEqual(RewriteConfirm.anchor({ _tag: 'Rebase', revision: 'aaaaaaaa', onto: 'bbbbbbbb', what: 'branch' }), 'bbbbbbbb')
  })
})

describe('VCS graph on Effect UI', () => {
  it.effect('scene: every revision is a row with its lanes, badges, an italic (empty), its age and its change id', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.expect(Locator.attr('data-vcs-title')).toHaveText('VCS')
      s.expect(Locator.attr('data-vcs-kind', 'jj')).toHaveText('jj')
      s.expect(Locator.attr('data-vcs-rows', '6')).toExist()
      s.expect(Locator.attr('data-vcs-revision')).toHaveCount(6)
      // The working copy: its workspace chip, jj log's "(empty) (no description)", the age from when the log was read, then
      // the change id with its unique prefix marked (DSH's row end).
      s.expect(Locator.attr('data-working-copy', 'true')).toHaveAttribute('data-empty', 'true')
      s.expect(Locator.attr('data-workspace', 'default')).toHaveText('default')
      s.expect(Locator.attr('data-workspace', 'web-ux')).toHaveText('web-ux')
      // A thread's own workspace reads its thread's title; the whole `thread-<id>` name stays in the tooltip, and a
      // workspace whose thread nothing matches leaves the id's short form instead of the long folder name.
      s.expect(Locator.attr('data-workspace', ownedWorkspace.name)).toHaveText('Graph chip titles')
      s.expect(Locator.attr('data-workspace', ownedWorkspace.name)).toHaveAttribute('data-tip', `Workspace ${ownedWorkspace.name}`)
      s.expect(Locator.attr('data-workspace', goneWorkspace.name)).toHaveText('0f0f0f0f')
      s.expect(Locator.inside(row('wwwwwwww'), Locator.attr('data-description'))).toHaveText('(empty) (no description)')
      s.expect(Locator.inside(row('oooooooo'), Locator.attr('data-description'))).toHaveText('(empty) wip')
      s.expect(Locator.inside(row('wwwwwwww'), Locator.attr('data-age'))).toHaveText('1m')
      s.expect(Locator.inside(row('wwwwwwww'), Locator.attr('data-change-id'))).toHaveText('wwww')
      s.expect(Locator.inside(row('wwwwwwww'), Locator.attr('data-unique'))).toHaveText('w')
      s.expect(Locator.attr('data-change-id')).toHaveCount(6)
      // Bookmarks (owner round 11): one badge per name, `main` with a marker for the remote that holds it here too.
      s.expect(Locator.attr('data-bookmark', 'main')).toHaveText('main')
      s.expect(Locator.attr('data-bookmark', 'main')).toHaveAttribute('data-remotes', 'origin')
      s.expect(Locator.attr('data-bookmark', 'main@origin')).toBeAbsent()
      s.expect(Locator.attr('data-bookmark', 'feat-a')).toHaveAttribute('data-remotes', 'origin')
      s.expect(Locator.attr('data-bookmark')).toHaveCount(2)
      // The lanes: the trunk in lane 0, the merge's two sides in two lanes.
      s.expect(Locator.attr('data-graph-lane')).toHaveCount(6)
      s.check(() => {
        const merge = logOf('jj').revisions.find(entry => entry.changeId === 'mmmmmmmm')
        assert.strictEqual(merge?.graph.outgoing.length, 2)
      })
      s.expect(Locator.inside(row('kkkkkkkk'), Locator.attr('data-age'))).toHaveText('Dec 6, 2026')
      // The landmarks are one quiet picker (owner round 13); one the log does not hold is dimmed in its menu, never a guess.
      s.expect(Locator.attr('data-vcs-target')).toHaveAccessibleName('Go to a landmark: Current')
      s.expect(Locator.attr('data-vcs-landmark')).toHaveCount(4)
      s.expect(Locator.attr('data-vcs-landmark', 'trunk-remote')).toHaveAttribute('aria-disabled', 'true')
      s.expect(Locator.attr('data-vcs-landmark', 'compare')).toBeAbsent()
    }),
  )

  it.effect('story: a landmark picked from the target picker selects its revision, scrolls to it and reads it; one not in the view does nothing', () =>
    Effect.gen(function* () {
      const s = yield* Story.make(VcsHistoryNoDeps, {})
      s.resolve(ReadOpening, opening())
        .resolve(LoadLog, VcsHistoryMessage.Loaded({ log: logOf('jj'), now }))
        .emitted(IslandEvents.TitleChanged({ title: '' }))
        .resolve(LoadRoots, VcsHistoryMessage.RootsLoaded({ roots: [], serverProject: null }))
      s.send(VcsHistoryMessage.ToggledTarget({ open: true }))
      assert.isTrue(s.model.targetOpen)
      s.send(VcsHistoryMessage.PickedLandmark({ id: 'trunk-remote' }))
      assert.isNull(s.model.selected, 'main@origin is not in this view')
      s.send(VcsHistoryMessage.PickedLandmark({ id: 'trunk' }))
      s.expectHas(ShowRevision.make({ root, changeId: 'kkkkkkkk' }))
      assert.strictEqual(s.model.selected, 'kkkkkkkk')
      assert.strictEqual(s.model.target, 'trunk')
      assert.isFalse(s.model.targetOpen)
      s.resolve(HtmlCommand.ScrollIntoView, { found: true })
      s.resolve(ShowRevision, VcsHistoryMessage.Shown({ detail: { changeId: 'kkkkkkkk', description: 'base', files: [] } }))
    }),
  )

  it.effect('scene: a selected revision reads its description and files, and the target picker names its landmark', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.click(Locator.inside(row('kkkkkkkk'), Locator.attr('role', 'option')))
      s.expectHas(ShowRevision.make({ root, changeId: 'kkkkkkkk' }))
      s.expect(Locator.attr('data-vcs-target', 'trunk')).toHaveAccessibleName('Go to a landmark: main')
      s.expect(Locator.attr('aria-selected', 'true')).toHaveCount(1)
      s.resolve(
        ShowRevision,
        VcsHistoryMessage.Shown({
          detail: {
            changeId: 'kkkkkkkk',
            description: 'base\n\nThe first revision.',
            files: [
              { path: 'src/a.ts', status: 'added', additions: 12, deletions: 0 },
              { path: 'README.md', status: 'modified', additions: 3, deletions: 1 },
            ],
          },
        }),
      )
      s.expect(Locator.attr('data-vcs-detail', 'kkkkkkkk')).toExist()
      s.expect(Locator.attr('data-vcs-description')).toHaveText(/The first revision/)
      s.expect(Locator.attr('data-vcs-files', '2')).toExist()
      s.expect(Locator.attr('data-vcs-file', 'src/a.ts')).toHaveText('Aa.tssrc+12 -0')
      // DSH's lazy diff: a file row reads its own patch only once opened, and draws its lines.
      s.expect(Locator.attr('data-vcs-patch')).toBeAbsent()
      s.click(Locator.inside(Locator.attr('data-vcs-file', 'src/a.ts'), Locator.attr('aria-expanded', 'false')))
      s.expectExact(ReadPatch.make({ root, changeId: 'kkkkkkkk', path: 'src/a.ts' }))
      s.resolve(
        ReadPatch,
        VcsHistoryMessage.Patched({
          changeId: 'kkkkkkkk',
          path: 'src/a.ts',
          patch: 'diff --git a/src/a.ts b/src/a.ts\n@@ -0,0 +1 @@\n+export const a = 1',
          truncated: false,
        }),
      )
      s.expect(Locator.attr('data-vcs-patch', 'Patch of src/a.ts')).toHaveText(/export const a = 1/)
      s.expect(Locator.attr('data-line', 'add')).toHaveCount(1)
      // The tree view puts each file under its folder; Full diff reads the whole revision.
      s.click(Locator.attr('data-vcs-files-view', 'tree'))
      s.expect(Locator.attr('data-vcs-folder', 'src')).toExist()
      s.click(Locator.attr('data-vcs-action', 'full-diff'))
      s.expectExact(ReadPatch.make({ root, changeId: 'kkkkkkkk', path: '' }))
      s.resolve(ReadPatch, VcsHistoryMessage.PatchFailed({ changeId: 'kkkkkkkk', path: '', problem: { message: 'jj exited 1', hint: '' } }))
      s.expect(Locator.inside(Locator.attr('data-vcs-patch-fold'), Locator.attr('role', 'alert'))).toHaveText('jj exited 1')
      // A second click on the selected row closes its details.
      s.click(Locator.inside(row('kkkkkkkk'), Locator.attr('role', 'option')))
      s.expect(Locator.attr('data-vcs-detail')).toBeAbsent()
    }),
  )

  it.effect('scene: Push asks before anything leaves the machine; Fetch runs at once; both read the log again', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.click(Locator.attr('data-vcs-action', 'push'))
      s.expect(Locator.attr('data-vcs-confirm', 'push')).toHaveText(/Everyone with access to the remote/)
      s.expectNone()
      s.click(Locator.attr('data-vcs-action', 'confirm-push'))
      s.expectExact(RunWrite.make({ write: 'push', root }))
      s.expect(Locator.attr('data-vcs-confirm')).toBeAbsent()
      s.resolve(RunWrite, VcsHistoryMessage.Wrote({ write: 'push', output: 'Changes to push to origin:\n  bookmark: main' }))
      s.expect(Locator.attr('data-vcs-notice')).toHaveText(/bookmark: main/)
      s.expectExact(LoadLog.make({ ...follows, revset: '', hideEmpty: true, hideLanded: true, limit: 200 }))
      s.resolve(LoadLog, VcsHistoryMessage.Loaded({ log: logOf('jj'), now }))
      // Cancel leaves the confirmation without sending anything.
      s.click(Locator.attr('data-vcs-action', 'push'))
      s.click(Locator.attr('data-vcs-action', 'cancel-push'))
      s.expectNone()
      s.click(Locator.attr('data-vcs-action', 'fetch'))
      s.expectExact(RunWrite.make({ write: 'fetch', root }))
      s.resolve(RunWrite, VcsHistoryMessage.Wrote({ write: 'fetch', output: '' }))
      s.expect(Locator.attr('data-vcs-notice')).toHaveText('Fetch done')
      s.resolve(LoadLog, VcsHistoryMessage.Loaded({ log: logOf('jj'), now }))
    }),
  )

  it.effect('scene: empty revisions are hidden by default, the toggle shows them, and the list end reads one page more', () =>
    Effect.gen(function* () {
      const s = yield* opened('jj')
      // Owner round 8: hidden by default (the operation keeps the current one), shown on request: ⋯'s checked
      // "Hide empty revisions" (the one toolbar toggle left is Show landed).
      s.expect(Locator.attr('data-vcs-action', 'empty')).toBeAbsent()
      s.childEmit(Menu, 'vcs-actions', MenuEvents.Picked({ value: 'empty', checked: false }))
      s.expectExact(LoadLog.make({ ...follows, revset: '', hideEmpty: false, hideLanded: true, limit: 200 }))
      s.resolve(LoadLog, VcsHistoryMessage.Loaded({ log: { ...logOf('jj'), truncated: true }, now }))
      // A cut-short view ends on a sentinel: its coming into view reads the next page, once until it answers.
      s.expect(Locator.attr('data-vcs-more')).toExist()
      s.mounted(ReachEdge, undefined)
      s.expectExact(LoadLog.make({ ...follows, revset: '', hideEmpty: false, hideLanded: true, limit: 400 }))
      s.resolve(LoadLog, VcsHistoryMessage.Loaded({ log: logOf('jj'), now }))
      s.expect(Locator.attr('data-vcs-more')).toBeAbsent()
    }),
  )

  it.effect('scene: the revisions the trunk already holds are hidden by default; Show landed lists them and hides them again', () =>
    Effect.gen(function* () {
      const s = yield* opened('jj')
      // VisualJJ's work-in-progress view: every change an ancestor of the trunk is done, so `vcs.log` leaves it out.
      s.expect(Locator.attr('data-vcs-action', 'landed')).toHaveText('Show landed')
      s.expect(Locator.attr('data-vcs-action', 'landed')).toHaveAttribute('aria-pressed', 'false')
      s.click(Locator.attr('data-vcs-action', 'landed'))
      // The view reads again with the landed revisions, and the choice is this panel's URL state (a link keeps it).
      s.expectExact(vcsUrl.save({ landed: 'show' }), LoadLog.make({ ...follows, revset: '', hideEmpty: true, hideLanded: false, limit: 200 }))
      s.resolve(vcsUrl.writing, undefined).resolve(LoadLog, VcsHistoryMessage.Loaded({ log: logOf('jj'), now }))
      s.expect(Locator.attr('data-vcs-action', 'landed')).toHaveAttribute('aria-pressed', 'true')
      // Pressed, the toggle says what pressing it again does.
      s.expect(Locator.attr('data-vcs-action', 'landed')).toHaveText('Hide landed')
      s.click(Locator.attr('data-vcs-action', 'landed'))
      // Hidden again is the default, so the address bar drops the parameter instead of naming it.
      s.expectExact(vcsUrl.save({ landed: '' }), LoadLog.make({ ...follows, revset: '', hideEmpty: true, hideLanded: true, limit: 200 }))
      s.resolve(vcsUrl.writing, undefined).resolve(LoadLog, VcsHistoryMessage.Loaded({ log: logOf('jj'), now }))
      s.expect(Locator.attr('data-vcs-action', 'landed')).toHaveAttribute('aria-pressed', 'false')
    }),
  )

  it.effect('scene: the hidden state says how many landed revisions are left out, under the rows and on the phone header', () =>
    Effect.gen(function* () {
      const s = yield* opened('jj', { ...logOf('jj'), landedHidden: 3 })
      s.expect(Locator.attr('data-vcs-landed-hidden', '3')).toExist()
      s.expect(Locator.attr('data-vcs-action', 'landed-count')).toHaveText('3 hidden')
      // Its Show is the toolbar's Show landed.
      s.click(Locator.attr('data-vcs-action', 'show-landed'))
      s.expectExact(vcsUrl.save({ landed: 'show' }), LoadLog.make({ ...follows, revset: '', hideEmpty: true, hideLanded: false, limit: 200 }))
      s.resolve(vcsUrl.writing, undefined).resolve(LoadLog, VcsHistoryMessage.Loaded({ log: logOf('jj'), now }))
      s.expect(Locator.attr('data-vcs-landed-hidden')).toBeAbsent()
      s.expect(Locator.attr('data-vcs-action', 'landed-count')).toBeAbsent()
      s.expect(Locator.attr('data-vcs-action', 'landed')).toHaveText('Hide landed')
    }),
  )

  it.effect('scene: past the page, the count reads as the page and a +', () =>
    Effect.gen(function* () {
      const s = yield* opened('jj', { ...logOf('jj'), landedHidden: 201 })
      s.expect(Locator.attr('data-vcs-landed-hidden', '200+')).toExist()
      s.expect(Locator.attr('data-vcs-action', 'landed-count')).toHaveText('200+ hidden')
    }),
  )

  it.effect('scene: a Filter revset names the view, so Show landed waits until it is cleared', () =>
    Effect.gen(function* () {
      const s = yield* opened('jj')
      s.click(Locator.attr('data-vcs-action', 'filter'))
      s.type(Locator.attr('id', 'vcs-history-revset'), 'mine()')
      s.submit(Locator.attr('id', 'vcs-history-revset'))
      s.resolve(LoadLog, VcsHistoryMessage.Loaded({ log: logOf('jj'), now }))
      s.expect(Locator.attr('data-vcs-action', 'landed')).toBeDisabled(true)
    }),
  )

  it.effect('scene: two panels keep their own Show landed (writing plugins, rule 7)', () =>
    Effect.gen(function* () {
      const one = yield* opened()
      const two = yield* opened()
      one.click(Locator.attr('data-vcs-action', 'landed'))
      one.expectExact(vcsUrl.save({ landed: 'show' }), LoadLog.make({ ...follows, revset: '', hideEmpty: true, hideLanded: false, limit: 200 }))
      one.resolve(vcsUrl.writing, undefined).resolve(LoadLog, VcsHistoryMessage.Loaded({ log: logOf('jj'), now }))
      one.expect(Locator.attr('data-vcs-action', 'landed')).toHaveAttribute('aria-pressed', 'true')
      two.expect(Locator.attr('data-vcs-action', 'landed')).toHaveAttribute('aria-pressed', 'false')
      two.expectNone()
    }),
  )

  it.effect('story: the list end reads one page more, once until it answers, and stops when the view is whole', () =>
    Effect.gen(function* () {
      const s = yield* Story.make(VcsHistoryNoDeps, {})
      s.resolve(ReadOpening, opening())
        .resolve(LoadLog, VcsHistoryMessage.Loaded({ log: { ...logOf('jj'), truncated: true }, now }))
        .emitted(IslandEvents.TitleChanged({ title: '' }))
        .resolve(LoadRoots, VcsHistoryMessage.RootsLoaded({ roots: [], serverProject: null }))
      s.send(VcsHistoryMessage.ReachedEnd()).expectHas(LoadLog.make({ ...follows, revset: '', hideEmpty: true, hideLanded: true, limit: 400 }))
      assert.isTrue(s.model.loading, 'a second sighting waits for this page')
      s.resolve(LoadLog, VcsHistoryMessage.Loaded({ log: logOf('jj'), now }))
      s.send(VcsHistoryMessage.ReachedEnd())
      assert.strictEqual(s.model.limit, 400, 'a whole view reads nothing more')
    }),
  )

  it.effect('story: a right click opens the row menu at the pointer; Describe… edits under the row and saves through vcs.describe', () =>
    Effect.gen(function* () {
      const s = yield* Story.make(VcsHistoryNoDeps, {})
      s.resolve(ReadOpening, opening())
        .resolve(LoadLog, VcsHistoryMessage.Loaded({ log: logOf('jj'), now }))
        .emitted(IslandEvents.TitleChanged({ title: '' }))
        .resolve(LoadRoots, VcsHistoryMessage.RootsLoaded({ roots: [], serverProject: null }))
      s.send(VcsHistoryMessage.OpenedRowMenu({ changeId: 'mmmmmmmm', x: 200, y: 120 }))
      assert.deepStrictEqual(s.model.rowMenu, { changeId: 'mmmmmmmm', x: 200, y: 120 })
      s.send(VcsHistoryMessage.PickedRowAction({ action: 'describe' }))
      assert.isNull(s.model.rowMenu)
      assert.deepStrictEqual(s.model.draft, { kind: 'describe', changeId: 'mmmmmmmm', text: 'merge a and b' })
      s.send(VcsHistoryMessage.TypedDraft({ text: 'merge: a and b, described' }))
        .send(VcsHistoryMessage.SubmittedDraft())
        .expectExact(RunRewrite.make({ root, rewrite: { _tag: 'Describe', revision: 'mmmmmmmm', message: 'merge: a and b, described' } }))
      s.resolve(RunRewrite, VcsHistoryMessage.Rewrote({ output: 'Working copy now at: mmmmmmmm' })).expectExact(
        LoadLog.make({ ...follows, revset: '', hideEmpty: true, hideLanded: true, limit: 200 }),
      )
      assert.strictEqual(s.model.notice, 'Working copy now at: mmmmmmmm')
      s.resolve(LoadLog, VcsHistoryMessage.Loaded({ log: logOf('jj'), now }))
      // The trunk is immutable: the writes that would rewrite it are off.
      s.send(VcsHistoryMessage.OpenedRowMenu({ changeId: 'kkkkkkkk', x: 0, y: 0 }))
      s.send(VcsHistoryMessage.PickedRowAction({ action: 'bookmark' }))
      assert.deepStrictEqual(s.model.draft, { kind: 'bookmark', changeId: 'kkkkkkkk', text: '' })
      s.send(VcsHistoryMessage.SubmittedDraft())
      assert.strictEqual(s.model.notice, 'Name the bookmark first.')
    }),
  )

  it.effect(
    "story: a plugin's revision entries follow the row menu's own, filled with the commit, the repository and the trunk, and run its page command",
    () =>
      Effect.gen(function* () {
        const viewer = (id: string, input: MenuItem['input']): MenuItem => ({
          _tag: 'MenuItem',
          plugin: 'code-viewer',
          id,
          menu: 'revision',
          title: id,
          command: 'page.codeviewer.open',
          input,
        })
        pageMenuItems.provide(() => [
          viewer('open-revision', { source: { _tag: 'Revision', root: '{root}', revision: '{revision}' } }),
          viewer('open-range', { source: { _tag: 'Range', root: '{root}', from: '{trunk}', to: '{revision}' } }),
        ])
        const s = yield* Story.make(VcsHistoryNoDeps, {})
        s.resolve(ReadOpening, opening())
          .resolve(LoadLog, VcsHistoryMessage.Loaded({ log: logOf('jj'), now }))
          .emitted(IslandEvents.TitleChanged({ title: '' }))
          .resolve(LoadRoots, VcsHistoryMessage.RootsLoaded({ roots: [], serverProject: null }))
        const jj = logOf('jj')
        const merge = jj.revisions.find(entry => entry.changeId === 'mmmmmmmm')
        const trunk = jj.revisions.find(entry => entry.changeId === 'kkkkkkkk')
        assert.deepStrictEqual(merge === undefined ? [] : VcsRowMenu.added(jj, merge).map(entry => entry.input), [
          { source: { _tag: 'Range', root, from: 'c-main', to: 'c-merge' } },
          { source: { _tag: 'Revision', root, revision: 'c-merge' } },
        ])
        // On the trunk itself "changes since trunk" would be empty, so only the revision is offered.
        assert.deepStrictEqual(trunk === undefined ? [] : VcsRowMenu.added(jj, trunk).map(entry => entry.value), ['plugin:code-viewer/open-revision'])
        s.send(VcsHistoryMessage.OpenedRowMenu({ changeId: 'mmmmmmmm', x: 0, y: 0 }))
          .send(VcsHistoryMessage.PickedRowAction({ action: 'plugin:code-viewer/open-revision' }))
          .emitted(IslandEvents.RunCommand({ command: 'codeviewer.open', input: { source: { _tag: 'Revision', root, revision: 'c-merge' } } }))
        assert.isNull(s.model.rowMenu)
        // Git's uncommitted row names no commit: no plugin entry.
        const git = logOf('git')
        assert.deepStrictEqual(merge === undefined ? [] : VcsRowMenu.added(git, { ...merge, changeId: '@', commitId: '@' }), [])
      }).pipe(Effect.ensuring(Effect.sync(() => pageMenuItems.provide(() => [])))),
  )

  it.effect("story: a plugin's range entry starts from the remote trunk's commit when local main is behind, and local main is an ordinary revision", () =>
    Effect.sync(() => {
      const viewer = (id: string, input: MenuItem['input']): MenuItem => ({
        _tag: 'MenuItem',
        plugin: 'code-viewer',
        id,
        menu: 'revision',
        title: id,
        command: 'page.codeviewer.open',
        input,
      })
      pageMenuItems.provide(() => [
        viewer('open-revision', { source: { _tag: 'Revision', root: '{root}', revision: '{revision}' } }),
        viewer('open-range', { source: { _tag: 'Range', root: '{root}', from: '{trunk}', to: '{revision}' } }),
      ])
      const landmarks: ReadonlyArray<VcsLandmark> = [
        { id: 'current', label: 'Current', changeId: 'wwwwwwww' },
        { id: 'trunk-remote', label: 'main@origin', changeId: 'aaaaaaaa' },
        { id: 'trunk', label: 'main', changeId: 'kkkkkkkk' },
        { id: 'default', label: 'Default', changeId: 'wwwwwwww' },
      ]
      const log = logOf('jj', landmarks)
      const merge = log.revisions.find(entry => entry.changeId === 'mmmmmmmm')
      const main = log.revisions.find(entry => entry.changeId === 'kkkkkkkk')
      assert.deepStrictEqual(merge === undefined ? [] : VcsRowMenu.added(log, merge).map(entry => entry.input), [
        { source: { _tag: 'Range', root, from: 'c-a', to: 'c-merge' } },
        { source: { _tag: 'Revision', root, revision: 'c-merge' } },
      ])
      // Local main is behind main@origin: its own row offers the range too, from the remote trunk's commit.
      assert.deepStrictEqual(main === undefined ? [] : VcsRowMenu.added(log, main).map(entry => entry.input), [
        { source: { _tag: 'Range', root, from: 'c-a', to: 'c-main' } },
        { source: { _tag: 'Revision', root, revision: 'c-main' } },
      ])
    }).pipe(Effect.ensuring(Effect.sync(() => pageMenuItems.provide(() => [])))),
  )

  it.effect('story: Rebase branch onto… takes the next row pressed, then asks under it; Abandon… asks under its row', () =>
    Effect.gen(function* () {
      const s = yield* Story.make(VcsHistoryNoDeps, {})
      s.resolve(ReadOpening, opening())
        .resolve(LoadLog, VcsHistoryMessage.Loaded({ log: logOf('jj'), now }))
        .emitted(IslandEvents.TitleChanged({ title: '' }))
        .resolve(LoadRoots, VcsHistoryMessage.RootsLoaded({ roots: [], serverProject: null }))
      s.send(VcsHistoryMessage.OpenedRowMenu({ changeId: 'aaaaaaaa', x: 0, y: 0 })).send(VcsHistoryMessage.PickedRowAction({ action: 'rebase' }))
      assert.strictEqual(s.model.picking, 'aaaaaaaa')
      s.send(VcsHistoryMessage.ClickedRow({ changeId: 'bbbbbbbb' }))
      assert.isNull(s.model.picking)
      assert.deepStrictEqual(s.model.pending, { _tag: 'Rebase', revision: 'aaaaaaaa', onto: 'bbbbbbbb', what: 'branch' })
      s.resolve(HtmlCommand.Focus, { found: true })
      s.send(VcsHistoryMessage.ConfirmedRewrite()).expectExact(
        RunRewrite.make({ root, rewrite: { _tag: 'Rebase', revision: 'aaaaaaaa', onto: 'bbbbbbbb', what: 'branch' } }),
      )
      assert.isNull(s.model.pending)
      s.resolve(RunRewrite, VcsHistoryMessage.RewriteFailed({ problem: { message: 'conflict', hint: '' } }))
      s.send(VcsHistoryMessage.OpenedRowMenu({ changeId: 'bbbbbbbb', x: 0, y: 0 })).send(VcsHistoryMessage.PickedRowAction({ action: 'abandon' }))
      assert.deepStrictEqual(s.model.pending, { _tag: 'Abandon', revision: 'bbbbbbbb' })
      s.resolve(HtmlCommand.Focus, { found: true })
      s.send(VcsHistoryMessage.ConfirmedRewrite()).expectExact(RunRewrite.make({ root, rewrite: { _tag: 'Abandon', revision: 'bbbbbbbb' } }))
      s.resolve(RunRewrite, VcsHistoryMessage.Rewrote({ output: '' })).expectHas(
        LoadLog.make({ ...follows, revset: '', hideEmpty: true, hideLanded: true, limit: 200 }),
      )
      s.resolve(LoadLog, VcsHistoryMessage.Loaded({ log: logOf('jj'), now }))
    }),
  )

  it.effect('story: a dropped bookmark or revision asks under the row, then moves; a drop that changes nothing does nothing', () =>
    Effect.gen(function* () {
      const s = yield* Story.make(VcsHistoryNoDeps, {})
      s.resolve(ReadOpening, opening())
        .resolve(LoadLog, VcsHistoryMessage.Loaded({ log: logOf('jj'), now }))
        .emitted(IslandEvents.TitleChanged({ title: '' }))
        .resolve(LoadRoots, VcsHistoryMessage.RootsLoaded({ roots: [], serverProject: null }))
      s.send(VcsHistoryMessage.DragEntered({ changeId: 'kkkkkkkk' }))
      assert.strictEqual(s.model.dropOver, 'kkkkkkkk')
      // `main` already names the trunk: dropping it there changes nothing.
      s.send(VcsHistoryMessage.Dropped({ changeId: 'kkkkkkkk', data: { [dragTypes.bookmark]: 'main' } }))
      assert.isNull(s.model.dropOver)
      s.expectNone()
      s.send(VcsHistoryMessage.Dropped({ changeId: 'aaaaaaaa', data: { [dragTypes.bookmark]: 'main' } }))
      assert.deepStrictEqual(s.model.pending, { _tag: 'Bookmark', name: 'main', revision: 'aaaaaaaa' })
      s.resolve(HtmlCommand.Focus, { found: true })
      s.send(VcsHistoryMessage.ConfirmedRewrite()).expectExact(RunRewrite.make({ root, rewrite: { _tag: 'Bookmark', name: 'main', revision: 'aaaaaaaa' } }))
      s.resolve(RunRewrite, VcsHistoryMessage.Rewrote({ output: '' })).expectHas(
        LoadLog.make({ ...follows, revset: '', hideEmpty: true, hideLanded: true, limit: 200 }),
      )
      s.resolve(LoadLog, VcsHistoryMessage.Loaded({ log: logOf('jj'), now }))
      // A tag no listed revision holds yet is created, not moved: it runs at once.
      s.send(VcsHistoryMessage.Dropped({ changeId: 'bbbbbbbb', data: { [dragTypes.tag]: 'v1' } })).expectExact(
        RunRewrite.make({ root, rewrite: { _tag: 'Tag', name: 'v1', revision: 'bbbbbbbb' } }),
      )
      s.resolve(RunRewrite, VcsHistoryMessage.Rewrote({ output: '' })).expectHas(
        LoadLog.make({ ...follows, revset: '', hideEmpty: true, hideLanded: true, limit: 200 }),
      )
      s.resolve(LoadLog, VcsHistoryMessage.Loaded({ log: logOf('jj'), now }))
      s.send(VcsHistoryMessage.Dropped({ changeId: 'bbbbbbbb', data: { [dragTypes.revision]: 'aaaaaaaa' } }))
      s.resolve(HtmlCommand.Focus, { found: true })
      s.send(VcsHistoryMessage.ConfirmedRewrite()).expectExact(
        RunRewrite.make({ root, rewrite: { _tag: 'Rebase', revision: 'aaaaaaaa', onto: 'bbbbbbbb', what: 'branch' } }),
      )
      s.resolve(RunRewrite, VcsHistoryMessage.Rewrote({ output: '' })).expectHas(
        LoadLog.make({ ...follows, revset: '', hideEmpty: true, hideLanded: true, limit: 200 }),
      )
      s.resolve(LoadLog, VcsHistoryMessage.Loaded({ log: logOf('jj'), now }))
    }),
  )

  it.effect('scene: a dragged revision shows the rebase in words under the target row; Cancel and Escape run nothing, the verb rebases', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.drop(row('bbbbbbbb'), { data: { [dragTypes.revision]: 'aaaaaaaa' } })
      s.resolve(HtmlCommand.Focus, { found: true })
      s.expectNone()
      const card = Locator.inside(row('bbbbbbbb'), Locator.attr('data-vcs-confirm-rewrite', 'rebase'))
      s.expect(card).toHaveText(/Rebase branch.*from.*aaaa · feat: a.*onto.*bbbb · fix: b/)
      s.expect(card).toHaveText(/Jujutsu will rebase this revision and its descendants/)
      // `jj rebase -b aaaa -d bbbb` moves `(bbbb..aaaa)::`: `feat: a`, the merge and the working copy above it, never the trunk.
      s.expect(Locator.inside(card, Locator.attr('data-vcs-moving', '3'))).toHaveText(/wip.*wwww.*merge a and b.*mmmm.*feat: a.*aaaa/)
      s.expect(Locator.attr('data-confirming', 'true')).toHaveAttribute('data-vcs-revision', 'bbbbbbbb')
      s.click(Locator.attr('data-vcs-action', 'cancel-rewrite'))
      s.expectNone()
      s.expect(Locator.attr('data-vcs-confirm-rewrite')).toBeAbsent()
      s.drop(row('bbbbbbbb'), { data: { [dragTypes.revision]: 'aaaaaaaa' } })
      s.resolve(HtmlCommand.Focus, { found: true })
      s.keydown(Locator.attr('data-vcs-action', 'confirm-rewrite'), 'Escape')
      s.expectNone()
      s.expect(Locator.attr('data-vcs-confirm-rewrite')).toBeAbsent()
      // Onto one of its own revisions: nothing to ask, the panel says why.
      s.drop(row('mmmmmmmm'), { data: { [dragTypes.revision]: 'aaaaaaaa' } })
      s.expectNone()
      s.expect(Locator.attr('data-vcs-notice')).toHaveText(/cannot be rebased onto one of its own revisions/)
      s.drop(row('bbbbbbbb'), { data: { [dragTypes.revision]: 'aaaaaaaa' } })
      s.resolve(HtmlCommand.Focus, { found: true })
      s.click(Locator.attr('data-vcs-action', 'confirm-rewrite'))
      s.expectExact(RunRewrite.make({ root, rewrite: { _tag: 'Rebase', revision: 'aaaaaaaa', onto: 'bbbbbbbb', what: 'branch' } }))
      s.expect(Locator.attr('data-vcs-confirm-rewrite')).toBeAbsent()
      s.resolve(RunRewrite, VcsHistoryMessage.Rewrote({ output: '' })).resolve(LoadLog, VcsHistoryMessage.Loaded({ log: logOf('jj'), now }))
    }),
  )

  it.effect('scene: a dragged bookmark says where it moves from and to, and which way, before it moves', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.drop(row('aaaaaaaa'), { data: { [dragTypes.bookmark]: 'main' } })
      s.resolve(HtmlCommand.Focus, { found: true })
      s.expect(Locator.inside(row('aaaaaaaa'), Locator.attr('data-vcs-confirm-rewrite', 'bookmark'))).toHaveText(
        /Move bookmark “main”.*from.*kkkk · base.*onto.*aaaa · feat: a.*Move main forwards to aaaa/,
      )
      s.click(Locator.attr('data-vcs-action', 'confirm-rewrite'))
      s.expectExact(RunRewrite.make({ root, rewrite: { _tag: 'Bookmark', name: 'main', revision: 'aaaaaaaa' } }))
      s.resolve(RunRewrite, VcsHistoryMessage.Rewrote({ output: '' })).resolve(LoadLog, VcsHistoryMessage.Loaded({ log: logOf('jj'), now }))
    }),
  )

  it.effect('scene: a git repository shows the git badge and leaves out Undo and the jj-only rewrites, never dimmed', () =>
    Effect.gen(function* () {
      const s = yield* opened('git')
      s.expect(Locator.attr('data-vcs-title')).toHaveText('VCS')
      s.expect(Locator.attr('data-vcs-kind', 'git')).toHaveText('git')
      s.expect(Locator.attr('data-vcs-action', 'undo')).toBeAbsent()
      s.expect(Locator.attr('data-vcs-action', 'fetch')).toBeDisabled(false)
      s.check(() => {
        const git = logOf('git')
        const merge = git.revisions.find(entry => entry.changeId === 'mmmmmmmm')
        assert.isDefined(merge)
        const entries = merge === undefined ? [] : VcsRowMenu.entries(git, merge).flat()
        assert.deepStrictEqual(
          entries.map(entry => [entry.value, entry.label, entry.disabled]),
          [
            ['full-diff', 'Show full diff', false],
            ['focus', 'Focus history leading here', false],
            ['bookmark', 'Set branch…', false],
            ['tag', 'Set tag…', false],
            ['revert', 'Revert onto HEAD', false],
            ['copy', 'Copy commit ID', false],
          ],
        )
        // Git's uncommitted row has no commit yet: its diff is all it offers.
        const uncommitted = { ...(merge ?? git.revisions[0]), changeId: '@', commitId: '@' }
        assert.deepStrictEqual(
          VcsRowMenu.entries(git, uncommitted)
            .flat()
            .map(entry => entry.value),
          ['full-diff'],
        )
      })
    }),
  )

  it.effect('story: on git, Set branch… creates the branch from the form under the row, a moved branch asks first, a tag form sets a tag', () =>
    Effect.gen(function* () {
      const s = yield* Story.make(VcsHistoryNoDeps, {})
      s.resolve(ReadOpening, opening())
        .resolve(LoadLog, VcsHistoryMessage.Loaded({ log: logOf('git'), now }))
        .emitted(IslandEvents.TitleChanged({ title: '' }))
        .resolve(LoadRoots, VcsHistoryMessage.RootsLoaded({ roots: [], serverProject: null }))
      s.send(VcsHistoryMessage.OpenedRowMenu({ changeId: 'bbbbbbbb', x: 0, y: 0 })).send(VcsHistoryMessage.PickedRowAction({ action: 'bookmark' }))
      s.send(VcsHistoryMessage.SubmittedDraft())
      assert.strictEqual(s.model.notice, 'Name the branch first.')
      s.send(VcsHistoryMessage.TypedDraft({ text: 'fix-b' }))
        .send(VcsHistoryMessage.SubmittedDraft())
        .expectExact(RunRewrite.make({ root, rewrite: { _tag: 'Bookmark', name: 'fix-b', revision: 'bbbbbbbb' } }))
      s.resolve(RunRewrite, VcsHistoryMessage.Rewrote({ output: '' })).resolve(LoadLog, VcsHistoryMessage.Loaded({ log: logOf('git'), now }))
      // An existing branch moves only after the card under the row, in git's words.
      s.send(VcsHistoryMessage.OpenedRowMenu({ changeId: 'bbbbbbbb', x: 0, y: 0 })).send(VcsHistoryMessage.PickedRowAction({ action: 'bookmark' }))
      s.send(VcsHistoryMessage.TypedDraft({ text: 'feat-a' })).send(VcsHistoryMessage.SubmittedDraft())
      assert.deepStrictEqual(s.model.pending, { _tag: 'Bookmark', name: 'feat-a', revision: 'bbbbbbbb' })
      assert.deepInclude(RewriteConfirm.preview(logOf('git').revisions, { _tag: 'Bookmark', name: 'feat-a', revision: 'bbbbbbbb' }, 'git'), {
        title: 'Move branch “feat-a”',
        verb: 'Move branch',
      })
      s.resolve(HtmlCommand.Focus, { found: true })
      s.send(VcsHistoryMessage.CancelledRewrite())
      s.send(VcsHistoryMessage.OpenedRowMenu({ changeId: 'aaaaaaaa', x: 0, y: 0 })).send(VcsHistoryMessage.PickedRowAction({ action: 'tag' }))
      assert.deepStrictEqual(s.model.draft, { kind: 'tag', changeId: 'aaaaaaaa', text: '' })
      s.send(VcsHistoryMessage.TypedDraft({ text: 'v1' }))
        .send(VcsHistoryMessage.SubmittedDraft())
        .expectExact(RunRewrite.make({ root, rewrite: { _tag: 'Tag', name: 'v1', revision: 'aaaaaaaa' } }))
      s.resolve(RunRewrite, VcsHistoryMessage.Rewrote({ output: '' })).resolve(LoadLog, VcsHistoryMessage.Loaded({ log: logOf('git'), now }))
      // Focus history on git names the commit alone: git lists its ancestors.
      s.send(VcsHistoryMessage.OpenedRowMenu({ changeId: 'aaaaaaaa', x: 0, y: 0 }))
        .send(VcsHistoryMessage.PickedRowAction({ action: 'focus' }))
        .expectExact(LoadLog.make({ ...follows, revset: 'aaaaaaaa', hideEmpty: true, hideLanded: true, limit: 200 }))
      s.resolve(LoadLog, VcsHistoryMessage.Loaded({ log: logOf('git'), now }))
    }),
  )

  it.effect('scene: a failed read shows its message and the one next step, and Refresh reads again', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(VcsHistoryNoDeps, {})
      s.resolve(LoadRoots, VcsHistoryMessage.RootsLoaded({ roots: [], serverProject: null }))
      s.resolve(ReadOpening, opening())
      s.resolve(
        LoadLog,
        VcsHistoryMessage.LoadFailed({
          problem: { message: '/tmp/x is not inside a jj or git repository.', hint: 'Pass `--root <path>` naming a jj or git repository on this machine.' },
        }),
      )
      s.expect(Locator.attr('data-vcs-problem')).toHaveText(/not inside a jj or git repository/)
      s.expect(Locator.attr('data-vcs-hint')).toHaveText(/--root <path>/)
      s.click(Locator.attr('data-vcs-action', 'refresh'))
      s.expectHas(LoadLog.make({ ...follows, revset: '', hideEmpty: true, hideLanded: true, limit: 200 }))
      s.resolve(LoadLog, VcsHistoryMessage.Loaded({ log: logOf('jj'), now })).emitted(IslandEvents.TitleChanged({ title: '' }))
      s.expect(Locator.attr('data-vcs-problem')).toBeAbsent()
    }),
  )

  it.effect('scene: the tab keeps the kind’s title whichever tool reads the repository; the badge follows the repository', () =>
    Effect.gen(function* () {
      const s = yield* opened('jj')
      s.click(Locator.attr('data-vcs-action', 'refresh'))
      s.resolve(LoadLog, VcsHistoryMessage.Loaded({ log: logOf('git'), now }))
      s.expectNone()
      s.expect(Locator.attr('data-vcs-kind', 'git')).toExist()
      s.expect(Locator.attr('data-vcs-title')).toHaveText('VCS')
    }),
  )

  it.effect('scene: a typed revset is what Filter reads, and the search narrows the rows on the page', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.click(Locator.attr('data-vcs-action', 'filter'))
      s.type(Locator.attr('id', 'vcs-history-revset'), 'mine()')
      s.submit(Locator.attr('id', 'vcs-history-revset'))
      s.expectExact(LoadLog.make({ ...follows, revset: 'mine()', hideEmpty: true, hideLanded: true, limit: 200 }))
      s.resolve(LoadLog, VcsHistoryMessage.Loaded({ log: logOf('jj'), now }))
      s.click(Locator.attr('data-vcs-action', 'search'))
      s.expectHas(vcsUrl.save({ q: '' }))
      s.resolve(vcsUrl.writing, undefined).resolve(HtmlCommand.Focus, { found: true })
      s.type(Locator.attr('id', 'vcs-history-search'), 'feat-a')
      // The search is this panel's URL state: a link, a reload and Back keep it.
      s.expectExact(vcsUrl.save({ q: 'feat-a' }))
      s.resolve(vcsUrl.writing, undefined)
      s.expect(Locator.attr('data-vcs-revision')).toHaveCount(1)
      s.expect(row('aaaaaaaa')).toExist()
    }),
  )

  it.effect('scene: two panels keep their own search and selection (writing plugins, rule 7)', () =>
    Effect.gen(function* () {
      const one = yield* opened()
      const two = yield* opened()
      one.click(Locator.inside(row('wwwwwwww'), Locator.attr('role', 'option')))
      one.resolve(ShowRevision, VcsHistoryMessage.ShowFailed({ changeId: 'wwwwwwww', problem: { message: 'gone', hint: '' } }))
      one.click(Locator.attr('data-vcs-action', 'search'))
      one.resolve(vcsUrl.writing, undefined).resolve(HtmlCommand.Focus, { found: true })
      one.type(Locator.attr('id', 'vcs-history-search'), 'fix')
      one.resolve(vcsUrl.writing, undefined)
      one.expect(Locator.attr('data-vcs-revision')).toHaveCount(1)
      two.expect(Locator.attr('data-vcs-revision')).toHaveCount(6)
      two.expect(Locator.attr('id', 'vcs-history-search')).toBeAbsent()
      two.expect(Locator.attr('aria-selected', 'true')).toHaveCount(0)
      two.expectNone()
    }),
  )

  it.effect('scene: Down moves focus to the next revision without reading details', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      const first = Locator.inside(row('wwwwwwww'), Locator.attr('role', 'option'))
      const second = Locator.inside(row('mmmmmmmm'), Locator.attr('role', 'option'))
      s.expect(first).toHaveAttribute('tabindex', '0')
      s.expect(second).toHaveAttribute('tabindex', '-1')
      s.keydown(first, 'ArrowDown').expectHas(HtmlCommand.Focus)
      s.resolve(HtmlCommand.Focus, { found: true })
      s.expect(second).toHaveAttribute('aria-selected', 'false')
      s.expectNone()
    }),
  )

  it.effect('scene: opened on a revision (a revision chip), it selects that row, reads it and scrolls to it', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(VcsHistoryNoDeps, {})
      // The revision comes with the opening, before the log: the row is selected once the log holds it.
      s.resolve(ReadOpening, opening({ revision: 'aaaa' }))
      s.resolve(LoadRoots, VcsHistoryMessage.RootsLoaded({ roots: [], serverProject: null }))
      s.resolve(LoadLog, VcsHistoryMessage.Loaded({ log: logOf('jj'), now })).emitted(IslandEvents.TitleChanged({ title: '' }))
      s.expectHas(ShowRevision.make({ root, changeId: 'aaaaaaaa' }))
      s.resolve(HtmlCommand.ScrollIntoView, { found: true })
      s.expect(Locator.inside(row('aaaaaaaa'), Locator.attr('role', 'option'))).toHaveAttribute('aria-selected', 'true')
      s.resolve(ShowRevision, VcsHistoryMessage.Shown({ detail: { changeId: 'aaaaaaaa', description: 'feat: a', files: [] } }))
      s.expect(Locator.attr('data-vcs-detail', 'aaaaaaaa')).toExist()
    }),
  )

  it.effect('scene: a revision the view leaves out reads the revisions around it, and one still missing says so', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(VcsHistoryNoDeps, {})
      s.resolve(LoadRoots, VcsHistoryMessage.RootsLoaded({ roots: [], serverProject: null }))
      s.resolve(ReadOpening, opening({ revision: 'zzzz' }))
      s.resolve(LoadLog, VcsHistoryMessage.Loaded({ log: logOf('jj'), now })).emitted(IslandEvents.TitleChanged({ title: '' }))
      const around = 'ancestors(zzzz, 8) | descendants(zzzz, 8)'
      s.expectExact(LoadLog.make({ ...follows, revset: around, hideEmpty: true, hideLanded: true, limit: 200 }))
      s.expect(Locator.attr('id', 'vcs-history-revset')).toHaveValue(around)
      s.resolve(LoadLog, VcsHistoryMessage.Loaded({ log: logOf('jj'), now }))
      s.expect(Locator.attr('data-vcs-notice')).toHaveText('Revision zzzz is not in this repository')
      s.expectNone()
    }),
  )
})

/**
 * Owner 2026-12-04: "if user selected something explicitly then stay on the selected one; otherwise default either to
 * none or to the focused thread". The pick is the panel's own URL line, so a reload, a phone redraw and Back keep it.
 */
describe('which repository the VCS graph reads', () => {
  const other = '/work/other'

  /** A story opened with `fields`, its roots read, its log (when it reads one) answered. */
  const story = (fields: Parameters<typeof opening>[0], load: ReturnType<typeof LoadLog.make> | null) =>
    Effect.gen(function* () {
      const s = yield* Story.make(VcsHistoryNoDeps, {})

      s.resolve(LoadRoots, VcsHistoryMessage.RootsLoaded({ roots: [], serverProject: null })).resolve(ReadOpening, opening(fields))
      if (load === null) return s.expectNone()
      s.expectExact(load)
      return s
        .resolve(LoadLog, VcsHistoryMessage.Loaded({ log: { ...logOf('jj'), root: fields?.pick || root }, now }))
        .emitted(IslandEvents.TitleChanged({ title: '' }))
    })

  it.effect('story: with no pick and no thread of its own it follows the focused thread, reading each newly focused one once', () =>
    Effect.gen(function* () {
      const s = yield* story({}, LoadLog.make({ ...follows, revset: '', hideEmpty: true, hideLanded: true, limit: 200 }))
      s.send(VcsHistoryMessage.FollowedThread({ threadId: 'thread-2' }))
      s.expectExact(LoadLog.make({ root: '', thread: 'thread-2', revset: '', hideEmpty: true, hideLanded: true, limit: 200 }))
      s.resolve(LoadLog, VcsHistoryMessage.Loaded({ log: logOf('jj'), now }))
      s.send(VcsHistoryMessage.FollowedThread({ threadId: 'thread-2' }))
      s.expectNone()
      // Focus leaves every thread: the graph shows none, never the last one or a guess.
      s.send(VcsHistoryMessage.FollowedThread({ threadId: '' }))
      s.expectNone()
      assert.isNull(s.model.log)
    }),
  )

  it.effect('scene: with no focused thread it reads nothing and says so quietly', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(VcsHistoryNoDeps, {})
      s.resolve(LoadRoots, VcsHistoryMessage.RootsLoaded({ roots: [], serverProject: null }))
      s.resolve(ReadOpening, opening({ focused: '' }))
      s.expectNone()
      s.expect(Locator.attr('data-vcs-empty', 'no-thread')).toHaveText(/No thread focused/)
      s.expect(Locator.attr('data-vcs-rows')).toBeAbsent()
    }),
  )

  // R13-L (the NOTREcode lead's decision): a server started with an explicit `--project` is the last fallback, after the
  // pick, the panel's thread and the focused thread; the picker still names it and stays one click away.
  it.effect('scene: with no thread to follow it reads the server’s own project and the picker names that source', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(VcsHistoryNoDeps, {})
      s.resolve(ReadOpening, opening({ focused: '' }))
      s.resolve(LoadRoots, VcsHistoryMessage.RootsLoaded({ roots: [{ root, label: 'app' }], serverProject: root }))
      s.expectExact(LoadLog.make({ root, thread: '', revset: '', hideEmpty: true, hideLanded: true, limit: 200 }))
      s.resolve(LoadLog, VcsHistoryMessage.Loaded({ log: logOf('jj'), now })).emitted(IslandEvents.TitleChanged({ title: '' }))
      s.expect(Locator.attr('data-vcs-source', 'server-project')).toExist()
      s.expect(Locator.attr('data-vcs-empty', 'no-thread')).toBeAbsent()
    }),
  )

  it.effect('story: a focused thread takes over from the server’s project, and the server’s project returns when focus leaves', () =>
    Effect.gen(function* () {
      const s = yield* Story.make(VcsHistoryNoDeps, {})
      s.resolve(LoadRoots, VcsHistoryMessage.RootsLoaded({ roots: [], serverProject: root })).resolve(ReadOpening, opening({ focused: '' }))
      s.expectExact(LoadLog.make({ root, thread: '', revset: '', hideEmpty: true, hideLanded: true, limit: 200 }))
      s.resolve(LoadLog, VcsHistoryMessage.Loaded({ log: logOf('jj'), now })).emitted(IslandEvents.TitleChanged({ title: '' }))
      s.send(VcsHistoryMessage.FollowedThread({ threadId: thread })).expectExact(
        LoadLog.make({ ...follows, revset: '', hideEmpty: true, hideLanded: true, limit: 200 }),
      )
      s.resolve(LoadLog, VcsHistoryMessage.Loaded({ log: logOf('jj'), now }))
      s.send(VcsHistoryMessage.FollowedThread({ threadId: '' })).expectExact(
        LoadLog.make({ root, thread: '', revset: '', hideEmpty: true, hideLanded: true, limit: 200 }),
      )
      s.resolve(LoadLog, VcsHistoryMessage.Loaded({ log: logOf('jj'), now }))
    }),
  )

  it.effect('story: with no focused thread, the first thread focused is read', () =>
    Effect.gen(function* () {
      const s = yield* story({ focused: '' }, null)
      s.send(VcsHistoryMessage.FollowedThread({ threadId: thread })).expectExact(
        LoadLog.make({ ...follows, revset: '', hideEmpty: true, hideLanded: true, limit: 200 }),
      )
      s.resolve(LoadLog, VcsHistoryMessage.Loaded({ log: logOf('jj'), now })).emitted(IslandEvents.TitleChanged({ title: '' }))
    }),
  )

  it.effect('story: a pick sticks while another thread is focused, goes into the address bar, and Follow focused thread clears it', () =>
    Effect.gen(function* () {
      const s = yield* story({}, LoadLog.make({ ...follows, revset: '', hideEmpty: true, hideLanded: true, limit: 200 }))
      s.send(VcsHistoryMessage.PickedRoot({ root: other }))
      s.expectExact(vcsUrl.save({ root: other }, 'push'), LoadLog.make({ root: other, thread: '', revset: '', hideEmpty: true, hideLanded: true, limit: 200 }))
      s.resolve(vcsUrl.writing, undefined)
      s.resolve(LoadLog, VcsHistoryMessage.Loaded({ log: { ...logOf('jj'), root: other }, now }))
      s.send(VcsHistoryMessage.FollowedThread({ threadId: 'thread-2' }))
      s.expectNone()
      assert.strictEqual(s.model.root, other)
      s.send(VcsHistoryMessage.PickedRoot({ root: 'follow' }))
      s.expectExact(
        vcsUrl.save({ root: '' }, 'push'),
        LoadLog.make({ root: '', thread: 'thread-2', revset: '', hideEmpty: true, hideLanded: true, limit: 200 }),
      )
      assert.isNull(s.model.root)
      s.resolve(vcsUrl.writing, undefined).resolve(LoadLog, VcsHistoryMessage.Loaded({ log: logOf('jj'), now }))
    }),
  )

  it.effect('story: the pick in the address bar opens the panel on it; Back to no pick follows the focused thread again', () =>
    Effect.gen(function* () {
      const s = yield* story({ pick: other }, LoadLog.make({ root: other, thread: '', revset: '', hideEmpty: true, hideLanded: true, limit: 200 }))
      assert.strictEqual(s.model.root, other)
      s.send(VcsHistoryMessage.PickedByUrl({ root: other, q: '', landed: '' }))
      s.expectNone()
      s.send(VcsHistoryMessage.PickedByUrl({ root: '', q: '', landed: '' })).expectExact(
        LoadLog.make({ ...follows, revset: '', hideEmpty: true, hideLanded: true, limit: 200 }),
      )
      assert.isNull(s.model.root)
      s.resolve(LoadLog, VcsHistoryMessage.Loaded({ log: logOf('jj'), now }))
    }),
  )

  it.effect('story: a link that shows the landed revisions opens with them, and Back hides them again', () =>
    Effect.gen(function* () {
      const s = yield* story({ landed: 'show' }, LoadLog.make({ ...follows, revset: '', hideEmpty: true, hideLanded: false, limit: 200 }))
      assert.isTrue(s.model.showLanded)
      s.send(VcsHistoryMessage.PickedByUrl({ root: '', q: '', landed: '' })).expectExact(
        LoadLog.make({ ...follows, revset: '', hideEmpty: true, hideLanded: true, limit: 200 }),
      )
      s.resolve(LoadLog, VcsHistoryMessage.Loaded({ log: logOf('jj'), now }))
      assert.isFalse(s.model.showLanded)
    }),
  )

  it.effect('story: a panel opened on a thread of its own reads that thread, whichever thread is focused', () =>
    Effect.gen(function* () {
      const s = yield* story({ thread: 'own' }, LoadLog.make({ root: '', thread: 'own', revset: '', hideEmpty: true, hideLanded: true, limit: 200 }))
      s.send(VcsHistoryMessage.FollowedThread({ threadId: 'thread-2' }))
      s.expectNone()
    }),
  )

  it('two panels keep their own pick, search and Show landed, each under its own panel id', () => {
    const one = PanelUrl.apply({ search: '', patch: vcsUrl.patch({ instance: 'p0', values: { root: other } }) })
    const both = PanelUrl.apply({ search: one, patch: vcsUrl.patch({ instance: 'p4', values: { root: 'C:/work/win', q: 'fix', landed: 'show' } }) })
    assert.deepStrictEqual(vcsUrl.decode({ instance: 'p0', search: both }), { root: other, q: '', landed: '' })
    assert.deepStrictEqual(vcsUrl.decode({ instance: 'p4', search: both }), { root: 'C:/work/win', q: 'fix', landed: 'show' })
    const cleared = PanelUrl.apply({ search: both, patch: vcsUrl.patch({ instance: 'p0', values: { root: '' } }) })
    assert.deepStrictEqual(vcsUrl.decode({ instance: 'p0', search: cleared }), { root: '', q: '', landed: '' })
    assert.deepStrictEqual(vcsUrl.decode({ instance: 'p4', search: cleared }), { root: 'C:/work/win', q: 'fix', landed: 'show' })
  })

  it.effect('scene: a copied revision id reports through the page toast, not a line in the graph', () =>
    Effect.gen(function* () {
      const heard: Array<string> = []
      const stop = toasts.subscribe(input => heard.push(input.message))
      const s = yield* Story.make(VcsHistoryNoDeps, {})
      s.resolve(ReadOpening, opening())
        .resolve(LoadLog, VcsHistoryMessage.Loaded({ log: logOf('jj'), now }))
        .emitted(IslandEvents.TitleChanged({ title: '' }))
        .resolve(LoadRoots, VcsHistoryMessage.RootsLoaded({ roots: [], serverProject: null }))
      s.send(VcsHistoryMessage.Copied({ id: 'kkkkkkkk', copied: true }))
      assert.strictEqual(s.model.notice, '')
      assert.deepStrictEqual(heard, ['Copied kkkkkkkk'])
      stop()
    }),
  )

  it.effect('scene: a link opens the panel on its search', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(VcsHistoryNoDeps, {})
      s.resolve(LoadRoots, VcsHistoryMessage.RootsLoaded({ roots: [], serverProject: null })).resolve(ReadOpening, opening({ query: 'feat-a' }))
      s.resolve(LoadLog, VcsHistoryMessage.Loaded({ log: logOf('jj'), now })).emitted(IslandEvents.TitleChanged({ title: '' }))
      s.expect(Locator.attr('id', 'vcs-history-search')).toHaveValue('feat-a')
      s.expect(Locator.attr('data-vcs-revision')).toHaveCount(1)
    }),
  )
})
