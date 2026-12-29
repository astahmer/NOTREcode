import '../../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { DateTime } from 'effect'
import { ForgeHost } from '../../../src/domain/forge-repository.ts'
import type { PullRequestTimelineOutput } from '../../../src/contracts/pull-request-timeline-contract.ts'
import { makePullRequestTimeline, makeTimelineCommit } from '../../support/pull-request-fixtures.ts'
import type { PullRequestTimeline } from '../../../src/domain/pull-request-timeline.ts'
import {
  initialTimelineState,
  latestTimelineOf,
  nextTimelinePageRequest,
  receiveTimelineFailure,
  receiveTimelinePage,
  startLoadEarlier,
  startLoadEarlierDuringRead,
  startTimelineRead,
} from '../../../src/ui/pull-request-timeline/timeline-state.ts'

const commit = (id: string, day: number) =>
  makeTimelineCommit({ id, message: `Commit ${id}`, committedAt: new Date(Date.UTC(2026, 11, day, 9, 0, 0)).toISOString() })

const found = (timeline: PullRequestTimeline): PullRequestTimelineOutput => ({
  _tag: 'Found',
  timeline,
  fetchedAt: DateTime.makeUnsafe('2026-12-13T12:00:00Z'),
})

const failed = (message: string): PullRequestTimelineOutput => ({
  _tag: 'ForgeRequestFailed',
  host: ForgeHost.make('github.com'),
  forgeName: 'GitHub',
  message,
})

describe('timeline state', () => {
  it('reads the newest page first, then loads an earlier page when asked', () => {
    const started = startTimelineRead(initialTimelineState)
    expect(started.started).toBe(true)
    expect(nextTimelinePageRequest(started.state)).toEqual({ before: null })
    const newest = makePullRequestTimeline({
      events: [{ _tag: 'Labeled', id: 'new', createdAt: DateTime.makeUnsafe('2026-12-12T09:00:00Z'), author: null, label: { name: 'new', color: 'ff0000' } }],
      hasEarlier: true,
      earlierCursor: 'cursor-1',
    })
    const onePage = receiveTimelinePage(started.state, null, found(newest))
    expect(onePage.read._tag).toBe('Found')
    expect(onePage.pages).toBe(1)

    const loading = startLoadEarlier(onePage)
    expect(loading?.before).toBe('cursor-1')
    const older = makePullRequestTimeline({
      events: [{ _tag: 'Labeled', id: 'old', createdAt: DateTime.makeUnsafe('2026-12-11T09:00:00Z'), author: null, label: { name: 'old', color: 'ff0000' } }],
    })
    const twoPages = receiveTimelinePage(loading?.state ?? onePage, 'cursor-1', found(older))
    expect(twoPages.read._tag === 'Found' ? twoPages.read.timeline.events.map(event => event.id) : []).toEqual(['old', 'new'])
    expect(twoPages.pages).toBe(2)
  })

  it('re-reads as many pages as were loaded, keeps the old list meanwhile, and never merges the old list into the new one', () => {
    let state = receiveTimelinePage(
      startTimelineRead(initialTimelineState).state,
      null,
      found(makePullRequestTimeline({ events: [commit('old-newest', 12)], hasEarlier: true, earlierCursor: 'cursor-1' })),
    )
    const loading = startLoadEarlier(state)
    state = receiveTimelinePage(loading?.state ?? state, 'cursor-1', found(makePullRequestTimeline({ events: [commit('old-older', 11)] })))
    expect(latestTimelineOf(state)?.events.map(event => event.id)).toEqual(['old-older', 'old-newest'])

    const reread = startTimelineRead(state, true)
    expect(reread.started).toBe(true)
    expect(latestTimelineOf(reread.state)?.events.map(event => event.id)).toEqual(['old-older', 'old-newest'])
    const first = receiveTimelinePage(
      reread.state,
      null,
      found(makePullRequestTimeline({ events: [commit('fresh-newest', 13)], hasEarlier: true, earlierCursor: 'cursor-new' })),
    )
    expect(first.read._tag).toBe('Reading')
    expect(latestTimelineOf(first)?.events.map(event => event.id)).toEqual(['old-older', 'old-newest'])
    expect(nextTimelinePageRequest(first)).toEqual({ before: 'cursor-new' })
    const second = receiveTimelinePage(first, 'cursor-new', found(makePullRequestTimeline({ events: [commit('fresh-older', 10)] })))
    expect(second.read._tag).toBe('Found')
    expect(latestTimelineOf(second)?.events.map(event => event.id)).toEqual(['fresh-older', 'fresh-newest'])
    expect(second.pages).toBe(2)
  })

  it('keeps the previous list and says why when a page fails, keeping the loaded page count for the retry', () => {
    let state = receiveTimelinePage(
      startTimelineRead(initialTimelineState).state,
      null,
      found(makePullRequestTimeline({ events: [commit('old-newest', 12)], hasEarlier: true, earlierCursor: 'cursor-1' })),
    )
    state = receiveTimelinePage(startLoadEarlier(state)?.state ?? state, 'cursor-1', found(makePullRequestTimeline({ events: [commit('old-older', 11)] })))
    const reread = startTimelineRead(state, true).state
    const first = receiveTimelinePage(
      reread,
      null,
      found(makePullRequestTimeline({ events: [commit('fresh-newest', 13)], hasEarlier: true, earlierCursor: 'cursor-new' })),
    )
    const failure = receiveTimelinePage(first, 'cursor-new', failed('GitHub pull request timeline answer unreadable: away'))
    expect(failure.read).toMatchObject({ _tag: 'Failed', message: 'GitHub pull request timeline answer unreadable: away' })
    expect(latestTimelineOf(failure)?.events.map(event => event.id)).toEqual(['old-older', 'old-newest'])
    const retry = startTimelineRead(failure, true)
    expect(retry.started).toBe(true)
    const retriedFirst = receiveTimelinePage(
      retry.state,
      null,
      found(makePullRequestTimeline({ events: [commit('fresh-newest', 13)], hasEarlier: true, earlierCursor: 'cursor-new' })),
    )
    expect(retriedFirst.read._tag).toBe('Reading')
    expect(nextTimelinePageRequest(retriedFirst)).toEqual({ before: 'cursor-new' })
  })

  it('keeps the earlier page asked for when a re-read starts over it, once, and reads that many pages again after failure', () => {
    const newest = makePullRequestTimeline({ events: [commit('newest', 12)], hasEarlier: true, earlierCursor: 'cursor-1' })
    const state = receiveTimelinePage(startTimelineRead(initialTimelineState).state, null, found(newest))
    const loading = startLoadEarlier(state)
    expect(loading?.before).toBe('cursor-1')
    const reread = startTimelineRead(loading?.state ?? state, true)
    expect(reread.started).toBe(true)
    expect(reread.state.pages).toBe(2)
    const rereadAgain = startTimelineRead(reread.state, true)
    expect(rereadAgain.started).toBe(true)
    expect(rereadAgain.state.pages).toBe(2)
    const firstPage = receiveTimelinePage(
      rereadAgain.state,
      null,
      found(makePullRequestTimeline({ events: [commit('fresh-newest', 13)], hasEarlier: true, earlierCursor: 'cursor-2' })),
    )
    expect(firstPage.read._tag).toBe('Reading')
    expect(nextTimelinePageRequest(firstPage)).toEqual({ before: 'cursor-2' })
    const failure = receiveTimelinePage(firstPage, 'cursor-2', failed('away'))
    expect(failure.read._tag).toBe('Failed')
    expect(failure.pages).toBe(2)
    const retry = startTimelineRead(failure, true)
    expect(retry.started).toBe(true)
    expect(retry.state.pages).toBe(2)
    const retriedFirst = receiveTimelinePage(
      retry.state,
      null,
      found(makePullRequestTimeline({ events: [commit('fresh-newest', 13)], hasEarlier: true, earlierCursor: 'cursor-2' })),
    )
    expect(nextTimelinePageRequest(retriedFirst)).toEqual({ before: 'cursor-2' })
  })

  it('counts an earlier page press once across forced re-reads and keeps loading until the read settles', () => {
    const newest = makePullRequestTimeline({ events: [commit('newest', 12)], hasEarlier: true, earlierCursor: 'cursor-1' })
    const state = receiveTimelinePage(startTimelineRead(initialTimelineState).state, null, found(newest))
    const pressed = startLoadEarlier(state)
    expect(pressed?.before).toBe('cursor-1')
    const reread = startTimelineRead(pressed?.state ?? state, true)
    expect(reread.started).toBe(true)
    expect(reread.state.pages).toBe(2)
    expect(reread.state.earlier._tag).toBe('Reading')
    const pressedAgain = startLoadEarlierDuringRead(reread.state) ?? reread.state
    expect(pressedAgain.pages).toBe(2)
    const rereadAgain = startTimelineRead(pressedAgain, true)
    expect(rereadAgain.state.pages).toBe(2)
    expect(rereadAgain.state.earlier._tag).toBe('Reading')
    const first = receiveTimelinePage(
      rereadAgain.state,
      null,
      found(makePullRequestTimeline({ events: [commit('fresh', 13)], hasEarlier: true, earlierCursor: 'cursor-2' })),
    )
    expect(first.read._tag).toBe('Reading')
    expect(first.pages).toBe(2)
    expect(first.earlier._tag).toBe('Reading')
    const settled = receiveTimelinePage(
      first,
      'cursor-2',
      found(makePullRequestTimeline({ events: [commit('older', 11)], hasEarlier: false, earlierCursor: null })),
    )
    expect(settled.read._tag).toBe('Found')
    expect(settled.pages).toBe(2)
    expect(settled.earlier._tag).toBe('Idle')
  })

  it('starts a new read when forced while a read is already running, keeping the previous list', () => {
    const old = makePullRequestTimeline({ events: [commit('old', 11)] })
    let state = receiveTimelinePage(
      startTimelineRead(initialTimelineState).state,
      null,
      found(makePullRequestTimeline({ events: [commit('old', 12)], hasEarlier: true, earlierCursor: 'cursor-old' })),
    )
    state = receiveTimelinePage(startLoadEarlier(state)?.state ?? state, 'cursor-old', found(old))
    state = startTimelineRead(state, true).state
    const first = receiveTimelinePage(
      state,
      null,
      found(makePullRequestTimeline({ events: [commit('fresh', 12)], hasEarlier: true, earlierCursor: 'cursor-1' })),
    )
    expect(first.read._tag).toBe('Reading')
    const forced = startTimelineRead(first, true)
    expect(forced.started).toBe(true)
    expect(latestTimelineOf(forced.state)?.events.map(event => event.id)).toEqual(['old', 'old'])
    expect(nextTimelinePageRequest(forced.state)).toEqual({ before: null })
  })

  it('keeps a sign-in failure’s message and hint, names the cause once, and keeps the list when a transport read fails', () => {
    const signedOut = receiveTimelinePage(startTimelineRead(initialTimelineState).state, null, {
      _tag: 'SignInRequired',
      host: ForgeHost.make('github.com'),
      forgeName: 'GitHub',
      reason: 'signed-out',
      message: 'Nobody is signed in.',
      hint: 'Run `gh auth login`.',
    })
    expect(signedOut.read).toMatchObject({ _tag: 'Failed', message: 'Nobody is signed in. Run `gh auth login`.' })

    const foundState = receiveTimelinePage(
      startTimelineRead(initialTimelineState).state,
      null,
      found(makePullRequestTimeline({ events: [commit('old', 11)], hasEarlier: true, earlierCursor: 'cursor-1' })),
    )
    const loading = startLoadEarlier(foundState)
    const transport = receiveTimelineFailure(loading?.state ?? foundState, 'cursor-1', 'the connection dropped')
    expect(transport.read._tag).toBe('Found')
    expect(transport.earlier).toEqual({ _tag: 'Failed', before: 'cursor-1', message: 'the connection dropped' })
    expect(latestTimelineOf(transport)?.events.map(event => event.id)).toEqual(['old'])
  })
})
