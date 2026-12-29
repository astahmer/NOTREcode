import { Match } from 'effect'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { phoneTargets } from '@notrecode/web-plugin/design'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { panelClasses } from '@notrecode/web-plugin/panel'
import type { PullRequestTimelineEvent, TimelineCommit, TimelineReviewer } from '../../domain/pull-request-timeline.ts'
import type { PullRequestTimelineState } from '../pull-request-timeline/timeline-state.ts'
import { AuthorMark, LabelDot } from '../components/pull-request-meta.ts'
import { pullRequestGlyphs } from '../components/pull-request-glyphs.ts'
import { pullRequestStateTones } from '../components/pull-request-status-icons.ts'
import { RelativeTime } from '../components/relative-time.ts'
import { css } from '@notrecode/design/css'
import { PullRequestDetailPanelMessage } from '../pull-request-detail/pull-request-detail-panel-message.ts'
import type { ConversationTimelineRow } from './conversation-timeline.ts'
import { foldedCommitsOf } from './conversation-timeline.ts'
import type { ReviewContext, ReviewH } from './review-context.ts'

const mutedTone = css.class({ color: 'fg-muted' })

const styles = {
  row: css.class({
    position: 'relative',
    display: 'flex',
    alignItems: 'flex-start',
    gap: 0.75,
    paddingBlock: 0.25,
    paddingInline: 1.5,
    minWidth: 0,
    fontFamily: 'sans',
    '&::before': {
      content: '""',
      position: 'absolute',
      top: '-6px',
      bottom: '-6px',
      left: '20px',
      width: '1px',
      backgroundColor: 'border-strong',
    },
    '&[data-pr-line-start="stop"]::before': { top: '4px' },
    '&[data-pr-line-end="stop"]::before': { bottom: '2px' },
  }),
  icon: css.class({
    position: 'relative',
    zIndex: 1,
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    flex: 'none',
    width: '16px',
    height: '16px',
    marginTop: 0.25,
    borderRadius: 'full',
    backgroundColor: 'bg',
  }),
  iconGlyph: css.class({ display: 'inline-flex', width: '16px', height: '16px' }),
  body: css.class({ display: 'flex', flexDirection: 'column', gap: 0.25, flex: '1 1 0', minWidth: 0 }),
  line: css.class({
    display: 'flex',
    alignItems: 'center',
    flexWrap: 'wrap',
    columnGap: 0.5,
    rowGap: 0.25,
    minWidth: 0,
    color: 'fg-muted',
    fontSize: 'xs',
    lineHeight: 'snug',
    '& [data-pull-request-author]': { color: 'fg', fontWeight: 'medium' },
  }),
  text: css.class({ minWidth: 0, overflowWrap: 'anywhere' }),
  quoted: css.class({ color: 'fg', overflowWrap: 'anywhere' }),
  label: css.class({ display: 'inline-flex', alignItems: 'center', gap: 0.5, marginLeft: 0.5, minWidth: 0, maxWidth: '100%', color: 'fg' }),
  tagGlyph: css.class({
    display: 'inline-flex',
    width: '16px',
    height: '16px',
    backgroundColor: 'currentColor',
    maskRepeat: 'no-repeat',
    maskPosition: 'center',
    maskSize: 'contain',
    maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.75' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M20.6 13.4 12.4 21.6a2 2 0 0 1-2.8 0L2 14V2h12l6.6 6.6a2 2 0 0 1 0 2.8Z'/%3E%3Ccircle cx='7.5' cy='7.5' r='1.25'/%3E%3C/svg%3E")`,
  }),
  labelName: css.class({ minWidth: 0, overflowWrap: 'anywhere' }),
  time: css.class({ marginLeft: 'auto', flex: 'none', color: 'fg-muted', fontSize: 'xs', whiteSpace: 'nowrap' }),
  commitButton: css.class({
    display: 'inline-flex',
    alignItems: 'baseline',
    gap: 0.5,
    minWidth: 0,
    maxWidth: '100%',
    paddingBlock: 0,
    paddingInline: 0,
    borderWidth: 0,
    backgroundColor: 'transparent',
    color: 'fg',
    fontFamily: 'sans',
    fontSize: 'xs',
    textAlign: 'start',
    whiteSpace: 'normal',
    overflowWrap: 'anywhere',
    cursor: 'pointer',
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '2px', borderRadius: 'sm' },
    phone: { minHeight: '44px' },
  }),
  sha: css.class({ flex: 'none', color: 'fg-muted', fontFamily: 'mono', fontSize: 'xs' }),
  commitTitle: css.class({ minWidth: 0, overflowWrap: 'anywhere' }),
  commitList: css.class({ display: 'flex', flexDirection: 'column', gap: 0.25, margin: 0, padding: 0, listStyle: 'none', minWidth: 0 }),
  moreCommits: css.class({ marginTop: 0.25, minWidth: 0 }),
  moreSummary: css.class({
    color: 'fg-muted',
    fontSize: 'xs',
    cursor: 'pointer',
    overflowWrap: 'anywhere',
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '2px', borderRadius: 'sm' },
    phone: { minHeight: '44px' },
  }),
  notice: css.class({
    display: 'flex',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 0.75,
    minWidth: 0,
    paddingInline: 1.5,
  }),
  noticeText: css.class({ margin: 0, color: 'fg-muted', fontSize: 'sm', overflowWrap: 'anywhere' }),
  loadEarlier: css.class({ display: 'flex', alignItems: 'center', gap: 0.75, paddingInline: 1.5, minWidth: 0 }),
  loadEarlierButton: css.class({ '&[aria-disabled="true"]': { opacity: 0.5, cursor: 'not-allowed' } }),
}

const shortSha = (sha: string): string => sha.slice(0, 7)

const reviewerName = (reviewer: TimelineReviewer | null): string => {
  if (reviewer === null) {
    return 'a reviewer'
  }
  if (reviewer.login !== null && reviewer.login !== '') {
    return reviewer.login
  }
  return reviewer.kind === 'team' ? 'a team' : 'a reviewer'
}

const iconOfEvent = (
  event: Exclude<
    PullRequestTimelineEvent,
    TimelineCommit | { readonly _tag: 'Labeled' | 'Unlabeled' } | { readonly _tag: 'ReviewRequested' | 'ReviewRequestRemoved' }
  >,
) => {
  return Match.value(event).pipe(
    Match.tag('ForcePushed', 'BaseRefChanged', 'HeadRefDeleted', 'HeadRefRestored', () => `${iconMasks.branch} ${mutedTone}`),
    Match.tag('ReadyForReview', 'Opened', 'Reopened', () => `${pullRequestGlyphs.open} ${pullRequestStateTones.open}`),
    Match.tag('ConvertedToDraft', () => `${pullRequestGlyphs.draft} ${pullRequestStateTones.draft}`),
    Match.tag('Closed', () => `${pullRequestGlyphs.closed} ${pullRequestStateTones.closed}`),
    Match.tag('Merged', () => `${pullRequestGlyphs.merged} ${pullRequestStateTones.merged}`),
    Match.tag('ReviewDismissed', () => `${pullRequestGlyphs.reviewCommented} ${mutedTone}`),
    Match.tag('RenamedTitle', () => `${iconMasks.pullRequest} ${mutedTone}`),
    Match.exhaustive,
  )
}

const LabelMark = (h: ReviewH, label: { readonly name: string; readonly color: string }) =>
  h.span.class(styles.label).attr('data-pr-timeline-label', label.name).children(LabelDot(h, label), h.span.class(styles.labelName).children(label.name))

const labelsPhrase = (h: ReviewH, action: 'added' | 'removed', labels: ReadonlyArray<{ readonly name: string; readonly color: string }>) =>
  labels.length === 1 && labels[0] !== undefined
    ? h.span.class(styles.text).children(`${action} the label `, LabelMark(h, labels[0]))
    : h.span
        .class(styles.text)
        .children(
          `${action} the labels `,
          ...labels.flatMap((label, index) => [index > 0 ? h.span.key(`sep-${index}`).children(',') : null, LabelMark(h, label).key(`label-${index}`)]),
        )

const TimelineIcon = (h: ReviewH, glyph: string, tone: string) =>
  h.span
    .class(styles.icon)
    .attr('aria-hidden', 'true')
    .children(h.span.class(`${styles.iconGlyph} ${glyph} ${tone}`))

const EventText = (
  h: ReviewH,
  event: Exclude<PullRequestTimelineEvent, { readonly _tag: 'Commit' | 'Labeled' | 'Unlabeled' | 'ReviewRequested' | 'ReviewRequestRemoved' }>,
) => {
  return Match.valueTags(event, {
    Opened: () => {
      return h.span.class(styles.text).children('opened this pull request')
    },
    ForcePushed: event => {
      const text = (() => {
        if (event.beforeSha !== null && event.afterSha !== null) {
          return `force-pushed from ${shortSha(event.beforeSha)} to ${shortSha(event.afterSha)}`
        }
        if (event.beforeSha !== null) {
          return `force-pushed from ${shortSha(event.beforeSha)}`
        }
        if (event.afterSha !== null) {
          return `force-pushed to ${shortSha(event.afterSha)}`
        }
        return 'force-pushed'
      })()
      return h.span.class(styles.text).children(text)
    },
    ReviewDismissed: event => {
      const reason = event.reason === null ? '' : event.reason.trim()
      return h.span.class(styles.text).children(reason === '' ? 'dismissed a review' : `dismissed a review: ${reason}`)
    },
    ReadyForReview: () => {
      return h.span.class(styles.text).children('marked this pull request as ready for review')
    },
    ConvertedToDraft: () => {
      return h.span.class(styles.text).children('converted this pull request to a draft')
    },
    RenamedTitle: event => {
      return h.span
        .class(styles.text)
        .children(
          'renamed the title from ',
          h.span.class(styles.quoted).children(`“${event.previousTitle}”`),
          ' to ',
          h.span.class(styles.quoted).children(`“${event.currentTitle}”`),
        )
    },
    BaseRefChanged: event => {
      return h.span
        .class(styles.text)
        .children(
          'changed the base branch from ',
          h.span.class(styles.quoted).children(event.previousRefName),
          ' to ',
          h.span.class(styles.quoted).children(event.currentRefName),
        )
    },
    HeadRefDeleted: event => {
      return h.span.class(styles.text).children('deleted the head branch ', h.span.class(styles.quoted).children(event.headRefName))
    },
    HeadRefRestored: () => {
      return h.span.class(styles.text).children('restored the head branch')
    },
    Closed: () => {
      return h.span.class(styles.text).children('closed this pull request')
    },
    Reopened: () => {
      return h.span.class(styles.text).children('reopened this pull request')
    },
    Merged: event => {
      return h.span.class(styles.text).children(event.mergeRefName.trim() === '' ? 'merged this pull request' : `merged this into ${event.mergeRefName}`)
    },
  })
}

const LabelsText = (h: ReviewH, events: ReadonlyArray<Extract<PullRequestTimelineEvent, { readonly _tag: 'Labeled' | 'Unlabeled' }>>) => {
  const allLabeled = events.every(event => event._tag === 'Labeled')
  const allUnlabeled = events.every(event => event._tag === 'Unlabeled')
  if (allLabeled) {
    return labelsPhrase(
      h,
      'added',
      events.flatMap(event => (event._tag === 'Labeled' ? [event.label] : [])),
    )
  }
  if (allUnlabeled) {
    return labelsPhrase(
      h,
      'removed',
      events.flatMap(event => (event._tag === 'Unlabeled' ? [event.label] : [])),
    )
  }
  return h.span
    .class(styles.text)
    .children(
      'changed the labels: ',
      ...events.flatMap((event, index) => [
        index > 0 ? h.span.key(`sep-${index}`).children('; ') : null,
        h.span.key(`change-${index}`).children(event._tag === 'Labeled' ? 'added ' : 'removed ', LabelMark(h, event.label)),
      ]),
    )
}

const ReviewRequestsText = (
  h: ReviewH,
  events: ReadonlyArray<Extract<PullRequestTimelineEvent, { readonly _tag: 'ReviewRequested' | 'ReviewRequestRemoved' }>>,
) => {
  const allRequested = events.every(event => event._tag === 'ReviewRequested')
  const allRemoved = events.every(event => event._tag === 'ReviewRequestRemoved')
  if (allRequested) {
    const names = events.map(event => (event._tag === 'ReviewRequested' ? reviewerName(event.reviewer) : ''))
    return h.span
      .class(styles.text)
      .children(events.length === 1 ? 'requested a review from ' : 'requested reviews from ', h.span.class(styles.quoted).children(names.join(', ')))
  }
  if (allRemoved) {
    const names = events.map(event => (event._tag === 'ReviewRequestRemoved' ? reviewerName(event.reviewer) : ''))
    return h.span
      .class(styles.text)
      .children(
        events.length === 1 ? 'removed the review request for ' : 'removed the review requests for ',
        h.span.class(styles.quoted).children(names.join(', ')),
      )
  }
  return h.span
    .class(styles.text)
    .children(
      'changed the review requests: ',
      ...events.flatMap((event, index) => [
        index > 0 ? h.span.key(`sep-${index}`).children('; ') : null,
        h.span
          .key(`change-${index}`)
          .children(event._tag === 'ReviewRequested' ? 'requested ' : 'removed ', h.span.class(styles.quoted).children(reviewerName(event.reviewer))),
      ]),
    )
}

const CommitButton = (h: ReviewH, commit: Pick<TimelineCommit, 'sha' | 'message'>) =>
  h.button
    .attr('type', 'button')
    .class(styles.commitButton)
    .attr('data-pr-timeline-commit', commit.sha)
    .on('click', PullRequestDetailPanelMessage.ClickedTimelineCommit({ sha: commit.sha }))
    .children(h.span.class(styles.sha).children(shortSha(commit.sha)), ' ', h.span.class(styles.commitTitle).children(commit.message))

const CommitLine = (h: ReviewH, commit: TimelineCommit, nowMillis: number) =>
  h.div
    .class(styles.line)
    .children(
      AuthorMark(h, commit.author),
      h.span.class(styles.text).children('pushed '),
      CommitButton(h, commit),
      h.span.class(styles.time).children(RelativeTime(h, { atMillis: commit.committedAt.epochMilliseconds, nowMillis, verb: 'Committed' })),
    )

const CommitGroup = (h: ReviewH, row: Extract<ConversationTimelineRow, { readonly _tag: 'Commits' }>, nowMillis: number) => {
  const { shown, rest } = foldedCommitsOf(row.commits)
  return [
    h.div.class(styles.line).children(
      AuthorMark(h, row.author),
      h.span.class(styles.text).children(`pushed ${row.commits.length} commits`),
      h.span.class(styles.time).children(
        RelativeTime(h, {
          atMillis: row.commits.at(-1)?.committedAt.epochMilliseconds ?? row.at,
          nowMillis,
          verb: 'Committed',
        }),
      ),
    ),
    h.ul
      .class(styles.commitList)
      .attr('aria-label', 'Commits in this push')
      .children(
        shown.map(commit => h.li.key(commit.id).children(CommitButton(h, commit))),
        rest.length > 0 &&
          h.li
            .key('more')
            .children(
              h.details
                .class(styles.moreCommits)
                .children(
                  h.summary.class(styles.moreSummary).children(`Show ${rest.length} more ${rest.length === 1 ? 'commit' : 'commits'}`),
                  h.ul.class(styles.commitList).children(rest.map(commit => h.li.key(commit.id).children(CommitButton(h, commit)))),
                ),
            ),
      ),
  ]
}

export interface TimelineRowOptions {
  readonly startAtIcon?: boolean
  readonly endAtIcon?: boolean
}

export const TimelineRow = (
  h: ReviewH,
  row: Exclude<ConversationTimelineRow, { readonly _tag: 'Remark' }>,
  context: ReviewContext,
  options: TimelineRowOptions = {},
) => {
  const nowMillis = context.nowMillis
  const rowOf = (kind: string) =>
    h.div
      .class(styles.row)
      .attr('data-pr-timeline-row', kind)
      .attr('data-pr-line-start', options.startAtIcon === true ? 'stop' : undefined)
      .attr('data-pr-line-end', options.endAtIcon === true ? 'stop' : undefined)
  if (row._tag === 'Commit') {
    return rowOf('commit').children(TimelineIcon(h, iconMasks.commit, mutedTone), h.div.class(styles.body).children(CommitLine(h, row.commit, nowMillis)))
  }
  if (row._tag === 'Commits') {
    return rowOf('commits').children(TimelineIcon(h, iconMasks.commit, mutedTone), h.div.class(styles.body).children(CommitGroup(h, row, nowMillis)))
  }
  if (row._tag === 'Labels') {
    return rowOf('labels').children(
      TimelineIcon(h, styles.tagGlyph, mutedTone),
      h.div
        .class(styles.body)
        .children(
          h.div
            .class(styles.line)
            .children(
              AuthorMark(h, row.author),
              LabelsText(h, row.events),
              h.span.class(styles.time).children(RelativeTime(h, { atMillis: row.at, nowMillis, verb: 'Happened' })),
            ),
        ),
    )
  }
  if (row._tag === 'ReviewRequests') {
    return rowOf('review-requests').children(
      TimelineIcon(h, pullRequestGlyphs.reviewRequired, mutedTone),
      h.div
        .class(styles.body)
        .children(
          h.div
            .class(styles.line)
            .children(
              AuthorMark(h, row.author),
              ReviewRequestsText(h, row.events),
              h.span.class(styles.time).children(RelativeTime(h, { atMillis: row.at, nowMillis, verb: 'Happened' })),
            ),
        ),
    )
  }
  return rowOf(row.event._tag).children(
    TimelineIcon(h, iconOfEvent(row.event), ''),
    h.div
      .class(styles.body)
      .children(
        h.div
          .class(styles.line)
          .children(
            AuthorMark(h, row.event.author),
            EventText(h, row.event),
            h.span.class(styles.time).children(RelativeTime(h, { atMillis: row.at, nowMillis, verb: 'Happened' })),
          ),
      ),
  )
}

export const TimelineFailureLine = (h: ReviewH, options: { readonly message: string; readonly earlier?: boolean }) => {
  const lead = `${options.earlier === true ? 'Earlier commits and events' : 'Commits and events'} could not be read.`
  const cause = options.message.trim()
  return h.div
    .class(styles.notice)
    .attr('data-pr-timeline-failure', options.earlier === true ? 'earlier' : 'all')
    .children(
      h.p
        .class(styles.noticeText)
        .attr('role', 'alert')
        .children(cause === '' ? lead : `${lead} ${cause}`),
      h.button
        .attr('type', 'button')
        .class(`${buttonClasses.secondarySm} ${phoneTargets}`)
        .on('click', PullRequestDetailPanelMessage.ClickedRetryTimeline())
        .children('Try again'),
    )
}

export const TimelineLoadEarlier = (h: ReviewH, options: { readonly state: PullRequestTimelineState }) => {
  const { state } = options
  if (state.read._tag === 'Unread' || state.read._tag === 'Failed') {
    return null
  }
  const timeline = state.read._tag === 'Found' ? state.read.timeline : state.read.previous
  if (timeline === null) {
    return null
  }
  if (state.earlier._tag === 'Reading') {
    return h.div
      .class(styles.loadEarlier)
      .attr('data-pr-timeline-loading-earlier', '')
      .children(h.p.class(panelClasses.note).children('Loading earlier events…'))
  }
  if (state.earlier._tag === 'Failed') {
    return TimelineFailureLine(h, { message: state.earlier.message, earlier: true })
  }
  if (!timeline.hasEarlier || timeline.earlierCursor === null) {
    return null
  }
  const rereading = state.read._tag === 'Reading'
  return h.div
    .class(styles.loadEarlier)
    .attr('data-pr-timeline-earlier', '')
    .children(
      h.button
        .attr('type', 'button')
        .class(`${buttonClasses.secondarySm} ${phoneTargets} ${styles.loadEarlierButton}`)
        .attr('aria-disabled', rereading ? 'true' : undefined)
        .on('click', PullRequestDetailPanelMessage.ClickedLoadEarlierEvents())
        .children('Load earlier events'),
    )
}
