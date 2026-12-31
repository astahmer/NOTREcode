import '../../support/no-network.ts'
import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { describe, expect, it } from '@effect/vitest'
import { IslandEvents } from '@notrecode/web-plugin'
import { Effect } from 'effect'
import { ForgeHost } from '../../../src/domain/forge-repository.ts'
import { ThreadId } from '../../../src/domain/thread-pull-request-link.ts'
import { makePullRequestTarget } from '../../support/pull-request-fixtures.ts'
import { makePullRequestSnapshot, makeThreadPullRequestLink } from '../../support/thread-link-fixtures.ts'
import { ThreadPullRequestsUnreadable } from '../../../src/ui/queries/list-thread-pull-requests.ts'
import { makeListedThreadPage, makeThreadNotFoundPage } from '../../support/ui/thread-pull-requests-pages.ts'
import {
  LinkThreadPullRequest,
  ReadThreadPanelParams,
  ReadThreadPullRequests,
  ThreadPullRequestsPanel,
  UnlinkThreadPullRequest,
} from '../../../src/ui/thread-pull-requests/thread-pull-requests-panel.ts'
import { ThreadPullRequestsPanelMessage } from '../../../src/ui/thread-pull-requests/thread-pull-requests-panel-message.ts'

const seven = makePullRequestTarget(7)

const openSeven = makeThreadPullRequestLink({
  number: 7,
  source: 'manual',
  snapshot: makePullRequestSnapshot({
    title: 'Add the merge queue',
    checksState: 'failing',
    reviewDecision: 'changes-requested',
    headBranch: 'merge-queue',
    changeSize: { additions: 120, deletions: 8, changedFiles: 5 },
    updatedAt: '2026-12-13T10:00:00Z',
    syncedAt: '2026-12-13T11:57:00Z',
  }),
})
const mergedThree = makeThreadPullRequestLink({
  number: 3,
  source: 'branch',
  snapshot: makePullRequestSnapshot({
    title: 'First cut',
    state: 'merged',
    updatedAt: '2026-12-12T10:00:00Z',
    closedAt: '2026-12-12T10:00:00Z',
    syncedAt: '2026-12-12T10:01:00Z',
  }),
})
const unreadNine = makeThreadPullRequestLink({ number: 9, snapshot: null })

const restoredScene = (params: Readonly<Record<string, string>> = { threadId: 'thread-1' }) =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(ThreadPullRequestsPanel, {})

    return s.resolve(ReadThreadPanelParams, ThreadPullRequestsPanelMessage.CompletedReadThreadPanelParams({ params }))
  })

const readLinks = ReadThreadPullRequests.make({ threadId: ThreadId.make('thread-1') })

const linksRead = (page: Parameters<typeof ThreadPullRequestsPanelMessage.SucceededReadThreadPullRequests>[0]['page']) =>
  ThreadPullRequestsPanelMessage.SucceededReadThreadPullRequests({ page })

const listedScene = (links = [openSeven, mergedThree, unreadNine]) =>
  Effect.gen(function* () {
    const s = yield* restoredScene()

    return s.expectExact(readLinks).resolve(ReadThreadPullRequests, linksRead(makeListedThreadPage(links)))
  })

const row = (number: number) => Locator.attr('data-thread-pull-request', `github.com/octo-org/octo-repo#${number}`)

describe('ThreadPullRequestsPanel scene', () => {
  it.effect('shows a skeleton while it loads, and says when no thread is named', () =>
    Effect.gen(function* () {
      const loading = yield* restoredScene()
      loading
        .expect(HtmlLocator.role('status', { name: 'Loading the linked pull requests' }))
        .toExist()
        .expectExact(readLinks)
        .resolve(ReadThreadPullRequests, linksRead(makeListedThreadPage([openSeven])))
        .expect(HtmlLocator.role('status', { name: 'Loading the linked pull requests' }))
        .toBeAbsent()

      const none = yield* restoredScene({})
      none
        .expectNone()
        .expect(Locator.attr('data-thread-prs-no-thread'))
        .toHaveText(/No thread named/)
    }),
  )

  it.effect('says when the thread is gone, when the links could not be read (with Retry), and when a forge needs a sign-in', () =>
    Effect.gen(function* () {
      const gone = yield* restoredScene()
      gone
        .resolve(ReadThreadPullRequests, linksRead(makeThreadNotFoundPage()))
        .expect(Locator.attr('data-thread-prs-not-found'))
        .toHaveText(/Thread not found/)

      const failed = yield* restoredScene()
      failed
        .resolve(
          ReadThreadPullRequests,
          ThreadPullRequestsPanelMessage.FailedReadThreadPullRequests({
            failure: new ThreadPullRequestsUnreadable({ message: 'PR Cockpit thread links unreadable: disk I/O error' }),
          }),
        )
        .expect(HtmlLocator.role('alert'))
        .toHaveText(/disk I\/O error/)
        .click(HtmlLocator.role('button', { name: 'Retry' }))
        .expectExact(readLinks)
        .resolve(ReadThreadPullRequests, linksRead(makeListedThreadPage([openSeven])))
        .expect(row(7))
        .toExist()

      const signIn = yield* restoredScene()
      signIn
        .resolve(
          ReadThreadPullRequests,
          linksRead(
            makeListedThreadPage(
              [openSeven],
              [
                {
                  host: ForgeHost.make('github.com'),
                  forgeName: 'GitHub',
                  reason: 'signed-out',
                  message: 'No GitHub account is signed in',
                  hint: 'Run `gh auth login`.',
                },
              ],
            ),
          ),
        )
        .expect(Locator.attr('data-pr-sign-in'))
        .toHaveText(/Sign in to GitHub/)
    }),
  )

  it.effect('keeps the links it shows when a later read fails, saying so until a later read answers', () =>
    Effect.gen(function* () {
      const s = yield* listedScene([openSeven])
      s.subscription('thread-pull-requests-changes:"thread-1"', ThreadPullRequestsPanelMessage.ChangedThreadPullRequests())
        .expectExact(readLinks)
        .resolve(
          ReadThreadPullRequests,
          ThreadPullRequestsPanelMessage.FailedReadThreadPullRequests({
            failure: new ThreadPullRequestsUnreadable({ message: 'PR Cockpit thread links unreadable: disk I/O error' }),
          }),
        )
        .expect(row(7))
        .toExist()
        .expect(HtmlLocator.role('alert'))
        .toHaveText(/The links could not be read again: PR Cockpit thread links unreadable: disk I\/O error/)
        .subscription('thread-pull-requests-timer:"thread-1"', ThreadPullRequestsPanelMessage.TickedLinksTimer())
        .expectExact(readLinks)
        .resolve(ReadThreadPullRequests, linksRead(makeListedThreadPage([openSeven])))
        .expect(HtmlLocator.role('alert'))
        .toBeAbsent()
    }),
  )

  it.effect('shows the empty state with its Link pull request button, which opens the link dialog', () =>
    Effect.gen(function* () {
      const s = yield* listedScene([])
      s.expect(Locator.attr('data-thread-prs-empty'))
        .toHaveText(/No linked pull requests.*appears here on its own\. Link another from a URL or a number\./)
        .expect(Locator.attr('data-thread-prs-link-dialog'))
        .toBeAbsent()
        .click(HtmlLocator.role('button', { name: 'Link pull request' }))
        .expect(Locator.attr('data-thread-prs-link-dialog'))
        .toHaveText(/^Link pull requestPull request URL or #42/)
        .expect(Locator.attr('data-thread-prs-link-input'))
        .toExist()
    }),
  )

  it.effect('lists the current pull request first with its state, checks, review, size, author, repository, branches and next action', () =>
    Effect.gen(function* () {
      const s = yield* listedScene()

      expect(s.all(Locator.attr('data-thread-pull-request')).map(node => node.attrs?.['data-thread-pull-request'])).toEqual([
        'github.com/octo-org/octo-repo#7',
        'github.com/octo-org/octo-repo#9',
        'github.com/octo-org/octo-repo#3',
      ])
      s.expect(Locator.inside(row(7), HtmlLocator.role('img', { name: 'Open' })))
        .toExist()
        .expect(Locator.inside(row(7), HtmlLocator.role('link', { name: '#7 Add the merge queue' })))
        .toHaveAttribute('href', 'https://github.com/octo-org/octo-repo/pull/7')
        .expect(Locator.inside(row(7), HtmlLocator.role('img', { name: 'Some checks were not successful' })))
        .toExist()
        .expect(Locator.inside(row(7), HtmlLocator.role('img', { name: 'Changes requested' })))
        .toExist()
        .expect(Locator.inside(row(7), HtmlLocator.role('img', { name: '120 additions, 8 deletions' })))
        .toExist()
        .expect(Locator.inside(row(7), Locator.attr('data-thread-pr-branches')))
        .toHaveText('merge-queue → main')
        .expect(Locator.inside(row(7), Locator.attr('data-pull-request-author')))
        .toHaveText('ggrace')
        .expect(Locator.inside(row(7), Locator.attr('data-thread-pr-repository')))
        .toHaveText('octo-org/octo-repo')
        .expect(Locator.inside(row(7), HtmlLocator.role('button', { name: 'Fix checks' })))
        .toExist()
        .expect(Locator.inside(row(7), Locator.attr('data-pr-action-slot')))
        .toHaveAttribute('data-pr-action-slot', 'fix')
    }),
  )

  it.effect('says who linked each pull request, leaves a merged one’s checks out, and shows one not read yet as waiting', () =>
    Effect.gen(function* () {
      const s = yield* listedScene()

      s.expect(Locator.inside(row(7), HtmlLocator.role('link')))
        .toHaveAttribute('aria-description', /^Linked by you on /)
        .expect(Locator.inside(row(3), HtmlLocator.role('link')))
        .toHaveAttribute('aria-description', /^Found from this thread’s branch on /)
        .expect(Locator.inside(row(3), HtmlLocator.role('img', { name: 'Merged' })))
        .toExist()
        .expect(Locator.inside(row(3), Locator.attr('data-checks-state')))
        .toBeAbsent()
        .expect(Locator.inside(row(3), Locator.attr('data-pr-status-line')))
        .toHaveText('Merged')
        .expect(Locator.inside(row(9), HtmlLocator.role('img', { name: 'Waiting for forge state' })))
        .toExist()
        .expect(Locator.inside(row(9), HtmlLocator.role('link', { name: '#9 Waiting for forge state' })))
        .toExist()
    }),
  )

  it.effect('sums the links up in its footer: open, linked and when they were last synced', () =>
    Effect.gen(function* () {
      const s = yield* listedScene()
      s.expect(Locator.attr('data-thread-prs-footer'))
        .toHaveText('1 open · 3 linked · synced 3m')
        .expect(HtmlLocator.role('heading', { level: 1 }))
        .toHaveText(/Linked pull requests/)
    }),
  )

  it.effect('opens a pressed row’s Pull request panel beside', () =>
    Effect.gen(function* () {
      const s = yield* listedScene()
      s.click(Locator.inside(row(7), HtmlLocator.role('link'))).emitted(
        IslandEvents.OpenPanel({
          kind: 'pr-cockpit.pull-request',
          params: { pullRequest: 'github.com/octo-org/octo-repo#7', host: 'github.com', repository: 'octo-org/octo-repo', number: '7' },
          beside: true,
          besideSameKind: true,
        }),
      )
    }),
  )

  it.effect('offers a row’s actions: open on the forge, copy, and unlink, or dismiss for a pull request found from the branch', () =>
    Effect.gen(function* () {
      const s = yield* listedScene()
      s.click(HtmlLocator.role('button', { name: 'Actions for #7' }))
        .expect(HtmlLocator.role('button', { name: 'Actions for #7' }))
        .toHaveAttribute('aria-expanded', 'true')
        .expect(HtmlLocator.role('link', { name: 'Open on GitHub' }))
        .toHaveAttribute('href', 'https://github.com/octo-org/octo-repo/pull/7')
        .expect(HtmlLocator.role('button', { name: 'Copy link' }))
        .toExist()
        .click(HtmlLocator.role('button', { name: 'Remove from thread' }))
        .expectExact(UnlinkThreadPullRequest.make({ threadId: openSeven.threadId, pullRequest: seven }))
        .resolve(UnlinkThreadPullRequest, ThreadPullRequestsPanelMessage.SucceededUnlinkThreadPullRequest({ outcome: { _tag: 'Unlinked', source: 'manual' } }))
        .expectExact(readLinks)
        .resolve(ReadThreadPullRequests, linksRead(makeListedThreadPage([mergedThree, unreadNine])))
        .expect(row(7))
        .toBeAbsent()
        .click(HtmlLocator.role('button', { name: 'Actions for #3' }))
        .expect(HtmlLocator.role('button', { name: 'Dismiss from thread' }))
        .toExist()
        .expect(HtmlLocator.role('button', { name: 'Remove from thread' }))
        .toBeAbsent()
    }),
  )

  it.effect('links a pull request from the dialog: a refusal shows under the field, a link closes it', () =>
    Effect.gen(function* () {
      const s = yield* listedScene()
      // The kit's dialog stays closed to the accessibility tree until its mount opens it in a browser: find its parts by attribute.
      const field = Locator.attr('data-thread-prs-link-input')
      s.click(Locator.attr('data-thread-prs-link'))
        .type(field, 'https://gitlab.com/o/r/-/merge_requests/1')
        .submit(Locator.tag('form'))
        .expectExact(LinkThreadPullRequest.make({ threadId: openSeven.threadId, text: 'https://gitlab.com/o/r/-/merge_requests/1' }))
        .resolve(
          LinkThreadPullRequest,
          ThreadPullRequestsPanelMessage.SucceededLinkThreadPullRequest({
            outcome: {
              _tag: 'UnsupportedHost',
              host: ForgeHost.make('gitlab.com'),
              message: 'PR Cockpit reads no forge on gitlab.com: link a pull request on github.com.',
            },
          }),
        )
        .expect(Locator.attr('data-thread-prs-link-refusal'))
        .toHaveText('PR Cockpit reads no forge on gitlab.com: link a pull request on github.com.')
        .expect(field)
        .toHaveAttribute('aria-invalid', 'true')
        .expectExact(readLinks)
        .resolve(ReadThreadPullRequests, linksRead(makeListedThreadPage([openSeven, mergedThree, unreadNine])))
        .type(field, '#7')
        .submit(Locator.tag('form'))
        .expectExact(LinkThreadPullRequest.make({ threadId: openSeven.threadId, text: '#7' }))
        .resolve(
          LinkThreadPullRequest,
          ThreadPullRequestsPanelMessage.SucceededLinkThreadPullRequest({ outcome: { _tag: 'Linked', link: openSeven, revived: false } }),
        )
        .expect(Locator.attr('data-thread-prs-link-dialog'))
        .toBeAbsent()
        .expectExact(readLinks)
        .resolve(ReadThreadPullRequests, linksRead(makeListedThreadPage([openSeven, mergedThree, unreadNine])))
    }),
  )

  it.effect('closes the link dialog with Cancel', () =>
    Effect.gen(function* () {
      const s = yield* listedScene()
      s.click(Locator.attr('data-thread-prs-link'))
        .click(Locator.attr('data-thread-prs-link-cancel'))
        .expect(Locator.attr('data-thread-prs-link-dialog'))
        .toBeAbsent()
    }),
  )
})
