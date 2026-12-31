// @vitest-environment happy-dom
import { HtmlLocator, HtmlPlay, HtmlScene } from '@effect/ui/html/testing'
import { Locator, Story, TestHost } from '@effect/ui/testing'
import { Menu, MenuEvents } from '@effect/ui-kit'
import { assert, describe, it } from '@effect/vitest'
import { IslandEvents } from '@notrecode/web-plugin'
import { KernelClient } from '@notrecode/web-plugin/client'
import { Effect } from 'effect'
import { TestClock } from 'effect/testing'
import { SceneKernel } from '@notrecode/ui-scenes/kernel'
import Workspaces from '../src/ui/workspaces.ts'
import type { LandingProject, LandingRow, LandingState } from '../src/contracts.ts'
import { LandingModel } from '../src/landing-model.ts'
import {
  AskConfirm,
  CopyPath,
  Land,
  LandAll,
  LoadBoard,
  LoadDiff,
  PlanLandAll,
  Remove,
  SetAutoLand,
  WorkspacesMessage,
  WorkspacesNoDeps,
  workspacesUrl,
} from '../src/ui/workspaces.ts'

/**
 * The Workspaces panel as a landing board (owner round 50, after DSH's Workspaces page): one collapsible section per
 * project with its counts and its Land all ready, one row per thread workspace with its state and reason, filters by
 * state across every project, links to the thread and its Review, and every write behind a confirmation. The filter and
 * the folded projects are each panel's own.
 */

const now = 1_800_000_000_000

const row = (thread: string, state: LandingState, overrides: Partial<LandingRow> = {}): LandingRow => ({
  thread,
  title: `Thread ${thread}`,
  workspace: `thread-${thread}`,
  path: `/p/threads/thread-${thread}`,
  base: 'main',
  pending: state === 'clean' ? 0 : 2,
  behind: 0,
  state,
  reason: '',
  changedAt: now - 3_600_000,
  ...overrides,
})

const project = (path: string, rows: ReadonlyArray<LandingRow>): LandingProject => ({
  project: path,
  name: path.split('/').at(-1) ?? path,
  counts: LandingModel.counts(rows),
  autoLand: false,
  spare: null,
  rows: [...rows],
})

const notrecode = project('/p/notrecode', [
  row('ask', 'needs-you', { reason: 'Waiting for your answer' }),
  row('r1', 'ready', { behind: 3 }),
  row('r2', 'ready'),
  row('conflict', 'blocked', { reason: '1 conflicted revision against main' }),
  row('old', 'stale', { reason: 'No change in 9 days; main moved 40 ahead', behind: 40 }),
])
const dshfiles = project('/p/dshfiles', [row('d1', 'ready'), row('done', 'clean')])

/** Why a project keeps one spare less than it asked for, as the board draws it: two words, and the sentence behind them. */
const lowDisk = {
  reason: 'disk',
  text: 'Less than 8 GB free: free some space, or a new thread makes its own workspace the usual way.',
} as const

const loaded = (projects: ReadonlyArray<LandingProject>) => WorkspacesMessage.Loaded({ projects: [...projects], activity: 'known', now })

/** A scene whose URL read answered with the defaults: no filter, nothing folded. */
const fresh = () => Effect.map(HtmlScene.make(WorkspacesNoDeps, {}), s => s.resolve(workspacesUrl.reading, workspacesUrl.defaults))

const inRow = (thread: string, locator: Locator.Locator) => Locator.inside(Locator.attr('data-workspace', thread), locator)
const inProject = (path: string, locator: Locator.Locator) => Locator.inside(Locator.attr('data-project', path), locator)
const button = (name: string) => HtmlLocator.role('button', { name })

const menuOpened = (thread: string) => MenuEvents.RequestedOpen({ reason: 'trigger-press', triggerId: `workspace-row-menu-${thread}` })

describe('Workspaces landing board on Effect UI', () => {
  it.effect('scene: before the first read it shows the rows coming; with no workspace it says how one is made', () =>
    Effect.gen(function* () {
      const s = yield* fresh()
      s.expect(Locator.attr('data-workspaces-reading'))
        .toExist()
        .expect(Locator.text('No thread workspace yet'))
        .toBeAbsent()
        .resolve(LoadBoard, loaded([]))
        .expect(Locator.text('No thread workspace yet'))
        .toExist()
    }),
  )

  /**
   * Owner r70 #2: the board read hung on the live install and the panel kept its skeleton forever. A read that does not
   * answer in time is an error with the next step and Retry, never an endless skeleton (golden rule 11).
   */
  it.effect('a board read that does not answer in time leaves the skeleton for an error with Retry', () =>
    Effect.gen(function* () {
      const kernel = yield* SceneKernel.make({ scene: 'workspaces-hang', fixtures: [] })
      const client: typeof kernel.client = {
        ...kernel.client,
        // The board read never answers, as a repository held by a busy working copy did.
        invoke: (operation, input) => (operation.id === 'workspaces.landing' ? Effect.never : kernel.client.invoke(operation, input)),
      }
      const play = yield* HtmlPlay.make(Workspaces.component, {}).pipe(
        Effect.provide(TestHost.layer()),
        Effect.provideService(KernelClient, KernelClient.of(client)),
      )
      yield* play.expect(Locator.attr('data-workspaces-reading')).toExist()
      yield* TestClock.adjust('30 seconds')
      yield* play.expect(Locator.attr('data-workspaces-reading')).toBeAbsent()
      yield* play.expect(Locator.attr('id', 'workspaces-error')).toHaveText(/did not answer within 30 s/u)
      yield* play.expect(button('Retry')).toExist()
    }),
  )

  it.effect('scene: a project with spare workspaces says nothing while all is well, two words when one is missing', () =>
    Effect.gen(function* () {
      const spare = (path: string) => inProject(path, Locator.attr('data-spare'))
      const reads = (value: LandingProject['spare']) => Effect.map(fresh(), s => s.resolve(LoadBoard, loaded([{ ...notrecode, spare: value }, dshfiles])))
      // Both ready, and one on its way: the number lives in the setting's own row, not on the page.
      ;(yield* reads({ size: 2, ready: 2, held: null })).expect(spare('/p/notrecode')).toBeAbsent()
      ;(yield* reads({ size: 2, ready: 1, held: null })).expect(spare('/p/notrecode')).toBeAbsent()
      const short = yield* reads({ size: 2, ready: 1, held: lowDisk })
      short.expect(spare('/p/notrecode')).toHaveText('1 of 2 spare · low disk')
      short.expect(spare('/p/notrecode')).toHaveAttribute('data-tip', lowDisk.text)
      short.expect(spare('/p/notrecode')).toHaveAttribute('aria-expanded', 'false')
      short.expect(spare('/p/dshfiles')).toBeAbsent()
    }),
  )

  /** Owner, 27 Dec: two words on the line, and the whole sentence — the figure and the next step — on a press. */
  it.effect('scene: a press on the two words reads the whole reason in place, and a second press puts the words back', () =>
    Effect.gen(function* () {
      const s = yield* fresh()
      const spare = inProject('/p/notrecode', Locator.attr('data-spare'))
      s.resolve(LoadBoard, loaded([{ ...notrecode, spare: { size: 2, ready: 1, held: lowDisk } }]))
      s.expect(spare).toHaveText('1 of 2 spare · low disk')
      // A pointer's rest reads the sentence without a press.
      s.expect(spare).toHaveAttribute('data-tip', lowDisk.text)
      s.click(spare)
      s.expect(spare).toHaveText(lowDisk.text)
      s.expect(spare).toHaveAttribute('aria-expanded', 'true')
      s.expect(spare).toHaveAttribute('data-spare-open', '')
      // It is on the line already: the tip would repeat it over itself.
      s.expect(spare).toHaveAttribute('data-tip', false)
      s.click(spare)
      s.expect(spare).toHaveText('1 of 2 spare · low disk')
      s.expect(spare).toHaveAttribute('aria-expanded', 'false')
    }),
  )

  it.effect('scene: each reason the server has for fewer spares is two words, never the sentence', () =>
    Effect.gen(function* () {
      const words = (held: NonNullable<LandingProject['spare']>['held']) =>
        Effect.map(fresh(), s => s.resolve(LoadBoard, loaded([{ ...notrecode, spare: { size: 2, ready: 0, held } }])))
      ;(yield* words(lowDisk)).expect(inProject('/p/notrecode', Locator.attr('data-spare'))).toHaveText('0 of 2 spare · low disk')
      ;(yield* words({ reason: 'landing', text: 'A landing check is running: the next spare workspace is made when it ends.' }))
        .expect(inProject('/p/notrecode', Locator.attr('data-spare')))
        .toHaveText('0 of 2 spare · landing check running')
      ;(yield* words({ reason: 'setup', text: 'The new workspace is not clean after its setup.' }))
        .expect(inProject('/p/notrecode', Locator.attr('data-spare')))
        .toHaveText('0 of 2 spare · setup failed')
    }),
  )

  /**
   * Owner, 27 Dec: on a phone the name takes the line on its own and the counts sit under it. The name is its own text, out
   * of the disclosure's button, so a press reads a cut name whole instead of folding the project (the stack's row text).
   */
  it.effect('scene: a project name is its own readable text, and the chevron is what folds the project', () =>
    Effect.gen(function* () {
      const s = yield* fresh()
      const name = inProject('/p/notrecode', Locator.tag('h2'))
      const chevron = inProject('/p/notrecode', Locator.attr('data-action', 'toggle-project'))
      s.resolve(LoadBoard, loaded([notrecode, dshfiles]))
      s.expect(name).toHaveText('notrecode')
      s.expect(name).toHaveAttribute('tabindex', '0')
      s.expect(name).toHaveAttribute('data-tip', 'notrecode')
      s.expect(name).toHaveAttribute('data-tip-when', 'cut')
      // The disclosure holds the chevron alone: no text of its own, so the name is not inside it.
      s.expect(chevron).toHaveText('')
      s.expect(chevron).toHaveAttribute('aria-expanded', 'true')
      s.expect(chevron).toHaveAttribute('aria-label', 'Fold notrecode')
      s.click(chevron)
      // Folding is written to this panel's own URL state, as a link or a reload would read it back.
      s.resolve(workspacesUrl.writing, undefined)
      s.expect(inProject('/p/notrecode', Locator.attr('data-project-rows'))).toBeAbsent()
      s.expect(chevron).toHaveAttribute('aria-label', 'Unfold notrecode')
      s.expect(name).toHaveText('notrecode')
    }),
  )

  it.effect('scene: a failed read shows why as an alert, and no empty state claims there is none', () =>
    Effect.gen(function* () {
      const s = yield* fresh()
      s.resolve(LoadBoard, WorkspacesMessage.Failed({ message: 'Disconnected: retry' }))
        .expect(HtmlLocator.role('alert'))
        .toHaveText(/^Disconnected: retry/)
        .expect(Locator.text('No thread workspace yet'))
        .toBeAbsent()
        // The alert's Retry reads the board again.
        .click(button('Retry'))
        .expectExact(LoadBoard)
        .resolve(LoadBoard, loaded([]))
    }),
  )

  it.effect('scene: one section per project, its counts in its header, the one that needs you first', () =>
    Effect.gen(function* () {
      const s = yield* fresh()
      s.resolve(LoadBoard, loaded([notrecode, dshfiles]))
        .expect(Locator.attr('data-project'))
        .toHaveCount(2)
        .expect(inProject('/p/notrecode', Locator.attr('data-project-counts')))
        .toHaveText(/1 needs you\s*2 ready\s*1 blocked\s*1 quiet/)
        // A zero is not drawn: notrecode has nothing done, dshfiles nothing blocked.
        .expect(inProject('/p/notrecode', Locator.attr('data-count', 'clean')))
        .toBeAbsent()
        .expect(inProject('/p/dshfiles', Locator.attr('data-project-counts')))
        .toHaveText(/1 ready\s*1 done/)
        .expect(inProject('/p/notrecode', Locator.attr('data-workspace')))
        .toHaveCount(5)
        .expect(Locator.attr('data-panel-count'))
        .toHaveText('7')
    }),
  )

  it.effect('scene: a row names its thread, what it holds, how far main moved past it, its state and why', () =>
    Effect.gen(function* () {
      const s = yield* fresh()
      s.resolve(LoadBoard, loaded([notrecode]))
        .expect(inRow('r1', Locator.attr('data-workspace-title', 'r1')))
        .toHaveText('Thread r1')
        .expect(inRow('r1', Locator.attr('data-pending')))
        .toHaveText('2 pending revisions')
        .expect(inRow('r1', Locator.attr('data-behind')))
        .toHaveText('3 behind main')
        .expect(inRow('r2', Locator.text('on main')))
        .toExist()
        .expect(inRow('conflict', Locator.attr('data-workspace-state')))
        .toHaveText('Blocked')
        .expect(inRow('conflict', Locator.attr('data-workspace-reason')))
        .toHaveText('1 conflicted revision against main')
        .expect(inRow('ask', Locator.attr('data-workspace-reason')))
        .toHaveText('Waiting for your answer')
        // Never a raw id or a full path as a visible value.
        .expect(inRow('r1', Locator.text('thread-r1', { exact: true })))
        .toBeAbsent()
        .expect(inRow('r1', Locator.text('/p/threads/thread-r1')))
        .toBeAbsent()
    }),
  )

  it.effect('scene: Land shows on ready rows, Land anyway on stale ones, and on nothing that cannot land', () =>
    Effect.gen(function* () {
      const s = yield* fresh()
      s.resolve(LoadBoard, loaded([notrecode, dshfiles]))
        .expect(inRow('r1', Locator.attr('data-action', 'land')))
        .toHaveText('Land')
        .expect(inRow('old', Locator.attr('data-action', 'land')))
        .toHaveText('Land anyway')
        .expect(inRow('conflict', Locator.attr('data-action', 'land')))
        .toBeAbsent()
        .expect(inRow('ask', Locator.attr('data-action', 'land')))
        .toBeAbsent()
        .expect(inRow('done', Locator.attr('data-action', 'land')))
        .toBeAbsent()
        // Nothing pending, nothing to review.
        .expect(inRow('done', Locator.attr('data-action', 'review')))
        .toBeAbsent()
    }),
  )

  it.effect('scene: a row whose revisions could not be read says unknown, and offers nothing to land or review', () =>
    Effect.gen(function* () {
      const s = yield* fresh()
      const unknown = { ...notrecode, rows: notrecode.rows.map(each => (each.thread === 'conflict' ? { ...each, pending: null } : each)) }
      s.resolve(LoadBoard, loaded([unknown]))
        .expect(inRow('conflict', Locator.attr('data-pending')))
        .toHaveText('Pending revisions: unknown')
        .expect(inRow('conflict', Locator.attr('data-action', 'land')))
        .toBeAbsent()
        .expect(inRow('conflict', Locator.attr('data-action', 'review')))
        .toBeAbsent()
    }),
  )

  it.effect('scene: a project folds and unfolds from its header, and the panel writes it to its own URL state', () =>
    Effect.gen(function* () {
      const s = yield* fresh()
      s.resolve(LoadBoard, loaded([notrecode, dshfiles]))
        .click(inProject('/p/notrecode', Locator.attr('data-action', 'toggle-project')))
        .resolve(workspacesUrl.writing, undefined)
        .expect(inProject('/p/notrecode', Locator.attr('data-workspace')))
        .toHaveCount(0)
        .expect(inProject('/p/notrecode', Locator.attr('aria-expanded', 'false')))
        .toExist()
        // Its counts and its Land all stay in the folded header.
        .expect(inProject('/p/notrecode', Locator.attr('data-project-counts')))
        .toHaveText(/2 ready/)
        .expect(inProject('/p/notrecode', Locator.attr('data-action', 'land-all')))
        .toHaveText('Land all ready (2)')
        .expect(inProject('/p/dshfiles', Locator.attr('data-workspace')))
        .toHaveCount(2)
        .click(inProject('/p/notrecode', Locator.attr('data-action', 'toggle-project')))
        .resolve(workspacesUrl.writing, undefined)
        .expect(inProject('/p/notrecode', Locator.attr('data-workspace')))
        .toHaveCount(5)
    }),
  )

  it.effect('scene: a state filter keeps only those rows and the projects that hold one; a zero filter takes no seat', () =>
    Effect.gen(function* () {
      const s = yield* fresh()
      s.resolve(LoadBoard, loaded([notrecode, dshfiles]))
        .expect(Locator.attr('data-filter'))
        .toHaveCount(6)
        .expect(Locator.attr('data-filter', 'ready'))
        .toHaveText('Ready 3')
        .click(Locator.attr('data-filter', 'blocked'))
        .resolve(workspacesUrl.writing, undefined)
        .expect(Locator.attr('data-workspace'))
        .toHaveCount(1)
        .expect(Locator.attr('data-project', '/p/dshfiles'))
        .toBeAbsent()
        .click(Locator.attr('data-filter', ''))
        .resolve(workspacesUrl.writing, undefined)
        .expect(Locator.attr('data-workspace'))
        .toHaveCount(7)
    }),
  )

  it.effect('scene: a link’s filter is read at start, and a filter with no row says so with a way back to all', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(WorkspacesNoDeps, {})
      s.resolve(workspacesUrl.reading, { state: 'stale', folded: ['/p/dshfiles'] })
        .resolve(LoadBoard, loaded([dshfiles]))
        .expect(Locator.attr('data-workspaces-filter-empty'))
        .toExist()
        .click(button('Show all'))
        .resolve(workspacesUrl.writing, undefined)
        // dshfiles stays folded as the link said: its header, no rows.
        .expect(Locator.attr('data-project', '/p/dshfiles'))
        .toExist()
        .expect(Locator.attr('data-workspace'))
        .toHaveCount(0)
    }),
  )

  it.effect('scene: the title opens the thread and Review opens its review', () =>
    Effect.gen(function* () {
      const s = yield* fresh()
      s.resolve(LoadBoard, loaded([notrecode]))
        .click(inRow('r1', Locator.attr('data-workspace-title', 'r1')))
        .emitted(IslandEvents.OpenPanel({ kind: 'thread', params: { threadId: 'r1' } }))
        .click(inRow('r1', button('Review')))
        .emitted(IslandEvents.OpenPanel({ kind: 'review', params: { threadId: 'r1' } }))
    }),
  )

  it.effect('scene: Land asks first, Cancel queues nothing, and a confirmation queues that one workspace then reads again', () =>
    Effect.gen(function* () {
      const s = yield* fresh()
      s.resolve(LoadBoard, loaded([notrecode]))
        .click(inRow('r2', button('Land')))
        .resolve(AskConfirm, WorkspacesMessage.Cancelled())
        .expectNone()
        .click(inRow('r2', button('Land')))
        .resolve(AskConfirm, WorkspacesMessage.Confirmed())
        .expectExact(Land.make({ thread: 'r2' }))
        .resolve(Land, WorkspacesMessage.Queued({ thread: 'r2', status: 'queued' }))
        .expect(Locator.attr('id', 'workspaces-notice'))
        .toHaveText('Queued for landing.')
        .expectExact(LoadBoard)
        .resolve(LoadBoard, loaded([]))
    }),
  )

  it.effect('scene: Land all ready lists what it lands, lands it on confirmation, and says how each went', () =>
    Effect.gen(function* () {
      const s = yield* fresh()
      s.resolve(LoadBoard, loaded([notrecode]))
        .click(inProject('/p/notrecode', button('Land all ready (2)')))
        .expectExact(PlanLandAll.make({ project: '/p/notrecode', name: 'notrecode' }))
        .resolve(
          PlanLandAll,
          WorkspacesMessage.Planned({
            project: '/p/notrecode',
            name: 'notrecode',
            outcomes: [
              { thread: 'r1', title: 'Thread r1', outcome: 'planned', note: '' },
              { thread: 'r2', title: 'Thread r2', outcome: 'planned', note: '' },
            ],
          }),
        )
        .expectExact(
          AskConfirm.make({
            title: 'Land 2 ready workspaces of notrecode?',
            body: 'Thread r1 · Thread r2. Each one is queued for landing; a thread the queue refuses is reported, and the rest still queue.',
            confirmLabel: 'Land 2',
            danger: false,
          }),
        )
        .resolve(AskConfirm, WorkspacesMessage.Confirmed())
        .expectExact(LandAll.make({ project: '/p/notrecode' }))
        .resolve(
          LandAll,
          WorkspacesMessage.LandedAll({
            outcomes: [
              { thread: 'r1', title: 'Thread r1', outcome: 'queued', note: 'Queued for main' },
              { thread: 'r2', title: 'Thread r2', outcome: 'failed', note: 'The landing queue is off' },
            ],
          }),
        )
        .expect(Locator.attr('id', 'workspaces-notice'))
        .toHaveText('Queued 1 of 2; Thread r2: The landing queue is off.')
        .resolve(LoadBoard, loaded([]))
    }),
  )

  it.effect('scene: the ⋯ menu shows the diff, copies the path, and Remove asks first', () =>
    Effect.gen(function* () {
      const s = yield* fresh()
      s.resolve(LoadBoard, loaded([notrecode]))
        .childEmit(Menu, 'row-menu-r1', menuOpened('r1'))
        .expect(inRow('r1', HtmlLocator.role('menuitem')))
        .toHaveCount(4)
        .childEmit(Menu, 'row-menu-r1', MenuEvents.Picked({ value: 'diff' }))
        .expectExact(LoadDiff.make({ thread: 'r1' }))
        .resolve(LoadDiff, WorkspacesMessage.LoadedDiff({ thread: 'r1', patch: 'diff --git a/a b/a', truncated: false }))
        .expect(Locator.attr('data-diff'))
        .toHaveText('diff --git a/a b/a')
        .childEmit(Menu, 'row-menu-r1', menuOpened('r1'))
        .childEmit(Menu, 'row-menu-r1', MenuEvents.Picked({ value: 'copy-path' }))
        .expectExact(CopyPath.make({ path: '/p/threads/thread-r1' }))
        .resolve(CopyPath, WorkspacesMessage.Copied({ message: 'Copied /p/threads/thread-r1' }))
        .childEmit(Menu, 'row-menu-r1', menuOpened('r1'))
        .childEmit(Menu, 'row-menu-r1', MenuEvents.Picked({ value: 'remove' }))
        .resolve(AskConfirm, WorkspacesMessage.Confirmed())
        .expectExact(Remove.make({ thread: 'r1' }))
        .resolve(Remove, WorkspacesMessage.Removed({ name: 'thread-r1' }))
        .expect(Locator.attr('id', 'workspaces-notice'))
        .toHaveText('Removed thread-r1.')
        .resolve(LoadBoard, loaded([]))
    }),
  )

  it.effect('scene: a project’s Auto says what it does, turns on at once, and the board is read again', () =>
    Effect.gen(function* () {
      const s = yield* fresh()
      s.resolve(LoadBoard, loaded([notrecode]))
        .expect(inProject('/p/notrecode', Locator.attr('data-action', 'auto-land')))
        .toHaveText('Land each thread when it is ready')
        .expect(inProject('/p/notrecode', Locator.attr('data-action', 'auto-land')))
        .toHaveAttribute('aria-checked', 'false')
        .click(inProject('/p/notrecode', Locator.attr('data-action', 'auto-land')))
        .expectExact(SetAutoLand.make({ project: '/p/notrecode', enabled: true }))
        .expect(inProject('/p/notrecode', Locator.attr('data-action', 'auto-land')))
        .toHaveAttribute('aria-checked', 'true')
        .resolve(SetAutoLand, WorkspacesMessage.ClickedRefresh())
        .expectExact(LoadBoard)
        .resolve(LoadBoard, loaded([{ ...notrecode, autoLand: true }]))
    }),
  )

  it.effect('scene: without runs or questions answering, it says a working thread can read as ready', () =>
    Effect.gen(function* () {
      const s = yield* fresh()
      s.resolve(LoadBoard, WorkspacesMessage.Loaded({ projects: [notrecode], activity: 'unknown', now }))
        .expect(Locator.attr('id', 'workspaces-activity'))
        .toExist()
    }),
  )

  it.effect('story: the write state is the Model: busy follows the confirmed write', () =>
    Effect.gen(function* () {
      const s = yield* Story.make(WorkspacesNoDeps, {})
      s.resolve(workspacesUrl.reading, workspacesUrl.defaults).resolve(LoadBoard, loaded([notrecode]))
      s.send(WorkspacesMessage.ClickedLand({ thread: 'r1', base: 'main', pending: 2 }))
      assert.deepStrictEqual(s.model.pending, { action: 'land', target: 'r1' })
      s.resolve(AskConfirm, WorkspacesMessage.Confirmed())
      assert.strictEqual(s.model.busy, true)
      assert.strictEqual(s.model.pending, null)
      s.resolve(Land, WorkspacesMessage.Queued({ thread: 'r1', status: 'queued' })).resolve(LoadBoard, loaded([]))
      assert.strictEqual(s.model.busy, false)
    }),
  )

  // Writing-plugins rule 7: two Workspaces panels keep their own folded projects, filter and open diff.
  it.effect('two panels keep their own state: folding, filtering and a diff in one leave the other as it was', () =>
    Effect.gen(function* () {
      const first = yield* fresh()
      const second = yield* fresh()
      first.resolve(LoadBoard, loaded([notrecode, dshfiles]))
      second.resolve(LoadBoard, loaded([notrecode, dshfiles]))
      first
        .click(inProject('/p/notrecode', Locator.attr('data-action', 'toggle-project')))
        .resolve(workspacesUrl.writing, undefined)
        .click(Locator.attr('data-filter', 'ready'))
        .resolve(workspacesUrl.writing, undefined)
        .childEmit(Menu, 'row-menu-d1', menuOpened('d1'))
        .childEmit(Menu, 'row-menu-d1', MenuEvents.Picked({ value: 'diff' }))
        .resolve(LoadDiff, WorkspacesMessage.LoadedDiff({ thread: 'd1', patch: 'diff --git a/a b/a', truncated: false }))
        .expect(Locator.attr('data-workspace'))
        .toHaveCount(1)
      second
        .expect(Locator.attr('data-diff'))
        .toBeAbsent()
        .expect(Locator.attr('data-filter', ''))
        .toHaveAttribute('aria-pressed', 'true')
        .expect(Locator.attr('data-workspace'))
        .toHaveCount(7)
    }),
  )
})
