import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { phoneTargets } from '@notrecode/web-plugin/design'
import { Html } from '@effect/ui/html'
import { Match, Schema } from 'effect'
import { PULL_REQUEST_ACTIVITY_DEPTH_MAX, conversationEntriesOf } from '../../domain/pull-request-activity.ts'
import type { ConversationEntry, PullRequestActivity } from '../../domain/pull-request-activity.ts'
import { handoffButtonStyle } from '../pull-request-handoff/handoff-button-style.ts'
import type { HandoffView } from '../pull-request-handoff/handoff-state.ts'
import type { PullRequestReviewState } from '../pull-request-review/pull-request-review-state.ts'
import { gotConversationMessage } from '../pull-request-detail/pull-request-detail-panel-message.ts'
import { focusIsFree } from '../pull-request-review/focus-quick-approval.ts'
import type { FocusDocument } from '../pull-request-review/focus-quick-approval.ts'
import { css } from '@notrecode/design/css'
import type { ConversationFilters, ConversationOrder } from './conversation-choice.ts'
import { filterConversationEntries, orderConversationEntries } from './conversation-filter.ts'
import { ConversationMessage } from './conversation-message.ts'
import type { ReviewH } from '../pull-request-review/review-context.ts'

export const ConversationLoadState = Schema.TaggedUnion({
  Idle: {},
  Loading: { depth: Schema.Int },
  Failed: { depth: Schema.Int, message: Schema.String },
})
export type ConversationLoadState = typeof ConversationLoadState.Type

export const initialConversationLoadState: ConversationLoadState = { _tag: 'Idle' }

export const ConversationRemarkRef = Html.ref('ConversationRemark', 'div')
export const ConversationHiddenLineRef = Html.ref('ConversationHiddenLine', 'div')
export const ConversationLoadMoreButtonRef = Html.ref('ConversationLoadMoreButton', 'button')

const styles = {
  more: css.class({
    display: 'flex',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 0.75,
    minWidth: 0,
    paddingBlock: 0.5,
    paddingInline: 1.5,
    color: 'fg-muted',
    fontSize: 'sm',
  }),
  text: css.class({ margin: 0, overflowWrap: 'anywhere' }),
  failure: css.class({ margin: 0, color: 'danger-ink', overflowWrap: 'anywhere' }),
  link: css.class({
    color: 'accent-ink',
    textDecoration: 'underline',
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '2px' },
  }),
}

export interface TruncatedKinds {
  readonly comments: boolean
  readonly reviews: boolean
  readonly threads: boolean
  readonly any: boolean
}

const truncatedKindsOf = (activity: PullRequestActivity): TruncatedKinds => ({
  comments: activity.commentsTruncated,
  reviews: activity.reviewsTruncated,
  threads: activity.threadsTruncated,
  any: activity.commentsTruncated || activity.reviewsTruncated || activity.threadsTruncated,
})

const lastReadTimeOf = (entries: ReadonlyArray<ConversationEntry>, tag: ConversationEntry['_tag']): number | null => {
  const matching = entries.filter(entry => entry._tag === tag)
  return matching.length === 0 ? null : Math.max(...matching.map(entry => entry.at))
}

// oxlint-disable-next-line antislop/no-export-bag -- the conversation pagination seam: the detail panel, the conversation view and the load-more unit and scene tests share the missing-count, cursor and focus rules
export const conversationMissingAt = (activity: PullRequestActivity): number | null => {
  const kinds = truncatedKindsOf(activity)
  if (!kinds.any) {
    return null
  }
  const entries = conversationEntriesOf(activity)
  let earliest = Number.POSITIVE_INFINITY
  for (const [truncated, tag] of [
    [kinds.comments, 'Comment'],
    [kinds.reviews, 'Review'],
    [kinds.threads, 'Thread'],
  ] as const) {
    if (!truncated) {
      continue
    }
    const last = lastReadTimeOf(entries, tag)
    if (last === null) {
      return Number.NEGATIVE_INFINITY
    }
    earliest = Math.min(earliest, last)
  }
  return earliest
}

export const conversationMissingIndex = <Item extends { readonly at: number }>(
  activity: PullRequestActivity,
  shown: ReadonlyArray<Item>,
  order: ConversationOrder,
): number | null => {
  const at = conversationMissingAt(activity)
  if (at === null) {
    return null
  }
  if (order === 'oldest') {
    const index = shown.findIndex(item => item.at > at)
    return index === -1 ? shown.length : index
  }
  const index = shown.findIndex(item => item.at <= at)
  return index === -1 ? shown.length : index
}

const plural = (count: number, one: string, many: string): string => (count === 1 ? one : many)

export const conversationMoreSentence = (activity: PullRequestActivity): string => {
  const kinds = truncatedKindsOf(activity)
  const numbers: Array<string> = []
  if (kinds.threads) {
    numbers.push(`${activity.threads.length} of ${activity.threadsTotalCount} ${plural(activity.threadsTotalCount, 'discussion', 'discussions')}`)
  }
  if (kinds.comments) {
    numbers.push(`${activity.comments.length} of ${activity.commentsTotalCount} ${plural(activity.commentsTotalCount, 'comment', 'comments')}`)
  }
  const read = numbers.length === 0 ? null : `${numbers.join(' and ')} read.`
  const reviews = kinds.reviews ? 'Some reviews were not read.' : null
  return [read, reviews].filter((part): part is string => part !== null).join(' ')
}

export const conversationCanLoadMore = (activity: PullRequestActivity, depth: number): boolean =>
  truncatedKindsOf(activity).any && depth < PULL_REQUEST_ACTIVITY_DEPTH_MAX

export interface ConversationLoadMoreOptions {
  readonly activity: PullRequestActivity
  readonly load: ConversationLoadState
  readonly depth: number
  readonly pullRequestUrl: string
  readonly panelKey: string
  readonly searching?: boolean
}

export const ConversationLoadMore = (h: ReviewH, options: ConversationLoadMoreOptions) => {
  const { activity, load, depth, pullRequestUrl, panelKey, searching = false } = options
  const sentence = conversationMoreSentence(activity)
  if (depth >= PULL_REQUEST_ACTIVITY_DEPTH_MAX) {
    return h.div
      .key('conversation-forge-rest')
      .class(`${styles.more} ${phoneTargets}`)
      .attr('data-pr-conversation-load-more', 'forge')
      .children(
        h.span.class(styles.text).attr('data-pr-conversation-more-count', '').children(sentence),
        h.span
          .class(styles.text)
          .attr('data-pr-conversation-forge-rest', '')
          .children(
            'The rest of the discussion is on the forge. ',
            h.a
              .class(styles.link)
              .attr('href', pullRequestUrl)
              .attr('target', '_blank')
              .attr('rel', 'noreferrer')
              .attr('data-pr-conversation-forge-link', '')
              .children('Open the pull request on its forge'),
          ),
      )
  }
  const loading = load._tag === 'Loading'
  const busy = loading || searching
  const label = (() => {
    if (searching) {
      return 'Looking for the remark…'
    }
    if (loading) {
      return 'Loading more…'
    }
    return load._tag === 'Failed' ? 'Try again' : 'Load more'
  })()
  const button = h.button
    .attr('type', 'button')
    .class(`${buttonClasses.secondarySm} ${handoffButtonStyle}`)
    .ref(ConversationLoadMoreButtonRef)
    .attr('data-pr-load-more', panelKey)
    .attr('aria-busy', busy ? 'true' : undefined)
    .attr('aria-disabled', busy ? 'true' : undefined)
    .on('click', searching ? () => undefined : gotConversationMessage(ConversationMessage.ClickedLoadMoreConversation()))
    .children(label)
  return h.div
    .key('conversation-load-more')
    .class(`${styles.more} ${phoneTargets}`)
    .attr('data-pr-conversation-load-more', load._tag.toLowerCase())
    .children(
      button,
      h.span.class(styles.text).attr('data-pr-conversation-more-count', '').children(sentence),
      load._tag === 'Failed' &&
        h.span
          .class(styles.failure)
          .attr('role', 'alert')
          .attr('data-pr-conversation-load-failure', '')
          .children(`More of the discussion could not be read: ${load.message}`),
    )
}

export const panelLoadMoreHasFocus = (
  panelKey: string,
  activeDocument: FocusDocument | undefined = typeof document === 'undefined' ? undefined : document,
): boolean => {
  const active = activeDocument?.activeElement
  if (active === undefined || active === null) {
    return false
  }
  return typeof active.getAttribute === 'function' && active.getAttribute('data-pr-load-more') === panelKey
}

export const loadedRemarkFocusIsFree = (
  panelKey: string,
  activeDocument: FocusDocument | undefined = typeof document === 'undefined' ? undefined : document,
): boolean =>
  activeDocument === undefined ||
  focusIsFree(activeDocument, node => typeof node.getAttribute === 'function' && node.getAttribute('data-pr-load-more') === panelKey)

export type ConversationFocusTarget = { readonly _tag: 'Remark'; readonly id: string } | { readonly _tag: 'Hidden' }

export interface ConversationFocusOptions {
  readonly oldActivity: PullRequestActivity
  readonly newActivity: PullRequestActivity
  readonly order: ConversationOrder
  readonly filters: ConversationFilters
  readonly showAll: boolean
  readonly revealed: ReadonlyArray<string>
  readonly touchedHere: ReadonlyArray<string>
  readonly review: PullRequestReviewState
  readonly handoffView: HandoffView | null
}

const entryIdOf = (entry: ConversationEntry): string =>
  Match.valueTags(entry, {
    Comment: comment => comment.comment.id,
    Review: review => review.review.id,
    Thread: thread => thread.thread.id,
  })

export const conversationFocusAfterLoad = (options: ConversationFocusOptions): ConversationFocusTarget | null => {
  const oldEntries = conversationEntriesOf(options.oldActivity)
  const oldIds = new Set(oldEntries.map(entryIdOf))
  const newEntries = conversationEntriesOf(options.newActivity).filter(entry => !oldIds.has(entryIdOf(entry)))
  if (newEntries.length === 0) {
    return null
  }
  const filtered = filterConversationEntries(newEntries, {
    filters: options.filters,
    showAll: options.showAll,
    revealed: options.revealed,
    touchedHere: options.touchedHere,
    review: options.review,
    handoffView: options.handoffView,
  })
  if (filtered.entries.length === 0) {
    return filtered.hidden.total > 0 ? { _tag: 'Hidden' } : null
  }
  const ordered = orderConversationEntries(filtered.entries, options.order)
  const chosen = options.order === 'oldest' ? ordered[0] : ordered.at(-1)
  return chosen === undefined ? null : { _tag: 'Remark', id: entryIdOf(chosen) }
}
