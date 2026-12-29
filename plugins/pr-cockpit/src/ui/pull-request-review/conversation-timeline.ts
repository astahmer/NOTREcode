import type { ConversationEntry } from '../../domain/pull-request-activity.ts'
import type { PullRequestDetail } from '../../domain/pull-request-detail.ts'
import { raisedTimelineEvents } from '../../domain/pull-request-timeline.ts'
import type { PullRequestTimeline, PullRequestTimelineEvent, TimelineCommit } from '../../domain/pull-request-timeline.ts'
import type { PullRequestAuthor } from '../../domain/pull-request.ts'

type TimelineLabelEvent = Extract<PullRequestTimelineEvent, { readonly _tag: 'Labeled' | 'Unlabeled' }>
type TimelineReviewRequestEvent = Extract<PullRequestTimelineEvent, { readonly _tag: 'ReviewRequested' | 'ReviewRequestRemoved' }>

export type ConversationTimelineRow =
  | { readonly _tag: 'Remark'; readonly at: number; readonly entry: ConversationEntry }
  | { readonly _tag: 'Commit'; readonly at: number; readonly commit: TimelineCommit }
  | {
      readonly _tag: 'Commits'
      readonly at: number
      readonly author: PullRequestAuthor | null
      readonly commits: ReadonlyArray<TimelineCommit>
    }
  | {
      readonly _tag: 'Labels'
      readonly at: number
      readonly author: PullRequestAuthor | null
      readonly events: ReadonlyArray<TimelineLabelEvent>
    }
  | {
      readonly _tag: 'ReviewRequests'
      readonly at: number
      readonly author: PullRequestAuthor | null
      readonly events: ReadonlyArray<TimelineReviewRequestEvent>
    }
  | {
      readonly _tag: 'Event'
      readonly at: number
      readonly event: Exclude<PullRequestTimelineEvent, TimelineCommit | TimelineLabelEvent | TimelineReviewRequestEvent>
    }

export type DatedTimelineItem =
  | { readonly _tag: 'Remark'; readonly at: number; readonly entry: ConversationEntry }
  | { readonly _tag: 'Event'; readonly at: number; readonly event: PullRequestTimelineEvent }

const openedEventOf = (detail: Pick<PullRequestDetail, 'author' | 'createdAt' | 'url'>): PullRequestTimelineEvent => ({
  _tag: 'Opened',
  id: `opened:${detail.url}`,
  createdAt: detail.createdAt,
  author: detail.author,
})

export interface ConversationTimelineOptions {
  readonly events?: boolean
  readonly newestFirst?: boolean
}

const authorKeyOf = (author: { readonly login: string } | null): string | null => (author === null ? null : author.login.toLowerCase())

const sameAuthor = (left: { readonly login: string } | null, right: { readonly login: string } | null): boolean => authorKeyOf(left) === authorKeyOf(right)

const MERGE_CLOSE_MAX_MILLIS = 5000

const mergedCloseIndices = (events: ReadonlyArray<PullRequestTimelineEvent>): ReadonlySet<number> => {
  const indices = new Set<number>()
  for (let index = 0; index < events.length; index += 1) {
    const closed = events[index]
    if (closed?._tag !== 'Closed') {
      continue
    }
    const closedAt = closed.createdAt.epochMilliseconds
    const besideMerge = events.some((candidate, otherIndex) => {
      if (otherIndex === index || candidate._tag !== 'Merged') {
        return false
      }
      if (!sameAuthor(closed.author, candidate.author)) {
        return false
      }
      if (Math.abs(closedAt - candidate.createdAt.epochMilliseconds) > MERGE_CLOSE_MAX_MILLIS) {
        return false
      }
      const from = Math.min(index, otherIndex)
      const to = Math.max(index, otherIndex)
      for (let between = from + 1; between < to; between += 1) {
        if (events[between]?._tag === 'Reopened') {
          return false
        }
      }
      return true
    })
    if (besideMerge) {
      indices.add(index)
    }
  }
  return indices
}

// oxlint-disable-next-line antislop/no-export-bag -- the conversation timeline seam: the conversation and timeline views plus timeline tests share timeline building, row grouping and commit folding helpers
export const conversationTimelineOf = (
  entries: ReadonlyArray<ConversationEntry>,
  detail: Pick<PullRequestDetail, 'author' | 'createdAt' | 'url'>,
  timeline: PullRequestTimeline | null,
  options: ConversationTimelineOptions = {},
): ReadonlyArray<ConversationTimelineRow> => {
  const showEvents = options.events !== false
  const opened: ReadonlyArray<DatedTimelineItem> =
    showEvents && timeline !== null
      ? [
          {
            _tag: 'Event',
            at: detail.createdAt.epochMilliseconds,
            event: openedEventOf(detail),
          },
        ]
      : []
  const events: ReadonlyArray<DatedTimelineItem> =
    !showEvents || timeline === null
      ? []
      : (() => {
          const closes = mergedCloseIndices(timeline.events)
          return raisedTimelineEvents(timeline.events, detail.createdAt.epochMilliseconds, timeline.hasEarlier)
            .filter(({ event }, index) => event._tag !== 'Opened' && !closes.has(index))
            .map(({ event, at }) => ({ _tag: 'Event' as const, at, event }))
        })()
  const remarks: ReadonlyArray<DatedTimelineItem> = entries.map(entry => ({
    _tag: 'Remark' as const,
    at: entry.at,
    entry,
  }))
  const ordered = [...opened, ...events, ...remarks].toSorted((left, right) => left.at - right.at)
  const rows = groupedTimelineRows(ordered)
  return options.newestFirst === true ? rows.toReversed() : rows
}

const sameMinute = (left: number, right: number): boolean => Math.floor(left / 60_000) === Math.floor(right / 60_000)

export const groupedTimelineRows = (items: ReadonlyArray<DatedTimelineItem>): ReadonlyArray<ConversationTimelineRow> => {
  const rows: Array<ConversationTimelineRow> = []
  let index = 0
  while (index < items.length) {
    const item = items[index]
    if (item === undefined) {
      break
    }
    if (item._tag === 'Remark') {
      rows.push({ _tag: 'Remark', at: item.at, entry: item.entry })
      index += 1
      continue
    }
    const { event } = item
    if (event._tag === 'Commit') {
      let end = index + 1
      while (end < items.length) {
        const next = items[end]
        if (next === undefined || next._tag !== 'Event' || next.event._tag !== 'Commit' || !sameAuthor(event.author, next.event.author)) {
          break
        }
        end += 1
      }
      const commits = items.slice(index, end).flatMap(each => (each._tag === 'Event' && each.event._tag === 'Commit' ? [each.event] : []))
      const at = items[end - 1]?.at ?? item.at
      const first = commits[0]
      rows.push(commits.length === 1 && first !== undefined ? { _tag: 'Commit', at, commit: first } : { _tag: 'Commits', at, author: event.author, commits })
      index = end
      continue
    }
    if (event._tag === 'Labeled' || event._tag === 'Unlabeled') {
      let end = index + 1
      while (end < items.length) {
        const next = items[end]
        if (
          next === undefined ||
          next._tag !== 'Event' ||
          (next.event._tag !== 'Labeled' && next.event._tag !== 'Unlabeled') ||
          !sameAuthor(event.author, next.event.author) ||
          !sameMinute(item.at, next.at)
        ) {
          break
        }
        end += 1
      }
      const events = items
        .slice(index, end)
        .flatMap(each => (each._tag === 'Event' && (each.event._tag === 'Labeled' || each.event._tag === 'Unlabeled') ? [each.event] : []))
      const at = items[end - 1]?.at ?? item.at
      rows.push({ _tag: 'Labels', at, author: event.author, events })
      index = end
      continue
    }
    if (event._tag === 'ReviewRequested' || event._tag === 'ReviewRequestRemoved') {
      let end = index + 1
      while (end < items.length) {
        const next = items[end]
        if (
          next === undefined ||
          next._tag !== 'Event' ||
          (next.event._tag !== 'ReviewRequested' && next.event._tag !== 'ReviewRequestRemoved') ||
          !sameAuthor(event.author, next.event.author) ||
          !sameMinute(item.at, next.at)
        ) {
          break
        }
        end += 1
      }
      const events = items
        .slice(index, end)
        .flatMap(each => (each._tag === 'Event' && (each.event._tag === 'ReviewRequested' || each.event._tag === 'ReviewRequestRemoved') ? [each.event] : []))
      const at = items[end - 1]?.at ?? item.at
      rows.push({ _tag: 'ReviewRequests', at, author: event.author, events })
      index = end
      continue
    }
    rows.push({ _tag: 'Event', at: item.at, event })
    index += 1
  }
  return rows
}

const TIMELINE_COMMITS_SHOWN = 5

interface FoldedCommits {
  readonly shown: ReadonlyArray<TimelineCommit>
  readonly rest: ReadonlyArray<TimelineCommit>
}

export const foldedCommitsOf = (commits: ReadonlyArray<TimelineCommit>): FoldedCommits => ({
  shown: commits.slice(0, TIMELINE_COMMITS_SHOWN),
  rest: commits.slice(TIMELINE_COMMITS_SHOWN),
})
