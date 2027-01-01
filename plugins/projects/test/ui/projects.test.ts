// @vitest-environment happy-dom
import { Subscription, UiSchema } from '@effect/ui'
import { Html, HtmlCommand } from '@effect/ui/html'
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { Deferred, Effect, PubSub, Queue, Schema, Stream } from 'effect'
import { TestClock } from 'effect/testing'
import { IslandEvents, type IslandModule } from '@notrecode/web-plugin'
import { KernelClient } from '@notrecode/web-plugin/client'
import { LiveRead } from '@notrecode/web-plugin/live-read'
import { pageOperations, pageSlots, slotSource } from '@notrecode/web-plugin/page-sources'
import { slotItemChild } from '@notrecode/web-plugin/slot-items'
import type { KnownProject } from '@notrecode/threads/projects'
import type { PartValue, UnknownPart } from '../../src/contracts.ts'

type PullRequestRow = Extract<PartValue, { _tag: 'PullRequests' }>['newest'][number]
import OverviewIsland, { type OverviewMessage, OverviewNoDeps, ReadProject } from '../../src/ui/overview.ts'
import { batchesOf, ListSummaryParts, matchedCheckRow, readSummaryRows, SummaryParts, summaryChanges } from '../../src/ui/shared.ts'
import ProjectsIsland, { ProjectsMessage, ProjectsNoDeps, ReadPanel, projectsUrl } from '../../src/ui/projects.ts'

/**
 * The Projects panel and its Overview tab: a list that keeps each project's four parts in their own lines, a project page
 * whose tabs come from the plugin slot `project.tabs`, and an overview that keeps its sections up to date. Two panel
 * instances keep their own project and tab; a part that arrives alone changes only its own line; a tab whose plugin is
 * off is absent; every Unknown reason shows its own message and hint.
 */

const now = 1_700_000_000_000

const summaryKey = (part: 'threads' | 'reviews' | 'pullRequests' | 'history' | 'checks', projects: ReadonlyArray<string>): string =>
  Subscription.keyOf('projects-summary', [part, ...projects])
const projectsListKey = (reload: number): string => Subscription.keyOf('projects-list', reload)

/** The URL writes a scene issued, oldest first, as their mode (`push` or `replace`). */
const writeModes = (scene: { readonly pending: ReadonlyArray<{ readonly command: { readonly name: string; readonly args: unknown } }> }) =>
  scene.pending.flatMap(entry => {
    if (entry.command.name !== 'projects/WriteUrl') return []
    const decoded = Schema.decodeUnknownOption(Schema.Struct({ mode: Schema.String }))(entry.command.args)
    return decoded._tag === 'Some' ? [decoded.value.mode] : []
  })

const project = (path: string, position: number | null = null, threadCount = 1): KnownProject => ({
  path,
  name: path.split('/').filter(Boolean).at(-1) ?? path,
  addedAt: 1,
  lastUsedAt: 1,
  threads: threadCount,
  position,
  image: null,
  imageSource: null,
  pinnedAt: null,
  archivedAt: null,
})

const threads = (
  counts: { readonly working?: number; readonly waiting?: number; readonly failed?: number } = {},
  items: ReadonlyArray<{ id: string; title: string; state: 'idle' | 'working' | 'waiting' | 'failed' }> = [],
  waitingIds: ReadonlyArray<string> = items.filter(item => item.state === 'waiting').map(item => item.id),
): PartValue => ({
  _tag: 'Threads',
  working: counts.working ?? 0,
  waiting: counts.waiting ?? 0,
  failed: counts.failed ?? 0,
  waitingIds: [...waitingIds],
  items: [...items],
})

const reviews = (
  waiting = 0,
  newest: { reviewId: string; threadId: string; title: string; files: number; commits?: ReadonlyArray<string> } | null = null,
  capped = false,
  threadIds: ReadonlyArray<string> = newest === null ? [] : [newest.threadId],
): PartValue => ({
  _tag: 'Reviews',
  waiting,
  newest: newest === null ? null : { ...newest, commits: [...(newest.commits ?? [])] },
  capped,
  threadIds: [...threadIds],
})

const checksPart = (
  rows: ReadonlyArray<{
    readonly headCommit?: string | null
    readonly mergeCommit?: string | null
    readonly head?: string
    readonly open?: boolean
    readonly checks?: PullRequestRow['checks']
  }> = [],
): PartValue => ({
  _tag: 'Checks',
  rows: rows.map(row => ({
    headCommit: row.headCommit ?? null,
    mergeCommit: row.mergeCommit ?? null,
    head: row.head ?? 'branch',
    open: row.open ?? true,
    checks: row.checks ?? 'unknown',
  })),
})

const pullRequest = (
  number: number,
  checks: PullRequestRow['checks'] = 'passing',
  reviewDecision: string | null = checks === 'failing' ? null : 'REVIEW_REQUIRED',
): PullRequestRow => ({
  number,
  title: `Pull request ${number}`,
  url: `https://example.invalid/pull/${number}`,
  state: 'open',
  draft: false,
  author: 'ada',
  head: `topic-${number}`,
  base: 'main',
  headCommit: `head-${number}`,
  mergeCommit: null,
  additions: 3,
  deletions: 1,
  checks,
  failingChecks: checks === 'failing' ? ['unit'] : [],
  reviewDecision,
  updatedAt: now - 60_000,
  mergedAt: null,
})

const pullRequests = (open = 0, failing = 0, newest: ReadonlyArray<PullRequestRow> = [], capped = false): PartValue => ({
  _tag: 'PullRequests',
  open,
  failing,
  newest: [...newest],
  capped,
})

const history = (
  last: {
    readonly commitId: string
    readonly shortId: string
    readonly description: string
    readonly at: number
    readonly author: string
    readonly bookmarks?: ReadonlyArray<string>
  } | null = null,
  fetchedAt: number | null = null,
): PartValue => ({
  _tag: 'History',
  last: last === null ? null : { ...last, bookmarks: [...(last.bookmarks ?? [])] },
  fetchedAt,
})

const unknown = (reason: UnknownPart['reason'], message: string, hint: string): UnknownPart => ({ _tag: 'Unknown', reason, message, hint })

const fakeBody = (name: string, text: string): IslandModule => ({
  component: Html.component({ name, model: Schema.Null, message: UiSchema.TaggedEnum({}), events: IslandEvents }).make({
    init: () => null,
    update: {},
    view: h => h.p.children(text),
  }),
  events: IslandEvents,
})

const slotsWith = (items: ReadonlyArray<{ readonly id: string; readonly title?: string }>) => ({
  ordered: (slot: string) => (slot === 'project.tabs' ? items.map(item => ({ id: item.id, title: item.title })) : []),
  load: async (_slot: string, id: string) => (items.some(item => item.id === id) ? fakeBody(id, `BODY ${id}`) : undefined),
  version: () => 1,
  subscribe: () => () => undefined,
})

/** Mounts one panel and resolves the init reads it issues, the way the page answers them. */
const opened = (input: { readonly project: string; readonly tab?: string }) =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(ProjectsNoDeps, {})
    s.resolve(ReadPanel, ProjectsMessage.Opened({ project: input.project, tab: input.tab ?? '', scope: '' }))
    s.resolve(projectsUrl.reading, { project: '', tab: '' })

    return s
  })

const openedOverview = (projectPath: string) =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(OverviewNoDeps, {})
    s.resolve(ReadProject, { _tag: 'Opened', project: projectPath } satisfies typeof OverviewMessage.Type)

    return s
  })

describe('the Projects panel', () => {
  it.effect('two panel instances keep their own project and their own tab', () =>
    Effect.gen(function* () {
      const before = slotSource()
      pageSlots.provide(
        slotsWith([
          { id: 'projects.overview', title: 'Overview' },
          { id: 'threads.project', title: 'Threads' },
        ]),
      )
      yield* Effect.addFinalizer(() => Effect.sync(() => pageSlots.provide(before)))

      assert.isDefined(ProjectsIsland.component)
      assert.isDefined(OverviewIsland.component)
      const first = yield* opened({ project: '/projects/potager', tab: 'threads.project' })
      const second = yield* opened({ project: '/projects/doop', tab: 'projects.overview' })

      first.expect(Locator.attr('data-project-name', 'potager')).toExist()
      second.expect(Locator.attr('data-project-name', 'doop')).toExist()
      first.expect(Locator.attr('data-project-tab', 'threads.project')).toHaveAttribute('aria-selected', 'true')
      second.expect(Locator.attr('data-project-tab', 'projects.overview')).toHaveAttribute('aria-selected', 'true')
      first.expect(Locator.attr('data-slot-item', 'threads.project')).toExist()
      first.expect(Locator.attr('data-slot-item', 'projects.overview')).toBeAbsent()
      second.expect(Locator.attr('data-slot-item', 'projects.overview')).toExist()
      second.expect(Locator.attr('data-slot-item', 'threads.project')).toBeAbsent()
    }),
  )

  it.effect('a project row opens its page, a tab click selects its body, and back returns to the list', () =>
    Effect.gen(function* () {
      const before = slotSource()
      pageSlots.provide(
        slotsWith([
          { id: 'projects.overview', title: 'Overview' },
          { id: 'threads.project', title: 'Threads' },
        ]),
      )
      yield* Effect.addFinalizer(() => Effect.sync(() => pageSlots.provide(before)))
      const s = yield* opened({ project: '' })
      s.subscription(projectsListKey(0), ProjectsMessage.LoadedProjects({ projects: [project('/projects/potager')], now }))
      s.click(Locator.attr('id', 'projects-add-trigger')).emitted(IslandEvents.OpenPanel({ kind: 'thread', params: { threadId: '', add: 'project' } }))
      s.click(Locator.attr('data-project-row', '/projects/potager')).emitted(IslandEvents.PanelMoved({ params: { project: '/projects/potager', tab: '' } }))
      s.resolve(projectsUrl.writing, undefined)
      s.expect(Locator.attr('data-project-name', 'potager')).toExist()
      s.expect(Locator.attr('data-project-tab', 'projects.overview')).toHaveAttribute('aria-selected', 'true')
      s.expect(Locator.attr('data-slot-item', 'projects.overview')).toExist()

      s.click(Locator.attr('data-project-tab', 'threads.project')).emitted(IslandEvents.PanelMoved({ params: { tab: 'threads.project' } }))
      s.resolve(projectsUrl.writing, undefined)
      s.expect(Locator.attr('data-project-tab', 'threads.project')).toHaveAttribute('aria-selected', 'true')
      s.expect(Locator.attr('data-slot-item', 'threads.project')).toExist()
      s.expect(Locator.attr('data-slot-item', 'projects.overview')).toBeAbsent()

      s.click(Locator.attr('data-project-back')).emitted(IslandEvents.PanelMoved({ params: { project: '', tab: '' } }))
      s.resolve(projectsUrl.writing, undefined)
      s.expect(Locator.attr('data-projects-list')).toExist()
    }),
  )

  it.effect('a part that arrives alone changes only its own line', () =>
    Effect.gen(function* () {
      const s = yield* opened({ project: '' })
      const projects = [project('/projects/potager'), project('/projects/doop')]
      const paths = projects.map(each => each.path)
      s.subscription(projectsListKey(0), ProjectsMessage.LoadedProjects({ projects, now }))
      s.expect(Locator.attr('data-project-row', '/projects/potager')).toExist()
      s.expect(Locator.inside(Locator.attr('data-project-row', '/projects/potager'), Locator.attr('data-project-status', 'reviews'))).toBeAbsent()

      s.subscription(
        summaryKey('threads', paths),
        ProjectsMessage.LoadedPart({
          part: 'threads',
          rows: [
            { project: '/projects/potager', value: threads({ working: 1 }) },
            { project: '/projects/doop', value: threads() },
          ],
          now,
        }),
      )
      s.expect(Locator.inside(Locator.attr('data-project-row', '/projects/potager'), Locator.attr('data-project-status', 'threads'))).toHaveText(
        '1 thread working',
      )
      s.expect(Locator.inside(Locator.attr('data-project-row', '/projects/potager'), Locator.attr('data-project-status', 'reviews'))).toBeAbsent()

      s.subscription(
        summaryKey('reviews', paths),
        ProjectsMessage.LoadedPart({
          part: 'reviews',
          rows: [
            { project: '/projects/potager', value: reviews(2, { reviewId: 'r1', threadId: 't1', title: 'Count tax once in the cart', files: 3 }) },
            { project: '/projects/doop', value: reviews() },
          ],
          now,
        }),
      )
      s.expect(Locator.inside(Locator.attr('data-project-row', '/projects/potager'), Locator.attr('data-project-status', 'reviews'))).toHaveText(
        '2 changes to review',
      )
      // The threads line did not change when the reviews part arrived.
      s.expect(Locator.inside(Locator.attr('data-project-row', '/projects/potager'), Locator.attr('data-project-status', 'threads'))).toHaveText(
        '1 thread working',
      )
    }),
  )

  it.effect('a tab whose slot item is absent is gone, and an unknown tab falls back to the first', () =>
    Effect.gen(function* () {
      const before = slotSource()
      pageSlots.provide(slotsWith([{ id: 'projects.overview', title: 'Overview' }]))
      yield* Effect.addFinalizer(() => Effect.sync(() => pageSlots.provide(before)))

      const s = yield* opened({ project: '/projects/potager', tab: 'threads.project' })
      s.expect(Locator.attr('data-project-tab', 'projects.overview')).toExist()
      s.expect(Locator.attr('data-project-tab', 'projects.overview')).toHaveAttribute('aria-selected', 'true')
      s.expect(Locator.attr('data-project-tab', 'threads.project')).toBeAbsent()
      s.expect(Locator.attr('data-slot-item', 'projects.overview')).toExist()
      s.expect(Locator.attr('data-slot-item', 'threads.project')).toBeAbsent()
    }),
  )

  it.effect('an Unknown part shows one notice above the list per distinct message and hint, and rows say the short fact', () =>
    Effect.gen(function* () {
      const s = yield* opened({ project: '' })
      const projects = [project('/projects/potager'), project('/projects/doop')]
      const paths = projects.map(each => each.path)
      s.subscription(projectsListKey(0), ProjectsMessage.LoadedProjects({ projects, now }))
      const off = unknown('off', 'The reviews plugin is off, so these reviews cannot be read.', 'Turn it on with notre plugins enable reviews.')
      const noToken = unknown('noToken', 'Pull requests need a GitHub token.', 'Set a token, then retry.')
      s.subscription(
        summaryKey('reviews', paths),
        ProjectsMessage.LoadedPart({
          part: 'reviews',
          rows: [
            { project: '/projects/potager', value: off },
            { project: '/projects/doop', value: off },
          ],
          now,
        }),
      )
      s.subscription(
        summaryKey('pullRequests', paths),
        ProjectsMessage.LoadedPart({
          part: 'pullRequests',
          rows: [
            { project: '/projects/potager', value: noToken },
            { project: '/projects/doop', value: noToken },
          ],
          now,
        }),
      )
      s.expect(Locator.attr('data-projects-notice')).toHaveCount(2)
      assert.deepStrictEqual(
        s.all(Locator.attr('data-projects-notice')).map(node => Locator.textOf(node)),
        [
          'The reviews plugin is off, so these reviews cannot be read.Turn it on with notre plugins enable reviews.',
          'Pull requests need a GitHub token.Set a token, then retry.',
        ],
      )
      const reviewsFact = Locator.inside(Locator.attr('data-project-row', '/projects/potager'), Locator.attr('data-unknown-part', 'reviews'))
      const pullRequestsFact = Locator.inside(Locator.attr('data-project-row', '/projects/potager'), Locator.attr('data-unknown-part', 'pullRequests'))
      s.expect(reviewsFact).toHaveText('Reviews unknown')
      s.expect(pullRequestsFact).toHaveText('Pull requests unknown')
      assert.notInclude(
        s
          .all(Locator.attr('data-project-row', '/projects/potager'))
          .map(node => Locator.textOf(node))
          .join(' '),
        'Turn it on with',
      )
      assert.notInclude(
        s
          .all(Locator.attr('data-project-row', '/projects/doop'))
          .map(node => Locator.textOf(node))
          .join(' '),
        'Set a token',
      )
    }),
  )

  it.effect('a project with no thread yet says No threads yet, and pull requests stay a second line with their command as code and a copy button', () =>
    Effect.gen(function* () {
      const s = yield* opened({ project: '' })
      const fresh = project('/projects/fresh', null, 0)
      const paths = [fresh.path]
      s.subscription(projectsListKey(0), ProjectsMessage.LoadedProjects({ projects: [fresh], now }))
      s.subscription(summaryKey('threads', paths), ProjectsMessage.LoadedPart({ part: 'threads', rows: [{ project: fresh.path, value: threads() }], now }))
      s.subscription(summaryKey('reviews', paths), ProjectsMessage.LoadedPart({ part: 'reviews', rows: [{ project: fresh.path, value: reviews() }], now }))
      const command = ['notre', 'config', 'set', 'workspace.pullRequests.github.secret', 'secret:GITHUB'].join(' ')
      const hint = `Turn it on with \`${command}\` (the alias, never the token itself), then retry.`
      s.subscription(
        summaryKey('pullRequests', paths),
        ProjectsMessage.LoadedPart({
          part: 'pullRequests',
          rows: [
            {
              project: fresh.path,
              value: unknown('noToken', 'Pull requests need a GitHub token: this installation configures no forge token reference.', hint),
            },
          ],
          now,
        }),
      )
      s.subscription(summaryKey('history', paths), ProjectsMessage.LoadedPart({ part: 'history', rows: [{ project: fresh.path, value: history() }], now }))
      const row = Locator.attr('data-project-row', fresh.path)
      const lines = s.all(Locator.inside(row, Locator.attr('data-project-status'))).map(node => Locator.textOf(node))
      assert.deepStrictEqual(lines, ['No threads yet', 'Pull requests unknown'])
      const notice = Locator.attr('data-projects-notice')
      s.expect(Locator.inside(notice, Locator.tag('code'))).toHaveText(command)
      assert.notInclude(Locator.textOf(s.get(notice)), '`')
      s.expect(Locator.attr('data-copy-command')).toHaveAttribute('data-copy-command', command)
    }),
  )

  it.effect('a quiet project with idle threads says Nothing waits with its last change first, and a known pull request count second', () =>
    Effect.gen(function* () {
      const s = yield* opened({ project: '' })
      const idle = project('/projects/idle')
      const paths = [idle.path]
      s.subscription(projectsListKey(0), ProjectsMessage.LoadedProjects({ projects: [idle], now }))
      s.subscription(summaryKey('threads', paths), ProjectsMessage.LoadedPart({ part: 'threads', rows: [{ project: idle.path, value: threads() }], now }))
      s.subscription(summaryKey('reviews', paths), ProjectsMessage.LoadedPart({ part: 'reviews', rows: [{ project: idle.path, value: reviews() }], now }))
      s.subscription(
        summaryKey('pullRequests', paths),
        ProjectsMessage.LoadedPart({ part: 'pullRequests', rows: [{ project: idle.path, value: pullRequests(2) }], now }),
      )
      s.subscription(
        summaryKey('history', paths),
        ProjectsMessage.LoadedPart({
          part: 'history',
          rows: [
            {
              project: idle.path,
              value: history({ commitId: 'abcdef123456', shortId: 'abcdef12', description: 'Quiet change', at: now - 2 * 86_400_000, author: 'ada' }),
            },
          ],
          now,
        }),
      )
      const row = Locator.attr('data-project-row', idle.path)
      const lines = s.all(Locator.inside(row, Locator.attr('data-project-status'))).map(node => Locator.textOf(node))
      assert.deepStrictEqual(lines, ['Nothing waits, last change 2d ago', '2 pull requests'])
    }),
  )

  it.effect('a pull request unknown waits for a threads or reviews line to be there too', () =>
    Effect.gen(function* () {
      const s = yield* opened({ project: '' })
      const fresh = project('/projects/fresh', null, 0)
      const paths = [fresh.path]
      s.subscription(projectsListKey(0), ProjectsMessage.LoadedProjects({ projects: [fresh], now }))
      const noToken = unknown('noToken', 'Pull requests need a GitHub token.', 'Set a token, then retry.')
      s.subscription(
        summaryKey('pullRequests', paths),
        ProjectsMessage.LoadedPart({ part: 'pullRequests', rows: [{ project: fresh.path, value: noToken }], now }),
      )
      const row = Locator.attr('data-project-row', fresh.path)
      const lines = () => s.all(Locator.inside(row, Locator.attr('data-project-status'))).map(node => Locator.textOf(node))
      assert.deepStrictEqual(lines(), ['Reading…'])
      s.subscription(summaryKey('threads', paths), ProjectsMessage.LoadedPart({ part: 'threads', rows: [{ project: fresh.path, value: threads() }], now }))
      s.subscription(summaryKey('reviews', paths), ProjectsMessage.LoadedPart({ part: 'reviews', rows: [{ project: fresh.path, value: reviews() }], now }))
      s.subscription(summaryKey('history', paths), ProjectsMessage.LoadedPart({ part: 'history', rows: [{ project: fresh.path, value: history() }], now }))
      assert.deepStrictEqual(lines(), ['No threads yet', 'Pull requests unknown'])
    }),
  )

  it.effect('orders projects by what needs you first', () =>
    Effect.gen(function* () {
      const s = yield* opened({ project: '' })
      const projects = [
        project('/projects/doop'),
        project('/projects/working'),
        project('/projects/failing'),
        project('/projects/notrecode'),
        project('/projects/potager'),
      ]
      const paths = projects.map(each => each.path)
      s.subscription(projectsListKey(0), ProjectsMessage.LoadedProjects({ projects, now }))
      s.subscription(
        summaryKey('reviews', paths),
        ProjectsMessage.LoadedPart({
          part: 'reviews',
          rows: [
            { project: '/projects/doop', value: reviews() },
            { project: '/projects/working', value: reviews() },
            { project: '/projects/failing', value: reviews() },
            { project: '/projects/notrecode', value: reviews() },
            { project: '/projects/potager', value: reviews(2) },
          ],
          now,
        }),
      )
      s.subscription(
        summaryKey('threads', paths),
        ProjectsMessage.LoadedPart({
          part: 'threads',
          rows: [
            { project: '/projects/doop', value: threads() },
            { project: '/projects/working', value: threads({ working: 1 }) },
            { project: '/projects/failing', value: threads() },
            { project: '/projects/notrecode', value: threads({ failed: 1 }) },
            { project: '/projects/potager', value: threads({ working: 1 }) },
          ],
          now,
        }),
      )
      s.subscription(
        summaryKey('pullRequests', paths),
        ProjectsMessage.LoadedPart({
          part: 'pullRequests',
          rows: [
            { project: '/projects/doop', value: pullRequests() },
            { project: '/projects/working', value: pullRequests() },
            { project: '/projects/failing', value: pullRequests(2, 1) },
            { project: '/projects/notrecode', value: pullRequests(1) },
            { project: '/projects/potager', value: pullRequests(3) },
          ],
          now,
        }),
      )
      const order = s.all(Locator.attr('data-project-row')).map(node => node.attrs?.['data-project-row'])
      assert.deepStrictEqual(order, ['/projects/potager', '/projects/notrecode', '/projects/failing', '/projects/working', '/projects/doop'])
    }),
  )

  it.effect('an empty project list offers Add project, and a capped count reads 50+', () =>
    Effect.gen(function* () {
      const empty = yield* opened({ project: '' })
      empty.subscription(projectsListKey(0), ProjectsMessage.LoadedProjects({ projects: [], now }))
      empty.expect(Locator.attr('data-empty', 'projects')).toHaveText(/No projects yet/u)
      empty.expect(Locator.attr('data-empty', 'projects')).toHaveText(/Add project$/u)

      const s = yield* opened({ project: '' })
      const projects = [project('/projects/potager')]
      const paths = projects.map(each => each.path)
      s.subscription(projectsListKey(0), ProjectsMessage.LoadedProjects({ projects, now }))
      s.subscription(
        summaryKey('pullRequests', paths),
        ProjectsMessage.LoadedPart({ part: 'pullRequests', rows: [{ project: '/projects/potager', value: pullRequests(50, 0, [], true) }], now }),
      )
      s.expect(Locator.attr('data-project-status', 'threads')).toHaveText('50+ pull requests')
    }),
  )
  it.effect('shows Reading projects… until the list answers, then No projects yet only for an empty answer, and a failed read names its message and hint', () =>
    Effect.gen(function* () {
      const waiting = yield* opened({ project: '' })
      waiting.expect(Locator.attr('data-projects-reading', 'projects')).toHaveText('Reading projects…')
      waiting.expect(Locator.attr('data-empty', 'projects')).toBeAbsent()
      waiting.subscription(projectsListKey(0), ProjectsMessage.LoadedProjects({ projects: [], now }))
      waiting.expect(Locator.attr('data-empty', 'projects')).toHaveText(/No projects yet/u)

      const failed = yield* opened({ project: '' })
      failed.subscription(
        projectsListKey(0),
        ProjectsMessage.ProjectsFailed({ message: 'The project list could not be read.', hint: 'Check the threads plugin, then retry.' }),
      )
      failed.expect(Locator.attr('data-projects-reading', 'projects')).toBeAbsent()
      const problem = Locator.attr('data-projects-problem')
      failed.expect(Locator.inside(problem, Locator.attr('data-refusal-message'))).toHaveText('The project list could not be read.')
      failed.expect(Locator.inside(problem, Locator.attr('data-refusal-hint'))).toHaveText('Check the threads plugin, then retry.')
      failed.expect(Locator.attr('data-empty', 'projects')).toBeAbsent()

      const rows = yield* opened({ project: '' })
      rows.subscription(projectsListKey(0), ProjectsMessage.LoadedProjects({ projects: [project('/projects/potager')], now }))
      rows.expect(Locator.inside(Locator.attr('data-project-row', '/projects/potager'), Locator.attr('data-project-status', 'reading'))).toHaveText('Reading…')
    }),
  )

  it.effect('notRepository and noRemote are facts: no row line, no notice, and the row is calm; a calm row with no last change says Nothing waits', () =>
    Effect.gen(function* () {
      const facts = yield* opened({ project: '' })
      const projects = [project('/projects/doop')]
      const paths = projects.map(each => each.path)
      facts.subscription(projectsListKey(0), ProjectsMessage.LoadedProjects({ projects, now }))
      facts.subscription(
        summaryKey('threads', paths),
        ProjectsMessage.LoadedPart({ part: 'threads', rows: [{ project: '/projects/doop', value: threads() }], now }),
      )
      facts.subscription(
        summaryKey('reviews', paths),
        ProjectsMessage.LoadedPart({ part: 'reviews', rows: [{ project: '/projects/doop', value: reviews() }], now }),
      )
      facts.subscription(
        summaryKey('pullRequests', paths),
        ProjectsMessage.LoadedPart({
          part: 'pullRequests',
          rows: [{ project: '/projects/doop', value: unknown('notRepository', 'Not a repository.', 'Pick a repository.') }],
          now,
        }),
      )
      facts.subscription(
        summaryKey('history', paths),
        ProjectsMessage.LoadedPart({
          part: 'history',
          rows: [{ project: '/projects/doop', value: unknown('noRemote', 'No remote.', 'Add a remote.') }],
          now,
        }),
      )
      facts.expect(Locator.inside(Locator.attr('data-project-row', '/projects/doop'), Locator.attr('data-unknown-part'))).toBeAbsent()
      facts.expect(Locator.attr('data-projects-notice')).toBeAbsent()
      facts.expect(Locator.attr('data-project-status', 'calm')).toHaveText('Nothing waits')

      const calm = yield* opened({ project: '' })
      calm.subscription(projectsListKey(0), ProjectsMessage.LoadedProjects({ projects, now }))
      calm.subscription(
        summaryKey('threads', paths),
        ProjectsMessage.LoadedPart({ part: 'threads', rows: [{ project: '/projects/doop', value: threads() }], now }),
      )
      calm.subscription(
        summaryKey('reviews', paths),
        ProjectsMessage.LoadedPart({ part: 'reviews', rows: [{ project: '/projects/doop', value: reviews() }], now }),
      )
      calm.subscription(
        summaryKey('pullRequests', paths),
        ProjectsMessage.LoadedPart({ part: 'pullRequests', rows: [{ project: '/projects/doop', value: pullRequests() }], now }),
      )
      calm.subscription(
        summaryKey('history', paths),
        ProjectsMessage.LoadedPart({ part: 'history', rows: [{ project: '/projects/doop', value: history() }], now }),
      )
      calm.expect(Locator.attr('data-project-status', 'calm')).toHaveText('Nothing waits')
      calm.expect(Locator.text('No threads yet')).toBeAbsent()
    }),
  )

  it.effect('draws the blue working dot only when a thread works, and says failing pull requests', () =>
    Effect.gen(function* () {
      const s = yield* opened({ project: '' })
      const projects = [project('/projects/one'), project('/projects/two'), project('/projects/three')]
      const paths = projects.map(each => each.path)
      s.subscription(projectsListKey(0), ProjectsMessage.LoadedProjects({ projects, now }))
      s.subscription(
        summaryKey('threads', paths),
        ProjectsMessage.LoadedPart({
          part: 'threads',
          rows: [
            { project: '/projects/one', value: threads() },
            { project: '/projects/two', value: threads({ working: 1 }) },
            { project: '/projects/three', value: threads() },
          ],
          now,
        }),
      )
      s.subscription(
        summaryKey('pullRequests', paths),
        ProjectsMessage.LoadedPart({
          part: 'pullRequests',
          rows: [
            { project: '/projects/one', value: pullRequests(2, 1) },
            { project: '/projects/two', value: pullRequests(2, 0) },
            { project: '/projects/three', value: pullRequests(3, 2) },
          ],
          now,
        }),
      )
      const one = Locator.attr('data-project-row', '/projects/one')
      const two = Locator.attr('data-project-row', '/projects/two')
      const three = Locator.attr('data-project-row', '/projects/three')
      s.expect(Locator.inside(one, Locator.attr('data-project-status', 'threads'))).toHaveText('2 pull requests')
      s.expect(Locator.inside(one, Locator.attr('data-project-status', 'threads'))).toHaveAttribute('data-project-glyph', 'none')
      s.expect(Locator.inside(one, Locator.attr('data-project-status', 'pullRequests-failing'))).toHaveText('1 pull request failing')
      s.expect(Locator.inside(three, Locator.attr('data-project-status', 'pullRequests-failing'))).toHaveText('2 pull requests failing')
      s.expect(Locator.inside(two, Locator.attr('data-project-status', 'threads'))).toHaveAttribute('data-project-glyph', 'dot')
      s.expect(Locator.inside(two, Locator.attr('data-project-status', 'threads'))).toHaveText('1 thread working, 2 pull requests')
    }),
  )

  it.effect('a thread waiting on its review is said once, while a thread waiting for another reason keeps its line', () =>
    Effect.gen(function* () {
      const s = yield* opened({ project: '' })
      const projects = [project('/projects/one'), project('/projects/two')]
      const paths = projects.map(each => each.path)
      s.subscription(projectsListKey(0), ProjectsMessage.LoadedProjects({ projects, now }))
      s.subscription(
        summaryKey('threads', paths),
        ProjectsMessage.LoadedPart({
          part: 'threads',
          rows: [
            { project: '/projects/one', value: threads({ waiting: 2 }, [], ['t-review', 't-question']) },
            { project: '/projects/two', value: threads({ working: 1 }, [{ id: 't-work', title: 'Working', state: 'working' }], []) },
          ],
          now,
        }),
      )
      s.subscription(
        summaryKey('reviews', paths),
        ProjectsMessage.LoadedPart({
          part: 'reviews',
          rows: [
            {
              project: '/projects/one',
              value: reviews(1, { reviewId: 'r1', threadId: 't-review', title: 'Review me', files: 1 }, false, ['t-review']),
            },
            { project: '/projects/two', value: reviews() },
          ],
          now,
        }),
      )
      s.subscription(
        summaryKey('pullRequests', paths),
        ProjectsMessage.LoadedPart({
          part: 'pullRequests',
          rows: [
            { project: '/projects/one', value: pullRequests() },
            { project: '/projects/two', value: pullRequests() },
          ],
          now,
        }),
      )
      s.subscription(
        summaryKey('history', paths),
        ProjectsMessage.LoadedPart({
          part: 'history',
          rows: [
            { project: '/projects/one', value: history() },
            { project: '/projects/two', value: history() },
          ],
          now,
        }),
      )
      const one = Locator.attr('data-project-row', '/projects/one')
      assert.deepStrictEqual(
        s.all(Locator.inside(one, Locator.attr('data-project-status'))).map(node => Locator.textOf(node)),
        ['1 change to review', '1 thread waiting'],
      )
      const two = Locator.attr('data-project-row', '/projects/two')
      assert.deepStrictEqual(
        s.all(Locator.inside(two, Locator.attr('data-project-status'))).map(node => Locator.textOf(node)),
        ['1 thread working'],
      )

      const allReview = yield* opened({ project: '' })
      allReview.subscription(projectsListKey(0), ProjectsMessage.LoadedProjects({ projects: [project('/projects/one')], now }))
      allReview.subscription(
        summaryKey('threads', ['/projects/one']),
        ProjectsMessage.LoadedPart({
          part: 'threads',
          rows: [{ project: '/projects/one', value: threads({ waiting: 1 }, [], ['t-review']) }],
          now,
        }),
      )
      allReview.subscription(
        summaryKey('reviews', ['/projects/one']),
        ProjectsMessage.LoadedPart({
          part: 'reviews',
          rows: [
            {
              project: '/projects/one',
              value: reviews(1, { reviewId: 'r1', threadId: 't-review', title: 'Review me', files: 1 }, false, ['t-review']),
            },
          ],
          now,
        }),
      )
      allReview.subscription(
        summaryKey('pullRequests', ['/projects/one']),
        ProjectsMessage.LoadedPart({ part: 'pullRequests', rows: [{ project: '/projects/one', value: pullRequests() }], now }),
      )
      allReview.subscription(
        summaryKey('history', ['/projects/one']),
        ProjectsMessage.LoadedPart({ part: 'history', rows: [{ project: '/projects/one', value: history() }], now }),
      )
      assert.deepStrictEqual(
        allReview.all(Locator.inside(one, Locator.attr('data-project-status'))).map(node => Locator.textOf(node)),
        ['1 change to review'],
      )
    }),
  )

  it.effect('wraps every project row in a listitem inside the list', () =>
    Effect.gen(function* () {
      const s = yield* opened({ project: '' })
      s.subscription(projectsListKey(0), ProjectsMessage.LoadedProjects({ projects: [project('/projects/potager')], now }))
      s.expect(Locator.attr('data-projects-rows')).toHaveAttribute('role', 'list')
      const item = Locator.attr('data-project-row-item')
      s.expect(item).toExist()
      s.expect(item).toHaveAttribute('role', 'listitem')
      s.expect(Locator.inside(item, Locator.attr('data-project-row', '/projects/potager'))).toExist()
    }),
  )

  it.effect('project and back writes push history entries, tab changes replace, and URL changes reopen the list or project', () =>
    Effect.gen(function* () {
      const before = slotSource()
      pageSlots.provide(
        slotsWith([
          { id: 'projects.overview', title: 'Overview' },
          { id: 'threads.project', title: 'Threads' },
        ]),
      )
      yield* Effect.addFinalizer(() => Effect.sync(() => pageSlots.provide(before)))
      const s = yield* opened({ project: '' })
      s.subscription(projectsListKey(0), ProjectsMessage.LoadedProjects({ projects: [project('/projects/potager')], now }))
      const page = s
        .click(Locator.attr('data-project-row', '/projects/potager'))
        .emitted(IslandEvents.PanelMoved({ params: { project: '/projects/potager', tab: '' } }))
      assert.deepStrictEqual(writeModes(page), ['push'])
      page.resolve(projectsUrl.writing, undefined)
      const tab = page.click(Locator.attr('data-project-tab', 'threads.project')).emitted(IslandEvents.PanelMoved({ params: { tab: 'threads.project' } }))
      assert.deepStrictEqual(writeModes(tab), ['replace'])
      tab.resolve(projectsUrl.writing, undefined)
      const back = tab.click(Locator.attr('data-project-back')).emitted(IslandEvents.PanelMoved({ params: { project: '', tab: '' } }))
      assert.deepStrictEqual(writeModes(back), ['push'])
      back.resolve(projectsUrl.writing, undefined)

      const followed = yield* opened({ project: '/projects/potager', tab: 'projects.overview' })
      followed.expect(Locator.attr('data-projects-page')).toExist()
      const backUrl = followed.subscription('projects-url', ProjectsMessage.UrlChanged({ project: '', tab: '' }))
      backUrl.expect(Locator.attr('data-projects-list')).toExist()
      const forwardUrl = backUrl.subscription('projects-url', ProjectsMessage.UrlChanged({ project: '/projects/potager', tab: 'threads.project' }))
      forwardUrl.expect(Locator.attr('data-project-name', 'potager')).toExist()
      forwardUrl.expect(Locator.attr('data-project-tab', 'threads.project')).toHaveAttribute('aria-selected', 'true')
    }),
  )

  it.effect('the project tabs are a roving tablist reachable with Left, Right, Home and End', () =>
    Effect.gen(function* () {
      const before = slotSource()
      pageSlots.provide(
        slotsWith([
          { id: 'projects.overview', title: 'Overview' },
          { id: 'threads.project', title: 'Threads' },
          { id: 'workspace.history', title: 'History' },
        ]),
      )
      yield* Effect.addFinalizer(() => Effect.sync(() => pageSlots.provide(before)))
      const s = yield* opened({ project: '/projects/potager' })
      s.expect(Locator.attr('data-project-tab', 'projects.overview')).toHaveAttribute('tabindex', '0')
      s.expect(Locator.attr('data-project-tab', 'threads.project')).toHaveAttribute('tabindex', '-1')
      const right = s
        .keydown(Locator.attr('data-project-tab', 'projects.overview'), 'ArrowRight')
        .emitted(IslandEvents.PanelMoved({ params: { tab: 'threads.project' } }))
      right.resolve(projectsUrl.writing, undefined)
      right.resolve(HtmlCommand.Focus, { found: false })
      right.expect(Locator.attr('data-project-tab', 'threads.project')).toHaveAttribute('aria-selected', 'true')
      right.expect(Locator.attr('data-project-tab', 'threads.project')).toHaveAttribute('tabindex', '0')
      right.expect(Locator.attr('data-project-tab', 'projects.overview')).toHaveAttribute('tabindex', '-1')
      const end = right
        .keydown(Locator.attr('data-project-tab', 'threads.project'), 'End')
        .emitted(IslandEvents.PanelMoved({ params: { tab: 'workspace.history' } }))
      end.resolve(projectsUrl.writing, undefined)
      end.resolve(HtmlCommand.Focus, { found: false })
      const home = end
        .keydown(Locator.attr('data-project-tab', 'workspace.history'), 'Home')
        .emitted(IslandEvents.PanelMoved({ params: { tab: 'projects.overview' } }))
      home.resolve(projectsUrl.writing, undefined)
      home.resolve(HtmlCommand.Focus, { found: false })
      const left = home
        .keydown(Locator.attr('data-project-tab', 'projects.overview'), 'ArrowLeft')
        .emitted(IslandEvents.PanelMoved({ params: { tab: 'workspace.history' } }))
      left.resolve(projectsUrl.writing, undefined)
      left.resolve(HtmlCommand.Focus, { found: false })
      left.expect(Locator.attr('data-project-tab', 'workspace.history')).toHaveAttribute('aria-selected', 'true')
    }),
  )
})

describe('the Overview tab', () => {
  it.effect('draws the review card, working threads, pull requests and history', () =>
    Effect.gen(function* () {
      const s = yield* openedOverview('/projects/potager')
      s.subscription(summaryKey('reviews', ['/projects/potager']), {
        _tag: 'Loaded',
        part: 'reviews',
        rows: [
          {
            project: '/projects/potager',
            value: reviews(2, { reviewId: 'r1', threadId: 't1', title: 'Count tax once in the cart', files: 3 }),
          },
        ],
        now,
      } satisfies typeof OverviewMessage.Type)
      s.subscription(summaryKey('threads', ['/projects/potager']), {
        _tag: 'Loaded',
        part: 'threads',
        rows: [
          {
            project: '/projects/potager',
            value: threads({ working: 1 }, [{ id: 't1', title: 'Newsletter sign-up form', state: 'working' }]),
          },
        ],
        now,
      } satisfies typeof OverviewMessage.Type)
      s.subscription(summaryKey('pullRequests', ['/projects/potager']), {
        _tag: 'Loaded',
        part: 'pullRequests',
        rows: [
          {
            project: '/projects/potager',
            value: pullRequests(3, 1, [pullRequest(42), pullRequest(41), pullRequest(39, 'failing')]),
          },
        ],
        now,
      } satisfies typeof OverviewMessage.Type)
      s.subscription(summaryKey('history', ['/projects/potager']), {
        _tag: 'Loaded',
        part: 'history',
        rows: [
          {
            project: '/projects/potager',
            value: history(
              { commitId: 'abcdef123456', shortId: 'abcdef12', description: 'Resize product photos on upload', at: now - 2 * 86_400_000, author: 'ada' },
              now - 300_000,
            ),
          },
        ],
        now,
      } satisfies typeof OverviewMessage.Type)
      s.expect(Locator.attr('data-projects-review-card')).toExist()
      s.expect(Locator.text('2 changes to review')).toExist()
      s.expect(Locator.text('Count tax once in the cart')).toExist()
      const heading = Locator.attr('data-projects-review-heading')
      s.expect(Locator.inside(heading, Locator.text('Count tax once in the cart'))).toExist()
      s.expect(Locator.inside(heading, Locator.attr('data-projects-review-meta'))).toExist()
      s.expect(Locator.attr('data-projects-thread', 't1')).toExist()
      s.expect(Locator.attr('data-projects-pull-request', '42')).toExist()
      s.expect(Locator.attr('data-projects-pull-request', '39')).toExist()
      s.expect(Locator.attr('data-projects-history')).toExist()
      s.expect(Locator.text('Resize product photos on upload')).toExist()
      s.expect(Locator.attr('data-projects-fetch')).toExist()
    }),
  )

  it.effect('the calm state says nothing waits, keeps history, and hides New thread when threads is off', () =>
    Effect.gen(function* () {
      pageOperations.provide(new Set(['threads.create', 'viewer.open']))
      yield* Effect.addFinalizer(() => Effect.sync(() => pageOperations.provide(null)))

      const s = yield* openedOverview('/projects/doop')
      const part = (partName: 'threads' | 'reviews' | 'pullRequests' | 'history', value: PartValue) =>
        ({
          _tag: 'Loaded',
          part: partName,
          rows: [{ project: '/projects/doop', value }],
          now,
        }) satisfies typeof OverviewMessage.Type
      s.subscription(summaryKey('threads', ['/projects/doop']), part('threads', threads()))
      s.subscription(summaryKey('reviews', ['/projects/doop']), part('reviews', reviews()))
      s.subscription(summaryKey('pullRequests', ['/projects/doop']), part('pullRequests', pullRequests()))
      s.subscription(
        summaryKey('history', ['/projects/doop']),
        part(
          'history',
          history({
            commitId: 'abcdef123456',
            shortId: 'abcdef12',
            description: 'Let a canvas be shared in view only',
            at: now - 2 * 86_400_000,
            author: 'ada',
          }),
        ),
      )
      s.expect(Locator.text('Nothing waits for you')).toExist()
      s.expect(Locator.text('No thread is working, no pull request is open.')).toExist()
      s.expect(Locator.attr('data-projects-new-thread')).toExist()
      s.click(Locator.attr('data-projects-new-thread')).emitted(IslandEvents.RunCommand({ command: 'thread.new', input: { project: '/projects/doop' } }))

      pageOperations.provide(new Set<string>())
      const off = yield* openedOverview('/projects/doop')
      off.subscription(summaryKey('threads', ['/projects/doop']), {
        _tag: 'Loaded',
        part: 'threads',
        rows: [{ project: '/projects/doop', value: threads() }],
        now,
      })
      off.subscription(summaryKey('reviews', ['/projects/doop']), {
        _tag: 'Loaded',
        part: 'reviews',
        rows: [{ project: '/projects/doop', value: reviews() }],
        now,
      })
      off.subscription(summaryKey('pullRequests', ['/projects/doop']), {
        _tag: 'Loaded',
        part: 'pullRequests',
        rows: [{ project: '/projects/doop', value: pullRequests() }],
        now,
      })
      off.subscription(summaryKey('history', ['/projects/doop']), {
        _tag: 'Loaded',
        part: 'history',
        rows: [{ project: '/projects/doop', value: history() }],
        now,
      })
      off.expect(Locator.attr('data-projects-new-thread')).toBeAbsent()
    }),
  )

  it.effect('shows Open in viewer, reads 50+ open, and goes to the Threads and History tabs', () =>
    Effect.gen(function* () {
      pageOperations.provide(new Set(['viewer.open', 'threads.create']))
      yield* Effect.addFinalizer(() => Effect.sync(() => pageOperations.provide(null)))
      const before = slotSource()
      pageSlots.provide(
        slotsWith([
          { id: 'projects.overview', title: 'Overview' },
          { id: 'threads.project', title: 'Threads' },
          { id: 'workspace.pull-requests', title: 'Pull requests' },
          { id: 'workspace.history', title: 'History' },
        ]),
      )
      yield* Effect.addFinalizer(() => Effect.sync(() => pageSlots.provide(before)))

      const s = yield* openedOverview('/projects/potager')
      s.subscription(summaryKey('threads', ['/projects/potager']), {
        _tag: 'Loaded',
        part: 'threads',
        rows: [
          {
            project: '/projects/potager',
            value: threads({ working: 1 }, [{ id: 'thread-1', title: 'Newsletter sign-up form', state: 'working' }]),
          },
        ],
        now,
      } satisfies typeof OverviewMessage.Type)
      s.subscription(summaryKey('reviews', ['/projects/potager']), {
        _tag: 'Loaded',
        part: 'reviews',
        rows: [
          {
            project: '/projects/potager',
            value: reviews(2, { reviewId: 'r1', threadId: 'thread-1', title: 'Count tax once in the cart', files: 3 }),
          },
        ],
        now,
      } satisfies typeof OverviewMessage.Type)
      s.subscription(summaryKey('pullRequests', ['/projects/potager']), {
        _tag: 'Loaded',
        part: 'pullRequests',
        rows: [{ project: '/projects/potager', value: pullRequests(50, 0, [], true) }],
        now,
      } satisfies typeof OverviewMessage.Type)
      s.subscription(summaryKey('history', ['/projects/potager']), {
        _tag: 'Loaded',
        part: 'history',
        rows: [
          {
            project: '/projects/potager',
            value: history(
              { commitId: 'abcdef123456', shortId: 'abcdef12', description: 'Resize product photos on upload', at: now - 86_400_000, author: 'ada' },
              now - 86_400_000,
            ),
          },
        ],
        now,
      } satisfies typeof OverviewMessage.Type)
      s.expect(Locator.attr('data-projects-open-review')).toHaveText('Open in viewer')
      s.click(Locator.attr('data-projects-open-review')).emitted(
        IslandEvents.RunCommand({ command: 'codeviewer.open', input: { source: { _tag: 'ChangeSet', thread: 'thread-1' } } }),
      )
      s.expect(Locator.attr('data-projects-pull-requests-open')).toHaveText(/50\+ open/u)
      s.click(Locator.attr('data-projects-all-threads')).emitted(IslandEvents.ParamsChanged({ params: { tab: 'threads.project' } }))
      s.click(Locator.attr('data-projects-pull-requests-open')).emitted(IslandEvents.ParamsChanged({ params: { tab: 'workspace.pull-requests' } }))
      s.click(Locator.attr('data-projects-all-history')).emitted(IslandEvents.ParamsChanged({ params: { tab: 'workspace.history' } }))
    }),
  )

  it.effect('every Unknown reason shows its message and hint in its section', () =>
    Effect.gen(function* () {
      const reasons: ReadonlyArray<UnknownPart['reason']> = ['off', 'denied', 'failed', 'noToken', 'noRemote', 'notRepository']
      for (const reason of reasons) {
        const s = yield* openedOverview('/projects/potager')
        const message = reason === 'off' ? 'The reviews plugin is off, so these reviews cannot be read.' : `Message for ${reason}.`
        const hint = `Hint for ${reason}.`
        s.subscription(summaryKey('reviews', ['/projects/potager']), {
          _tag: 'Loaded',
          part: 'reviews',
          rows: [{ project: '/projects/potager', value: unknown(reason, message, hint) }],
          now,
        } satisfies typeof OverviewMessage.Type)
        const section = Locator.attr('data-projects-unknown', reason)
        // A folder that is no repository, or has no remote, is a fact about it: said quietly, not as a fault.
        s.expect(section).toHaveAttribute('role', reason === 'noRemote' || reason === 'notRepository' ? 'note' : 'alert')
        s.expect(Locator.inside(section, Locator.attr('data-refusal-message'))).toHaveText(message)
        s.expect(Locator.inside(section, Locator.attr('data-refusal-hint'))).toHaveText(hint)
      }
    }),
  )
  it.effect('an Unknown section draws a hint command as code and offers the copy button for that exact command', () =>
    Effect.gen(function* () {
      const s = yield* openedOverview('/projects/potager')
      const command = ['notre', 'plugins', 'enable', 'reviews'].join(' ')
      const hint = `Turn it on with \`${command}\`, then retry.`
      s.subscription(summaryKey('reviews', ['/projects/potager']), {
        _tag: 'Loaded',
        part: 'reviews',
        rows: [{ project: '/projects/potager', value: unknown('off', 'The reviews plugin is off, so these reviews cannot be read.', hint) }],
        now,
      } satisfies typeof OverviewMessage.Type)
      const section = Locator.attr('data-projects-unknown', 'off')
      s.expect(Locator.inside(section, Locator.tag('code'))).toHaveText(command)
      assert.notInclude(Locator.textOf(s.get(section)), '`')
      s.expect(Locator.attr('data-copy-command')).toHaveAttribute('data-copy-command', command)
    }),
  )
  it('splits more than 50 projects into calls of at most 50, each once', () => {
    const paths = Array.from({ length: 101 }, (_, index) => `/projects/p${index}`)
    const batches = batchesOf([...paths, '/projects/p0'])
    assert.deepStrictEqual(
      batches.map(batch => batch.length),
      [50, 50, 1],
    )
    assert.deepStrictEqual(batches.flat(), paths)
  })

  it.effect('a failed refresh keeps the last known section', () =>
    Effect.gen(function* () {
      const s = yield* openedOverview('/projects/potager')
      s.subscription(summaryKey('reviews', ['/projects/potager']), {
        _tag: 'Loaded',
        part: 'reviews',
        rows: [
          {
            project: '/projects/potager',
            value: reviews(2, { reviewId: 'r1', threadId: 't1', title: 'Count tax once in the cart', files: 3 }),
          },
        ],
        now,
      } satisfies typeof OverviewMessage.Type)
      s.expect(Locator.attr('data-projects-review-card')).toExist()
      s.subscription(summaryKey('reviews', ['/projects/potager']), {
        _tag: 'Failed',
        part: 'reviews',
        projects: ['/projects/potager'],
        value: unknown('failed', 'The reviews read stopped.', 'Retry when the source answers.'),
      } satisfies typeof OverviewMessage.Type)
      s.expect(Locator.attr('data-projects-review-card')).toExist()
      s.expect(Locator.attr('data-projects-unknown', 'failed')).toBeAbsent()
    }),
  )
  it.effect('a tab change an Overview item asks for switches the page and bubbles its commands', () =>
    Effect.gen(function* () {
      const before = slotSource()
      pageSlots.provide(
        slotsWith([
          { id: 'projects.overview', title: 'Overview' },
          { id: 'threads.project', title: 'Threads' },
        ]),
      )
      yield* Effect.addFinalizer(() => Effect.sync(() => pageSlots.provide(before)))
      const s = yield* opened({ project: '/projects/potager' })
      s.expect(Locator.attr('data-project-tab', 'projects.overview')).toHaveAttribute('aria-selected', 'true')
      const key = 'project-tabs:/projects/potager:projects.overview::projects.overview'
      s.childEmit(
        slotItemChild('project.tabs', 'projects.overview', { project: '/projects/potager' }),
        key,
        IslandEvents.ParamsChanged({ params: { tab: 'threads.project' } }),
      ).emitted(IslandEvents.PanelMoved({ params: { tab: 'threads.project' } }))
      s.resolve(projectsUrl.writing, undefined)
      s.expect(Locator.attr('data-project-tab', 'threads.project')).toHaveAttribute('aria-selected', 'true')
      s.expect(Locator.attr('data-slot-item', 'threads.project')).toExist()
      s.childEmit(
        slotItemChild('project.tabs', 'threads.project', { project: '/projects/potager' }),
        'project-tabs:/projects/potager:threads.project::threads.project',
        IslandEvents.RunCommand({ command: 'thread.new', input: { project: '/projects/potager' } }),
      ).emitted(IslandEvents.RunCommand({ command: 'thread.new', input: { project: '/projects/potager' } }))
    }),
  )
  it.effect('pull request rows are buttons that open the repository pull request panel, and say the check words', () =>
    Effect.gen(function* () {
      const s = yield* openedOverview('/projects/potager')
      s.subscription(summaryKey('pullRequests', ['/projects/potager']), {
        _tag: 'Loaded',
        part: 'pullRequests',
        rows: [
          {
            project: '/projects/potager',
            value: pullRequests(5, 1, [
              pullRequest(42, 'pending', null),
              pullRequest(43, 'failing', null),
              pullRequest(44, 'passing', null),
              pullRequest(45, 'unknown', null),
              pullRequest(46, 'passing', 'REVIEW_REQUIRED'),
            ]),
          },
        ],
        now,
      } satisfies typeof OverviewMessage.Type)
      const row = (number: number) => Locator.attr('data-projects-pull-request', String(number))
      s.expect(Locator.inside(row(42), Locator.attr('data-pr-status'))).toHaveText('Checks running')
      s.expect(Locator.inside(row(43), Locator.attr('data-pr-status'))).toHaveText('Checks failing')
      s.expect(Locator.inside(row(44), Locator.attr('data-pr-status'))).toHaveText('Checks passing')
      s.expect(Locator.inside(row(45), Locator.attr('data-pr-status'))).toHaveText('Checks unknown')
      s.expect(Locator.inside(row(46), Locator.attr('data-pr-status'))).toHaveText('Review required')
      s.expect(Locator.text('Waits for your review')).toBeAbsent()
      s.expect(Locator.text('Checks pending')).toBeAbsent()
      s.click(row(42)).emitted(IslandEvents.OpenPanel({ kind: 'repository-pull-request', params: { root: '/projects/potager', number: '42' } }))
    }),
  )

  it.effect('a loading part says it is reading while the answered sections draw, and facts do not block calm while a real Unknown does', () =>
    Effect.gen(function* () {
      const loading = yield* openedOverview('/projects/potager')
      loading
        .expect(Locator.inside(Locator.attr('data-projects-section', 'pullRequests'), Locator.attr('data-panel-loading')))
        .toHaveAttribute('aria-label', 'Reading pull requests…')
      loading.subscription(summaryKey('history', ['/projects/potager']), {
        _tag: 'Loaded',
        part: 'history',
        rows: [
          {
            project: '/projects/potager',
            value: history({ commitId: 'abc', shortId: 'abc', description: 'Last change', at: now - 60_000, author: 'ada' }, null),
          },
        ],
        now,
      } satisfies typeof OverviewMessage.Type)
      loading.expect(Locator.attr('data-projects-history')).toExist()

      const facts = yield* openedOverview('/projects/doop')
      const part = (partName: 'threads' | 'reviews' | 'pullRequests' | 'history', value: PartValue) =>
        ({
          _tag: 'Loaded',
          part: partName,
          rows: [{ project: '/projects/doop', value }],
          now,
        }) satisfies typeof OverviewMessage.Type
      facts.subscription(summaryKey('threads', ['/projects/doop']), part('threads', threads()))
      facts.subscription(summaryKey('reviews', ['/projects/doop']), part('reviews', reviews()))
      facts.subscription(summaryKey('pullRequests', ['/projects/doop']), part('pullRequests', unknown('notRepository', 'Not a repository.', 'Pick one.')))
      facts.subscription(summaryKey('history', ['/projects/doop']), part('history', unknown('noRemote', 'No remote.', 'Add one.')))
      facts.expect(Locator.attr('data-projects-calm')).toExist()
      facts.expect(Locator.text('Nothing waits for you')).toExist()

      const real = yield* openedOverview('/projects/doop')
      real.subscription(summaryKey('threads', ['/projects/doop']), part('threads', threads()))
      real.subscription(summaryKey('reviews', ['/projects/doop']), part('reviews', reviews()))
      real.subscription(summaryKey('pullRequests', ['/projects/doop']), part('pullRequests', unknown('failed', 'The forge refused.', 'Retry.')))
      real.subscription(summaryKey('history', ['/projects/doop']), part('history', unknown('noRemote', 'No remote.', 'Add one.')))
      real.expect(Locator.attr('data-projects-calm')).toBeAbsent()
    }),
  )

  it.effect('a runs.watch event reads threads again and never calls the pull requests part again', () =>
    Effect.gen(function* () {
      const events = yield* PubSub.unbounded<Schema.Json>()
      const firstThreads = yield* Deferred.make<void>()
      const firstPullRequests = yield* Deferred.make<void>()
      const threadsAgain = yield* Deferred.make<void>()
      const asked: Array<string> = []
      const client = KernelClient.of({
        participant: { id: 'alice', kind: 'human' },
        invoke: (operation, input) =>
          Effect.gen(function* () {
            const part = typeof input === 'object' && input !== null && 'part' in input ? String(input.part) : ''
            asked.push(part)
            if (part === 'threads') {
              if (asked.filter(each => each === 'threads').length === 1) yield* Deferred.succeed(firstThreads, undefined)
              else yield* Deferred.succeed(threadsAgain, undefined)
            }
            if (part === 'pullRequests' && asked.filter(each => each === 'pullRequests').length === 1) yield* Deferred.succeed(firstPullRequests, undefined)
            const output =
              part === 'pullRequests'
                ? { part, rows: [{ project: '/projects/potager', value: pullRequests() }] }
                : { part, rows: [{ project: '/projects/potager', value: threads() }] }
            return yield* Schema.decodeUnknownEffect(operation.output)(output).pipe(Effect.orDie)
          }),
        invokeById: () => Effect.die('nothing is read by id here'),
        stream: operation =>
          operation.id === 'runs.watch'
            ? Stream.fromPubSub(events).pipe(Stream.mapEffect(event => Schema.decodeUnknownEffect(operation.output)(event).pipe(Effect.orDie)))
            : Stream.never,
        generations: Stream.empty,
        status: Stream.empty,
        nextAttempt: Stream.empty,
        retryNow: Effect.void,
        protocol: Effect.succeed(2),
        backlog: Effect.succeed({ streams: 0, queued: 0 }),
      })
      const live = (part: 'threads' | 'pullRequests') =>
        LiveRead.follow({
          changes: summaryChanges(part),
          read: KernelClient.use(used => readSummaryRows(used, part, ['/projects/potager']).pipe(Effect.map(({ now }) => ({ _tag: 'Loaded' as const, now })))),
          failed: () => ({ _tag: 'Failed' as const }),
        }).pipe(Stream.runDrain, Effect.provideService(KernelClient, client), Effect.forkScoped)
      yield* Effect.gen(function* () {
        yield* live('threads')
        yield* live('pullRequests')
        yield* TestClock.adjust('1 second')
        yield* Deferred.await(firstThreads)
        yield* Deferred.await(firstPullRequests)
        yield* Effect.yieldNow
        yield* TestClock.adjust('1 second')
        yield* Effect.yieldNow
        assert.deepStrictEqual(asked.toSorted(), ['pullRequests', 'threads'])
        yield* PubSub.publish(events, {})
        yield* Effect.yieldNow
        yield* TestClock.adjust('1 second')
        yield* Effect.yieldNow
        yield* TestClock.adjust('3 seconds')
        yield* Deferred.await(threadsAgain)
        yield* Effect.yieldNow
        assert.strictEqual(asked.filter(each => each === 'threads').length, 2, 'a runs.watch event reads the threads part again')
        assert.strictEqual(asked.filter(each => each === 'pullRequests').length, 1, 'a runs.watch event does not call the pull requests part again')
      }).pipe(Effect.scoped)
    }),
  )

  it.effect('a review that opens or is decided signals the reviews part', () =>
    Effect.gen(function* () {
      const events = yield* Queue.unbounded<Schema.Json>()
      const signalled = yield* Deferred.make<void>()
      const client = KernelClient.of({
        participant: { id: 'alice', kind: 'human' },
        invoke: () => Effect.die('nothing is read here'),
        invokeById: () => Effect.die('nothing is read by id here'),
        stream: operation =>
          operation.id === 'threads.factsChanges'
            ? Stream.fromQueue(events).pipe(Stream.mapEffect(event => Schema.decodeUnknownEffect(operation.output)(event).pipe(Effect.orDie)))
            : Stream.never,
        generations: Stream.empty,
        status: Stream.empty,
        nextAttempt: Stream.empty,
        retryNow: Effect.void,
        protocol: Effect.succeed(2),
        backlog: Effect.succeed({ streams: 0, queued: 0 }),
      })
      yield* summaryChanges('reviews').pipe(
        Stream.runForEach(() => Deferred.succeed(signalled, undefined)),
        Effect.provideService(KernelClient, client),
        Effect.forkScoped,
      )
      yield* TestClock.adjust('1 second')
      assert.isFalse(yield* Deferred.isDone(signalled))
      yield* Queue.offer(events, { threadId: 't1' })
      yield* Effect.yieldNow
      yield* TestClock.adjust('1 second')
      yield* Effect.yieldNow
      yield* TestClock.adjust('3 seconds')
      yield* Deferred.await(signalled)
    }).pipe(Effect.scoped),
  )

  it.effect('Working now leaves out a thread waiting on the review above, keeps another wait, and says Nothing is running when none is left', () =>
    Effect.gen(function* () {
      const s = yield* openedOverview('/projects/potager')
      s.subscription(summaryKey('reviews', ['/projects/potager']), {
        _tag: 'Loaded',
        part: 'reviews',
        rows: [
          {
            project: '/projects/potager',
            value: reviews(1, { reviewId: 'r1', threadId: 't-review', title: 'Count tax once in the cart', files: 2 }, false, ['t-review']),
          },
        ],
        now,
      } satisfies typeof OverviewMessage.Type)
      s.subscription(summaryKey('threads', ['/projects/potager']), {
        _tag: 'Loaded',
        part: 'threads',
        rows: [
          {
            project: '/projects/potager',
            value: threads(
              { working: 1, waiting: 2 },
              [
                { id: 't-review', title: 'Waiting for review', state: 'waiting' },
                { id: 't-question', title: 'Waiting on a question', state: 'waiting' },
                { id: 't-work', title: 'Newsletter sign-up form', state: 'working' },
              ],
              ['t-review', 't-question'],
            ),
          },
        ],
        now,
      } satisfies typeof OverviewMessage.Type)
      const working = Locator.attr('data-projects-section', 'threads')
      s.expect(Locator.inside(working, Locator.attr('data-projects-thread', 't-review'))).toBeAbsent()
      s.expect(Locator.inside(working, Locator.attr('data-projects-thread', 't-question'))).toExist()
      s.expect(Locator.inside(working, Locator.attr('data-projects-thread', 't-work'))).toExist()
      s.expect(Locator.inside(working, Locator.text('Waiting on you'))).toExist()
      s.expect(Locator.text('Nothing is running')).toBeAbsent()

      const quiet = yield* openedOverview('/projects/potager')
      quiet.subscription(summaryKey('reviews', ['/projects/potager']), {
        _tag: 'Loaded',
        part: 'reviews',
        rows: [
          {
            project: '/projects/potager',
            value: reviews(1, { reviewId: 'r1', threadId: 't-review', title: 'Count tax once in the cart', files: 2 }, false, ['t-review']),
          },
        ],
        now,
      } satisfies typeof OverviewMessage.Type)
      quiet.subscription(summaryKey('threads', ['/projects/potager']), {
        _tag: 'Loaded',
        part: 'threads',
        rows: [
          {
            project: '/projects/potager',
            value: threads({ waiting: 1 }, [{ id: 't-review', title: 'Waiting for review', state: 'waiting' }], ['t-review']),
          },
        ],
        now,
      } satisfies typeof OverviewMessage.Type)
      quiet.expect(Locator.inside(Locator.attr('data-projects-section', 'threads'), Locator.text('Nothing is running'))).toExist()
      quiet.expect(Locator.inside(Locator.attr('data-projects-section', 'threads'), Locator.text('Working now'))).toExist()
      quiet.expect(Locator.inside(Locator.attr('data-projects-section', 'threads'), Locator.text('All threads'))).toExist()
    }),
  )

  it.effect('the review facts line says files while checks are missing or refused, and adds the check words when the checks part arrives', () =>
    Effect.gen(function* () {
      const s = yield* openedOverview('/projects/potager')
      s.subscription(summaryKey('reviews', ['/projects/potager']), {
        _tag: 'Loaded',
        part: 'reviews',
        rows: [
          {
            project: '/projects/potager',
            value: reviews(1, { reviewId: 'r1', threadId: 't1', title: 'One file', files: 1, commits: ['c-head'] }, false, ['t1']),
          },
        ],
        now,
      } satisfies typeof OverviewMessage.Type)
      const meta = Locator.attr('data-projects-review-meta')
      s.expect(meta).toHaveText('1 file')
      s.subscription(summaryKey('checks', ['/projects/potager']), {
        _tag: 'Loaded',
        part: 'checks',
        rows: [{ project: '/projects/potager', value: checksPart([{ headCommit: 'c-head', checks: 'passing' }]) }],
        now,
      } satisfies typeof OverviewMessage.Type)
      s.expect(meta).toHaveText('1 file, checks pass')

      const refused = yield* openedOverview('/projects/potager')
      refused.subscription(summaryKey('reviews', ['/projects/potager']), {
        _tag: 'Loaded',
        part: 'reviews',
        rows: [
          {
            project: '/projects/potager',
            value: reviews(1, { reviewId: 'r1', threadId: 't1', title: 'Two files', files: 2, commits: ['c-head'] }, false, ['t1']),
          },
        ],
        now,
      } satisfies typeof OverviewMessage.Type)
      refused.subscription(summaryKey('checks', ['/projects/potager']), {
        _tag: 'Loaded',
        part: 'checks',
        rows: [{ project: '/projects/potager', value: unknown('denied', 'The checks were denied.', 'Ask for access, then retry.') }],
        now,
      } satisfies typeof OverviewMessage.Type)
      refused.expect(Locator.attr('data-projects-review-meta')).toHaveText('2 files')
      refused.expect(Locator.inside(Locator.attr('data-projects-section', 'reviews'), Locator.attr('data-refusal'))).toBeAbsent()

      const failing = yield* openedOverview('/projects/potager')
      failing.subscription(summaryKey('reviews', ['/projects/potager']), {
        _tag: 'Loaded',
        part: 'reviews',
        rows: [
          {
            project: '/projects/potager',
            value: reviews(1, { reviewId: 'r1', threadId: 't1', title: 'Failing', files: 1, commits: ['c-head'] }, false, ['t1']),
          },
        ],
        now,
      } satisfies typeof OverviewMessage.Type)
      failing.subscription(summaryKey('checks', ['/projects/potager']), {
        _tag: 'Loaded',
        part: 'checks',
        rows: [{ project: '/projects/potager', value: checksPart([{ headCommit: 'c-head', checks: 'failing' }]) }],
        now,
      } satisfies typeof OverviewMessage.Type)
      failing.expect(Locator.attr('data-projects-review-meta')).toHaveText('1 file, checks fail')

      const unknownState = yield* openedOverview('/projects/potager')
      unknownState.subscription(summaryKey('reviews', ['/projects/potager']), {
        _tag: 'Loaded',
        part: 'reviews',
        rows: [
          {
            project: '/projects/potager',
            value: reviews(1, { reviewId: 'r1', threadId: 't1', title: 'Unknown checks', files: 2, commits: ['c-head'] }, false, ['t1']),
          },
        ],
        now,
      } satisfies typeof OverviewMessage.Type)
      unknownState.subscription(summaryKey('checks', ['/projects/potager']), {
        _tag: 'Loaded',
        part: 'checks',
        rows: [{ project: '/projects/potager', value: checksPart([{ headCommit: 'c-head', checks: 'unknown' }]) }],
        now,
      } satisfies typeof OverviewMessage.Type)
      unknownState.expect(Locator.attr('data-projects-review-meta')).toHaveText('2 files')
    }),
  )

  it.effect('a folder without a remote says one muted sentence in Pull requests and never says Never fetched', () =>
    Effect.gen(function* () {
      const s = yield* openedOverview('/projects/doop')
      const part = (partName: 'threads' | 'reviews' | 'pullRequests' | 'history', value: PartValue) =>
        ({
          _tag: 'Loaded',
          part: partName,
          rows: [{ project: '/projects/doop', value }],
          now,
        }) satisfies typeof OverviewMessage.Type
      s.subscription(
        summaryKey('threads', ['/projects/doop']),
        part('threads', threads({ working: 1 }, [{ id: 't-work', title: 'Working', state: 'working' }], [])),
      )
      s.subscription(summaryKey('reviews', ['/projects/doop']), part('reviews', reviews()))
      s.subscription(
        summaryKey('pullRequests', ['/projects/doop']),
        part(
          'pullRequests',
          unknown(
            'noRemote',
            '/projects/doop has no origin remote to read pull requests from.',
            'Add a GitHub or GitLab remote: `git remote add origin <url>`, then retry.',
          ),
        ),
      )
      s.subscription(summaryKey('history', ['/projects/doop']), part('history', history()))
      const section = Locator.attr('data-projects-section', 'pullRequests')
      s.expect(Locator.inside(section, Locator.attr('data-projects-no-remote'))).toHaveText('No remote yet, so no pull requests')
      s.expect(Locator.inside(section, Locator.attr('data-refusal'))).toBeAbsent()
      s.expect(Locator.inside(section, Locator.tag('code'))).toBeAbsent()
      assert.notInclude(Locator.textOf(s.get(section)), '/projects/doop')
      s.expect(Locator.attr('data-projects-fetch')).toBeAbsent()
      s.expect(Locator.text('Never fetched')).toBeAbsent()
    }),
  )

  it.effect('every other Unknown keeps its refusal block, and a remote history puts the fetched age beside All', () =>
    Effect.gen(function* () {
      const s = yield* openedOverview('/projects/potager')
      const part = (partName: 'threads' | 'reviews' | 'pullRequests' | 'history', value: PartValue) =>
        ({
          _tag: 'Loaded',
          part: partName,
          rows: [{ project: '/projects/potager', value }],
          now,
        }) satisfies typeof OverviewMessage.Type
      const command = ['notre', 'config', 'set', 'workspace.pullRequests.github.secret', 'secret:GITHUB'].join(' ')
      s.subscription(
        summaryKey('pullRequests', ['/projects/potager']),
        part('pullRequests', unknown('noToken', 'Pull requests need a GitHub token.', `Turn it on with \`${command}\`, then retry.`)),
      )
      const section = Locator.attr('data-projects-section', 'pullRequests')
      s.expect(Locator.inside(section, Locator.attr('data-projects-unknown', 'noToken'))).toExist()
      s.expect(Locator.inside(section, Locator.tag('code'))).toHaveText(command)
      s.expect(Locator.attr('data-copy-command')).toHaveAttribute('data-copy-command', command)

      const fetched = yield* openedOverview('/projects/potager')
      fetched.subscription(
        summaryKey('history', ['/projects/potager']),
        part(
          'history',
          history({ commitId: 'abcdef123456', shortId: 'abcdef12', description: 'Resize product photos', at: now - 86_400_000, author: 'ada' }, now - 300_000),
        ),
      )
      const head = Locator.attr('data-projects-section-head', 'history')
      fetched.expect(Locator.inside(head, Locator.attr('data-projects-fetch'))).toExist()
      fetched.expect(Locator.inside(head, Locator.attr('data-projects-fetch'))).toHaveText(/^Fetched /u)
      fetched.expect(Locator.text('Never fetched')).toBeAbsent()

      const never = yield* openedOverview('/projects/potager')
      never.subscription(summaryKey('history', ['/projects/potager']), part('history', history(null)))
      never.expect(Locator.inside(Locator.attr('data-projects-section-head', 'history'), Locator.attr('data-projects-fetch'))).toHaveText('Never fetched')
    }),
  )

  it.effect('a history row says author and age, keeps the commit id in its tip, and adds check words when the checks part arrives', () =>
    Effect.gen(function* () {
      const s = yield* openedOverview('/projects/potager')
      s.subscription(summaryKey('history', ['/projects/potager']), {
        _tag: 'Loaded',
        part: 'history',
        rows: [
          {
            project: '/projects/potager',
            value: history(
              {
                commitId: 'abcdef1234567890',
                shortId: 'abcdef12',
                description: 'Resize product photos on upload',
                at: now - 3 * 3_600_000,
                author: 'ada',
                bookmarks: ['topic'],
              },
              now - 300_000,
            ),
          },
        ],
        now,
      } satisfies typeof OverviewMessage.Type)
      const row = Locator.attr('data-projects-history')
      s.expect(row).toHaveAttribute('data-tip', 'abcdef1234567890')
      const text = () => Locator.textOf(s.get(row))
      assert.include(text(), 'ada, ')
      assert.notInclude(text(), 'checks')
      assert.notInclude(text(), 'abcdef12')
      s.subscription(summaryKey('checks', ['/projects/potager']), {
        _tag: 'Loaded',
        part: 'checks',
        rows: [
          {
            project: '/projects/potager',
            value: checksPart([{ mergeCommit: 'abcdef1234567890', checks: 'passing' }]),
          },
        ],
        now,
      } satisfies typeof OverviewMessage.Type)
      assert.include(text(), 'checks pass')

      const onBranch = yield* openedOverview('/projects/potager')
      onBranch.subscription(summaryKey('history', ['/projects/potager']), {
        _tag: 'Loaded',
        part: 'history',
        rows: [
          {
            project: '/projects/potager',
            value: history(
              {
                commitId: 'no-match',
                shortId: 'nomatch1',
                description: 'A branch head',
                at: now - 3_600_000,
                author: 'ada',
                bookmarks: ['topic'],
              },
              null,
            ),
          },
        ],
        now,
      } satisfies typeof OverviewMessage.Type)
      onBranch.subscription(summaryKey('checks', ['/projects/potager']), {
        _tag: 'Loaded',
        part: 'checks',
        rows: [
          {
            project: '/projects/potager',
            value: checksPart([{ head: 'topic', open: true, checks: 'pending' }]),
          },
        ],
        now,
      } satisfies typeof OverviewMessage.Type)
      assert.include(Locator.textOf(onBranch.get(Locator.attr('data-projects-history'))), 'checks running')

      const refused = yield* openedOverview('/projects/potager')
      refused.subscription(summaryKey('history', ['/projects/potager']), {
        _tag: 'Loaded',
        part: 'history',
        rows: [
          {
            project: '/projects/potager',
            value: history(
              {
                commitId: 'abcdef1234567890',
                shortId: 'abcdef12',
                description: 'Resize product photos on upload',
                at: now - 3_600_000,
                author: 'ada',
              },
              null,
            ),
          },
        ],
        now,
      } satisfies typeof OverviewMessage.Type)
      refused.subscription(summaryKey('checks', ['/projects/potager']), {
        _tag: 'Loaded',
        part: 'checks',
        rows: [{ project: '/projects/potager', value: unknown('failed', 'The checks read failed.', 'Retry when the forge answers.') }],
        now,
      } satisfies typeof OverviewMessage.Type)
      const refusedText = Locator.textOf(refused.get(Locator.attr('data-projects-history')))
      assert.include(refusedText, 'ada, ')
      assert.notInclude(refusedText, 'checks')
      refused.expect(Locator.inside(Locator.attr('data-projects-section', 'history'), Locator.attr('data-refusal'))).toBeAbsent()
    }),
  )

  it.effect('keeps a working thread when three waiting threads are already named by the review card, then keeps three', () =>
    Effect.gen(function* () {
      const s = yield* openedOverview('/projects/potager')
      s.subscription(summaryKey('reviews', ['/projects/potager']), {
        _tag: 'Loaded',
        part: 'reviews',
        rows: [
          {
            project: '/projects/potager',
            value: reviews(3, { reviewId: 'r1', threadId: 'w1', title: 'One of three', files: 2 }, false, ['w1', 'w2', 'w3']),
          },
        ],
        now,
      } satisfies typeof OverviewMessage.Type)
      s.subscription(summaryKey('threads', ['/projects/potager']), {
        _tag: 'Loaded',
        part: 'threads',
        rows: [
          {
            project: '/projects/potager',
            value: threads(
              { working: 1, waiting: 3 },
              [
                { id: 'w1', title: 'Waiting one', state: 'waiting' },
                { id: 'w2', title: 'Waiting two', state: 'waiting' },
                { id: 'w3', title: 'Waiting three', state: 'waiting' },
                { id: 'k1', title: 'Actually working', state: 'working' },
              ],
              ['w1', 'w2', 'w3'],
            ),
          },
        ],
        now,
      } satisfies typeof OverviewMessage.Type)
      const working = Locator.attr('data-projects-section', 'threads')
      s.expect(Locator.inside(working, Locator.attr('data-projects-thread', 'k1'))).toExist()
      s.expect(Locator.inside(working, Locator.attr('data-projects-thread', 'w1'))).toBeAbsent()
      s.expect(Locator.text('Nothing is running')).toBeAbsent()
      s.expect(Locator.inside(working, Locator.text('All threads'))).toExist()

      const capped = yield* openedOverview('/projects/potager')
      capped.subscription(summaryKey('reviews', ['/projects/potager']), {
        _tag: 'Loaded',
        part: 'reviews',
        rows: [
          {
            project: '/projects/potager',
            value: reviews(3, { reviewId: 'r1', threadId: 'w1', title: 'One of three', files: 2 }, false, ['w1', 'w2', 'w3']),
          },
        ],
        now,
      } satisfies typeof OverviewMessage.Type)
      capped.subscription(summaryKey('threads', ['/projects/potager']), {
        _tag: 'Loaded',
        part: 'threads',
        rows: [
          {
            project: '/projects/potager',
            value: threads(
              { working: 4, waiting: 3 },
              [
                { id: 'w1', title: 'Waiting one', state: 'waiting' },
                { id: 'w2', title: 'Waiting two', state: 'waiting' },
                { id: 'w3', title: 'Waiting three', state: 'waiting' },
                { id: 'k1', title: 'Working one', state: 'working' },
                { id: 'k2', title: 'Working two', state: 'working' },
                { id: 'k3', title: 'Working three', state: 'working' },
                { id: 'k4', title: 'Working four', state: 'working' },
              ],
              ['w1', 'w2', 'w3'],
            ),
          },
        ],
        now,
      } satisfies typeof OverviewMessage.Type)
      const section = Locator.attr('data-projects-section', 'threads')
      capped.expect(Locator.inside(section, Locator.attr('data-projects-thread', 'k1'))).toExist()
      capped.expect(Locator.inside(section, Locator.attr('data-projects-thread', 'k2'))).toExist()
      capped.expect(Locator.inside(section, Locator.attr('data-projects-thread', 'k3'))).toExist()
      capped.expect(Locator.inside(section, Locator.attr('data-projects-thread', 'k4'))).toBeAbsent()
    }),
  )

  it('matches a check row by head commit, merge commit or an open head bookmark', () => {
    const rows = [
      { headCommit: 'h1', mergeCommit: null, head: 'topic', open: true, checks: 'passing' as const },
      { headCommit: 'h2', mergeCommit: 'm2', head: 'done', open: false, checks: 'failing' as const },
    ]
    assert.strictEqual(matchedCheckRow(rows, ['h1'])?.checks, 'passing')
    assert.strictEqual(matchedCheckRow(rows, ['m2'])?.checks, 'failing')
    assert.strictEqual(matchedCheckRow(rows, [], ['topic'])?.checks, 'passing')
    assert.isUndefined(matchedCheckRow(rows, [], ['done']))
    assert.isUndefined(matchedCheckRow(rows, ['none'], ['none']))
  })

  it('reads the checks part on the Overview only, never on the Projects list', () => {
    assert.include(SummaryParts, 'checks')
    assert.notInclude(ListSummaryParts, 'checks')
    assert.deepStrictEqual([...ListSummaryParts], ['threads', 'reviews', 'pullRequests', 'history'])
    assert.include(SummaryParts, 'threads')
    assert.include(SummaryParts, 'reviews')
    assert.include(SummaryParts, 'pullRequests')
    assert.include(SummaryParts, 'history')
  })

  it.effect('a slot item event other than a tab change bubbles up from the page', () =>
    Effect.gen(function* () {
      const before = slotSource()
      pageSlots.provide(slotsWith([{ id: 'projects.overview', title: 'Overview' }]))
      yield* Effect.addFinalizer(() => Effect.sync(() => pageSlots.provide(before)))
      const s = yield* opened({ project: '/projects/potager' })
      const moved = IslandEvents.PanelMoved({ params: { project: '/projects/elsewhere' } })
      s.childEmit(
        slotItemChild('project.tabs', 'projects.overview', { project: '/projects/potager' }),
        'project-tabs:/projects/potager:projects.overview::projects.overview',
        moved,
      ).emitted(moved)
    }),
  )
})
