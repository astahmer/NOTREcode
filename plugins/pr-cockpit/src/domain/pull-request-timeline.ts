import { Schema } from 'effect'
import { PullRequestAuthor, PullRequestLabel } from './pull-request.ts'

export const TimelineReviewer = Schema.Struct({
  kind: Schema.Literals(['person', 'team']),
  login: Schema.NullOr(Schema.String),
})
export type TimelineReviewer = typeof TimelineReviewer.Type

const EventFields = {
  id: Schema.String,
  createdAt: Schema.DateTimeUtcFromString,
  author: Schema.NullOr(PullRequestAuthor),
}

export const TimelineCommit = Schema.TaggedStruct('Commit', {
  id: Schema.String,
  sha: Schema.String,
  message: Schema.String,
  author: Schema.NullOr(PullRequestAuthor),
  committedAt: Schema.DateTimeUtcFromString,
  isMerge: Schema.Boolean,
})
export type TimelineCommit = typeof TimelineCommit.Type

const TimelineForcePushed = Schema.TaggedStruct('ForcePushed', {
  ...EventFields,
  beforeSha: Schema.NullOr(Schema.String),
  afterSha: Schema.NullOr(Schema.String),
})

const TimelineReviewRequested = Schema.TaggedStruct('ReviewRequested', {
  ...EventFields,
  reviewer: Schema.NullOr(TimelineReviewer),
})

const TimelineReviewRequestRemoved = Schema.TaggedStruct('ReviewRequestRemoved', {
  ...EventFields,
  reviewer: Schema.NullOr(TimelineReviewer),
})

const TimelineReviewDismissed = Schema.TaggedStruct('ReviewDismissed', {
  ...EventFields,
  reason: Schema.NullOr(Schema.String),
})

const TimelineLabeled = Schema.TaggedStruct('Labeled', {
  ...EventFields,
  label: PullRequestLabel,
})

const TimelineUnlabeled = Schema.TaggedStruct('Unlabeled', {
  ...EventFields,
  label: PullRequestLabel,
})

const TimelineReadyForReview = Schema.TaggedStruct('ReadyForReview', {
  ...EventFields,
})

const TimelineConvertedToDraft = Schema.TaggedStruct('ConvertedToDraft', {
  ...EventFields,
})

const TimelineRenamedTitle = Schema.TaggedStruct('RenamedTitle', {
  ...EventFields,
  previousTitle: Schema.String,
  currentTitle: Schema.String,
})

const TimelineBaseRefChanged = Schema.TaggedStruct('BaseRefChanged', {
  ...EventFields,
  previousRefName: Schema.String,
  currentRefName: Schema.String,
})

const TimelineHeadRefDeleted = Schema.TaggedStruct('HeadRefDeleted', {
  ...EventFields,
  headRefName: Schema.String,
})

const TimelineHeadRefRestored = Schema.TaggedStruct('HeadRefRestored', {
  ...EventFields,
})

const TimelineClosed = Schema.TaggedStruct('Closed', {
  ...EventFields,
})

const TimelineReopened = Schema.TaggedStruct('Reopened', {
  ...EventFields,
})

const TimelineMerged = Schema.TaggedStruct('Merged', {
  ...EventFields,
  mergeRefName: Schema.String,
})

const TimelineOpened = Schema.TaggedStruct('Opened', {
  ...EventFields,
})

export const PullRequestTimelineEvent = Schema.Union([
  TimelineCommit,
  TimelineForcePushed,
  TimelineReviewRequested,
  TimelineReviewRequestRemoved,
  TimelineReviewDismissed,
  TimelineLabeled,
  TimelineUnlabeled,
  TimelineReadyForReview,
  TimelineConvertedToDraft,
  TimelineRenamedTitle,
  TimelineBaseRefChanged,
  TimelineHeadRefDeleted,
  TimelineHeadRefRestored,
  TimelineClosed,
  TimelineReopened,
  TimelineMerged,
  TimelineOpened,
])
export type PullRequestTimelineEvent = typeof PullRequestTimelineEvent.Type

export const PullRequestTimeline = Schema.Struct({
  events: Schema.Array(PullRequestTimelineEvent),
  hasEarlier: Schema.Boolean,
  earlierCursor: Schema.NullOr(Schema.String),
})
export type PullRequestTimeline = typeof PullRequestTimeline.Type

const timelineEventMilliseconds = (event: PullRequestTimelineEvent): number =>
  event._tag === 'Commit' ? event.committedAt.epochMilliseconds : event.createdAt.epochMilliseconds

export interface RaisedTimelineEvent {
  readonly event: PullRequestTimelineEvent
  readonly at: number
}

export const raisedTimelineEvents = (
  events: ReadonlyArray<PullRequestTimelineEvent>,
  openedAt: number,
  hasEarlier = false,
): ReadonlyArray<RaisedTimelineEvent> => {
  const nextNonCommitAt: Array<number | null> = Array.from({ length: events.length }, () => null)
  let next: number | null = null
  for (let index = events.length - 1; index >= 0; index -= 1) {
    nextNonCommitAt[index] = next
    const event = events[index]
    if (event !== undefined && event._tag !== 'Commit') {
      next = timelineEventMilliseconds(event)
    }
  }
  let leadingOldEnd = 0
  let leadingOldAnchorAt: number | null = null
  if (hasEarlier) {
    while (leadingOldEnd < events.length) {
      const event = events[leadingOldEnd]
      if (event === undefined || event._tag !== 'Commit' || timelineEventMilliseconds(event) >= openedAt) {
        break
      }
      leadingOldEnd += 1
    }
    if (leadingOldEnd > 0) {
      const anchor = events[leadingOldEnd]
      leadingOldAnchorAt = anchor === undefined ? openedAt : timelineEventMilliseconds(anchor)
    }
  }
  let previous = openedAt
  return events.map((event, index) => {
    const own = timelineEventMilliseconds(event)
    if (event._tag !== 'Commit') {
      previous = own
      return { event, at: own }
    }
    const cap = nextNonCommitAt[index] ?? null
    if (index < leadingOldEnd) {
      const at = leadingOldAnchorAt ?? openedAt
      previous = at
      return { event, at }
    }
    const raised = Math.max(own, previous, openedAt)
    const at = cap === null ? raised : Math.min(raised, cap)
    previous = at
    return { event, at }
  })
}
