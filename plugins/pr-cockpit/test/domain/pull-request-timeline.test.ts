import '../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { DateTime } from 'effect'
import { makeTimelineCommit } from '../support/pull-request-fixtures.ts'
import { raisedTimelineEvents } from '../../src/domain/pull-request-timeline.ts'
import type { PullRequestTimelineEvent } from '../../src/domain/pull-request-timeline.ts'

const millis = (value: string) => DateTime.makeUnsafe(value).epochMilliseconds

const labeled = (id: string, createdAt: string): PullRequestTimelineEvent => ({
  _tag: 'Labeled',
  id,
  createdAt: DateTime.makeUnsafe(createdAt),
  author: { login: 'ada', avatarUrl: '' },
  label: { name: 'bug', color: 'ff0000' },
})

const merged = (id: string, createdAt: string): PullRequestTimelineEvent => ({
  _tag: 'Merged',
  id,
  createdAt: DateTime.makeUnsafe(createdAt),
  author: { login: 'bob', avatarUrl: '' },
  mergeRefName: 'main',
})

describe('raisedTimelineEvents', () => {
  const openedAt = millis('2026-12-10T09:00:00Z')

  it('raises commits made before the opening to the opening, keeping their forge order', () => {
    const first = makeTimelineCommit({ id: 'c1', committedAt: '2026-12-10T08:00:00Z' })
    const second = makeTimelineCommit({ id: 'c2', committedAt: '2026-12-10T08:30:00Z' })
    const raised = raisedTimelineEvents([first, second], openedAt)

    expect(raised.map(item => item.at)).toEqual([openedAt, openedAt])
    expect(raised.map(item => item.event.id)).toEqual(['c1', 'c2'])
  })

  it('raises a rebased commit to the label before it', () => {
    const label = labeled('l1', '2026-12-10T09:10:00Z')
    const commit = makeTimelineCommit({ id: 'c1', committedAt: '2026-12-10T08:00:00Z' })
    const raised = raisedTimelineEvents([label, commit], openedAt)

    expect(raised.map(item => item.event.id)).toEqual(['l1', 'c1'])
    expect(raised.map(item => item.at)).toEqual([millis('2026-12-10T09:10:00Z'), millis('2026-12-10T09:10:00Z')])
  })

  it('never lets a commit dated tomorrow move the label and merge after it, and keeps other events at their own dates', () => {
    const commit = makeTimelineCommit({ id: 'c1', committedAt: '2026-12-11T09:00:00Z' })
    const label = labeled('l1', '2026-12-10T09:20:07Z')
    const merge = merged('m1', '2026-12-10T09:30:00Z')
    const raised = raisedTimelineEvents([commit, label, merge], openedAt)

    expect(raised.map(item => item.at)).toEqual([millis('2026-12-10T09:20:07Z'), millis('2026-12-10T09:20:07Z'), millis('2026-12-10T09:30:00Z')])
    expect(raised.map(item => item.event.id)).toEqual(['c1', 'l1', 'm1'])
  })

  it('keeps several commits in a row in the forge order even when a later one carries an older date', () => {
    const first = makeTimelineCommit({ id: 'c1', committedAt: '2026-12-10T09:30:00Z' })
    const second = makeTimelineCommit({ id: 'c2', committedAt: '2026-12-10T09:10:00Z' })
    const third = makeTimelineCommit({ id: 'c3', committedAt: '2026-12-10T09:40:00Z' })
    const raised = raisedTimelineEvents([first, second, third], openedAt)

    expect(raised.map(item => item.event.id)).toEqual(['c1', 'c2', 'c3'])
    expect(raised.map(item => item.at)).toEqual([millis('2026-12-10T09:30:00Z'), millis('2026-12-10T09:30:00Z'), millis('2026-12-10T09:40:00Z')])
  })

  it('puts a first commit before the opening at the next event when earlier events are not loaded, and keeps a later commit at its own date', () => {
    const old = makeTimelineCommit({ id: 'c1', committedAt: '2026-12-10T08:00:00Z' })
    const afterOpening = makeTimelineCommit({ id: 'c2', committedAt: '2026-12-10T09:05:00Z' })
    const label = labeled('l1', '2026-12-10T09:10:00Z')

    expect(raisedTimelineEvents([old, label], openedAt, true).map(item => item.at)).toEqual([millis('2026-12-10T09:10:00Z'), millis('2026-12-10T09:10:00Z')])
    expect(raisedTimelineEvents([old], openedAt, true).map(item => item.at)).toEqual([openedAt])
    expect(raisedTimelineEvents([afterOpening, label], openedAt, true).map(item => item.at)).toEqual([
      millis('2026-12-10T09:05:00Z'),
      millis('2026-12-10T09:10:00Z'),
    ])
    expect(raisedTimelineEvents([old, label], openedAt, false).map(item => item.at)).toEqual([openedAt, millis('2026-12-10T09:10:00Z')])
  })

  it('puts every leading commit from before the opening at the first later non-old event when earlier events are not loaded', () => {
    const c0 = makeTimelineCommit({ id: 'c0', committedAt: '2026-12-10T08:00:00Z' })
    const c1 = makeTimelineCommit({ id: 'c1', committedAt: '2026-12-10T08:30:00Z' })
    const c2 = makeTimelineCommit({ id: 'c2', committedAt: '2026-12-11T09:00:00Z' })
    const c3 = makeTimelineCommit({ id: 'c3', committedAt: '2026-12-12T09:00:00Z' })
    const merge = merged('m1', '2026-12-20T09:00:00Z')
    const raised = raisedTimelineEvents([c0, c1, c2, c3, merge], openedAt, true)
    expect(raised.map(item => item.event.id)).toEqual(['c0', 'c1', 'c2', 'c3', 'm1'])
    expect(raised.map(item => item.at)).toEqual([
      millis('2026-12-11T09:00:00Z'),
      millis('2026-12-11T09:00:00Z'),
      millis('2026-12-11T09:00:00Z'),
      millis('2026-12-12T09:00:00Z'),
      millis('2026-12-20T09:00:00Z'),
    ])
  })

  it('keeps equal dates in the order GitHub lists them', () => {
    const first = labeled('l1', '2026-12-10T10:00:00Z')
    const second = makeTimelineCommit({ id: 'c1', committedAt: '2026-12-10T10:00:00Z' })
    const third = labeled('l2', '2026-12-10T10:00:00Z')
    expect(raisedTimelineEvents([first, second, third], openedAt).map(item => item.event.id)).toEqual(['l1', 'c1', 'l2'])
  })
})
