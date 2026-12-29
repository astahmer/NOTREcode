import '../../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { DateTime, Effect } from 'effect'
import { ForgeHost } from '../../../src/domain/forge-repository.ts'
import { makePullRequestTarget } from '../../support/pull-request-fixtures.ts'
import { makeReplayingGitHubPort } from '../../support/replaying-github-port.ts'
import type { GraphqlReplay } from '../../support/replaying-github-port.ts'
import { GitHubAuthUnavailable, GitHubRequestFailed } from '../../../src/server/github/github-port.ts'
import {
  GITHUB_PULL_REQUEST_TIMELINE_QUERY,
  GITHUB_PULL_REQUEST_TIMELINE_WITHOUT_TEAMS_QUERY,
  GITHUB_TIMELINE_PAGE_SIZE,
} from '../../../src/server/github/github-pull-request-timeline.ts'
import { makeGitHubStrategy } from '../../../src/server/github/github-strategy.ts'

const host = ForgeHost.make('github.com')
const target = makePullRequestTarget(7)
const at = (value: string) => DateTime.makeUnsafe(value)
const actor = (login: string) => ({ login, avatarUrl: `https://avatars.example/${login}` })

const actorFields = (login: string | null = 'ada') => ({ actor: login === null ? null : actor(login) })

const timelineAnswer = (
  nodes: ReadonlyArray<unknown>,
  options: { readonly hasPreviousPage?: boolean; readonly startCursor?: string | null } = {},
): GraphqlReplay => ({
  _tag: 'Answer',
  data: {
    repository: {
      pullRequest: {
        timelineItems: {
          pageInfo: { hasPreviousPage: options.hasPreviousPage ?? false, startCursor: options.startCursor ?? null },
          nodes,
        },
      },
    },
  },
})

const strategyWith = (answer: () => GraphqlReplay) =>
  Effect.gen(function* () {
    const replaying = makeReplayingGitHubPort({ viewer: 'ada', answer: () => answer() })
    const strategy = yield* makeGitHubStrategy(replaying.port)

    return { strategy, replaying }
  })

describe('GitHubStrategy.pullRequestTimeline', () => {
  it.effect('asks GitHub for the newest 100 timeline items of the requested types', () =>
    Effect.gen(function* () {
      const { strategy, replaying } = yield* strategyWith(() => timelineAnswer([]))

      const timeline = yield* strategy.pullRequestTimeline(target, null)

      expect(timeline).toEqual({ events: [], hasEarlier: false, earlierCursor: null })
      expect(replaying.graphqlCalls()).toEqual([
        {
          operationName: 'PrCockpitPullRequestTimeline',
          variables: { owner: 'octo-org', name: 'octo-repo', number: 7, before: null },
        },
      ])
      expect(GITHUB_PULL_REQUEST_TIMELINE_QUERY).toContain(`timelineItems(last: ${GITHUB_TIMELINE_PAGE_SIZE}, before: $before`)
      expect(GITHUB_PULL_REQUEST_TIMELINE_QUERY).toContain('pageInfo { hasPreviousPage startCursor }')
      for (const itemType of [
        'PULL_REQUEST_COMMIT',
        'HEAD_REF_FORCE_PUSHED_EVENT',
        'REVIEW_REQUESTED_EVENT',
        'REVIEW_REQUEST_REMOVED_EVENT',
        'REVIEW_DISMISSED_EVENT',
        'LABELED_EVENT',
        'UNLABELED_EVENT',
        'READY_FOR_REVIEW_EVENT',
        'CONVERT_TO_DRAFT_EVENT',
        'RENAMED_TITLE_EVENT',
        'BASE_REF_CHANGED_EVENT',
        'HEAD_REF_DELETED_EVENT',
        'HEAD_REF_RESTORED_EVENT',
        'CLOSED_EVENT',
        'REOPENED_EVENT',
        'MERGED_EVENT',
      ]) {
        expect(GITHUB_PULL_REQUEST_TIMELINE_QUERY).toContain(itemType)
      }
    }),
  )

  it.effect('decodes every known event type, and skips a type we do not know and null nodes', () =>
    Effect.gen(function* () {
      const sha = '1111111111111111111111111111111111111111'
      const nodes = [
        {
          __typename: 'PullRequestCommit',
          id: 'commit-node',
          commit: {
            oid: sha,
            messageHeadline: 'Fix the queue',
            committedDate: '2026-12-10T09:00:00Z',
            author: { name: 'Ada Lovelace', user: { login: 'ada' } },
            parents: { totalCount: 2 },
          },
        },
        {
          __typename: 'HeadRefForcePushedEvent',
          id: 'force-push',
          createdAt: '2026-12-10T09:01:00Z',
          ...actorFields('bob'),
          beforeCommit: { oid: '2222222222222222222222222222222222222222' },
          afterCommit: { oid: '3333333333333333333333333333333333333333' },
        },
        {
          __typename: 'ReviewRequestedEvent',
          id: 'requested',
          createdAt: '2026-12-10T09:02:00Z',
          ...actorFields(),
          requestedReviewer: { __typename: 'User', login: 'carol' },
        },
        {
          __typename: 'ReviewRequestRemovedEvent',
          id: 'removed',
          createdAt: '2026-12-10T09:03:00Z',
          ...actorFields(),
          requestedReviewer: { __typename: 'Team', slug: 'core', organization: { login: 'octo-org' } },
        },
        {
          __typename: 'ReviewDismissedEvent',
          id: 'dismissed',
          createdAt: '2026-12-10T09:04:00Z',
          ...actorFields('bob'),
          dismissalMessage: 'Stale after the rewrite',
        },
        {
          __typename: 'LabeledEvent',
          id: 'labeled',
          createdAt: '2026-12-10T09:05:00Z',
          ...actorFields(),
          label: { name: 'bug', color: 'ff0000' },
        },
        {
          __typename: 'UnlabeledEvent',
          id: 'unlabeled',
          createdAt: '2026-12-10T09:06:00Z',
          ...actorFields(),
          label: { name: 'urgent', color: '00ff00' },
        },
        { __typename: 'ReadyForReviewEvent', id: 'ready', createdAt: '2026-12-10T09:07:00Z', ...actorFields() },
        { __typename: 'ConvertToDraftEvent', id: 'draft', createdAt: '2026-12-10T09:08:00Z', ...actorFields() },
        {
          __typename: 'RenamedTitleEvent',
          id: 'renamed',
          createdAt: '2026-12-10T09:09:00Z',
          ...actorFields(),
          previousTitle: 'Old title',
          currentTitle: 'New title',
        },
        {
          __typename: 'BaseRefChangedEvent',
          id: 'base',
          createdAt: '2026-12-10T09:10:00Z',
          ...actorFields(),
          previousRefName: 'main',
          currentRefName: 'release',
        },
        {
          __typename: 'HeadRefDeletedEvent',
          id: 'head-deleted',
          createdAt: '2026-12-10T09:11:00Z',
          ...actorFields(),
          headRefName: 'feature/queue',
        },
        { __typename: 'HeadRefRestoredEvent', id: 'head-restored', createdAt: '2026-12-10T09:12:00Z', ...actorFields() },
        { __typename: 'ClosedEvent', id: 'closed', createdAt: '2026-12-10T09:13:00Z', ...actorFields() },
        { __typename: 'ReopenedEvent', id: 'reopened', createdAt: '2026-12-10T09:14:00Z', ...actorFields() },
        {
          __typename: 'MergedEvent',
          id: 'merged',
          createdAt: '2026-12-10T09:15:00Z',
          ...actorFields('bob'),
          mergeRefName: 'main',
        },
        { __typename: 'MysteryEvent', id: 'unknown', createdAt: '2026-12-10T09:16:00Z', ...actorFields() },
        null,
      ]
      const { strategy } = yield* strategyWith(() => timelineAnswer(nodes))

      const timeline = yield* strategy.pullRequestTimeline(target, null)

      expect(timeline.events).toEqual([
        {
          _tag: 'Commit',
          id: 'commit-node',
          sha,
          message: 'Fix the queue',
          author: { login: 'ada', avatarUrl: '' },
          committedAt: at('2026-12-10T09:00:00Z'),
          isMerge: true,
        },
        {
          _tag: 'ForcePushed',
          id: 'force-push',
          createdAt: at('2026-12-10T09:01:00Z'),
          author: actor('bob'),
          beforeSha: '2222222222222222222222222222222222222222',
          afterSha: '3333333333333333333333333333333333333333',
        },
        {
          _tag: 'ReviewRequested',
          id: 'requested',
          createdAt: at('2026-12-10T09:02:00Z'),
          author: actor('ada'),
          reviewer: { kind: 'person', login: 'carol' },
        },
        {
          _tag: 'ReviewRequestRemoved',
          id: 'removed',
          createdAt: at('2026-12-10T09:03:00Z'),
          author: actor('ada'),
          reviewer: { kind: 'team', login: 'octo-org/core' },
        },
        {
          _tag: 'ReviewDismissed',
          id: 'dismissed',
          createdAt: at('2026-12-10T09:04:00Z'),
          author: actor('bob'),
          reason: 'Stale after the rewrite',
        },
        {
          _tag: 'Labeled',
          id: 'labeled',
          createdAt: at('2026-12-10T09:05:00Z'),
          author: actor('ada'),
          label: { name: 'bug', color: 'ff0000' },
        },
        {
          _tag: 'Unlabeled',
          id: 'unlabeled',
          createdAt: at('2026-12-10T09:06:00Z'),
          author: actor('ada'),
          label: { name: 'urgent', color: '00ff00' },
        },
        { _tag: 'ReadyForReview', id: 'ready', createdAt: at('2026-12-10T09:07:00Z'), author: actor('ada') },
        { _tag: 'ConvertedToDraft', id: 'draft', createdAt: at('2026-12-10T09:08:00Z'), author: actor('ada') },
        {
          _tag: 'RenamedTitle',
          id: 'renamed',
          createdAt: at('2026-12-10T09:09:00Z'),
          author: actor('ada'),
          previousTitle: 'Old title',
          currentTitle: 'New title',
        },
        {
          _tag: 'BaseRefChanged',
          id: 'base',
          createdAt: at('2026-12-10T09:10:00Z'),
          author: actor('ada'),
          previousRefName: 'main',
          currentRefName: 'release',
        },
        {
          _tag: 'HeadRefDeleted',
          id: 'head-deleted',
          createdAt: at('2026-12-10T09:11:00Z'),
          author: actor('ada'),
          headRefName: 'feature/queue',
        },
        { _tag: 'HeadRefRestored', id: 'head-restored', createdAt: at('2026-12-10T09:12:00Z'), author: actor('ada') },
        { _tag: 'Closed', id: 'closed', createdAt: at('2026-12-10T09:13:00Z'), author: actor('ada') },
        { _tag: 'Reopened', id: 'reopened', createdAt: at('2026-12-10T09:14:00Z'), author: actor('ada') },
        {
          _tag: 'Merged',
          id: 'merged',
          createdAt: at('2026-12-10T09:15:00Z'),
          author: actor('bob'),
          mergeRefName: 'main',
        },
      ])
    }),
  )

  it.effect('decodes a null actor, a null commit author and a team without its name', () =>
    Effect.gen(function* () {
      const nodes = [
        {
          __typename: 'PullRequestCommit',
          id: 'commit-node',
          commit: {
            oid: '1111111111111111111111111111111111111111',
            messageHeadline: 'No author',
            committedDate: '2026-12-10T09:00:00Z',
            author: null,
            parents: { totalCount: 1 },
          },
        },
        {
          __typename: 'LabeledEvent',
          id: 'labeled',
          createdAt: '2026-12-10T09:05:00Z',
          actor: null,
          label: { name: 'bug', color: 'ff0000' },
        },
        {
          __typename: 'ReviewRequestedEvent',
          id: 'requested',
          createdAt: '2026-12-10T09:06:00Z',
          ...actorFields(),
          requestedReviewer: { __typename: 'Team' },
        },
      ]
      const { strategy } = yield* strategyWith(() => timelineAnswer(nodes))

      const timeline = yield* strategy.pullRequestTimeline(target, null)

      expect(timeline.events.map(event => event.author)).toEqual([null, null, actor('ada')])
      expect(timeline.events[2]).toMatchObject({ _tag: 'ReviewRequested', reviewer: { kind: 'team', login: null } })
    }),
  )

  it.effect('reads the page before the cursor and reports whether earlier items remain', () =>
    Effect.gen(function* () {
      const { strategy, replaying } = yield* strategyWith(() =>
        timelineAnswer([{ __typename: 'ClosedEvent', id: 'closed', createdAt: '2026-12-10T09:13:00Z', ...actorFields() }], {
          hasPreviousPage: true,
          startCursor: 'cursor-1',
        }),
      )

      const timeline = yield* strategy.pullRequestTimeline(target, 'cursor-2')

      expect(timeline.hasEarlier).toBe(true)
      expect(timeline.earlierCursor).toBe('cursor-1')
      expect(replaying.graphqlCalls().map(call => call.variables.before)).toEqual(['cursor-2'])
    }),
  )

  it.effect('falls back to a query that names no team field when GitHub refuses the first query, and keeps the other events', () =>
    Effect.gen(function* () {
      const nodes = [
        {
          __typename: 'ReviewRequestedEvent',
          id: 'requested',
          createdAt: '2026-12-10T09:02:00Z',
          ...actorFields(),
          requestedReviewer: { __typename: 'Team' },
        },
        {
          __typename: 'ClosedEvent',
          id: 'closed',
          createdAt: '2026-12-10T09:13:00Z',
          ...actorFields(),
        },
      ]
      let calls = 0
      const replaying = makeReplayingGitHubPort({
        viewer: 'ada',
        answer: () => {
          calls += 1
          return calls === 1
            ? ({ _tag: 'Answer', data: null, errors: [{ message: 'Resource not accessible by integration', type: undefined }] } satisfies GraphqlReplay)
            : timelineAnswer(nodes)
        },
      })
      const strategy = yield* makeGitHubStrategy(replaying.port)

      const timeline = yield* strategy.pullRequestTimeline(target, null)

      expect(timeline.events.map(event => event._tag)).toEqual(['ReviewRequested', 'Closed'])
      expect(replaying.graphqlCalls()).toHaveLength(2)
      expect(GITHUB_PULL_REQUEST_TIMELINE_QUERY).toContain('... on Team { slug organization { login } }')
      expect(GITHUB_PULL_REQUEST_TIMELINE_WITHOUT_TEAMS_QUERY).not.toContain('... on Team')
    }),
  )

  it.effect('reports a pull request GitHub does not show as not found, and an unreadable known event as a failed request', () =>
    Effect.gen(function* () {
      const missing = yield* strategyWith(() => ({
        _tag: 'Answer',
        data: { repository: null },
        errors: [{ type: 'NOT_FOUND', message: 'Could not resolve to a PullRequest with the number of 7.' }],
      }))
      const missingFailure = yield* Effect.flip(missing.strategy.pullRequestTimeline(target, null))
      expect(missingFailure).toMatchObject({ _tag: 'ForgePullRequestNotFound', pullRequest: target })
      expect(missing.replaying.graphqlCalls()).toHaveLength(1)

      const unreadable = yield* strategyWith(() =>
        timelineAnswer([{ __typename: 'LabeledEvent', id: 'labeled', createdAt: '2026-12-10T09:05:00Z', ...actorFields() }]),
      )
      const unreadableFailure = yield* Effect.flip(unreadable.strategy.pullRequestTimeline(target, null))
      expect(unreadableFailure).toMatchObject({ _tag: 'ForgeRequestFailed', host: 'github.com' })
      expect(unreadableFailure.message).toContain('unreadable')
    }),
  )

  it.effect('turns a network failure and a refused signed-out request into the forge’s failures', () =>
    Effect.gen(function* () {
      const failed = makeReplayingGitHubPort({
        viewer: 'ada',
        answer: () => ({
          _tag: 'Failure',
          error: new GitHubRequestFailed({ host, status: 500, message: 'answered 500' }),
        }),
      })
      const strategy = yield* makeGitHubStrategy(failed.port)
      const failure = yield* Effect.flip(strategy.pullRequestTimeline(target, null))
      expect(failure).toMatchObject({ _tag: 'ForgeRequestFailed', host: 'github.com', message: 'answered 500' })

      const signedOutPort = makeReplayingGitHubPort({
        viewer: 'ada',
        answer: () => ({
          _tag: 'Failure',
          error: new GitHubAuthUnavailable({ host, reason: 'signed-out', message: 'GitHub CLI not signed in' }),
        }),
      })
      const signedOutStrategy = yield* makeGitHubStrategy(signedOutPort.port)
      const signedOut = yield* Effect.flip(signedOutStrategy.pullRequestTimeline(target, null))
      expect(signedOut).toMatchObject({ _tag: 'ForgeSignInRequired', reason: 'signed-out' })
    }),
  )
})
