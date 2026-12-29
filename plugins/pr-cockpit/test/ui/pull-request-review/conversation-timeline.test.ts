import '../../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { DateTime } from 'effect'
import { conversationEntriesOf } from '../../../src/domain/pull-request-activity.ts'
import {
  makePullRequestActivity,
  makePullRequestComment,
  makePullRequestDetail,
  makePullRequestTimeline,
  makeTimelineCommit,
} from '../../support/pull-request-fixtures.ts'
import type { PullRequestTimelineEvent } from '../../../src/domain/pull-request-timeline.ts'
import { conversationTimelineOf, foldedCommitsOf, groupedTimelineRows } from '../../../src/ui/pull-request-review/conversation-timeline.ts'

const millisAt = (value: string) => DateTime.makeUnsafe(value).epochMilliseconds

const detail = makePullRequestDetail({
  number: 7,
  url: 'https://github.com/octo-org/octo-repo/pull/7',
  author: { login: 'ada', avatarUrl: 'https://avatars.example/ada' },
  createdAt: '2026-12-10T09:00:00Z',
})

const labeled = (id: string, createdAt: string, login = 'ada', name = 'bug') => ({
  _tag: 'Labeled' as const,
  id,
  createdAt: DateTime.makeUnsafe(createdAt),
  author: { login, avatarUrl: '' },
  label: { name, color: 'ff0000' },
})

const reviewRequested = (id: string, createdAt: string, reviewer: string, login = 'ada') => ({
  _tag: 'ReviewRequested' as const,
  id,
  createdAt: DateTime.makeUnsafe(createdAt),
  author: { login, avatarUrl: '' },
  reviewer: { kind: 'person' as const, login: reviewer },
})

describe('conversationTimelineOf', () => {
  it('puts opened, the raised commits, the events and the remarks in time, keeping GitHub order for equal dates', () => {
    const activity = makePullRequestActivity({
      comments: [makePullRequestComment({ id: 'comment-1', createdAt: '2026-12-10T09:05:00Z' })],
    })
    const timeline = makePullRequestTimeline({
      events: [
        labeled('l1', '2026-12-10T09:10:00Z'),
        makeTimelineCommit({ id: 'c1', committedAt: '2026-12-10T08:00:00Z' }),
        labeled('l2', '2026-12-10T09:10:00Z', 'ada', 'urgent'),
      ],
    })

    const rows = conversationTimelineOf(conversationEntriesOf(activity), detail, timeline)

    expect(rows.map(row => (row._tag === 'Remark' ? `remark:${row.entry._tag}` : row._tag === 'Event' ? `event:${row.event._tag}` : row._tag))).toEqual([
      'event:Opened',
      'remark:Comment',
      'Labels',
      'Commit',
      'Labels',
    ])
    const commit = rows.find(row => row._tag === 'Commit')
    expect(commit?._tag === 'Commit' ? commit.at : null).toBe(Date.UTC(2026, 11, 10, 9, 10, 0))
  })
  it('reverses rows newest first, keeps commits inside a group oldest first, and leaves out events when asked', () => {
    const activity = makePullRequestActivity({ comments: [makePullRequestComment({ id: 'comment-1', createdAt: '2026-12-10T10:00:00Z' })] })
    const entries = conversationEntriesOf(activity)
    const first = makeTimelineCommit({ id: 'c1', committedAt: '2026-12-10T09:30:00Z' })
    const second = makeTimelineCommit({ id: 'c2', committedAt: '2026-12-10T09:40:00Z' })
    const timeline = makePullRequestTimeline({ events: [first, second] })

    const reversed = conversationTimelineOf(entries, detail, timeline, { newestFirst: true })
    expect(reversed.map(row => (row._tag === 'Remark' ? 'Remark' : row._tag))).toEqual(['Remark', 'Commits', 'Event'])
    expect(reversed[1]?._tag === 'Commits' ? reversed[1].commits.map(commit => commit.id) : []).toEqual(['c1', 'c2'])

    const hidden = conversationTimelineOf(entries, detail, timeline, { events: false })
    expect(hidden.map(row => row._tag)).toEqual(['Remark'])
  })
})

const closed = (id: string, createdAt: string, login: string | null = 'ada'): PullRequestTimelineEvent => ({
  _tag: 'Closed',
  id,
  createdAt: DateTime.makeUnsafe(createdAt),
  author: login === null ? null : { login, avatarUrl: '' },
})

const reopened = (id: string, createdAt: string): PullRequestTimelineEvent => ({
  _tag: 'Reopened',
  id,
  createdAt: DateTime.makeUnsafe(createdAt),
  author: { login: 'ada', avatarUrl: '' },
})

const merged = (id: string, createdAt: string, login: string | null = 'ada'): PullRequestTimelineEvent => ({
  _tag: 'Merged',
  id,
  createdAt: DateTime.makeUnsafe(createdAt),
  author: login === null ? null : { login, avatarUrl: '' },
  mergeRefName: 'main',
})

const eventKindsOf = (events: ReadonlyArray<PullRequestTimelineEvent>, hasEarlier = false) =>
  conversationTimelineOf([], detail, makePullRequestTimeline({ events, hasEarlier, earlierCursor: hasEarlier ? 'cursor-1' : null })).flatMap(row =>
    row._tag === 'Event' && row.event._tag !== 'Opened' ? [row.event._tag] : [],
  )

describe('conversationTimelineOf close beside merge', () => {
  it('drops only the close that came with a merge, across pages and either order, and keeps a close without a merge or reopened before a later merge', () => {
    const pair = [closed('closed', '2026-12-10T09:20:00Z', 'Ada'), merged('merged', '2026-12-10T09:20:02Z', 'ada')]
    expect(eventKindsOf(pair, true)).toEqual(['Merged'])
    expect(eventKindsOf([...pair].reverse(), true)).toEqual(['Merged'])
    expect(eventKindsOf([closed('closed', '2026-12-10T09:20:00Z', null), merged('merged', '2026-12-10T09:20:02Z', null)], true)).toEqual(['Merged'])
    expect(eventKindsOf([closed('closed', '2026-12-10T09:20:00Z')], true)).toEqual(['Closed'])
    expect(
      eventKindsOf([closed('closed', '2026-12-10T09:20:00Z'), reopened('reopened', '2026-12-10T09:20:01Z'), merged('merged', '2026-12-10T09:20:02Z')], true),
    ).toEqual(['Closed', 'Reopened', 'Merged'])
    expect(eventKindsOf([closed('closed', '2026-12-10T09:20:00Z', 'ada'), merged('merged', '2026-12-10T09:20:02Z', 'bob')], true)).toEqual(['Closed', 'Merged'])
    expect(eventKindsOf([closed('closed', '2026-12-10T09:20:00Z'), merged('merged', '2026-12-10T09:20:10Z')], true)).toEqual(['Closed', 'Merged'])
  })
})

describe('groupedTimelineRows', () => {
  it('groups consecutive commits of the same author, and breaks the group on another author or a remark', () => {
    const first = makeTimelineCommit({ id: 'c1', committedAt: '2026-12-10T09:00:00Z', author: { login: 'ada', avatarUrl: '' } })
    const second = makeTimelineCommit({ id: 'c2', committedAt: '2026-12-10T09:01:00Z', author: { login: 'ada', avatarUrl: '' } })
    const other = makeTimelineCommit({ id: 'c3', committedAt: '2026-12-10T09:02:00Z', author: { login: 'bob', avatarUrl: '' } })
    const rows = groupedTimelineRows([
      { _tag: 'Event', at: first.committedAt.epochMilliseconds, event: first },
      { _tag: 'Event', at: second.committedAt.epochMilliseconds, event: second },
      { _tag: 'Event', at: other.committedAt.epochMilliseconds, event: other },
    ])
    expect(rows.map(row => row._tag)).toEqual(['Commits', 'Commit'])
    expect(rows[0]?._tag === 'Commits' ? rows[0].commits.map(commit => commit.sha) : []).toEqual([first.sha, second.sha])
  })

  it('does not group commits across a remark', () => {
    const first = makeTimelineCommit({ id: 'c1', committedAt: '2026-12-10T09:00:00Z', author: { login: 'ada', avatarUrl: '' } })
    const second = makeTimelineCommit({ id: 'c2', committedAt: '2026-12-10T09:02:00Z', author: { login: 'ada', avatarUrl: '' } })
    const remark = conversationTimelineOf(
      conversationEntriesOf(makePullRequestActivity({ comments: [makePullRequestComment({ id: 'comment-1', createdAt: '2026-12-10T09:01:00Z' })] })),
      detail,
      null,
    ).find(row => row._tag === 'Remark')
    if (remark?._tag !== 'Remark') {
      throw new Error('expected a remark')
    }
    const rows = groupedTimelineRows([
      { _tag: 'Event', at: first.committedAt.epochMilliseconds, event: first },
      { _tag: 'Remark', at: remark.at, entry: remark.entry },
      { _tag: 'Event', at: second.committedAt.epochMilliseconds, event: second },
    ])
    expect(rows.map(row => row._tag)).toEqual(['Commit', 'Remark', 'Commit'])
  })

  it('groups label events and review requests by the same author within the same minute, and not apart', () => {
    const rows = groupedTimelineRows([
      { _tag: 'Event', at: millisAt('2026-12-10T10:00:20Z'), event: labeled('l1', '2026-12-10T10:00:20Z') },
      { _tag: 'Event', at: millisAt('2026-12-10T10:00:25Z'), event: labeled('l2', '2026-12-10T10:00:25Z', 'ada', 'urgent') },
      { _tag: 'Event', at: millisAt('2026-12-10T10:00:30Z'), event: labeled('l3', '2026-12-10T10:00:30Z', 'bob', 'bug') },
      { _tag: 'Event', at: millisAt('2026-12-10T10:00:40Z'), event: reviewRequested('r1', '2026-12-10T10:00:40Z', 'carol') },
      { _tag: 'Event', at: millisAt('2026-12-10T10:00:45Z'), event: reviewRequested('r2', '2026-12-10T10:00:45Z', 'dave') },
      { _tag: 'Event', at: millisAt('2026-12-10T10:01:00Z'), event: reviewRequested('r3', '2026-12-10T10:01:00Z', 'erin') },
    ])
    expect(rows.map(row => row._tag)).toEqual(['Labels', 'Labels', 'ReviewRequests', 'ReviewRequests'])
    expect(rows[0]?._tag === 'Labels' ? rows[0].events.map(event => event.id) : []).toEqual(['l1', 'l2'])
    expect(rows[2]?._tag === 'ReviewRequests' ? rows[2].events.map(event => event.id) : []).toEqual(['r1', 'r2'])
  })
})

describe('foldedCommitsOf', () => {
  it('shows five commits and folds the rest', () => {
    const commits = Array.from({ length: 7 }, (_, index) => makeTimelineCommit({ id: `c${index}` }))
    const { shown, rest } = foldedCommitsOf(commits)
    expect(shown).toHaveLength(5)
    expect(rest).toHaveLength(2)
  })
})
