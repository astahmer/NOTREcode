import '../../support/no-network.ts'
import { Story } from '@effect/ui/testing'
import { describe, expect, it } from '@effect/vitest'
import { IslandEvents } from '@notrecode/web-plugin'
import { Effect } from 'effect'
import { makePullRequestTarget } from '../../support/pull-request-fixtures.ts'
import { ThreadId } from '../../../src/domain/thread-pull-request-link.ts'
import { makeThreadPullRequestLink } from '../../support/thread-link-fixtures.ts'
import { ThreadPullRequestsUnreadable } from '../../../src/ui/queries/list-thread-pull-requests.ts'
import { makeListedThreadPage } from '../../support/ui/thread-pull-requests-pages.ts'
import {
  CopyThreadPullRequestLink,
  LinkThreadPullRequest,
  ReadThreadPanelParams,
  ReadThreadPullRequests,
  ThreadPullRequestsPanel,
  UnlinkThreadPullRequest,
} from '../../../src/ui/thread-pull-requests/thread-pull-requests-panel.ts'
import { ThreadPullRequestsPanelMessage } from '../../../src/ui/thread-pull-requests/thread-pull-requests-panel-message.ts'

const seven = makePullRequestTarget(7)
const link = makeThreadPullRequestLink({ number: 7 })
const key = 'github.com/octo-org/octo-repo#7'

const readLinks = ReadThreadPullRequests.make({ threadId: ThreadId.make('thread-1') })
const listed = ThreadPullRequestsPanelMessage.SucceededReadThreadPullRequests({ page: makeListedThreadPage([link]) })

const loadedStory = (params: Readonly<Record<string, string>> = { threadId: 'thread-1' }) =>
  Effect.gen(function* () {
    const s = yield* Story.make(ThreadPullRequestsPanel, {})

    s.resolve(ReadThreadPanelParams, ThreadPullRequestsPanelMessage.CompletedReadThreadPanelParams({ params }))
    if (params.threadId !== undefined && params.threadId !== '') {
      s.resolve(ReadThreadPullRequests, listed)
    }
    return s
  })

describe('ThreadPullRequestsPanel story', () => {
  it.effect('reads its thread from its params before it asks for anything, then reads its links and follows the badge feed', () =>
    Effect.gen(function* () {
      const s = yield* Story.make(ThreadPullRequestsPanel, {})
      s.expectExact(ReadThreadPanelParams)
      expect(s.model.links).toEqual({ _tag: 'Initial', waiting: false })
      expect(s.subscriptions).toEqual([])

      s.resolve(ReadThreadPanelParams, ThreadPullRequestsPanelMessage.CompletedReadThreadPanelParams({ params: { threadId: 'thread-1' } }))
      s.expectExact(readLinks)
      expect(s.model.links).toEqual({ _tag: 'Initial', waiting: true })
      expect(s.subscriptions).toEqual(['thread-pull-requests-changes:"thread-1"', 'thread-pull-requests-timer:"thread-1"'])

      s.resolve(ReadThreadPullRequests, listed).expectNone()
      expect(s.model.links).toEqual({ _tag: 'Success', value: makeListedThreadPage([link]), waiting: false })
    }),
  )

  it.effect('asks for nothing when its params name no thread', () =>
    Effect.gen(function* () {
      const s = yield* loadedStory({ threadId: '' })
      expect(s.model).toMatchObject({ restored: true, threadId: null, links: { _tag: 'Initial', waiting: false } })
      s.expectNone()
      expect(s.subscriptions).toEqual([])
    }),
  )

  it.effect('opens a pressed row’s Pull request panel beside', () =>
    Effect.gen(function* () {
      const s = yield* loadedStory()
      s.send(ThreadPullRequestsPanelMessage.ClickedPullRequest({ pullRequest: seven })).emitted(
        IslandEvents.OpenPanel({
          kind: 'pr-cockpit.pull-request',
          params: { pullRequest: key, host: 'github.com', repository: 'octo-org/octo-repo', number: '7' },
          beside: true,
          besideSameKind: true,
        }),
      )
    }),
  )

  it.effect('opens one row’s actions at a time, and closes them on a second press or Escape', () =>
    Effect.gen(function* () {
      const s = yield* loadedStory()
      s.send(ThreadPullRequestsPanelMessage.ToggledRowMenu({ key }))
      expect(s.model.openMenu).toBe(key)
      s.send(ThreadPullRequestsPanelMessage.ToggledRowMenu({ key }))
      expect(s.model.openMenu).toBeNull()
      s.send(ThreadPullRequestsPanelMessage.ToggledRowMenu({ key })).send(ThreadPullRequestsPanelMessage.PressedEscapeInRowMenu())
      expect(s.model.openMenu).toBeNull()
    }),
  )

  it.effect('unlinks a pull request, and says why when it could not', () =>
    Effect.gen(function* () {
      const s = yield* loadedStory()
      s.send(ThreadPullRequestsPanelMessage.ToggledRowMenu({ key }))
      s.send(ThreadPullRequestsPanelMessage.ClickedUnlink({ pullRequest: seven })).expectExact(UnlinkThreadPullRequest)
      expect(s.pending[0]?.command.args).toEqual({ threadId: 'thread-1', pullRequest: seven })
      expect(s.model.unlinking).toBe(key)
      s.resolve(UnlinkThreadPullRequest, ThreadPullRequestsPanelMessage.SucceededUnlinkThreadPullRequest({ outcome: { _tag: 'Unlinked', source: 'manual' } }))
      expect(s.model).toMatchObject({ unlinking: null, openMenu: null, actionFailure: null })
      s.expectExact(readLinks).resolve(
        ReadThreadPullRequests,
        ThreadPullRequestsPanelMessage.SucceededReadThreadPullRequests({ page: makeListedThreadPage([]) }),
      )

      s.send(ThreadPullRequestsPanelMessage.ClickedUnlink({ pullRequest: seven }))
      s.resolve(UnlinkThreadPullRequest, ThreadPullRequestsPanelMessage.FailedUnlinkThreadPullRequest({ message: 'the connection dropped' }))
      expect(s.model.actionFailure).toBe('Could not remove: the connection dropped')
      s.expectExact(readLinks).resolve(ReadThreadPullRequests, listed)
    }),
  )

  it.effect('copies a pull request’s link, and says whether it worked', () =>
    Effect.gen(function* () {
      const s = yield* loadedStory()
      s.send(ThreadPullRequestsPanelMessage.ClickedCopyLink({ key, url: link.url })).expectExact(CopyThreadPullRequestLink)
      expect(s.pending[0]?.command.args).toEqual({ key, url: 'https://github.com/octo-org/octo-repo/pull/7' })
      s.resolve(CopyThreadPullRequestLink, ThreadPullRequestsPanelMessage.SucceededCopyThreadPullRequestLink({ key }))
      expect(s.model.linkCopied).toBe(key)

      s.send(ThreadPullRequestsPanelMessage.ClickedCopyLink({ key, url: link.url }))
      s.resolve(CopyThreadPullRequestLink, ThreadPullRequestsPanelMessage.FailedCopyThreadPullRequestLink({ message: 'Clipboard unavailable here' }))
      expect(s.model.actionFailure).toBe('Clipboard unavailable here')
    }),
  )

  it.effect('refuses text that is neither an address nor a number without asking the server', () =>
    Effect.gen(function* () {
      const s = yield* loadedStory()
      s.send(ThreadPullRequestsPanelMessage.ClickedLinkPullRequest())
      expect(s.model.linkDialog).toEqual({ open: true, text: '', submitting: false, refusal: null })

      s.send(ThreadPullRequestsPanelMessage.UpdatedLinkText({ text: 'the merge queue one' }))
        .send(ThreadPullRequestsPanelMessage.SubmittedLinkForm())
        .expectNone()
      expect(s.model.linkDialog.refusal).toBe('Paste a pull request’s web address, or its number such as #42.')

      s.send(ThreadPullRequestsPanelMessage.UpdatedLinkText({ text: '#7' }))
      expect(s.model.linkDialog.refusal).toBeNull()
    }),
  )

  it.effect('links what was typed, shows the server’s refusal under the field, and closes once it linked', () =>
    Effect.gen(function* () {
      const s = yield* loadedStory()
      s.send(ThreadPullRequestsPanelMessage.ClickedLinkPullRequest()).send(ThreadPullRequestsPanelMessage.UpdatedLinkText({ text: '#99' }))

      s.send(ThreadPullRequestsPanelMessage.SubmittedLinkForm()).expectExact(LinkThreadPullRequest)
      expect(s.pending[0]?.command.args).toEqual({ threadId: 'thread-1', text: '#99' })
      expect(s.model.linkDialog.submitting).toBe(true)
      s.send(ThreadPullRequestsPanelMessage.SubmittedLinkForm()).expectExact(LinkThreadPullRequest)
      s.resolve(
        LinkThreadPullRequest,
        ThreadPullRequestsPanelMessage.SucceededLinkThreadPullRequest({
          outcome: { _tag: 'PullRequestNotFound', message: 'GitHub shows you no pull request #99 in octo-org/octo-repo.' },
        }),
      )
      expect(s.model.linkDialog).toEqual({ open: true, text: '#99', submitting: false, refusal: 'GitHub shows you no pull request #99 in octo-org/octo-repo.' })
      s.expectExact(readLinks).resolve(ReadThreadPullRequests, listed)

      s.send(ThreadPullRequestsPanelMessage.UpdatedLinkText({ text: '#7' })).send(ThreadPullRequestsPanelMessage.SubmittedLinkForm())
      s.resolve(LinkThreadPullRequest, ThreadPullRequestsPanelMessage.SucceededLinkThreadPullRequest({ outcome: { _tag: 'Linked', link, revived: false } }))
      expect(s.model.linkDialog).toEqual({ open: false, text: '', submitting: false, refusal: null })
      s.expectExact(readLinks).resolve(ReadThreadPullRequests, listed)
    }),
  )

  it.effect('says what to run when the forge needs a sign-in, and keeps the text when the call itself fails', () =>
    Effect.gen(function* () {
      const s = yield* loadedStory()
      s.send(ThreadPullRequestsPanelMessage.ClickedLinkPullRequest()).send(ThreadPullRequestsPanelMessage.UpdatedLinkText({ text: '#7' }))
      s.send(ThreadPullRequestsPanelMessage.SubmittedLinkForm())
      s.resolve(
        LinkThreadPullRequest,
        ThreadPullRequestsPanelMessage.SucceededLinkThreadPullRequest({
          outcome: {
            _tag: 'SignInRequired',
            host: seven.host,
            forgeName: 'GitHub',
            reason: 'signed-out',
            message: 'No GitHub account is signed in',
            hint: 'Run `gh auth login --hostname github.com`.',
          },
        }),
      )
      expect(s.model.linkDialog.refusal).toBe('No GitHub account is signed in. Run `gh auth login --hostname github.com`.')
      s.expectExact(readLinks).resolve(ReadThreadPullRequests, listed)

      s.send(ThreadPullRequestsPanelMessage.SubmittedLinkForm())
      s.resolve(LinkThreadPullRequest, ThreadPullRequestsPanelMessage.FailedLinkThreadPullRequest({ message: 'Lost the connection to NOTREcode' }))
      expect(s.model.linkDialog).toMatchObject({ open: true, text: '#7', refusal: 'Lost the connection to NOTREcode' })
      s.expectExact(readLinks).resolve(ReadThreadPullRequests, listed)
      s.send(ThreadPullRequestsPanelMessage.RequestedCloseLinkDialog())
      expect(s.model.linkDialog.open).toBe(false)
    }),
  )

  it.effect('reads its links again when the badge feed says they changed, and on Retry', () =>
    Effect.gen(function* () {
      const s = yield* loadedStory()
      s.subscription('thread-pull-requests-changes:"thread-1"', ThreadPullRequestsPanelMessage.ChangedThreadPullRequests()).expectExact(readLinks)
      expect(s.model.links).toMatchObject({ _tag: 'Success', waiting: true })
      s.resolve(ReadThreadPullRequests, listed)
      s.send(ThreadPullRequestsPanelMessage.ClickedRetry()).expectExact(readLinks).resolve(ReadThreadPullRequests, listed)
    }),
  )

  it.effect('reads its links again on each timer tick, unless a read already runs', () =>
    Effect.gen(function* () {
      const s = yield* loadedStory()
      s.subscription('thread-pull-requests-timer:"thread-1"', ThreadPullRequestsPanelMessage.TickedLinksTimer()).expectExact(readLinks)
      s.subscription('thread-pull-requests-timer:"thread-1"', ThreadPullRequestsPanelMessage.TickedLinksTimer()).expectExact(readLinks)
      s.resolve(ReadThreadPullRequests, listed).expectNone()
      s.subscription('thread-pull-requests-timer:"thread-1"', ThreadPullRequestsPanelMessage.TickedLinksTimer()).expectExact(readLinks)
      s.resolve(ReadThreadPullRequests, listed)
    }),
  )

  it.effect('keeps the last links when a later read fails, with why', () =>
    Effect.gen(function* () {
      const s = yield* loadedStory()
      const failure = new ThreadPullRequestsUnreadable({ message: 'PR Cockpit thread links unreadable: disk I/O error' })
      s.send(ThreadPullRequestsPanelMessage.ClickedRetry())
      s.resolve(ReadThreadPullRequests, ThreadPullRequestsPanelMessage.FailedReadThreadPullRequests({ failure }))
      expect(s.model.links).toEqual({ _tag: 'Failure', failure, previous: makeListedThreadPage([link]), waiting: false })
      s.send(ThreadPullRequestsPanelMessage.ClickedRetry()).expectExact(readLinks)
      expect(s.model.links).toMatchObject({ _tag: 'Failure', waiting: true })
      s.resolve(ReadThreadPullRequests, listed)
      expect(s.model.links).toEqual({ _tag: 'Success', value: makeListedThreadPage([link]), waiting: false })
    }),
  )
})
