import '../../support/no-network.ts'
import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { IslandEvents } from '@notrecode/web-plugin'
import { describe, expect, it } from '@effect/vitest'
import { Effect } from 'effect'
import { ForgeHost } from '../../../src/domain/forge-repository.ts'
import {
  FIXTURE_HEAD_SHA,
  makePullRequestActivity,
  makePullRequestCheck,
  makePullRequestDetail,
  makePullRequestTarget,
} from '../../support/pull-request-fixtures.ts'
import type { PullRequestDetailOverrides } from '../../support/pull-request-fixtures.ts'
import { PullRequestActivityUnreadable } from '../../../src/ui/queries/get-pull-request-activity.ts'
import { PullRequestDetailUnreadable } from '../../../src/ui/queries/get-pull-request-detail.ts'
import {
  makeChecksOutcomePage,
  makeDetailOutcomePage,
  makeFoundChecksPage,
  makeFoundDetailPage,
  settleActivityRead,
  settleDetailReads,
  settleDraftsRestored,
} from '../../support/ui/pull-request-detail-pages.ts'
import { PAGE_RECEIVED_AT } from '../../support/ui/pull-request-list-pages.ts'
import {
  CopyPullRequestLink,
  PullRequestDetailPanel,
  ReadPullRequestActivity,
  ReadPullRequestChecks,
  ReadPullRequestDetail,
  ReadPullRequestLinkedThreads,
  ReadPullRequestPanelParams,
  RefreshPullRequest,
} from '../../../src/ui/pull-request-detail/pull-request-detail-panel.ts'
import { PullRequestDetailPanelMessage } from '../../../src/ui/pull-request-detail/pull-request-detail-panel-message.ts'
import { writePullRequestPanelParams } from '../../../src/ui/pull-request-detail/pull-request-panel-params.ts'

const target = makePullRequestTarget(7)

const detailOf = (overrides: PullRequestDetailOverrides = {}) =>
  makePullRequestDetail({
    number: 7,
    title: 'Add the merge queue',
    author: { login: 'grace', avatarUrl: 'https://avatars.example/grace' },
    headBranch: 'merge-queue',
    baseBranch: 'main',
    isCrossRepository: true,
    headRepositoryOwner: 'grace',
    changeSize: { additions: 120, deletions: 8, changedFiles: 5 },
    updatedAt: '2026-12-13T10:00:00Z',
    ...overrides,
  })

const restoredScene = (params: Readonly<Record<string, string>> = writePullRequestPanelParams(target)) =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(PullRequestDetailPanel, {})

    return s.resolve(ReadPullRequestPanelParams, PullRequestDetailPanelMessage.CompletedReadPullRequestPanelParams({ params }))
  })

const foundScene = (detail = detailOf(), checks: Parameters<typeof makeFoundChecksPage>[0] = [], checksHead?: string) =>
  Effect.gen(function* () {
    const s = yield* restoredScene()

    return settleDetailReads(s, { detail: makeFoundDetailPage(detail), checks: makeFoundChecksPage(checks, checksHead) })
  })

const namesOf = (s: { readonly root: Locator.Node; all(locator: Locator.Locator): ReadonlyArray<Locator.Node> }, locator: Locator.Locator) =>
  s.all(locator).map(node => HtmlLocator.nameOf(s.root, node))

const section = (name: string) => HtmlLocator.role('region', { name })
const button = (name: string | RegExp) => HtmlLocator.role('button', { name })

const description = Locator.attr('data-pr-description')

const descriptionTextOf = (s: { all(locator: Locator.Locator): ReadonlyArray<Locator.Node> }) =>
  s
    .all(description)
    .map(node => Locator.textOf(node))
    .join('')

describe('PullRequestDetailPanel scene', () => {
  it.effect('shows a skeleton until the params are read and the pull request arrives', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(PullRequestDetailPanel, {})
      s.expect(HtmlLocator.role('status', { name: 'Loading the pull request' })).toExist()
      s.resolve(ReadPullRequestPanelParams, PullRequestDetailPanelMessage.CompletedReadPullRequestPanelParams({ params: writePullRequestPanelParams(target) }))
        .expect(HtmlLocator.role('status', { name: 'Loading the pull request' }))
        .toExist()
      settleDetailReads(s, { detail: makeFoundDetailPage(detailOf()) })
        .expect(HtmlLocator.role('heading', { level: 1 }))
        .toHaveText('Add the merge queue')
    }),
  )

  it.effect('heads the panel with the title, then the repository, #number, state, author, update, branches and size', () =>
    Effect.gen(function* () {
      const s = yield* foundScene()

      s.expect(HtmlLocator.role('heading', { level: 1 }))
        .toHaveText('Add the merge queue')
        .expect(Locator.inside(Locator.attr('data-panel-header'), HtmlLocator.role('img', { name: 'Open' })))
        .toExist()
        .expect(Locator.attr('data-pr-repository'))
        .toHaveText('octo-org/octo-repo')
        .expect(Locator.attr('data-pr-number'))
        .toHaveText('#7')
        .expect(Locator.attr('data-pr-state'))
        .toHaveText('Open')
        .expect(Locator.inside(Locator.attr('data-pr-facts'), Locator.attr('data-pull-request-author')))
        .toHaveText('ggrace')
        .expect(Locator.inside(Locator.attr('data-pr-facts'), Locator.tag('time')))
        .toHaveAttribute('aria-label', 'Updated 2 hours ago')
        .expect(Locator.attr('data-pr-branches'))
        .toHaveText('main ← grace:merge-queue')
        .expect(HtmlLocator.role('img', { name: 'Merging grace:merge-queue into main' }))
        .toExist()
        .expect(Locator.attr('data-pr-files-changed'))
        .toHaveText('5 files changed')
        .expect(HtmlLocator.role('img', { name: '120 additions, 8 deletions' }))
        .toExist()
    }),
  )

  it.effect('lists the sections of the summary, and links to the forge', () =>
    Effect.gen(function* () {
      const s = yield* foundScene()

      expect(namesOf(s, HtmlLocator.role('heading', { level: 2 }))).toEqual(['Description', 'Labels', 'Checks', 'Comments'])
      expect(s.all(Locator.attr('data-pr-section')).map(node => node.attrs?.['data-pr-section'])).toEqual([
        'reviewers',
        'description',
        'labels',
        'checks',
        'comments',
      ])
      s.expect(HtmlLocator.role('link', { name: 'Open on GitHub' }))
        .toHaveAttribute('href', 'https://github.com/octo-org/octo-repo/pull/7')
        .expect(HtmlLocator.role('link', { name: 'Open on GitHub' }))
        .toHaveAttribute('target', '_blank')
        .expect(HtmlLocator.role('button', { name: 'Copy link' }))
        .toExist()
        .expect(HtmlLocator.role('button', { name: 'Refresh' }))
        .toExist()
    }),
  )

  it.effect('draws the description’s Markdown: headings under the panel’s own, lists, tasks, code, tables and links', () =>
    Effect.gen(function* () {
      const body = [
        '## Summary',
        'Queues **merges** with `queue()`.',
        'See https://ci.example/runs/9.',
        '',
        '- [x] Tested',
        '- [ ] Documented, see [the guide][guide]',
        '',
        '```ts',
        'const a = 1',
        '```',
        '',
        '| File | Lines |',
        '| --- | ---: |',
        '| queue.ts | 12 |',
        '',
        '[guide]: ../blob/main/GUIDE.md',
      ].join('\n')
      const s = yield* foundScene(detailOf({ body }))

      expect(namesOf(s, Locator.inside(description, HtmlLocator.role('heading', { level: 4 })))).toEqual(['Summary'])
      s.expect(Locator.inside(description, Locator.tag('strong'))).toHaveText('merges')
      s.expect(Locator.inside(Locator.inside(description, Locator.tag('p')), Locator.tag('code'))).toHaveText('queue()')
      expect(s.all(Locator.inside(Locator.inside(description, Locator.tag('p')), Locator.tag('br')))).toHaveLength(1)
      s.expect(Locator.inside(description, Locator.tag('pre'))).toHaveText('const a = 1')
      expect(namesOf(s, Locator.inside(description, HtmlLocator.role('checkbox')))).toEqual(['Toggle task', 'Toggle task'])
      expect(s.all(Locator.inside(description, Locator.tag('th'))).map(node => Locator.textOf(node))).toEqual(['File', 'Lines'])
      expect(s.all(Locator.inside(description, Locator.tag('td'))).map(node => Locator.textOf(node))).toEqual(['queue.ts', '12'])
      s.expect(Locator.inside(description, HtmlLocator.role('link', { name: 'https://ci.example/runs/9' })))
        .toHaveAttribute('href', 'https://ci.example/runs/9')
        .expect(Locator.inside(description, HtmlLocator.role('link', { name: 'the guide' })))
        .toHaveAttribute('href', 'https://github.com/octo-org/octo-repo/blob/main/GUIDE.md')
        .expect(Locator.inside(description, HtmlLocator.role('link', { name: 'the guide' })))
        .toHaveAttribute('target', '_blank')

      const empty = yield* foundScene(detailOf({ body: '  ' }))
      empty.expect(Locator.inside(section('Description'), Locator.tag('p'))).toHaveText('No description provided.')
    }),
  )

  it.effect('draws the HTML a description holds: details and links, without the template’s comments', () =>
    Effect.gen(function* () {
      const body = [
        '<!-- Describe your change -->',
        '<img width="400" alt="The queue" src="https://github.com/user-attachments/assets/1" />',
        '',
        '<details>',
        '<summary>Release notes</summary>',
        '<ul><li><a href="https://example.com/1.2">1.2</a> is out</li></ul>',
        '',
        '**Full** changelog',
        '</details>',
      ].join('\n')
      const s = yield* foundScene(detailOf({ body }))

      expect(descriptionTextOf(s)).not.toContain('Describe your change')
      s.expect(Locator.inside(Locator.inside(description, Locator.tag('details')), Locator.tag('summary')))
        .toHaveText('Release notes')
        .expect(Locator.inside(Locator.inside(description, Locator.tag('details')), Locator.tag('strong')))
        .toHaveText('Full')
        .expect(Locator.inside(Locator.inside(description, Locator.tag('li')), HtmlLocator.role('link', { name: '1.2' })))
        .toHaveAttribute('href', 'https://example.com/1.2')
    }),
  )

  it.effect('never runs what a description holds: no script, handler, style, frame or unsafe address', () =>
    Effect.gen(function* () {
      const body = [
        'Safe <img src="x.png" onerror="alert(1)" style="position:fixed"> text',
        '',
        '<script>alert(2)</script><iframe src="https://evil.example"></iframe><style>* { display: none }</style>',
        '',
        '[one](javascript:alert(3)) <a href="java&#10;script:alert(4)" onclick="alert(5)">two</a> ![three](data:text/html,x)',
        '',
        '<form action="https://evil.example"><input type="password" name="token"><button>four</button></form>',
      ].join('\n')
      const s = yield* foundScene(detailOf({ body }))

      for (const tag of ['script', 'iframe', 'style', 'form', 'button']) {
        expect(s.all(Locator.inside(description, Locator.tag(tag)))).toEqual([])
      }
      for (const attribute of ['onerror', 'onclick', 'style']) {
        expect(s.all(Locator.inside(description, Locator.attr(attribute)))).toEqual([])
      }
      expect(descriptionTextOf(s)).not.toContain('alert')
      s.expect(Locator.inside(description, Locator.tag('input'))).toHaveAttribute('type', 'checkbox')
      expect(namesOf(s, Locator.inside(description, HtmlLocator.role('link')))).toEqual([])
      expect(descriptionTextOf(s)).toContain('one two three')
    }),
  )

  it.effect('shows a description nested too deep to parse as it was written', () =>
    Effect.gen(function* () {
      const body = `${'<div>'.repeat(13_000)}deep`
      const s = yield* foundScene(detailOf({ body }))
      s.expect(description).toHaveText(body)

      const nested = yield* foundScene(detailOf({ body: `${'> '.repeat(500)}deep` }))
      expect(descriptionTextOf(nested)).toContain('deep')
    }),
  )

  it.effect('shows the reviewers on one line first in the summary, teams by name, each state, and None when nobody is asked', () =>
    Effect.gen(function* () {
      const s = yield* foundScene(
        detailOf({
          reviewers: [
            { login: 'linus', kind: 'person', state: 'pending-request', commitSha: null },
            { login: 'octo-org/reviewers', kind: 'team', state: 'pending-request', commitSha: null },
            { login: 'ada', kind: 'person', state: 'approved', commitSha: FIXTURE_HEAD_SHA },
            { login: 'barbara', kind: 'person', state: 'changes-requested', commitSha: FIXTURE_HEAD_SHA },
            { login: 'copilot', kind: 'person', state: 'commented', commitSha: null },
          ],
        }),
      )

      expect(s.all(Locator.inside(section('Reviewers'), Locator.tag('li'))).map(node => Locator.textOf(node))).toEqual([
        'bbarbaraChanges requested',
        'aadaApproved',
        'ccopilotCommented',
        'llinusReview requested',
        'octo-org/reviewersReview requested',
      ])
      expect(s.all(Locator.inside(section('Reviewers'), Locator.tag('li'))).map(node => node.attrs?.['data-pr-reviewer'])).toEqual([
        'barbara',
        'ada',
        'copilot',
        'linus',
        'octo-org/reviewers',
      ])
      expect(s.all(Locator.inside(section('Reviewers'), Locator.attr('data-reviewer-state'))).map(node => node.attrs?.['data-reviewer-state'])).toEqual([
        'changes-requested',
        'approved',
        'commented',
        'pending-request',
        'pending-request',
      ])
      expect(s.all(Locator.inside(section('Reviewers'), HtmlLocator.role('img'))).map(node => HtmlLocator.nameOf(s.root, node))).toEqual([
        'Changes requested',
        'Approved',
        'Commented',
        'Review requested',
        'Review requested',
      ])
      expect(s.all(Locator.inside(section('Reviewers'), HtmlLocator.role('img'))).map(node => node.attrs?.['data-tip'])).toEqual([
        'Changes requested',
        'Approved',
        'Commented',
        'Review requested',
        'Review requested',
      ])
      const touchWords = s.all(Locator.inside(section('Reviewers'), Locator.attr('data-pr-reviewer-state-words')))
      expect(touchWords.map(node => Locator.textOf(node))).toEqual(['Changes requested', 'Approved', 'Commented', 'Review requested', 'Review requested'])
      expect(touchWords.every(node => node.attrs?.['aria-hidden'] === 'true')).toBe(true)
      s.expect(Locator.inside(section('Reviewers'), Locator.attr('data-pr-team'))).toHaveText('octo-org/reviewers')

      const none = yield* foundScene(detailOf())
      none.expect(Locator.inside(section('Reviewers'), Locator.text('None', { exact: true }))).toExist()
      none.expect(Locator.inside(section('Reviewers'), Locator.tag('ul'))).toBeAbsent()
    }),
  )

  it.effect('puts a changes-requested verdict before eight pending requests, folds the rest behind +1 more, and opens them with the keyboard', () =>
    Effect.gen(function* () {
      const requested = Array.from({ length: 8 }, (_, index) => ({
        login: `asked-${index + 1}`,
        kind: 'person' as const,
        state: 'pending-request' as const,
        commitSha: null,
      }))
      const reviewers = [...requested, { login: 'blocking', kind: 'person' as const, state: 'changes-requested' as const, commitSha: FIXTURE_HEAD_SHA }]
      const s = yield* foundScene(detailOf({ reviewers }))
      const shown = () => s.all(Locator.inside(section('Reviewers'), Locator.tag('li'))).map(node => node.attrs?.['data-pr-reviewer'])
      const more = Locator.inside(section('Reviewers'), HtmlLocator.role('button', { name: '+1 more' }))
      const firstEight = ['blocking', ...requested.slice(0, 7).map(reviewer => reviewer.login)]

      expect(shown()).toEqual(firstEight)
      s.expect(more).toHaveAttribute('aria-expanded', 'false')
      s.click(more)
        .expect(Locator.inside(section('Reviewers'), HtmlLocator.role('button', { name: 'Show fewer' })))
        .toHaveAttribute('aria-expanded', 'true')
      expect(shown()).toEqual(['blocking', ...requested.map(reviewer => reviewer.login)])
      s.click(Locator.inside(section('Reviewers'), HtmlLocator.role('button', { name: 'Show fewer' })))
        .expect(more)
        .toHaveAttribute('aria-expanded', 'false')
      expect(shown()).toEqual(firstEight)
    }),
  )

  it.effect('shows Choose reviewers in Summary when the conversation answer allows it, and no button or reserved room without the right', () =>
    Effect.gen(function* () {
      const allowed = yield* foundScene()
      allowed.expect(button('Choose reviewers')).toExist()
      allowed.expect(button('Choose reviewers')).toHaveAttribute('aria-haspopup', 'dialog')
      allowed.expect(Locator.inside(section('Reviewers'), Locator.attr('data-pr-reviewers-reserved'))).toBeAbsent()

      const s = yield* restoredScene()
      settleDetailReads(s, {
        detail: makeFoundDetailPage(detailOf()),
        activity: makePullRequestActivity({ permissions: { comment: false, verdicts: [], requestReviewers: false, approvalCounts: false } }),
      })
      s.expect(button('Choose reviewers')).toBeAbsent()
      s.expect(Locator.inside(section('Reviewers'), Locator.attr('data-pr-reviewers-reserved'))).toBeAbsent()
    }),
  )

  it.effect('reserves no room for the reviewer button when the conversation could not be read', () =>
    Effect.gen(function* () {
      const s = yield* restoredScene()
      s.resolve(ReadPullRequestLinkedThreads, PullRequestDetailPanelMessage.SucceededReadPullRequestLinkedThreads({ output: { threads: [] } }))
        .resolve(ReadPullRequestChecks, PullRequestDetailPanelMessage.SucceededReadPullRequestChecks({ page: makeFoundChecksPage([], FIXTURE_HEAD_SHA) }))
        .resolve(ReadPullRequestDetail, PullRequestDetailPanelMessage.SucceededReadPullRequestDetail({ page: makeFoundDetailPage(detailOf()) }))
        .emitted(IslandEvents.TitleChanged({ title: '#7 Add the merge queue' }))
      const ready = settleDraftsRestored(s)
      ready.resolve(
        ReadPullRequestActivity,
        PullRequestDetailPanelMessage.FailedReadPullRequestActivity({ failure: new PullRequestActivityUnreadable({ message: 'NOTREcode is not reachable' }) }),
      )
      ready.expect(button('Choose reviewers')).toBeAbsent()
      ready.expect(Locator.inside(section('Reviewers'), Locator.attr('data-pr-reviewers-reserved'))).toBeAbsent()
    }),
  )

  it.effect('draws Summary before the conversation answer arrives and adds the reviewer button without changing its order', () =>
    Effect.gen(function* () {
      const s = yield* restoredScene()
      s.resolve(ReadPullRequestLinkedThreads, PullRequestDetailPanelMessage.SucceededReadPullRequestLinkedThreads({ output: { threads: [] } }))
        .resolve(ReadPullRequestChecks, PullRequestDetailPanelMessage.SucceededReadPullRequestChecks({ page: makeFoundChecksPage([], FIXTURE_HEAD_SHA) }))
        .resolve(
          ReadPullRequestDetail,
          PullRequestDetailPanelMessage.SucceededReadPullRequestDetail({
            page: makeFoundDetailPage(detailOf({ reviewers: [{ login: 'ada', kind: 'person', state: 'approved', commitSha: FIXTURE_HEAD_SHA }] })),
          }),
        )
        .emitted(IslandEvents.TitleChanged({ title: '#7 Add the merge queue' }))
      s.expect(section('Description')).toExist()
      s.expect(button('Choose reviewers')).toBeAbsent()
      s.expect(Locator.inside(section('Reviewers'), Locator.attr('data-pr-reviewers-reserved'))).toExist()
      expect(s.all(Locator.attr('data-pr-section')).map(node => node.attrs?.['data-pr-section'])).toEqual([
        'reviewers',
        'description',
        'labels',
        'checks',
        'comments',
      ])
      settleActivityRead(settleDraftsRestored(s), makePullRequestActivity())
      s.expect(button('Choose reviewers')).toExist()
      s.expect(Locator.inside(section('Reviewers'), Locator.attr('data-pr-reviewers-reserved'))).toBeAbsent()
      expect(s.all(Locator.attr('data-pr-section')).map(node => node.attrs?.['data-pr-section'])).toEqual([
        'reviewers',
        'description',
        'labels',
        'checks',
        'comments',
      ])
    }),
  )

  it.effect('has no reviewers line in the Conversation', () =>
    Effect.gen(function* () {
      const s = yield* foundScene(detailOf({ reviewers: [{ login: 'ada', kind: 'person', state: 'approved', commitSha: FIXTURE_HEAD_SHA }] }))
      const conversation = settleActivityRead(s.click(button('Discussion')), makePullRequestActivity())
      conversation.expect(Locator.attr('data-pr-section', 'reviewers')).toBeAbsent()
      conversation.expect(Locator.attr('data-pr-reviewer')).toBeAbsent()
      conversation.expect(button('Choose reviewers')).toBeAbsent()
    }),
  )

  it.effect('says in words that a verdict was given before the latest commits, and takes its colour away', () =>
    Effect.gen(function* () {
      const reviewers = [
        { login: 'ada', kind: 'person', state: 'approved', commitSha: FIXTURE_HEAD_SHA },
        { login: 'barbara', kind: 'person', state: 'approved', commitSha: 'older' },
        { login: 'grace', kind: 'person', state: 'changes-requested', commitSha: 'older' },
        { login: 'linus', kind: 'person', state: 'approved', commitSha: null },
        { login: 'margaret', kind: 'person', state: 'commented', commitSha: 'older' },
      ] as const
      const s = yield* foundScene(detailOf({ reviewers }))
      const icons = Locator.inside(section('Reviewers'), HtmlLocator.role('img'))

      expect(namesOf(s, icons)).toEqual([
        'Changes requested, before the latest commits',
        'Approved',
        'Approved, before the latest commits',
        'Approved, before the latest commits',
        'Commented',
      ])
      expect(s.all(Locator.inside(section('Reviewers'), Locator.tag('li'))).map(node => Locator.textOf(node))).toContain(
        'ggraceChanges requested, before the latest commits',
      )
      expect(s.all(icons).map(node => node.attrs?.['data-tip'])).toEqual([
        'Changes requested, before the latest commits',
        'Approved',
        'Approved, before the latest commits',
        'Approved, before the latest commits',
        'Commented',
      ])
      expect(s.all(icons).map(node => node.attrs?.['data-pr-verdict-freshness'])).toEqual([
        'before-latest-commits',
        'current',
        'before-latest-commits',
        'before-latest-commits',
        undefined,
      ])
      const [older, current] = s.all(icons)
      expect(older?.attrs?.['class']).not.toBe(current?.attrs?.['class'])

      const unknown = yield* foundScene(detailOf({ headSha: '', reviewers }), [], '')
      expect(namesOf(unknown, icons)).toEqual(['Changes requested', 'Approved', 'Approved', 'Approved', 'Commented'])
      expect(unknown.all(icons)[0]?.attrs?.['class']).toBe(older?.attrs?.['class'])
    }),
  )

  it.effect('compares a verdict with the newest head any answer gave, however late an older answer arrives', () =>
    Effect.gen(function* () {
      const s = yield* restoredScene()
      const detail = detailOf({ reviewers: [{ login: 'ada', kind: 'person', state: 'approved', commitSha: FIXTURE_HEAD_SHA }] })
      const checks = makeFoundChecksPage([], 'pushed-since', PAGE_RECEIVED_AT + 1000)
      settleDetailReads(s, { detail: makeFoundDetailPage(detail), checks })

      expect(namesOf(s, Locator.inside(section('Reviewers'), HtmlLocator.role('img')))).toEqual(['Approved, before the latest commits'])
    }),
  )

  it.effect('shows every label', () =>
    Effect.gen(function* () {
      const labels = ['bug', 'auth', 'p1', 'backport'].map(name => ({ name, color: 'cccccc' }))
      const s = yield* foundScene(detailOf({ labels }))

      expect(s.all(Locator.inside(section('Labels'), Locator.attr('data-pull-request-label'))).map(node => node.attrs?.['data-pull-request-label'])).toEqual([
        'bug',
        'auth',
        'p1',
        'backport',
      ])
    }),
  )

  it.effect('rolls the checks up in one line, then lists them failing first, each linking to its page, required ones marked', () =>
    Effect.gen(function* () {
      const s = yield* foundScene(detailOf(), [
        makePullRequestCheck({ name: 'docs', workflow: null, status: 'skipped', detailsUrl: null }),
        makePullRequestCheck({ name: 'build', status: 'success', isRequired: true }),
        makePullRequestCheck({ name: 'lint', status: 'pending', completedAt: null }),
        makePullRequestCheck({ name: 'unit', status: 'failure', detailsUrl: 'https://ci.example/runs/2', isRequired: true }),
      ])

      s.expect(Locator.attr('data-pr-checks-rollup')).toHaveText('1 failing, 1 in progress, 1 successful, 1 skipped')
      s.expect(Locator.inside(Locator.attr('data-pr-checks-rollup'), HtmlLocator.role('img'))).toHaveAttribute('aria-label', 'Some checks were not successful')
      expect(s.all(Locator.inside(HtmlLocator.role('list', { name: 'Checks' }), Locator.tag('li'))).map(node => node.attrs?.['data-pr-check'])).toEqual([
        'unit',
        'lint',
        'build',
        'docs',
      ])
      expect(namesOf(s, Locator.inside(HtmlLocator.role('list', { name: 'Checks' }), HtmlLocator.role('img')))).toEqual([
        'Failed',
        'In progress',
        'Successful',
        'Skipped',
      ])
      s.expect(HtmlLocator.role('link', { name: 'CI / unit' }))
        .toHaveAttribute('href', 'https://ci.example/runs/2')
        .expect(Locator.inside(Locator.attr('data-pr-check', 'unit'), Locator.attr('data-pr-required')))
        .toHaveText('Required')
        .expect(Locator.inside(Locator.attr('data-pr-check', 'lint'), Locator.attr('data-pr-required')))
        .toBeAbsent()
        .expect(Locator.inside(Locator.attr('data-pr-check', 'docs'), HtmlLocator.role('link')))
        .toBeAbsent()
        .expect(Locator.inside(Locator.attr('data-pr-check', 'lint'), Locator.tag('time')))
        .toHaveAttribute('aria-label', 'Started 2 hours ago')
    }),
  )

  it.effect('says when no check has reported yet, and when the checks could not be read', () =>
    Effect.gen(function* () {
      const none = yield* foundScene(detailOf(), [])
      none.expect(Locator.attr('data-pr-checks-rollup')).toHaveText('No checks have reported on the head commit yet.')

      const s = yield* restoredScene()
      settleDetailReads(s, {
        detail: makeFoundDetailPage(detailOf()),
        checks: makeChecksOutcomePage({ _tag: 'ForgeRequestFailed', host: ForgeHost.make('github.com'), forgeName: 'GitHub', message: 'answered 502' }),
      })
        .expect(Locator.inside(section('Checks'), HtmlLocator.role('alert')))
        .toHaveText('The checks could not be read: GitHub could not be read: answered 502')
    }),
  )

  it.effect('counts the comments and commits', () =>
    Effect.gen(function* () {
      const s = yield* foundScene(detailOf({ commentCount: 3, commitCount: 1 }))
      s.expect(Locator.attr('data-pr-comment-count')).toHaveText('3 comments on the discussion, 1 commit')
    }),
  )

  it.effect('says where the pull request stands in its status line when no action is offered, in the place of the primary action', () =>
    Effect.gen(function* () {
      const blocked = {
        status: 'blocked',
        allowedMergeMethods: ['squash'],
        defaultMergeMethod: 'squash',
        viewerPermissions: ['merge', 'ready'],
        autoMergeAllowed: true,
      } as const
      const readOnly = {
        status: 'clean',
        allowedMergeMethods: ['squash'],
        defaultMergeMethod: 'squash',
        viewerPermissions: [],
        autoMergeAllowed: true,
      } as const
      const cases = [
        { overrides: { mergeability: 'conflicting' }, checks: [], action: 'resolve', label: 'Has conflicts' },
        { overrides: {}, checks: [makePullRequestCheck({ status: 'failure' })], action: 'fix', label: 'Checks failing' },
        { overrides: {}, checks: [makePullRequestCheck({ status: 'pending' })], action: 'none', label: 'Checks running' },
        { overrides: { merge: blocked }, checks: [makePullRequestCheck()], action: 'merge', label: 'Merging is blocked by the repository’s rules' },
        { overrides: { merge: readOnly }, checks: [makePullRequestCheck()], action: 'none', label: 'Waiting for someone who can merge' },
        { overrides: { isDraft: true, merge: readOnly }, checks: [], action: 'none', label: 'Draft' },
        { overrides: { state: 'merged' }, checks: [makePullRequestCheck()], action: 'none', label: 'Merged' },
      ] as const
      for (const each of cases) {
        const s = yield* foundScene(detailOf(each.overrides), each.checks)
        s.expect(Locator.attr('data-pr-status-line'))
          .toHaveText(each.label)
          .expect(Locator.attr('data-pr-status-line'))
          .toHaveAttribute('data-pr-status-line', each.action)
          .expect(Locator.attr('data-pr-action'))
          .toHaveAttribute('data-pr-action', 'status')
        expect(s.all(Locator.inside(Locator.attr('data-pr-cockpit'), HtmlLocator.role('button', { name: /merge|ready|resolve|fix/iu })))).toEqual([])
      }
    }),
  )

  it.effect('says the branch conflicts with its base while it is open', () =>
    Effect.gen(function* () {
      const s = yield* foundScene(detailOf({ mergeability: 'conflicting' }))
      s.expect(HtmlLocator.role('note')).toHaveText('Conflicts with main')

      const closed = yield* foundScene(detailOf({ mergeability: 'conflicting', state: 'closed' }))
      closed.expect(HtmlLocator.role('note')).toBeAbsent()
    }),
  )

  it.effect('says what to run when the forge needs a sign-in, as the list does, and retries', () =>
    Effect.gen(function* () {
      const s = yield* restoredScene()
      settleDetailReads(s, {
        detail: makeDetailOutcomePage({
          _tag: 'SignInRequired',
          host: ForgeHost.make('github.com'),
          forgeName: 'GitHub',
          reason: 'signed-out',
          message: 'Nobody is signed in to GitHub with the GitHub CLI.',
          hint: 'Run `gh auth login --hostname github.com`.',
        }),
      })
        .expect(HtmlLocator.role('heading', { name: 'Sign in to GitHub' }))
        .toExist()
        .expect(Locator.inside(Locator.attr('data-pr-sign-in'), Locator.tag('code')))
        .toHaveText('gh auth login --hostname github.com')
        .click(Locator.inside(Locator.attr('data-pr-sign-in'), HtmlLocator.role('button', { name: 'Retry' })))
        .expectExact(RefreshPullRequest)
        .resolve(RefreshPullRequest, PullRequestDetailPanelMessage.SucceededRefreshPullRequest())
      settleDetailReads(s, { detail: makeFoundDetailPage(detailOf()) })
        .expect(HtmlLocator.role('heading', { level: 1 }))
        .toHaveText('Add the merge queue')
    }),
  )

  it.effect('says the pull request is not found, and retries', () =>
    Effect.gen(function* () {
      const s = yield* restoredScene()
      settleDetailReads(s, { detail: makeDetailOutcomePage({ _tag: 'NotFound', message: 'GitHub shows no pull request github.com/octo-org/octo-repo#7' }) })
        .expect(Locator.attr('data-pr-not-found'))
        .toHaveText(/^Pull request not foundGitHub shows no pull request github.com\/octo-org\/octo-repo#7/u)
        .click(Locator.inside(Locator.attr('data-pr-not-found'), HtmlLocator.role('button', { name: 'Retry' })))
        .expectExact(RefreshPullRequest)
        .resolve(RefreshPullRequest, PullRequestDetailPanelMessage.SucceededRefreshPullRequest())
      settleDetailReads(s, { detail: makeDetailOutcomePage({ _tag: 'NotFound', message: 'GitHub shows no pull request github.com/octo-org/octo-repo#7' }) })
    }),
  )

  it.effect('says why the pull request could not be read, and retries', () =>
    Effect.gen(function* () {
      const failed = yield* restoredScene()
      settleDetailReads(failed, {
        detail: makeDetailOutcomePage({ _tag: 'ForgeRequestFailed', host: ForgeHost.make('github.com'), forgeName: 'GitHub', message: 'graphql answered 502' }),
      })
        .expect(Locator.inside(HtmlLocator.role('alert'), Locator.attr('data-panel-error-message')))
        .toHaveText('GitHub could not be read: graphql answered 502')

      const unreachable = yield* restoredScene()
      settleDetailReads(unreachable, { detail: new PullRequestDetailUnreadable({ message: 'the connection dropped' }) })
        .expect(Locator.inside(HtmlLocator.role('alert'), Locator.attr('data-panel-error-message')))
        .toHaveText('the connection dropped')
        .click(HtmlLocator.role('button', { name: 'Retry' }))
        .expectExact(RefreshPullRequest)
        .resolve(RefreshPullRequest, PullRequestDetailPanelMessage.SucceededRefreshPullRequest())
      settleDetailReads(unreachable, { detail: makeFoundDetailPage(detailOf()) })
        .expect(HtmlLocator.role('alert'))
        .toBeAbsent()
    }),
  )

  it.effect('keeps showing the pull request when a later read fails, and says the read failed', () =>
    Effect.gen(function* () {
      const s = yield* foundScene()
      s.click(HtmlLocator.role('button', { name: 'Refresh' }))
        .resolve(RefreshPullRequest, PullRequestDetailPanelMessage.SucceededRefreshPullRequest())
        .resolve(
          ReadPullRequestDetail,
          PullRequestDetailPanelMessage.FailedReadPullRequestDetail({ failure: new PullRequestDetailUnreadable({ message: 'the connection dropped' }) }),
        )
        .expect(HtmlLocator.role('heading', { level: 1 }))
        .toHaveText('Add the merge queue')
        .expect(HtmlLocator.role('alert'))
        .toHaveText(/the connection dropped/u)
        .resolve(ReadPullRequestChecks, PullRequestDetailPanelMessage.SucceededReadPullRequestChecks({ page: makeFoundChecksPage([]) }))
        .resolve(ReadPullRequestLinkedThreads, PullRequestDetailPanelMessage.SucceededReadPullRequestLinkedThreads({ output: { threads: [] } }))
        .expect(HtmlLocator.role('heading', { level: 1 }))
        .toHaveText('Add the merge queue')
      settleActivityRead(s)
    }),
  )

  it.effect('says its params name no pull request', () =>
    Effect.gen(function* () {
      const s = yield* restoredScene({})
      s.expect(Locator.attr('data-pr-no-pull-request')).toHaveText(/^No pull request named/u)
    }),
  )

  it.effect('refreshes from the header, busy until the refresh ends, and says when it failed', () =>
    Effect.gen(function* () {
      const s = yield* foundScene()
      s.click(HtmlLocator.role('button', { name: 'Refresh' }))
        .expectExact(RefreshPullRequest)
        .expect(HtmlLocator.role('button', { name: 'Refreshing…' }))
        .toHaveAttribute('aria-busy', 'true')
        .resolve(RefreshPullRequest, PullRequestDetailPanelMessage.FailedRefreshPullRequest({ message: 'the connection dropped' }))
        .expect(HtmlLocator.role('alert'))
        .toHaveText('Refresh failed: the connection dropped')
        .expect(HtmlLocator.role('button', { name: 'Refresh' }))
        .toHaveAttribute('aria-busy', 'false')
      settleDetailReads(s, { detail: makeFoundDetailPage(detailOf()) })
    }),
  )

  it.effect('copies the link and says so', () =>
    Effect.gen(function* () {
      const s = yield* foundScene()
      s.click(HtmlLocator.role('button', { name: 'Copy link' }))
        .expectExact(CopyPullRequestLink)
        .resolve(CopyPullRequestLink, PullRequestDetailPanelMessage.SucceededCopyPullRequestLink())
        .expect(Locator.inside(Locator.attr('data-pr-cockpit'), HtmlLocator.role('status')))
        .toHaveText('Link copied')
    }),
  )
})
