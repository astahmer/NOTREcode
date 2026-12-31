import '../../support/no-network.ts'
import { Component } from '@effect/ui'
import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { describe, expect, it } from '@effect/vitest'
import { IslandEvents } from '@notrecode/web-plugin'
import { panelClasses } from '@notrecode/web-plugin/panel'
import { SelectField, SelectFieldEvents } from '@notrecode/web-plugin/select-field'
import { DateTime, Effect } from 'effect'
import type { PullRequestFilterOptionsOutput } from '../../../src/contracts/pull-request-filter-options-contract.ts'
import type { PullRequestListProblem, PullRequestListReadEnd } from '../../../src/contracts/pull-request-list-contract.ts'
import { ForgeHost } from '../../../src/domain/forge-repository.ts'
import { makePullRequestListEntry, makeRepositoryRef } from '../../support/pull-request-fixtures.ts'
import type { FilterOptionsArgs } from '../../../src/ui/queries/list-filter-options.ts'
import { ProjectListUnreadable } from '../../../src/ui/queries/list-projects.ts'
import { PullRequestListUnreadable } from '../../../src/ui/queries/list-pull-requests.ts'
import type { PullRequestListPage } from '../../../src/ui/queries/list-pull-requests.ts'
import { makeListedPage, makeSignInRequiredPage, octoRepoInScope } from '../../support/ui/pull-request-list-pages.ts'
import { RestoreFocusAfterRemount } from '../../../src/ui/pull-requests/focus-after-remount.ts'
import { LocatePanel } from '../../../src/ui/pull-requests/locate-panel.ts'
import {
  KeepLastSettings,
  PullRequestListPanel,
  ReadFilterOptions,
  ReadMorePullRequests,
  ReadPanelParams,
  ReadProjects,
  ReadPullRequestList,
  RecallPullRequestList,
  RefreshPullRequestList,
  RememberFocusForRemount,
} from '../../../src/ui/pull-requests/pull-request-list-panel.ts'
import { PullRequestListPanelMessage } from '../../../src/ui/pull-requests/pull-request-list-panel-message.ts'
import {
  pullRequestListArgsOf,
  writeLabelsParam,
  writeProjectsParam,
  writePullRequestListParams,
  readPullRequestListParams,
} from '../../../src/ui/pull-requests/pull-request-list-params.ts'
import type { SavedView } from '../../../src/ui/pull-requests/saved-views.ts'

const projects = [{ path: '/work/octo-repo', name: 'octo-repo' }]
const octoRepoOnly = writeProjectsParam(['/work/octo-repo'])

const listed = (page: PullRequestListPage, params: Readonly<Record<string, string>> = {}) =>
  PullRequestListPanelMessage.SucceededReadPullRequestList({ args: pullRequestListArgsOf(readPullRequestListParams(params)), page })

const paramsRead = (params: Readonly<Record<string, string>>, views: ReadonlyArray<SavedView> = [], pickedViewId: string | null = null) =>
  PullRequestListPanelMessage.CompletedReadPanelParams({ params, savedViews: { views, setAsideAs: null }, pickedViewId })

const mainAreaScene = Effect.map(HtmlScene.make(PullRequestListPanel, {}), s => s.mounted(LocatePanel, { inSidebar: false }))

const restoredScene = (params: Readonly<Record<string, string>> = {}) =>
  Effect.gen(function* () {
    const s = yield* mainAreaScene

    return s
      .resolve(ReadPanelParams, paramsRead(params))
      .expectMount(RestoreFocusAfterRemount({}))
      .resolve(RecallPullRequestList, PullRequestListPanelMessage.CompletedRecallPullRequestList({ recalled: null, stale: true }))
      .resolve(ReadProjects, PullRequestListPanelMessage.SucceededReadProjects({ found: { projects, workingFolders: [] } }))
      .expectExact(ReadPullRequestList)
  })

const namesOf = (s: { readonly root: Locator.Node; all(locator: Locator.Locator): ReadonlyArray<Locator.Node> }, locator: Locator.Locator) =>
  s.all(locator).map(node => HtmlLocator.nameOf(s.root, node))

const loadingRows = HtmlLocator.role('status', { name: 'Loading pull requests' })
const loadingNote = Locator.attr('data-pr-list-loading')
const subtitle = Locator.attr('class', panelClasses.subtitle)
const listCount = Locator.attr('data-panel-count')
const groupCount = Locator.attr('data-pr-group-count')
const emptyList = Locator.attr('data-pr-empty')
const problemsBanner = HtmlLocator.role('complementary', { name: 'Not everything could be listed' })
const partialBanner = HtmlLocator.role('complementary', { name: 'Part of the list could not be updated' })
const totalBanner = HtmlLocator.role('complementary', { name: 'The list could not be updated' })
const listReadEnd = (end: PullRequestListReadEnd['end'] = { _tag: 'Everything' }): PullRequestListReadEnd => ({
  read: 'list',
  repositories: [makeRepositoryRef()],
  end,
})
const stateButton = (name: string) => Locator.inside(HtmlLocator.role('group', { name: 'State' }), HtmlLocator.role('button', { name }))

const paramsKept = (params: Readonly<Record<string, string>>) =>
  IslandEvents.ParamsChanged({ params: writePullRequestListParams(readPullRequestListParams(params)) })

const unreadable = (message: string, params: Readonly<Record<string, string>> = {}) =>
  PullRequestListPanelMessage.FailedReadPullRequestList({
    args: pullRequestListArgsOf(readPullRequestListParams(params)),
    failure: new PullRequestListUnreadable({ message, hint: null }),
  })

const requestFailed: PullRequestListProblem = {
  _tag: 'ForgeRequestFailed',
  host: ForgeHost.make('github.com'),
  forgeName: 'GitHub',
  message: 'GitHub answered 502',
}
const rateLimited: PullRequestListProblem = {
  _tag: 'RateLimited',
  host: ForgeHost.make('github.com'),
  forgeName: 'GitHub',
  resetAt: DateTime.makeUnsafe('2026-12-13T12:10:00Z'),
}
const signedOut: PullRequestListProblem = {
  _tag: 'SignInRequired',
  host: ForgeHost.make('ghe.example'),
  forgeName: 'GitHub Enterprise',
  reason: 'signed-out',
  message: 'Nobody is signed in.',
  hint: 'Run `gh auth login --hostname ghe.example`.',
}
const unsupportedHost: PullRequestListProblem = {
  _tag: 'UnsupportedHost',
  repository: makeRepositoryRef({ host: 'gitlab.example', owner: 'team', name: 'app' }),
  projects,
  message: 'No forge serves gitlab.example',
}
const noCodeHostSentence =
  'PR Cockpit has no code host to read. Enable Example forge with `notre plugins enable example-forge` or in Settings › Plugins, then select Refresh.'
const noCodeHost: PullRequestListProblem = { _tag: 'NoCodeHost', message: noCodeHostSentence }
const gheRequestFailed: PullRequestListProblem = {
  _tag: 'ForgeRequestFailed',
  host: ForgeHost.make('ghe.example'),
  forgeName: 'GitHub Enterprise',
  message: 'GitHub Enterprise answered 502',
}
const gheRepoInScope = {
  repository: makeRepositoryRef({ host: 'ghe.example', owner: 'ghe-org', name: 'ghe-repo' }),
  projects: [{ path: '/work/ghe-repo', name: 'ghe-repo' }],
  forkParent: null,
}

const row = (number: number) => Locator.attr('data-pull-request', `github.com/octo-org/octo-repo#${number}`)

const rowLinks = (group: string) => Locator.inside(HtmlLocator.role('region', { name: group }), HtmlLocator.role('link'))

const authoredFailing = makePullRequestListEntry({
  number: 11,
  title: 'Retry flaky uploads',
  involvement: 'authored',
  checksState: 'failing',
  updatedAt: '2026-12-13T11:00:00Z',
})
const authoredReady = makePullRequestListEntry({
  number: 12,
  title: 'Ship the login fix',
  involvement: 'authored',
  checksState: 'passing',
  reviewDecision: 'approved',
  changeSize: { additions: 12, deletions: 3, changedFiles: 2 },
  labels: [
    { name: 'bug', color: 'd73a4a' },
    { name: 'auth', color: '0e8a16' },
    { name: 'p1', color: 'b60205' },
    { name: 'backport', color: 'cccccc' },
  ],
  updatedAt: '2026-12-13T10:00:00Z',
})
const reviewRequested = makePullRequestListEntry({
  number: 20,
  title: 'Speed up search',
  involvement: 'review-requested',
  checksState: 'pending',
  reviewDecision: 'review-required',
  mergeability: 'conflicting',
  author: { login: 'grace', avatarUrl: 'https://avatars.example/grace' },
})
const someoneElses = makePullRequestListEntry({ number: 30, title: 'Draft the new docs', isDraft: true, reviewDecision: 'changes-requested' })

/** The kit's dialogs count as hidden here: they show themselves only once the browser mounted them. */
const inFilterPicker = (role: 'button' | 'searchbox' | 'checkbox', name: string | RegExp) =>
  Locator.inside(Locator.attr('data-pr-filter-picker'), HtmlLocator.role(role, { name, hidden: true }))

const foundOptions = (args: FilterOptionsArgs, answer: Partial<PullRequestFilterOptionsOutput>) =>
  PullRequestListPanelMessage.SucceededReadFilterOptions({
    found: { args, answer: { authors: [], labels: [], truncated: false, problems: [], ...answer }, receivedAtMillis: Date.UTC(2026, 11, 13, 12) },
  })

describe('PullRequestListPanel scene', () => {
  it.effect('moves itself to the main area when it mounts in a sidebar, as a left rail tab an older PR Cockpit placed shows it', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(PullRequestListPanel, {})
      s.expectMount(LocatePanel({}))
        .mounted(LocatePanel, { inSidebar: true })
        .emitted(IslandEvents.RunCommand({ command: 'panel.open', input: { kind: 'pr-cockpit.pull-requests', to: 'main' } }))
        .resolve(ReadPanelParams, paramsRead({}))
        .expectMount(RestoreFocusAfterRemount({}))
        .resolve(RecallPullRequestList, PullRequestListPanelMessage.CompletedRecallPullRequestList({ recalled: null, stale: true }))
        .resolve(ReadProjects, PullRequestListPanelMessage.SucceededReadProjects({ found: { projects, workingFolders: [] } }))
        .resolve(ReadPullRequestList, listed(makeListedPage([someoneElses])))
    }),
  )

  it.effect('stays where it is when it mounts in the main area', () =>
    Effect.gen(function* () {
      const s = yield* restoredScene()
      s.resolve(ReadPullRequestList, listed(makeListedPage([someoneElses])))
        .expect(HtmlLocator.role('link', { name: '#30 Draft the new docs' }))
        .toExist()
    }),
  )

  it.effect('shows skeleton rows until the params are read and the list arrives', () =>
    Effect.gen(function* () {
      const s = yield* mainAreaScene
      s.expect(HtmlLocator.role('status', { name: 'Loading pull requests' }))
        .toExist()
        .expect(HtmlLocator.role('searchbox'))
        .toBeAbsent()
      s.resolve(ReadPanelParams, paramsRead({}))
        .expectMount(RestoreFocusAfterRemount({}))
        .expect(HtmlLocator.role('status', { name: 'Loading pull requests' }))
        .toExist()
        .expect(HtmlLocator.role('searchbox', { name: 'Search pull requests' }))
        .toExist()
        .resolve(RecallPullRequestList, PullRequestListPanelMessage.CompletedRecallPullRequestList({ recalled: null, stale: true }))
        .resolve(ReadProjects, PullRequestListPanelMessage.SucceededReadProjects({ found: { projects, workingFolders: [] } }))
        .expect(HtmlLocator.role('status', { name: 'Loading pull requests' }))
        .toExist()
        .resolve(ReadPullRequestList, listed(makeListedPage([someoneElses])))
        .expect(HtmlLocator.role('status', { name: 'Loading pull requests' }))
        .toBeAbsent()
        .expect(HtmlLocator.role('link', { name: '#30 Draft the new docs' }))
        .toExist()
    }),
  )

  it.effect('draws the list the memo kept for other args, matched and quieter, until its own arrives', () =>
    Effect.gen(function* () {
      const s = yield* mainAreaScene
      const kept = {
        args: pullRequestListArgsOf(readPullRequestListParams({})),
        page: makeListedPage([authoredReady, someoneElses], { problems: [unsupportedHost], hasMore: true }),
      }
      s.resolve(ReadPanelParams, paramsRead({ search: 'login' }))
        .expectMount(RestoreFocusAfterRemount({}))
        .resolve(RecallPullRequestList, PullRequestListPanelMessage.CompletedRecallPullRequestList({ recalled: kept, stale: true }))
        .resolve(ReadProjects, PullRequestListPanelMessage.SucceededReadProjects({ found: { projects, workingFolders: [] } }))
        .expect(HtmlLocator.role('link', { name: '#12 Ship the login fix' }))
        .toExist()
        .expect(HtmlLocator.role('link', { name: '#30 Draft the new docs' }))
        .toBeAbsent()
        .expect(Locator.attr('data-pr-list'))
        .toHaveAttribute('aria-busy', 'true')
        .expect(loadingNote)
        .toHaveText('Loading pull requests…')
        .expect(loadingNote)
        .toHaveAttribute('role', 'status')
      for (const claim of [listCount, groupCount, Locator.text('Across 1 repository'), problemsBanner, HtmlLocator.role('button', { name: /Load more/u })]) {
        s.expect(claim).toBeAbsent()
      }
      s.resolve(ReadPullRequestList, listed(makeListedPage([]), { search: 'login' }))
        .expect(loadingNote)
        .toBeAbsent()
        .expect(listCount)
        .toHaveText('0')
        .expect(Locator.text('Across 1 repository'))
        .toExist()
        .expect(HtmlLocator.role('link', { name: '#12 Ship the login fix' }))
        .toBeAbsent()
        .expect(Locator.attr('data-pr-empty'))
        .toHaveText(/^Nothing matches “login”/u)
    }),
  )

  it.effect('shows loading rows, never an empty state or a count, while no row it holds matches the new filters', () =>
    Effect.gen(function* () {
      const filtered = yield* restoredScene()
      filtered
        .resolve(ReadPullRequestList, listed(makeListedPage([authoredReady])))
        .click(stateButton('Merged'))
        .expect(emptyList)
        .toBeAbsent()
        .expect(loadingRows)
        .toExist()
        .expect(listCount)
        .toBeAbsent()
        .resolve(KeepLastSettings, Component.noop)
        .resolve(RememberFocusForRemount, PullRequestListPanelMessage.CompletedRememberFocusForRemount())
        .emitted(paramsKept({ state: 'merged' }))
        .resolve(ReadPullRequestList, listed(makeListedPage([]), { state: 'merged' }))
        .expect(loadingRows)
        .toBeAbsent()
        .expect(emptyList)
        .toHaveText(/^Nothing under these filters/u)
        .expect(listCount)
        .toHaveText('0')

      const searched = yield* restoredScene()
      searched
        .resolve(ReadPullRequestList, listed(makeListedPage([authoredReady])))
        .type(HtmlLocator.role('searchbox', { name: 'Search pull requests' }), 'zebra')
        .expect(emptyList)
        .toBeAbsent()
        .expect(loadingRows)
        .toExist()
        .resolve(KeepLastSettings, Component.noop)
        .resolve(ReadPullRequestList, listed(makeListedPage([]), { search: 'zebra' }))
        .expect(emptyList)
        .toHaveText(/^Nothing matches “zebra”/u)

      for (const repositories of [[], [octoRepoInScope]]) {
        const reset = yield* restoredScene({ state: 'merged' })
        reset
          .resolve(ReadPullRequestList, listed(makeListedPage([], { repositories }), { state: 'merged' }))
          .click(stateButton('Open'))
          .expect(emptyList)
          .toBeAbsent()
          .expect(loadingRows)
          .toExist()
          .resolve(KeepLastSettings, Component.noop)
          .resolve(RememberFocusForRemount, PullRequestListPanelMessage.CompletedRememberFocusForRemount())
          .emitted(paramsKept({}))
          .resolve(ReadPullRequestList, listed(makeListedPage([], { repositories })))
          .expect(emptyList)
          .toHaveText(repositories.length === 0 ? /^No projects/u : /^No pull requests/u)
      }
    }),
  )

  it.effect('keeps one line under the title in every state, so the toolbar never moves, and announces loading once', () =>
    Effect.gen(function* () {
      const status = HtmlLocator.role('status')
      const s = yield* mainAreaScene
      const expectLine = (text: string, statuses: number) => {
        expect(s.all(subtitle).map(node => Locator.textOf(node))).toEqual([text])
        expect(s.all(status)).toHaveLength(statuses)
      }
      expectLine('Loading pull requests…', 1)
      s.resolve(ReadPanelParams, paramsRead({}))
        .expectMount(RestoreFocusAfterRemount({}))
        .resolve(RecallPullRequestList, PullRequestListPanelMessage.CompletedRecallPullRequestList({ recalled: null, stale: true }))
        .resolve(ReadProjects, PullRequestListPanelMessage.SucceededReadProjects({ found: { projects, workingFolders: [] } }))
      expectLine('Loading pull requests…', 1)
      s.resolve(ReadPullRequestList, listed(makeListedPage([authoredReady])))
      expectLine('Across 1 repository of your projects', 0)
      s.click(stateButton('All'))
        .resolve(KeepLastSettings, Component.noop)
        .resolve(RememberFocusForRemount, PullRequestListPanelMessage.CompletedRememberFocusForRemount())
        .emitted(paramsKept({ state: 'all' }))
        .expect(loadingNote)
        .toExist()
      expectLine('Loading pull requests…', 1)
      s.click(stateButton('Merged'))
        .resolve(KeepLastSettings, Component.noop)
        .resolve(RememberFocusForRemount, PullRequestListPanelMessage.CompletedRememberFocusForRemount())
        .emitted(paramsKept({ state: 'merged' }))
        .expect(loadingRows)
        .toExist()
      expectLine('Loading pull requests…', 1)
      s.resolve(ReadPullRequestList, unreadable('GitHub timed out', { state: 'merged' }))
      expectLine('The pull requests could not be read', 0)
      s.click(HtmlLocator.role('button', { name: 'Retry' })).resolve(RefreshPullRequestList, PullRequestListPanelMessage.SucceededRefreshPullRequestList())
      expectLine('Loading pull requests…', 1)
      s.resolve(ReadPullRequestList, listed(makeSignInRequiredPage(), { state: 'merged' }))
      expectLine('A sign-in is needed to read the pull requests', 0)
    }),
  )

  it.effect('keeps, of the rows held for other filters, only those of the project asked for', () =>
    Effect.gen(function* () {
      const s = yield* mainAreaScene
      const parent = makeRepositoryRef({ owner: 'upstream', name: 'octo-repo' })
      const other = makeRepositoryRef({ owner: 'octo-org', name: 'other' })
      const page = makeListedPage(
        [
          authoredReady,
          makePullRequestListEntry({ number: 40, title: 'Fix it upstream', repository: parent }),
          makePullRequestListEntry({ number: 41, title: 'Change the other project', repository: other }),
        ],
        {
          repositories: [
            { ...octoRepoInScope, forkParent: parent },
            { repository: other, projects: [{ path: '/work/other', name: 'other' }], forkParent: null },
          ],
        },
      )
      s.resolve(ReadPanelParams, paramsRead({ projects: octoRepoOnly }))
        .expectMount(RestoreFocusAfterRemount({}))
        .resolve(
          RecallPullRequestList,
          PullRequestListPanelMessage.CompletedRecallPullRequestList({
            recalled: { args: pullRequestListArgsOf(readPullRequestListParams({})), page },
            stale: true,
          }),
        )
        .resolve(ReadProjects, PullRequestListPanelMessage.SucceededReadProjects({ found: { projects, workingFolders: [] } }))
      expect(namesOf(s, HtmlLocator.role('link'))).toEqual(['#12 Ship the login fix', '#40 Fix it upstream'])
      s.resolve(ReadPullRequestList, listed(makeListedPage([authoredReady]), { projects: octoRepoOnly }))
    }),
  )

  it.effect('keeps its rows and counts while the same list is read again, and when that read fails', () =>
    Effect.gen(function* () {
      const s = yield* restoredScene()
      const expectWholeList = () => {
        expect(namesOf(s, rowLinks('Authored'))).toEqual(['#12 Ship the login fix'])
        s.expect(listCount).toHaveText('1').expect(groupCount).toHaveText('1').expect(loadingRows).toBeAbsent().expect(loadingNote).toBeAbsent()
      }
      s.resolve(ReadPullRequestList, listed(makeListedPage([authoredReady]))).click(HtmlLocator.role('button', { name: 'Refresh' }))
      expectWholeList()
      s.resolve(RefreshPullRequestList, PullRequestListPanelMessage.SucceededRefreshPullRequestList()).expectExact(ReadPullRequestList)
      expectWholeList()
      s.resolve(ReadPullRequestList, unreadable('the connection dropped'))
        .expect(HtmlLocator.role('alert'))
        .toHaveText('The list could not be read again: the connection dropped')
      expectWholeList()
      s.click(HtmlLocator.role('button', { name: 'Refresh' }))
        .expect(HtmlLocator.role('alert'))
        .toBeAbsent()
      expectWholeList()
      s.resolve(RefreshPullRequestList, PullRequestListPanelMessage.SucceededRefreshPullRequestList()).resolve(
        ReadPullRequestList,
        listed(makeListedPage([authoredReady])),
      )
      expectWholeList()
    }),
  )

  it.effect('keeps the rows and count and shows the forge problem banner above them, with Retry, when the list could not be updated', () =>
    Effect.gen(function* () {
      const s = yield* restoredScene()
      s.resolve(ReadPullRequestList, listed(makeListedPage([authoredReady, reviewRequested])))
        .click(HtmlLocator.role('button', { name: 'Refresh' }))
        .resolve(RefreshPullRequestList, PullRequestListPanelMessage.SucceededRefreshPullRequestList())
        .expectExact(ReadPullRequestList)
        .resolve(ReadPullRequestList, listed(makeListedPage([], { problems: [requestFailed] })))
      s.expect(totalBanner)
        .toExist()
        .expect(Locator.inside(totalBanner, Locator.text('These are the pull requests read before.')))
        .toExist()
        .expect(Locator.inside(totalBanner, Locator.text('GitHub: GitHub answered 502')))
        .toExist()
        .expect(HtmlLocator.role('link', { name: '#12 Ship the login fix' }))
        .toExist()
        .expect(HtmlLocator.role('link', { name: '#20 Speed up search' }))
        .toExist()
        .expect(listCount)
        .toHaveText('2')
        .expect(subtitle)
        .toHaveText('Not updated: GitHub could not be read')
      const elements = Locator.elements(s.root)
      const bannerNode = totalBanner.all(s.root)[0]
      const rowNode = row(12).all(s.root)[0]
      if (bannerNode === undefined || rowNode === undefined) {
        throw new Error('expected the banner and the row')
      }
      expect(elements.indexOf(bannerNode)).toBeLessThan(elements.indexOf(rowNode))
      s.click(Locator.inside(totalBanner, HtmlLocator.role('button', { name: 'Retry' })))
        .expectExact(RefreshPullRequestList)
        .resolve(RefreshPullRequestList, PullRequestListPanelMessage.SucceededRefreshPullRequestList())
        .expectExact(ReadPullRequestList)
        .resolve(ReadPullRequestList, listed(makeListedPage([authoredReady])))
        .expect(totalBanner)
        .toBeAbsent()
    }),
  )

  it.effect('shows the partial update texts on the first read when the list read and one group failed', () =>
    Effect.gen(function* () {
      const s = yield* restoredScene()
      s.resolve(ReadPullRequestList, listed(makeListedPage([authoredReady], { problems: [requestFailed], readEnds: [listReadEnd()] })))
      s.expect(partialBanner)
        .toExist()
        .expect(Locator.inside(partialBanner, Locator.text('Some pull requests may be missing or out of date.')))
        .toExist()
        .expect(Locator.inside(partialBanner, Locator.text('GitHub: GitHub answered 502')))
        .toExist()
        .expect(Locator.inside(partialBanner, HtmlLocator.role('button', { name: 'Retry' })))
        .toExist()
        .expect(HtmlLocator.role('link', { name: '#12 Ship the login fix' }))
        .toExist()
        .expect(listCount)
        .toHaveText('1')
        .expect(subtitle)
        .toHaveText('Partly updated: GitHub could not be read in full')
    }),
  )

  it.effect('shows the partial update texts when one older row is kept beside fresh rows', () =>
    Effect.gen(function* () {
      const s = yield* restoredScene()
      s.resolve(ReadPullRequestList, listed(makeListedPage([authoredFailing])))
        .click(HtmlLocator.role('button', { name: 'Refresh' }))
        .resolve(RefreshPullRequestList, PullRequestListPanelMessage.SucceededRefreshPullRequestList())
        .expectExact(ReadPullRequestList)
        .resolve(
          ReadPullRequestList,
          listed(
            makeListedPage([authoredReady], {
              problems: [requestFailed],
              readEnds: [listReadEnd({ _tag: 'UpdatedAt', updatedAt: DateTime.makeUnsafe('2026-12-13T12:00:00Z') })],
            }),
          ),
        )
      s.expect(partialBanner)
        .toExist()
        .expect(Locator.inside(partialBanner, Locator.text('Some pull requests may be missing or out of date.')))
        .toExist()
        .expect(Locator.inside(partialBanner, HtmlLocator.role('button', { name: 'Retry' })))
        .toExist()
        .expect(HtmlLocator.role('link', { name: '#12 Ship the login fix' }))
        .toExist()
        .expect(HtmlLocator.role('link', { name: '#11 Retry flaky uploads' }))
        .toExist()
        .expect(listCount)
        .toHaveText('2')
        .expect(subtitle)
        .toHaveText('Partly updated: GitHub could not be read in full')
    }),
  )

  it.effect('shows partial texts naming only the unread forge when one of two forges was read', () =>
    Effect.gen(function* () {
      const s = yield* restoredScene()
      s.resolve(
        ReadPullRequestList,
        listed(
          makeListedPage([authoredReady], {
            problems: [gheRequestFailed],
            repositories: [octoRepoInScope, gheRepoInScope],
            readEnds: [listReadEnd()],
          }),
        ),
      )
      s.expect(partialBanner)
        .toExist()
        .expect(Locator.inside(partialBanner, Locator.text('GitHub Enterprise: GitHub Enterprise answered 502')))
        .toExist()
        .expect(Locator.inside(partialBanner, HtmlLocator.role('button', { name: 'Retry' })))
        .toExist()
        .expect(HtmlLocator.role('link', { name: '#12 Ship the login fix' }))
        .toExist()
        .expect(listCount)
        .toHaveText('1')
        .expect(subtitle)
        .toHaveText('Partly updated: GitHub Enterprise could not be read in full')
    }),
  )

  it.effect('removes the partial banner and restores the normal header when Retry succeeds', () =>
    Effect.gen(function* () {
      const s = yield* restoredScene()
      s.resolve(ReadPullRequestList, listed(makeListedPage([authoredReady], { problems: [requestFailed], readEnds: [listReadEnd()] })))
        .expect(partialBanner)
        .toExist()
        .click(Locator.inside(partialBanner, HtmlLocator.role('button', { name: 'Retry' })))
        .expectExact(RefreshPullRequestList)
        .resolve(RefreshPullRequestList, PullRequestListPanelMessage.SucceededRefreshPullRequestList())
        .expectExact(ReadPullRequestList)
        .resolve(ReadPullRequestList, listed(makeListedPage([authoredReady])))
        .expect(partialBanner)
        .toBeAbsent()
        .expect(Locator.attr('data-pr-problems'))
        .toBeAbsent()
        .expect(subtitle)
        .toHaveText('Across 1 repository of your projects')
        .expect(listCount)
        .toHaveText('1')
    }),
  )

  it.effect('shows the sign-in command in the banner, keeping the rows, the count and the update failure subtitle', () =>
    Effect.gen(function* () {
      const s = yield* restoredScene()
      s.resolve(ReadPullRequestList, listed(makeListedPage([authoredReady])))
        .click(HtmlLocator.role('button', { name: 'Refresh' }))
        .resolve(RefreshPullRequestList, PullRequestListPanelMessage.SucceededRefreshPullRequestList())
        .resolve(ReadPullRequestList, listed(makeSignInRequiredPage()))
      const banner = HtmlLocator.role('complementary', { name: 'The list could not be updated' })
      s.expect(banner)
        .toExist()
        .expect(Locator.inside(banner, Locator.tag('code')))
        .toHaveText('gh auth login --hostname github.com')
        .expect(HtmlLocator.role('link', { name: '#12 Ship the login fix' }))
        .toExist()
        .expect(HtmlLocator.role('heading', { name: 'Sign in to GitHub' }))
        .toBeAbsent()
        .expect(listCount)
        .toHaveText('1')
        .expect(subtitle)
        .toHaveText('Not updated: GitHub could not be read')
    }),
  )

  it.effect('keeps the count on a sort change, and stays loading when a read for other filters runs', () =>
    Effect.gen(function* () {
      const s = yield* restoredScene()
      s.resolve(ReadPullRequestList, listed(makeListedPage([authoredFailing, authoredReady])))
      s.childEmit(SelectField, 'sort', SelectFieldEvents.Changed({ value: 'recently-updated' }))
      s.resolve(KeepLastSettings, Component.noop)
        .resolve(RememberFocusForRemount, PullRequestListPanelMessage.CompletedRememberFocusForRemount())
        .emitted(paramsKept({ sort: 'recently-updated' }))
        .expect(listCount)
        .toHaveText('2')
        .expect(loadingNote)
        .toBeAbsent()
        .click(stateButton('All'))
        .resolve(KeepLastSettings, Component.noop)
        .resolve(RememberFocusForRemount, PullRequestListPanelMessage.CompletedRememberFocusForRemount())
        .emitted(paramsKept({ sort: 'recently-updated', state: 'all' }))
      s.childEmit(SelectField, 'sort', SelectFieldEvents.Changed({ value: 'merge-readiness' }))
      s.resolve(KeepLastSettings, Component.noop)
        .resolve(RememberFocusForRemount, PullRequestListPanelMessage.CompletedRememberFocusForRemount())
        .emitted(paramsKept({ state: 'all' }))
        .expectExact(ReadPullRequestList)
        .expect(loadingNote)
        .toExist()
        .expect(listCount)
        .toBeAbsent()
      expect(namesOf(s, rowLinks('Authored'))).toEqual(['#12 Ship the login fix', '#11 Retry flaky uploads'])
      s.resolve(ReadPullRequestList, listed(makeListedPage([authoredFailing]), { state: 'all' }))
        .expect(listCount)
        .toHaveText('1')
    }),
  )

  it.effect('shows a failed read with Retry, then loading instead of the old error once it reads again', () =>
    Effect.gen(function* () {
      const s = yield* restoredScene()
      s.resolve(ReadPullRequestList, listed(makeListedPage([authoredReady])))
        .click(stateButton('Merged'))
        .resolve(KeepLastSettings, Component.noop)
        .resolve(RememberFocusForRemount, PullRequestListPanelMessage.CompletedRememberFocusForRemount())
        .emitted(paramsKept({ state: 'merged' }))
        .resolve(ReadPullRequestList, unreadable('GitHub timed out', { state: 'merged' }))
        .expect(loadingRows)
        .toBeAbsent()
        .expect(Locator.attr('data-panel-error-message'))
        .toHaveText('GitHub timed out')
        .click(HtmlLocator.role('button', { name: 'Retry' }))
        .expect(HtmlLocator.role('alert'))
        .toBeAbsent()
        .expect(loadingRows)
        .toExist()
        .resolve(RefreshPullRequestList, PullRequestListPanelMessage.SucceededRefreshPullRequestList())
        .expect(loadingRows)
        .toExist()
        .resolve(ReadPullRequestList, unreadable('GitHub timed out again', { state: 'merged' }))
        .expect(Locator.attr('data-panel-error-message'))
        .toHaveText('GitHub timed out again')
        .click(stateButton('Closed'))
        .expect(HtmlLocator.role('alert'))
        .toBeAbsent()
        .expect(loadingRows)
        .toExist()
        .resolve(KeepLastSettings, Component.noop)
        .resolve(RememberFocusForRemount, PullRequestListPanelMessage.CompletedRememberFocusForRemount())
        .emitted(paramsKept({ state: 'closed' }))
        .resolve(ReadPullRequestList, listed(makeListedPage([]), { state: 'closed' }))
        .expect(emptyList)
        .toHaveText(/^Nothing under these filters/u)
    }),
  )

  it.effect('says pull requests could not be read, not that there are none, when a forge failed and nothing is listed', () =>
    Effect.gen(function* () {
      for (const problem of [requestFailed, rateLimited, signedOut]) {
        const s = yield* restoredScene({ review: 'approved' })
        s.resolve(ReadPullRequestList, listed(makeListedPage([], { problems: [problem] }), { review: 'approved' }))
          .expect(emptyList)
          .toBeAbsent()
          .expect(Locator.attr('data-panel-error-message'))
          .toHaveText(`Pull requests could not be read from ${problem.forgeName}`)
          .expect(listCount)
          .toBeAbsent()
          .expect(problemsBanner)
          .toExist()
          .click(HtmlLocator.role('button', { name: 'Retry' }))
          .expect(loadingRows)
          .toExist()
          .resolve(RefreshPullRequestList, PullRequestListPanelMessage.SucceededRefreshPullRequestList())
          .resolve(ReadPullRequestList, listed(makeListedPage([], { problems: [unsupportedHost] }), { review: 'approved' }))
          .expect(emptyList)
          .toHaveText(/^Nothing under these filters/u)
          .expect(problemsBanner)
          .toExist()
      }
    }),
  )

  it.effect('ends on the list of the last filters picked, whatever answers late', () =>
    Effect.gen(function* () {
      const s = yield* restoredScene()
      s.resolve(ReadPullRequestList, listed(makeListedPage([authoredReady])))
        .click(stateButton('Merged'))
        .resolve(KeepLastSettings, Component.noop)
        .click(stateButton('Closed'))
        .expectExact(ReadPullRequestList, KeepLastSettings, RememberFocusForRemount)
        .resolve(KeepLastSettings, Component.noop)
        .resolve(RememberFocusForRemount, PullRequestListPanelMessage.CompletedRememberFocusForRemount())
        .emitted(paramsKept({ state: 'closed' }))
        .resolve(ReadPullRequestList, listed(makeListedPage([makePullRequestListEntry({ number: 50, state: 'merged' })]), { state: 'merged' }))
        .expect(loadingRows)
        .toExist()
        .expect(listCount)
        .toBeAbsent()
        .click(stateButton('Open'))
        .expect(HtmlLocator.role('link', { name: '#12 Ship the login fix' }))
        .toExist()
        .expect(listCount)
        .toHaveText('1')
        .resolve(KeepLastSettings, Component.noop)
        .resolve(RememberFocusForRemount, PullRequestListPanelMessage.CompletedRememberFocusForRemount())
        .emitted(paramsKept({}))
        .resolve(ReadPullRequestList, listed(makeListedPage([authoredReady, someoneElses])))
        .expect(listCount)
        .toHaveText('2')
    }),
  )

  it.effect('groups everyone’s pull requests as Authored, Review requested and Others, each in merge-readiness order', () =>
    Effect.gen(function* () {
      const s = yield* restoredScene()
      s.resolve(ReadPullRequestList, listed(makeListedPage([someoneElses, authoredFailing, reviewRequested, authoredReady])))
      expect(namesOf(s, HtmlLocator.role('heading', { level: 2 }))).toEqual(['Authored', 'Review requested', 'Others'])
      expect(namesOf(s, rowLinks('Authored'))).toEqual(['#12 Ship the login fix', '#11 Retry flaky uploads'])
      expect(namesOf(s, rowLinks('Review requested'))).toEqual(['#20 Speed up search'])
      expect(namesOf(s, rowLinks('Others'))).toEqual(['#30 Draft the new docs'])
      s.expect(HtmlLocator.role('link', { name: '#12 Ship the login fix' }))
        .toHaveAttribute('href', 'https://github.com/octo-org/octo-repo/pull/12')
        .expect(HtmlLocator.role('link', { name: '#12 Ship the login fix' }))
        .toHaveAttribute('target', '_blank')
    }),
  )

  it.effect('names every status a row shows, for assistive technology and in its tooltip', () =>
    Effect.gen(function* () {
      const s = yield* restoredScene()
      s.resolve(ReadPullRequestList, listed(makeListedPage([authoredReady, reviewRequested, someoneElses])))
      expect(namesOf(s, Locator.inside(row(12), HtmlLocator.role('img')))).toEqual([
        'Open',
        'All checks have passed',
        'Approved',
        '12 additions, 3 deletions',
        '1 more label: backport',
        'Merging feature-12 into main',
      ])
      expect(namesOf(s, Locator.inside(row(20), HtmlLocator.role('img')))).toEqual([
        'Open',
        'Conflicts with main',
        "Some checks haven't completed yet",
        'Awaiting review',
        'Merging feature-20 into main',
      ])
      expect(namesOf(s, Locator.inside(row(30), HtmlLocator.role('img')))).toEqual(['Draft', 'Changes requested', 'Merging feature-30 into main'])
      expect(s.all(Locator.inside(row(12), Locator.attr('data-pull-request-label'))).map(node => node.attrs?.['data-pull-request-label'])).toEqual([
        'bug',
        'auth',
        'p1',
      ])
      s.expect(Locator.inside(row(12), Locator.attr('data-tip', 'All checks have passed')))
        .toExist()
        .expect(Locator.inside(row(12), Locator.tag('time')))
        .toHaveAttribute('aria-label', 'Updated 2 hours ago')
        .expect(Locator.inside(row(20), Locator.attr('data-pull-request-author')))
        .toHaveAttribute('data-pull-request-author', 'grace')
        .expect(Locator.inside(row(20), Locator.attr('data-pull-request-repository')))
        .toHaveText('octo-org/octo-repo')
    }),
  )

  it.effect('shows one unlabelled list when it shows only the viewer’s own or review-requested pull requests', () =>
    Effect.gen(function* () {
      const s = yield* restoredScene({ involvement: 'authored' })
      s.resolve(ReadPullRequestList, listed(makeListedPage([authoredFailing, authoredReady]), { involvement: 'authored' }))
      expect(namesOf(s, HtmlLocator.role('heading', { level: 2 }))).toEqual([])
      expect(namesOf(s, Locator.inside(HtmlLocator.role('list', { name: 'Pull requests' }), HtmlLocator.role('link')))).toEqual([
        '#12 Ship the login fix',
        '#11 Retry flaky uploads',
      ])
    }),
  )

  it.effect('says what to run when the forge needs a sign-in, and retries', () =>
    Effect.gen(function* () {
      const s = yield* restoredScene()
      s.resolve(ReadPullRequestList, listed(makeSignInRequiredPage()))
        .expect(HtmlLocator.role('heading', { name: 'Sign in to GitHub' }))
        .toExist()
        .expect(Locator.tag('code'))
        .toHaveText('gh auth login --hostname github.com')
        .click(HtmlLocator.role('button', { name: 'Retry' }))
        .expectExact(RefreshPullRequestList)
        .resolve(RefreshPullRequestList, PullRequestListPanelMessage.SucceededRefreshPullRequestList())
        .expectExact(ReadPullRequestList)
        .resolve(ReadPullRequestList, listed(makeListedPage([authoredReady])))
        .expect(HtmlLocator.role('heading', { name: 'Sign in to GitHub' }))
        .toBeAbsent()
    }),
  )

  it.effect('says why the list could not be read, and retries', () =>
    Effect.gen(function* () {
      const s = yield* restoredScene()
      s.resolve(
        ReadPullRequestList,
        PullRequestListPanelMessage.FailedReadPullRequestList({
          args: pullRequestListArgsOf(readPullRequestListParams({})),
          failure: new PullRequestListUnreadable({ message: 'NOTREcode projects unreadable', hint: 'Check the threads plugin.' }),
        }),
      )
        .expect(Locator.inside(HtmlLocator.role('alert'), Locator.attr('data-panel-error-message')))
        .toHaveText('NOTREcode projects unreadable')
        .expect(Locator.inside(HtmlLocator.role('alert'), Locator.attr('data-panel-error-recovery')))
        .toHaveText('Check the threads plugin.')
        .click(HtmlLocator.role('button', { name: 'Retry' }))
        .expectExact(RefreshPullRequestList)
        .resolve(RefreshPullRequestList, PullRequestListPanelMessage.SucceededRefreshPullRequestList())
        .expectExact(ReadPullRequestList)
        .resolve(ReadPullRequestList, listed(makeListedPage([authoredReady])))
        .expect(HtmlLocator.role('alert'))
        .toBeAbsent()
        .expect(HtmlLocator.role('link', { name: '#12 Ship the login fix' }))
        .toExist()
    }),
  )

  it.effect('says there is no project when nothing is in scope', () =>
    Effect.gen(function* () {
      const s = yield* restoredScene()
      s.resolve(ReadPullRequestList, listed(makeListedPage([], { repositories: [] })))
        .expect(Locator.attr('data-pr-empty'))
        .toHaveText(/^No projects/u)
    }),
  )

  it.effect('says when no pull request is open, when filters leave none, and when a search matches none', () =>
    Effect.gen(function* () {
      const none = yield* restoredScene()
      none
        .resolve(ReadPullRequestList, listed(makeListedPage([])))
        .expect(Locator.attr('data-pr-empty'))
        .toHaveText(/^No pull requests/u)

      const filtered = yield* restoredScene({ review: 'approved' })
      filtered
        .resolve(ReadPullRequestList, listed(makeListedPage([]), { review: 'approved' }))
        .expect(Locator.attr('data-pr-empty'))
        .toHaveText(/^Nothing under these filters/u)
        .click(HtmlLocator.role('button', { name: 'Reset filters' }))
        .expectExact(ReadPullRequestList, KeepLastSettings, RememberFocusForRemount)
        .resolve(KeepLastSettings, Component.noop)
        .resolve(RememberFocusForRemount, PullRequestListPanelMessage.CompletedRememberFocusForRemount())
        .emitted(
          IslandEvents.ParamsChanged({
            params: {
              state: 'open',
              involvement: 'all',
              projects: '',
              draft: 'any',
              review: 'any',
              checks: 'any',
              author: '',
              labels: '',
              sort: 'merge-readiness',
              search: '',
            },
          }),
        )
        .resolve(ReadPullRequestList, listed(makeListedPage([])))

      const searched = yield* restoredScene({ search: 'zebra' })
      searched
        .resolve(ReadPullRequestList, listed(makeListedPage([]), { search: 'zebra' }))
        .expect(Locator.attr('data-pr-empty'))
        .toHaveText(/^Nothing matches “zebra”/u)
    }),
  )

  it.effect('shows the turn-on sentence once in place of the empty state with no code host, and no empty-list words', () =>
    Effect.gen(function* () {
      const s = yield* restoredScene()
      s.resolve(ReadPullRequestList, listed(makeListedPage([], { repositories: [], problems: [noCodeHost] })))
        .expect(emptyList)
        .toHaveText(noCodeHostSentence)
        .expect(problemsBanner)
        .toBeAbsent()
        .expect(Locator.text('No pull requests'))
        .toBeAbsent()
        .expect(Locator.text('Nothing is open'))
        .toBeAbsent()
      expect(s.all(Locator.text(noCodeHostSentence, { exact: true }))).toHaveLength(1)
    }),
  )

  it.effect('shows the turn-on sentence with no code host, then reads pull requests after a refresh once a host is on', () =>
    Effect.gen(function* () {
      const s = yield* restoredScene()
      s.resolve(ReadPullRequestList, listed(makeListedPage([], { problems: [noCodeHost] })))
        .expect(emptyList)
        .toHaveText(noCodeHostSentence)
        .click(HtmlLocator.role('button', { name: 'Refresh' }))
        .expectExact(RefreshPullRequestList)
        .resolve(RefreshPullRequestList, PullRequestListPanelMessage.SucceededRefreshPullRequestList())
        .expectExact(ReadPullRequestList)
        .resolve(ReadPullRequestList, listed(makeListedPage([authoredReady])))
        .expect(emptyList)
        .toBeAbsent()
        .expect(HtmlLocator.role('link', { name: '#12 Ship the login fix' }))
        .toExist()
    }),
  )

  it.effect('lists what could not be listed under the rows', () =>
    Effect.gen(function* () {
      const s = yield* restoredScene()
      s.resolve(
        ReadPullRequestList,
        listed(
          makeListedPage([authoredReady], {
            problems: [
              {
                _tag: 'UnsupportedHost',
                repository: makeRepositoryRef({ host: 'gitlab.example', owner: 'team', name: 'app' }),
                projects,
                message: 'No forge serves gitlab.example',
              },
              {
                _tag: 'RepositoryUnreadable',
                project: { path: '/work/notes', name: 'notes' },
                reason: 'no-origin',
                message: 'The project has no origin remote',
              },
            ],
          }),
        ),
      )
      const banner = HtmlLocator.role('complementary', { name: 'Not everything could be listed' })
      s.expect(banner).toExist()
      expect(s.all(Locator.inside(banner, Locator.tag('li'))).map(node => Locator.textOf(node))).toEqual([
        'team/app: No forge serves gitlab.example',
        'notes: The project has no origin remote',
      ])
      s.expect(HtmlLocator.role('link', { name: '#12 Ship the login fix' })).toExist()
    }),
  )

  it.effect('loads more pull requests when the answer says more match', () =>
    Effect.gen(function* () {
      const s = yield* restoredScene()
      s.resolve(ReadPullRequestList, listed(makeListedPage([authoredReady], { hasMore: true })))
        .click(HtmlLocator.role('button', { name: 'Load more pull requests' }))
        .expectExact(ReadMorePullRequests)
        .expect(HtmlLocator.role('button', { name: 'Loading more…' }))
        .toExist()
        .resolve(
          ReadMorePullRequests,
          PullRequestListPanelMessage.SucceededReadMorePullRequests({
            args: pullRequestListArgsOf(readPullRequestListParams({})),
            page: makeListedPage([authoredFailing]),
          }),
        )
        .expect(HtmlLocator.role('button', { name: /Load more/u }))
        .toBeAbsent()
      expect(namesOf(s, rowLinks('Authored'))).toEqual(['#12 Ship the login fix', '#11 Retry flaky uploads'])
    }),
  )

  it.effect('says why more pull requests could not be read, keeps the rows, and loads more again', () =>
    Effect.gen(function* () {
      const s = yield* restoredScene()
      const args = pullRequestListArgsOf(readPullRequestListParams({}))
      s.resolve(ReadPullRequestList, listed(makeListedPage([authoredReady], { hasMore: true })))
        .click(HtmlLocator.role('button', { name: 'Load more pull requests' }))
        .resolve(
          ReadMorePullRequests,
          PullRequestListPanelMessage.FailedReadMorePullRequests({ args, failure: new PullRequestListUnreadable({ message: 'rate limited', hint: null }) }),
        )
        .expect(HtmlLocator.role('alert'))
        .toHaveText('More pull requests could not be read: rate limited')
        .expect(HtmlLocator.role('link', { name: '#12 Ship the login fix' }))
        .toExist()
        .click(HtmlLocator.role('button', { name: 'Retry loading more' }))
        .expectExact(ReadMorePullRequests)
        .resolve(ReadMorePullRequests, PullRequestListPanelMessage.SucceededReadMorePullRequests({ args, page: makeListedPage([authoredFailing]) }))
        .expect(HtmlLocator.role('alert'))
        .toBeAbsent()
      expect(namesOf(s, rowLinks('Authored'))).toEqual(['#12 Ship the login fix', '#11 Retry flaky uploads'])
    }),
  )

  it.effect('shows a failed Load more under the rows with its Retry, keeps the rows and count, then clears it on success', () =>
    Effect.gen(function* () {
      const s = yield* restoredScene()
      const args = pullRequestListArgsOf(readPullRequestListParams({}))
      s.resolve(ReadPullRequestList, listed(makeListedPage([authoredReady, reviewRequested], { hasMore: true })))
        .click(HtmlLocator.role('button', { name: 'Load more pull requests' }))
        .expectExact(ReadMorePullRequests)
        .resolve(
          ReadMorePullRequests,
          PullRequestListPanelMessage.SucceededReadMorePullRequests({ args, page: makeListedPage([], { problems: [requestFailed] }) }),
        )
      const alert = HtmlLocator.role('alert')
      s.expect(alert)
        .toHaveText('More pull requests could not be read: GitHub: GitHub answered 502')
        .expect(Locator.attr('data-pr-problems'))
        .toBeAbsent()
        .expect(HtmlLocator.role('link', { name: '#12 Ship the login fix' }))
        .toExist()
        .expect(HtmlLocator.role('link', { name: '#20 Speed up search' }))
        .toExist()
        .expect(listCount)
        .toHaveText('2')
        .expect(HtmlLocator.role('button', { name: 'Retry loading more' }))
        .toExist()
      const elements = Locator.elements(s.root)
      const alertNode = alert.all(s.root)[0]
      const rowNode = row(12).all(s.root)[0]
      if (alertNode === undefined || rowNode === undefined) {
        throw new Error('expected the alert and the row')
      }
      expect(elements.indexOf(rowNode)).toBeLessThan(elements.indexOf(alertNode))
      s.click(HtmlLocator.role('button', { name: 'Retry loading more' }))
        .expectExact(ReadMorePullRequests)
        .resolve(ReadMorePullRequests, PullRequestListPanelMessage.SucceededReadMorePullRequests({ args, page: makeListedPage([someoneElses]) }))
        .expect(HtmlLocator.role('alert'))
        .toBeAbsent()
        .expect(Locator.attr('data-pr-problems'))
        .toBeAbsent()
        .expect(HtmlLocator.role('link', { name: '#30 Draft the new docs' }))
        .toExist()
        .expect(listCount)
        .toHaveText('3')
    }),
  )

  it.effect('shows the sign-in command under the rows when Load more needs a sign-in', () =>
    Effect.gen(function* () {
      const s = yield* restoredScene()
      const args = pullRequestListArgsOf(readPullRequestListParams({}))
      s.resolve(ReadPullRequestList, listed(makeListedPage([authoredReady], { hasMore: true })))
        .click(HtmlLocator.role('button', { name: 'Load more pull requests' }))
        .expectExact(ReadMorePullRequests)
        .resolve(ReadMorePullRequests, PullRequestListPanelMessage.SucceededReadMorePullRequests({ args, page: makeSignInRequiredPage() }))
      const alert = HtmlLocator.role('alert')
      s.expect(Locator.inside(alert, Locator.attr('data-panel-error-message'))).toHaveText(
        'More pull requests could not be read: GitHub: Nobody is signed in to GitHub with the GitHub CLI.',
      )
      s.expect(Locator.inside(alert, Locator.attr('data-panel-error-recovery'))).toHaveText('Run gh auth login --hostname github.com.')
      s.expect(Locator.inside(alert, Locator.tag('code'))).toHaveText('gh auth login --hostname github.com')
      s.expect(Locator.attr('data-pr-problems'))
        .toBeAbsent()
        .expect(HtmlLocator.role('link', { name: '#12 Ship the login fix' }))
        .toExist()
        .expect(listCount)
        .toHaveText('1')
        .expect(HtmlLocator.role('button', { name: 'Retry loading more' }))
        .toExist()
      const elements = Locator.elements(s.root)
      const alertNode = alert.all(s.root)[0]
      const rowNode = row(12).all(s.root)[0]
      if (alertNode === undefined || rowNode === undefined) {
        throw new Error('expected the alert and the row')
      }
      expect(elements.indexOf(rowNode)).toBeLessThan(elements.indexOf(alertNode))
    }),
  )

  it.effect('shows Sign in to GitHub when an update needs a sign-in and the held page has no rows', () =>
    Effect.gen(function* () {
      const s = yield* restoredScene()
      s.resolve(ReadPullRequestList, listed(makeListedPage([])))
        .click(HtmlLocator.role('button', { name: 'Refresh' }))
        .resolve(RefreshPullRequestList, PullRequestListPanelMessage.SucceededRefreshPullRequestList())
        .expectExact(ReadPullRequestList)
        .resolve(ReadPullRequestList, listed(makeSignInRequiredPage()))
        .expect(HtmlLocator.role('heading', { name: 'Sign in to GitHub' }))
        .toExist()
        .expect(Locator.tag('code'))
        .toHaveText('gh auth login --hostname github.com')
        .expect(HtmlLocator.role('button', { name: 'Retry' }))
        .toExist()
    }),
  )

  it.effect('re-sorts the rows it holds on a sort change, without asking the server, and keeps the sort with the panel', () =>
    Effect.gen(function* () {
      const s = yield* restoredScene()
      s.resolve(ReadPullRequestList, listed(makeListedPage([authoredFailing, authoredReady])))
      s.childEmit(SelectField, 'sort', SelectFieldEvents.Changed({ value: 'recently-updated' }))
      expect(namesOf(s, rowLinks('Authored'))).toEqual(['#11 Retry flaky uploads', '#12 Ship the login fix'])
      s.expectExact(KeepLastSettings, RememberFocusForRemount)
        .resolve(KeepLastSettings, Component.noop)
        .resolve(RememberFocusForRemount, PullRequestListPanelMessage.CompletedRememberFocusForRemount())
        .emitted(
          IslandEvents.ParamsChanged({
            params: {
              state: 'open',
              involvement: 'all',
              projects: '',
              draft: 'any',
              review: 'any',
              checks: 'any',
              author: '',
              labels: '',
              sort: 'recently-updated',
              search: '',
            },
          }),
        )
    }),
  )

  it.effect('picks an author from the loaded pull requests or the forge, applies it at once and hands the focus back', () =>
    Effect.gen(function* () {
      const s = yield* restoredScene()
      s.resolve(ReadPullRequestList, listed(makeListedPage([reviewRequested, someoneElses])))
        .click(HtmlLocator.role('button', { name: 'Author: Any author' }))
        .expectExact(ReadFilterOptions.make({ args: { kind: 'authors', search: '' }, delayMillis: 0 }))
        .expect(inFilterPicker('button', 'Anyone'))
        .toHaveAttribute('aria-pressed', 'true')
        .expect(inFilterPicker('button', 'Me'))
        .toHaveAttribute('aria-pressed', 'false')
        .expect(inFilterPicker('button', /grace/u))
        .toExist()
        .resolve(ReadFilterOptions, foundOptions({ kind: 'authors', search: '' }, { authors: [{ login: 'linus', avatarUrl: '' }] }))
        .click(inFilterPicker('button', /linus/u))
        .expect(Locator.attr('data-pr-filter-picker'))
        .toBeAbsent()
        .expectExact(ReadPullRequestList, KeepLastSettings, RememberFocusForRemount.make({ focus: 'author' }))
        .expect(HtmlLocator.role('button', { name: 'Author: By linus' }))
        .toExist()
        .resolve(KeepLastSettings, Component.noop)
        .resolve(RememberFocusForRemount, PullRequestListPanelMessage.CompletedRememberFocusForRemount())
        .emitted(
          IslandEvents.ParamsChanged({
            params: {
              state: 'open',
              involvement: 'all',
              projects: '',
              draft: 'any',
              review: 'any',
              checks: 'any',
              author: 'linus',
              labels: '',
              sort: 'merge-readiness',
              search: '',
            },
          }),
        )
        .resolve(ReadPullRequestList, listed(makeListedPage([]), { author: 'linus' }))
    }),
  )

  it.effect('ticks labels in the picker, and filters by all of them only once applied', () =>
    Effect.gen(function* () {
      const s = yield* restoredScene()
      s.resolve(ReadPullRequestList, listed(makeListedPage([authoredReady, someoneElses])))
        .click(HtmlLocator.role('button', { name: 'Labels: Any label' }))
        .resolve(ReadFilterOptions, foundOptions({ kind: 'labels', search: '' }, { labels: [{ name: 'area: core', color: '0e8a16' }], truncated: true }))
        .click(inFilterPicker('checkbox', /^bug/u))
        .click(inFilterPicker('checkbox', /^auth/u))
        .expectNone()
        .expect(HtmlLocator.role('link', { name: '#30 Draft the new docs' }))
        .toExist()
        .click(inFilterPicker('button', 'Apply'))
        .expectExact(ReadPullRequestList, KeepLastSettings, RememberFocusForRemount.make({ focus: 'labels' }))
        .expect(HtmlLocator.role('button', { name: 'Labels: auth, bug' }))
        .toExist()
        .expect(HtmlLocator.role('link', { name: '#30 Draft the new docs' }))
        .toBeAbsent()
        .resolve(KeepLastSettings, Component.noop)
        .resolve(RememberFocusForRemount, PullRequestListPanelMessage.CompletedRememberFocusForRemount())
        .emitted(
          IslandEvents.ParamsChanged({
            params: {
              state: 'open',
              involvement: 'all',
              projects: '',
              draft: 'any',
              review: 'any',
              checks: 'any',
              author: '',
              labels: '["auth","bug"]',
              sort: 'merge-readiness',
              search: '',
            },
          }),
        )
        .resolve(ReadPullRequestList, listed(makeListedPage([authoredReady]), { labels: writeLabelsParam(['bug', 'auth']) }))
    }),
  )

  it.effect('ticks projects in the picker without asking the forge, and lists the pull requests of all of them once applied', () =>
    Effect.gen(function* () {
      const known = [...projects, { path: '/work/octo-tools', name: 'octo-tools' }, { path: '/clients/octo-tools', name: 'octo-tools' }]
      const both = writeProjectsParam(['/work/octo-repo', '/clients/octo-tools'])
      const s = yield* restoredScene()
      s.resolve(ReadPullRequestList, listed(makeListedPage([authoredReady])))
        .click(HtmlLocator.role('button', { name: 'Projects: Every project' }))
        .expectExact(ReadProjects)
        .resolve(ReadProjects, PullRequestListPanelMessage.SucceededReadProjects({ found: { projects: known, workingFolders: [] } }))
        .expect(inFilterPicker('button', 'Clear'))
        .toBeAbsent()
        .click(inFilterPicker('checkbox', /^octo-repo/u))
        .type(inFilterPicker('searchbox', 'Search projects'), 'clients')
        .click(inFilterPicker('checkbox', /clients/u))
        .expectNone()
        .expect(inFilterPicker('checkbox', /^octo-repo/u))
        .toBeChecked()
        .click(inFilterPicker('button', 'Apply'))
        .expectExact(ReadPullRequestList, KeepLastSettings, RememberFocusForRemount.make({ focus: 'projects' }))
        .expect(HtmlLocator.role('button', { name: 'Projects: octo-tools (/clients/octo-tools), octo-repo' }))
        .toHaveText('2 projects')
        .resolve(KeepLastSettings, Component.noop)
        .resolve(RememberFocusForRemount, PullRequestListPanelMessage.CompletedRememberFocusForRemount())
        .emitted(paramsKept({ projects: both }))
        .resolve(ReadPullRequestList, listed(makeListedPage([authoredReady]), { projects: both }))
    }),
  )

  it.effect('shows the real project for settings that hold a working folder of it, in the button, the rows and the ticks', () =>
    Effect.gen(function* () {
      const held = writeProjectsParam(['/threads/thread-1', '/work/octo-repo'])
      const found = { projects, workingFolders: [{ path: '/threads/thread-1', project: '/work/octo-repo' }] }
      const s = yield* mainAreaScene
      s.resolve(ReadPanelParams, paramsRead({ projects: held }))
        .expectMount(RestoreFocusAfterRemount({}))
        .resolve(RecallPullRequestList, PullRequestListPanelMessage.CompletedRecallPullRequestList({ recalled: null, stale: true }))
        .resolve(ReadPullRequestList, listed(makeListedPage([authoredReady]), { projects: held }))
        .click(HtmlLocator.role('button', { name: 'Projects: thread-1, octo-repo' }))
        .resolve(ReadProjects, PullRequestListPanelMessage.SucceededReadProjects({ found }))
        .expectNone()
        .expect(HtmlLocator.role('button', { name: 'Projects: octo-repo' }))
        .toHaveText('octo-repo')
        .expect(emptyList)
        .toBeAbsent()
        .expect(inFilterPicker('checkbox', /thread-1|No longer/u))
        .toBeAbsent()
        .expect(inFilterPicker('checkbox', /^octo-repo/u))
        .toBeChecked()
        .click(inFilterPicker('button', 'Apply'))
        .expect(HtmlLocator.role('button', { name: 'Projects: octo-repo' }))
        .toHaveText('octo-repo')
        .resolve(KeepLastSettings, Component.noop)
        .resolve(RememberFocusForRemount, PullRequestListPanelMessage.CompletedRememberFocusForRemount())
        .emitted(paramsKept({ projects: octoRepoOnly }))
        .resolve(ReadPullRequestList, listed(makeListedPage([authoredReady]), { projects: octoRepoOnly }))
    }),
  )

  it.effect('says nothing matches, not that the project is gone, for a working folder of a project without pull requests', () =>
    Effect.gen(function* () {
      const held = { project: '/threads/thread-1' }
      const s = yield* mainAreaScene
      s.resolve(ReadPanelParams, paramsRead(held))
        .expectMount(RestoreFocusAfterRemount({}))
        .resolve(RecallPullRequestList, PullRequestListPanelMessage.CompletedRecallPullRequestList({ recalled: null, stale: true }))
        .resolve(
          ReadProjects,
          PullRequestListPanelMessage.SucceededReadProjects({
            found: { projects, workingFolders: [{ path: '/threads/thread-1', project: '/work/octo-repo' }] },
          }),
        )
        .resolve(ReadPullRequestList, listed(makeListedPage([]), held))
        .expect(emptyList)
        .toHaveText(/^Nothing under these filters/u)
    }),
  )

  it.effect('unticks every project at once, a ticked one that left NOTREcode included', () =>
    Effect.gen(function* () {
      const ticked = writeProjectsParam(['/work/octo-repo', '/work/gone'])
      const s = yield* restoredScene({ projects: ticked })
      s.resolve(ReadPullRequestList, listed(makeListedPage([authoredReady]), { projects: ticked }))
        .click(HtmlLocator.role('button', { name: 'Projects: gone, octo-repo' }))
        .resolve(ReadProjects, PullRequestListPanelMessage.SucceededReadProjects({ found: { projects, workingFolders: [] } }))
        .expect(inFilterPicker('checkbox', /^gone.*No longer in NOTREcode/u))
        .toBeChecked()
        .click(inFilterPicker('button', 'Clear'))
        .expect(inFilterPicker('button', 'Clear'))
        .toBeAbsent()
        .click(inFilterPicker('button', 'Apply'))
        .expect(HtmlLocator.role('button', { name: 'Projects: Every project' }))
        .toHaveText('Every project')
        .resolve(KeepLastSettings, Component.noop)
        .resolve(RememberFocusForRemount, PullRequestListPanelMessage.CompletedRememberFocusForRemount())
        .emitted(paramsKept({}))
        .resolve(ReadPullRequestList, listed(makeListedPage([authoredReady])))
    }),
  )

  it.effect('says why the projects could not be read, and marks none of them as gone', () =>
    Effect.gen(function* () {
      const s = yield* mainAreaScene
      s.resolve(ReadPanelParams, paramsRead({ projects: octoRepoOnly }))
        .expectMount(RestoreFocusAfterRemount({}))
        .resolve(RecallPullRequestList, PullRequestListPanelMessage.CompletedRecallPullRequestList({ recalled: null, stale: true }))
        .resolve(ReadPullRequestList, listed(makeListedPage([authoredReady]), { projects: octoRepoOnly }))
        .click(HtmlLocator.role('button', { name: 'Projects: octo-repo' }))
        .resolve(ReadProjects, PullRequestListPanelMessage.FailedReadProjects({ failure: new ProjectListUnreadable({ message: 'server away' }) }))
        .expect(Locator.attr('data-pr-filter-picker'))
        .toHaveText(/The projects could not be read: server away/u)
        .expect(inFilterPicker('checkbox', /No longer/u))
        .toBeAbsent()
        .expect(inFilterPicker('checkbox', /^octo-repo/u))
        .toBeChecked()
    }),
  )

  it.effect('names the projects that left NOTREcode when none of those ticked remains, and gets out of it', () =>
    Effect.gen(function* () {
      const nothing = makeListedPage([], { repositories: [] })
      const one = writeProjectsParam(['/work/gone'])
      const alone = yield* restoredScene({ projects: one })
      alone
        .resolve(ReadPullRequestList, listed(nothing, { projects: one }))
        .expect(emptyList)
        .toHaveText(/^This project is no longer in NOTREcode.*\/work\/gone/u)

      const several = writeProjectsParam(['/work/gone', '/work/left'])
      const s = yield* restoredScene({ projects: several, search: 'login' })
      s.resolve(ReadPullRequestList, listed(nothing, { projects: several, search: 'login' }))
        .expect(emptyList)
        .toHaveText(/^These projects are no longer in NOTREcode.*\/work\/gone, \/work\/left/u)
        .click(HtmlLocator.role('button', { name: 'Show every project' }))
        .expectExact(ReadPullRequestList, KeepLastSettings, RememberFocusForRemount.make({ focus: 'projects' }))
        .resolve(KeepLastSettings, Component.noop)
        .resolve(RememberFocusForRemount, PullRequestListPanelMessage.CompletedRememberFocusForRemount())
        .emitted(paramsKept({ search: 'login' }))
        .resolve(ReadPullRequestList, listed(makeListedPage([authoredReady]), { search: 'login' }))
        .expect(emptyList)
        .toBeAbsent()
    }),
  )

  it.effect('lists the projects that remain when a ticked one left NOTREcode, and says so once nothing is listed', () =>
    Effect.gen(function* () {
      const ticked = writeProjectsParam(['/work/gone', '/work/octo-repo'])
      const s = yield* restoredScene({ projects: ticked })
      s.resolve(ReadPullRequestList, listed(makeListedPage([authoredReady]), { projects: ticked }))
        .expect(HtmlLocator.role('link', { name: '#12 Ship the login fix' }))
        .toExist()
        .click(HtmlLocator.role('button', { name: 'Refresh' }))
        .resolve(RefreshPullRequestList, PullRequestListPanelMessage.SucceededRefreshPullRequestList())
        .resolve(ReadPullRequestList, listed(makeListedPage([]), { projects: ticked }))
        .expect(emptyList)
        .toHaveText(/^Nothing under these filters.*No longer in NOTREcode: \/work\/gone\./u)

      const searched = yield* restoredScene({ projects: ticked, search: 'zebra' })
      searched
        .resolve(ReadPullRequestList, listed(makeListedPage([]), { projects: ticked, search: 'zebra' }))
        .expect(emptyList)
        .toHaveText(/^Nothing matches “zebra”.*No longer in NOTREcode: \/work\/gone\./u)
    }),
  )

  it.effect('loads more pull requests of the ticked projects', () =>
    Effect.gen(function* () {
      const ticked = writeProjectsParam(['/work/octo-repo', '/work/octo-tools'])
      const args = pullRequestListArgsOf(readPullRequestListParams({ projects: ticked }))
      const s = yield* restoredScene({ projects: ticked })
      s.resolve(ReadPullRequestList, listed(makeListedPage([authoredReady], { hasMore: true }), { projects: ticked }))
        .click(HtmlLocator.role('button', { name: 'Load more pull requests' }))
        .expectExact(ReadMorePullRequests.make({ args: { ...args, projects: ['/work/octo-repo', '/work/octo-tools'] }, cursor: { 'github.com': '1' } }))
        .resolve(ReadMorePullRequests, PullRequestListPanelMessage.SucceededReadMorePullRequests({ args, page: makeListedPage([authoredFailing]) }))
      expect(namesOf(s, rowLinks('Authored'))).toEqual(['#12 Ship the login fix', '#11 Retry flaky uploads'])
    }),
  )

  it.effect('drops the ticked labels when the picker is cancelled', () =>
    Effect.gen(function* () {
      const s = yield* restoredScene()
      s.resolve(ReadPullRequestList, listed(makeListedPage([authoredReady])))
        .click(HtmlLocator.role('button', { name: 'Labels: Any label' }))
        .resolve(ReadFilterOptions, foundOptions({ kind: 'labels', search: '' }, {}))
        .click(inFilterPicker('checkbox', /^bug/u))
        .click(inFilterPicker('button', 'Cancel'))
        .expectNone()
        .expect(Locator.attr('data-pr-filter-picker'))
        .toBeAbsent()
        .expect(HtmlLocator.role('button', { name: 'Labels: Any label' }))
        .toExist()
    }),
  )

  it.effect('searches the forge once typing stops, and keeps the loaded choices when it cannot answer', () =>
    Effect.gen(function* () {
      const s = yield* restoredScene({ projects: octoRepoOnly })
      const args = { kind: 'authors', projects: ['/work/octo-repo'], search: 'gr' } as const
      s.resolve(ReadPullRequestList, listed(makeListedPage([reviewRequested, someoneElses]), { projects: octoRepoOnly }))
        .click(HtmlLocator.role('button', { name: 'Author: Any author' }))
        .resolve(ReadFilterOptions, foundOptions({ ...args, search: '' }, {}))
        .type(inFilterPicker('searchbox', 'Search authors'), 'Gr')
        .expectExact(ReadFilterOptions.make({ args, delayMillis: 250 }))
        .resolve(
          ReadFilterOptions,
          PullRequestListPanelMessage.FailedReadFilterOptions({ args, failure: new PullRequestListUnreadable({ message: 'server away', hint: null }) }),
        )
        .expect(Locator.attr('data-pr-filter-picker'))
        .toHaveText(/More authors could not be read: server away/u)
        .expect(inFilterPicker('button', /grace/u))
        .toExist()
        .expect(inFilterPicker('button', /someone-else/u))
        .toBeAbsent()
    }),
  )

  it.effect('puts what blocks the viewer’s own pull requests first when sorted by Blocked on me', () =>
    Effect.gen(function* () {
      const s = yield* restoredScene({ sort: 'blocked-on-me' })
      s.resolve(ReadPullRequestList, listed(makeListedPage([authoredReady, reviewRequested, authoredFailing]), { sort: 'blocked-on-me' }))
      expect(namesOf(s, rowLinks('Authored'))).toEqual(['#11 Retry flaky uploads', '#12 Ship the login fix'])
      expect(namesOf(s, rowLinks('Review requested'))).toEqual(['#20 Speed up search'])
    }),
  )

  it.effect('asks for another state from its segment, loading until the answer arrives', () =>
    Effect.gen(function* () {
      const s = yield* restoredScene()
      s.resolve(ReadPullRequestList, listed(makeListedPage([authoredReady])))
        .click(Locator.inside(HtmlLocator.role('group', { name: 'State' }), HtmlLocator.role('button', { name: 'Merged' })))
        .expect(Locator.inside(HtmlLocator.role('group', { name: 'State' }), HtmlLocator.role('button', { name: 'Merged' })))
        .toHaveAttribute('aria-pressed', 'true')
        .expect(loadingRows)
        .toExist()
        .expectExact(ReadPullRequestList, KeepLastSettings, RememberFocusForRemount)
        .resolve(KeepLastSettings, Component.noop)
        .resolve(RememberFocusForRemount, PullRequestListPanelMessage.CompletedRememberFocusForRemount())
        .emitted(
          IslandEvents.ParamsChanged({
            params: {
              state: 'merged',
              involvement: 'all',
              projects: '',
              draft: 'any',
              review: 'any',
              checks: 'any',
              author: '',
              labels: '',
              sort: 'merge-readiness',
              search: '',
            },
          }),
        )
        .resolve(ReadPullRequestList, listed(makeListedPage([]), { state: 'merged' }))
        .expect(Locator.attr('data-pr-list'))
        .toHaveAttribute('aria-busy', 'false')
    }),
  )

  it.effect('matches the rows it holds as the search is typed, while the server is asked once typing stops', () =>
    Effect.gen(function* () {
      const s = yield* restoredScene()
      s.resolve(ReadPullRequestList, listed(makeListedPage([authoredFailing, authoredReady, reviewRequested])))
        .type(HtmlLocator.role('searchbox', { name: 'Search pull requests' }), 'login')
        .resolve(KeepLastSettings, Component.noop)
        .expectExact(ReadPullRequestList)
        .expect(HtmlLocator.role('searchbox', { name: 'Search pull requests' }))
        .toHaveValue('login')
      expect(namesOf(s, HtmlLocator.role('link'))).toEqual(['#12 Ship the login fix'])
      expect(s.pending[0]?.command.args).toMatchObject({ delayMillis: 250 })
      s.expect(Locator.attr('data-pr-list'))
        .toHaveAttribute('aria-busy', 'true')
        .resolve(ReadPullRequestList, listed(makeListedPage([authoredReady]), { search: 'login' }))
        .expect(Locator.attr('data-pr-list'))
        .toHaveAttribute('aria-busy', 'false')
    }),
  )

  it.effect('refreshes from the header, busy until the refresh ends, and says when it failed', () =>
    Effect.gen(function* () {
      const s = yield* restoredScene()
      s.resolve(ReadPullRequestList, listed(makeListedPage([authoredReady])))
        .click(HtmlLocator.role('button', { name: 'Refresh' }))
        .expectExact(RefreshPullRequestList)
        .expect(HtmlLocator.role('button', { name: 'Refreshing…' }))
        .toHaveAttribute('aria-busy', 'true')
        .resolve(RefreshPullRequestList, PullRequestListPanelMessage.FailedRefreshPullRequestList({ message: 'the connection dropped' }))
        .expect(HtmlLocator.role('alert'))
        .toHaveText('Refresh failed: the connection dropped')
        .expect(HtmlLocator.role('button', { name: 'Refresh' }))
        .toHaveAttribute('aria-busy', 'false')
        .expectExact(ReadPullRequestList)
        .resolve(ReadPullRequestList, listed(makeListedPage([authoredReady])))
    }),
  )

  it.effect('opens the Pull request panel beside the list on a plain press of a row', () =>
    Effect.gen(function* () {
      const s = yield* restoredScene()
      s.resolve(ReadPullRequestList, listed(makeListedPage([authoredReady])))
        .click(HtmlLocator.role('link', { name: '#12 Ship the login fix' }))
        .emitted(
          IslandEvents.OpenPanel({
            kind: 'pr-cockpit.pull-request',
            params: { pullRequest: 'github.com/octo-org/octo-repo#12', host: 'github.com', repository: 'octo-org/octo-repo', number: '12' },
            beside: true,
            besideSameKind: true,
          }),
        )
      expect(s.defaultPrevented).toBe(true)
    }),
  )

  it.effect('leaves a modifier click to the link, so the forge’s page opens in a new tab', () =>
    Effect.gen(function* () {
      const s = yield* restoredScene()
      s.resolve(ReadPullRequestList, listed(makeListedPage([authoredReady])))
      for (const modifier of ['ctrl', 'meta', 'shift', 'alt'] as const) {
        s.fire(HtmlLocator.role('link', { name: '#12 Ship the login fix' }), 'click', {
          button: 0,
          x: 0,
          y: 0,
          shift: false,
          ctrl: false,
          alt: false,
          meta: false,
          pointerType: 'mouse',
          [modifier]: true,
        }).expectIgnored()
        expect(s.defaultPrevented).toBe(false)
      }
      s.expect(HtmlLocator.role('link', { name: '#12 Ship the login fix' })).toHaveAttribute('href', 'https://github.com/octo-org/octo-repo/pull/12')
    }),
  )
})

const rowBranches = Locator.inside(row(7), Locator.attr('data-pr-branches'))

const sceneListingRow = (overrides: Parameters<typeof makePullRequestListEntry>[0]) =>
  Effect.map(restoredScene(), s =>
    s.resolve(ReadPullRequestList, listed(makeListedPage([makePullRequestListEntry({ number: 7, title: 'Add the merge queue', ...overrides })]))),
  )

describe('PullRequestListPanel branches of each row', () => {
  it.effect('shows the base and the head of a branch of the repository, of a fork and of a deleted account', () =>
    Effect.gen(function* () {
      const cases = [
        { head: {}, text: 'main ← merge-queue', name: 'Merging merge-queue into main' },
        {
          head: { isCrossRepository: true, headRepositoryOwner: 'grace' },
          text: 'main ← grace:merge-queue',
          name: 'Merging grace:merge-queue into main',
        },
        {
          head: { isCrossRepository: true, headRepositoryOwner: null },
          text: 'main ← merge-queue',
          name: 'Merging merge-queue from a deleted account into main',
        },
      ]
      for (const { head, text, name } of cases) {
        const s = yield* sceneListingRow({ headBranch: 'merge-queue', ...head })
        s.expect(rowBranches)
          .toHaveText(text)
          .expect(rowBranches)
          .toHaveAttribute('data-tip', text)
          .expect(Locator.inside(row(7), HtmlLocator.role('img', { name })))
          .toExist()
      }
    }),
  )

  it.effect('ends each row with its branches, then its time, after the labels', () =>
    Effect.gen(function* () {
      const s = yield* sceneListingRow({ headBranch: 'merge-queue', labels: [{ name: 'feature', color: 'a2eeef' }], updatedAt: '2026-12-13T10:00:00Z' })
      s.expect(row(7)).toHaveText(/octo-org\/octo-repofeaturemain ← merge-queue2h$/u)
    }),
  )

  it.effect('draws no branches when the base or the head has no name', () =>
    Effect.gen(function* () {
      for (const missing of [{ headBranch: '' }, { baseBranch: '' }]) {
        const s = yield* sceneListingRow(missing)
        s.expect(row(7)).toExist().expect(rowBranches).toBeAbsent()
      }
    }),
  )

  it.effect('keeps both long names apart, and whole in the tooltip and the accessible name', () =>
    Effect.gen(function* () {
      const baseBranch = `release/${'b'.repeat(120)}`
      const headBranch = `feat/${'h'.repeat(120)}`
      const s = yield* sceneListingRow({ baseBranch, headBranch, isCrossRepository: true, headRepositoryOwner: 'grace' })
      s.expect(Locator.inside(rowBranches, Locator.attr('data-pr-base-branch')))
        .toHaveText(baseBranch)
        .expect(Locator.inside(rowBranches, Locator.attr('data-pr-head-branch')))
        .toHaveText(`grace:${headBranch}`)
        .expect(rowBranches)
        .toHaveAttribute('data-tip', `${baseBranch} ← grace:${headBranch}`)
        .expect(rowBranches)
        .toHaveAttribute('aria-label', `Merging grace:${headBranch} into ${baseBranch}`)
    }),
  )

  it.effect('opens the pull request on a plain click on its branches, and not on a modifier click', () =>
    Effect.gen(function* () {
      const s = yield* sceneListingRow({})
      const plain = { button: 0, x: 0, y: 0, shift: false, ctrl: false, alt: false, meta: false, pointerType: 'mouse' }
      s.fire(rowBranches, 'click', { ...plain, meta: true }).expectIgnored()
      s.fire(rowBranches, 'click', plain).emitted(
        IslandEvents.OpenPanel({
          kind: 'pr-cockpit.pull-request',
          params: { pullRequest: 'github.com/octo-org/octo-repo#7', host: 'github.com', repository: 'octo-org/octo-repo', number: '7' },
          beside: true,
          besideSameKind: true,
        }),
      )
    }),
  )
})
