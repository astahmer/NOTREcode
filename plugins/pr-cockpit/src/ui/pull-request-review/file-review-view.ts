import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { phoneTargets } from '@notrecode/web-plugin/design'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { panelClasses } from '@notrecode/web-plugin/panel'
import {
  anchorBetweenWithinHunk,
  anchorInHunks,
  anchorLabel,
  anchorSpanIn,
  draftStandingAmong,
  isDiffLineAt,
  quotedLinesAt,
} from '../../domain/diff-placement.ts'
import type { ReviewThread } from '../../domain/pull-request-activity.ts'
import { reviewAnchorKey } from '../../domain/pull-request-review.ts'
import { lastMarkedRowOf, realRowsOf, rowMarkedInSpan } from '../../domain/whitespace-changes.ts'
import type { WhitespaceLine } from '../../domain/whitespace-changes.ts'
import type { ReviewAnchor } from '../../domain/pull-request-review.ts'
import type { PatchHunk, PatchLine } from '../../domain/unified-patch.ts'
import { css } from '@notrecode/design/css'
import { ChosenLinesFieldButton, ChosenLinesFieldFeedback } from '../pull-request-handoff/chosen-lines-view.ts'
import { chosenLinesInFilesOf, chosenLinesLabelOf, neighbourAnchorOf, stretchedAnchorTaken } from '../pull-request-handoff/chosen-lines-state.ts'
import { reviewFieldKey, ReviewMessage } from './pull-request-review-message.ts'
import type { ClosedText, KeptComment, LineField } from './pull-request-review-message.ts'
import { fileNotListedSentence, threadCommentsOf } from './pull-request-review-state.ts'
import type { PullRequestReviewState, ShownDraftStanding } from './pull-request-review-state.ts'
import { reviewCardClasses } from './review-card-style.ts'
import { reviewing } from './review-context.ts'
import type { ReviewContext, ReviewH } from './review-context.ts'
import { LineAboveRef, LineBelowRef, ReviewFieldForm } from './review-field-view.ts'
import { ClosedTextLine, LostClosedTextLine } from './closed-text-view.ts'
import { closedLineFieldsOf } from './review-closed-texts.ts'
import { ThreadCard } from './review-thread-view.ts'
import { DiffSpotUnderRef } from '../pull-request-detail/diff-focus-refs.ts'
import { rowsOfFileHunk } from '../pull-request-detail/whitespace-hunks.ts'

const styles = {
  under: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 1,
    minWidth: 0,
    paddingBlock: 1,
    paddingInline: 1.5,
    borderBlockWidth: '1px',
    borderBlockStyle: 'solid',
    borderBlockColor: 'border',
    backgroundColor: 'bg-sidebar',
    phone: { paddingInline: 1 },
    fontFamily: 'sans',
    fontSize: 'sm',
  }),
  kept: css.class({
    display: 'flex',
    flexDirection: 'column',
    minWidth: 0,
    fontFamily: 'sans',
    fontSize: 'sm',
  }),
  stretchButton: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: '24px',
    height: '24px',
    padding: 0,
    borderWidth: '0',
    borderRadius: 'md',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover' },
    '&:is(:disabled, [aria-disabled="true"])': { color: 'fg-subtle', opacity: 0.5, cursor: 'default' },
    transitionProperty: 'background-color, opacity',
    transitionDuration: 'fast',
    transitionTimingFunction: 'hover',
    _motionReduce: { transitionProperty: 'none' },
  }),
  stretchGlyph: css.class({ width: '14px', height: '14px' }),
  stretchUp: css.class({ width: '14px', height: '14px', transform: 'rotate(180deg)' }),
  row: css.class({
    display: 'flex',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 0.75,
    minHeight: '32px',
    paddingBlock: 0.5,
    paddingLeft: 1.5,
    paddingRight: 0.75,
    color: 'fg-muted',
  }),
  draftChip: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    paddingBlock: 0.25,
    paddingInline: 0.75,
    borderRadius: 'sm',
    backgroundColor: 'accent-subtle',
    color: 'accent-ink',
    fontSize: 'xs',
    fontWeight: 'medium',
    lineHeight: 'snug',
    whiteSpace: 'nowrap',
  }),
  place: css.class({ color: 'fg-muted', fontSize: 'xs', fontWeight: 'medium' }),
  path: css.class({ fontFamily: 'mono' }),
  range: css.class({ fontFamily: 'sans' }),
  actions: css.class({ display: 'inline-flex', alignItems: 'center', gap: 0.25, marginLeft: 'auto' }),
  remove: css.class({ _hover: { color: 'danger-ink' }, _focusVisible: { color: 'danger-ink' } }),
  body: css.class({
    margin: 0,
    paddingInline: 1.5,
    paddingBottom: 1.5,
    color: 'fg',
    fontSize: 'sm',
    lineHeight: 'base',
    whiteSpace: 'pre-wrap',
    overflowWrap: 'anywhere',
  }),
  warning: css.class({ margin: 0, paddingInline: 1.5, color: 'warning-ink', fontSize: 'xs', overflowWrap: 'anywhere' }),
}

export interface ReviewSpot {
  readonly threads: ReadonlyArray<ReviewThread>
  readonly kept: ReadonlyArray<{ readonly comment: KeptComment; readonly standing: ShownDraftStanding }>
  readonly closed: ReadonlyArray<ClosedText>
  readonly writing: ReadonlyArray<{ readonly field: LineField; readonly text: string }>
}

const nothing: ReviewSpot = { threads: [], kept: [], closed: [], writing: [] }

const mergedSpots = (left: ReviewSpot, right: ReviewSpot): ReviewSpot => ({
  threads: [...left.threads, ...right.threads],
  kept: [...left.kept, ...right.kept],
  closed: [...left.closed, ...right.closed],
  writing: [...left.writing, ...right.writing],
})

export interface FileReview {
  readonly context: ReviewContext
  readonly byLine: ReadonlyMap<PatchLine, ReviewSpot>
  readonly leftovers: ReviewSpot
  readonly commented: ReadonlySet<PatchLine>
  readonly writing: ReadonlyArray<LineField>
  readonly commentCount: number
  readonly hasMoreComments: boolean
  readonly threads: ReadonlyArray<ReviewThread>
}

export interface HunkRowsReview {
  readonly spots: ReadonlyMap<number, ReviewSpot>
  readonly commented: ReadonlySet<number>
}

// oxlint-disable-next-line antislop/no-export-bag -- the file review seam: the files view, whitespace diff and hunks plus the files scene tests share hunk review rows, file counts, leftovers and draft helpers
export const hunkRowsReviewOf = (options: {
  readonly review: FileReview
  readonly path: string
  readonly hunk: PatchHunk
  readonly hunks: ReadonlyArray<PatchHunk>
  readonly rows: ReadonlyArray<WhitespaceLine>
}): HunkRowsReview => {
  const { review, path, hunk, hunks, rows } = options
  const { context } = review
  const spots = new Map<number, ReviewSpot>()
  const commented = new Set<number>()
  const put = (rowIndex: number, spot: ReviewSpot) => {
    spots.set(rowIndex, mergedSpots(spots.get(rowIndex) ?? nothing, spot))
  }
  const spanOf = (anchor: ReviewAnchor) => anchorInHunks([hunk], anchor)
  const markRows = (anchor: ReviewAnchor, target: Set<number>) => {
    const span = spanOf(anchor)
    if (span === null) {
      return
    }
    const endsOnOld = anchor.end.side === 'old'
    rows.forEach((row, index) => {
      if (rowMarkedInSpan(row, span, endsOnOld)) {
        target.add(index)
      }
    })
  }
  const lastRowFor = (anchor: ReviewAnchor): number | null => {
    const span = spanOf(anchor)
    return span === null ? null : lastMarkedRowOf(rows, span, anchor.end.side === 'old')
  }
  for (const thread of review.threads) {
    if (thread.line === null || thread.isOutdated) {
      continue
    }
    const lineNumber = thread.line
    const rowIndex = rows.findIndex(row => row.hunkLines.some(({ line }) => isDiffLineAt(line, thread.side, lineNumber)))
    if (rowIndex !== -1) {
      put(rowIndex, { ...nothing, threads: [thread] })
    }
  }
  const writing = lineFieldsOf(context).filter(({ field }) => field.anchor.path === path)
  const closed = closedLineFieldsOf(context.review.drafts).filter(({ field }) => field.anchor.path === path)
  const openKeys = new Set(writing.map(({ field }) => reviewAnchorKey(field.anchor)))
  const kept = context.review.drafts.comments.filter(comment => comment.anchor.path === path)
  for (const comment of kept) {
    if (openKeys.has(reviewAnchorKey(comment.anchor))) {
      continue
    }
    const rowIndex = lastRowFor(comment.anchor)
    if (rowIndex !== null) {
      put(rowIndex, { ...nothing, kept: [{ comment, standing: draftStandingAmong(hunks, comment) }] })
    }
  }
  for (const entry of closed) {
    const rowIndex = lastRowFor(entry.field.anchor)
    if (rowIndex !== null) {
      put(rowIndex, { ...nothing, closed: [entry.closed] })
    }
    markRows(entry.field.anchor, commented)
  }
  for (const entry of writing) {
    const rowIndex = lastRowFor(entry.field.anchor)
    if (rowIndex !== null) {
      put(rowIndex, { ...nothing, writing: [entry] })
    }
    markRows(entry.field.anchor, commented)
  }
  const choosing = context.review.choosing
  if (choosing !== null && choosing.path === path) {
    const found = anchorBetweenWithinHunk(hunks, path, choosing.from, choosing.to)
    if (found !== null) {
      markRows(found.anchor, commented)
    }
  }
  return { spots, commented }
}

const lineFieldsOf = ({ review }: ReviewContext) => review.drafts.texts.flatMap(({ field, text }) => (field._tag === 'Line' ? [{ field, text }] : []))

const linesOf = (hunks: ReadonlyArray<PatchHunk>, anchor: ReviewAnchor): ReadonlyArray<PatchLine> => {
  const found = anchorInHunks(hunks, anchor)
  return found === null ? [] : found.lines.slice(found.first, found.last + 1)
}

export interface FileCommentCount {
  readonly commentCount: number
  readonly hasMoreComments: boolean
}

export const fileCommentCountOf = (options: {
  readonly path: string
  readonly threads: ReadonlyArray<ReviewThread>
  readonly allThreadsRead: boolean
  readonly review: PullRequestReviewState
}): FileCommentCount => {
  const kept = options.review.drafts.comments.filter(comment => comment.anchor.path === options.path)
  const read = options.threads.filter(thread => thread.path === options.path).map(thread => threadCommentsOf(thread, options.review))
  return {
    commentCount: kept.length + read.reduce((count, { comments }) => count + comments.length, 0),
    hasMoreComments: !options.allThreadsRead || read.some(({ nextCommentsCursor }) => nextCommentsCursor !== null),
  }
}

export const fileReviewOf = (options: {
  readonly path: string
  readonly hunks: ReadonlyArray<PatchHunk>
  readonly threads: ReadonlyArray<ReviewThread>
  readonly allThreadsRead: boolean
  readonly context: ReviewContext
}): FileReview => {
  const { path, hunks, context } = options
  const byLine = new Map<PatchLine, ReviewSpot>()
  const commented = new Set<PatchLine>()
  let leftovers = nothing
  const put = (line: PatchLine | undefined, spot: ReviewSpot) => {
    if (line === undefined) {
      leftovers = mergedSpots(leftovers, spot)
    } else {
      byLine.set(line, mergedSpots(byLine.get(line) ?? nothing, spot))
    }
  }
  const threads = options.threads.filter(thread => thread.path === path)
  for (const thread of threads) {
    const { line: number, side } = thread
    const line = number === null || thread.isOutdated ? undefined : hunks.flatMap(hunk => hunk.lines).find(each => isDiffLineAt(each, side, number))
    put(line, { ...nothing, threads: [thread] })
  }
  const writing = lineFieldsOf(context).filter(({ field }) => field.anchor.path === path)
  const closed = closedLineFieldsOf(context.review.drafts).filter(({ field }) => field.anchor.path === path)
  const openKeys = new Set(writing.map(({ field }) => reviewAnchorKey(field.anchor)))
  const kept = context.review.drafts.comments.filter(comment => comment.anchor.path === path)
  for (const comment of kept) {
    if (!openKeys.has(reviewAnchorKey(comment.anchor))) {
      put(linesOf(hunks, comment.anchor).at(-1), { ...nothing, kept: [{ comment, standing: draftStandingAmong(hunks, comment) }] })
    }
  }
  for (const entry of closed) {
    const lines = linesOf(hunks, entry.field.anchor)
    lines.forEach(line => commented.add(line))
    put(lines.at(-1), { ...nothing, closed: [entry.closed] })
  }
  for (const entry of writing) {
    const lines = linesOf(hunks, entry.field.anchor)
    lines.forEach(line => commented.add(line))
    put(lines.at(-1), { ...nothing, writing: [entry] })
  }
  const choosing = context.review.choosing
  if (choosing !== null && choosing.path === path) {
    const found = anchorBetweenWithinHunk(hunks, path, choosing.from, choosing.to)
    const span = found === null ? null : anchorSpanIn(found.lines, found.anchor)
    if (found !== null && span !== null) {
      for (const line of found.lines.slice(span.first, span.last + 1)) {
        commented.add(line)
      }
    }
  }
  const keptKeys = new Set(kept.map(({ anchor }) => reviewAnchorKey(anchor)))
  const comments = fileCommentCountOf({
    path,
    threads: options.threads,
    allThreadsRead: options.allThreadsRead,
    review: context.review,
  })
  return {
    context,
    byLine,
    leftovers,
    commented,
    writing: writing.flatMap(({ field }) => (keptKeys.has(reviewAnchorKey(field.anchor)) ? [] : [field])),
    commentCount: comments.commentCount,
    hasMoreComments: comments.hasMoreComments,
    threads,
  }
}

export const hasFileReview = (review: FileReview): boolean => review.byLine.size > 0

const isEmptySpot = (spot: ReviewSpot) => spot.threads.length === 0 && spot.kept.length === 0 && spot.closed.length === 0 && spot.writing.length === 0

const standingNoteOf = (standing: ShownDraftStanding, forgeName: string): string | null => {
  switch (standing) {
    case 'placed':
    case 'not-loaded':
      return null
    case 'changed':
      return 'These lines or the ones next to them may have changed since you wrote this.'
    case 'missing':
      return 'The diff no longer shows these lines, so this cannot be sent: copy what you need, then remove it.'
    case 'not-listed':
      return fileNotListedSentence(forgeName)
  }
}

const KeptCommentCard = (h: ReviewH, comment: KeptComment, standing: ShownDraftStanding, forgeName: string) => {
  const { anchor, body, quote } = comment
  const place = anchorLabel(anchor)
  const note = standingNoteOf(standing, forgeName)
  return h.article
    .key(`kept:${reviewAnchorKey(anchor)}`)
    .class(`${reviewCardClasses.dashedCard} ${styles.kept} ${phoneTargets}`)
    .attr('aria-label', `Your comment on ${anchor.path}, ${place}, not sent yet`)
    .attr('data-pr-kept-comment', standing)
    .children(
      h.div.class(styles.row).children(
        h.span.class(styles.draftChip).children('Not sent yet'),
        h.span
          .class(styles.place)
          .children(h.span.class(styles.path).children(anchor.path), h.span.class(styles.range).children(`, ${chosenLinesLabelOf(anchor)}`)),
        h.span.class(styles.actions).children(
          standing !== 'missing' &&
            standing !== 'not-loaded' &&
            standing !== 'not-listed' &&
            h.button
              .attr('type', 'button')
              .class(buttonClasses.ghostXs)
              .on('click', reviewing(ReviewMessage.OpenedField({ field: { _tag: 'Line', anchor, quote }, text: body })))
              .children('Edit'),
          h.button
            .attr('type', 'button')
            .class(`${buttonClasses.ghostXs} ${styles.remove}`)
            .on('click', reviewing(ReviewMessage.RemovedKeptComment({ anchor })))
            .children('Remove'),
        ),
      ),
      note !== null && h.p.class(styles.warning).children(note),
      h.p.class(styles.body).children(body),
    )
}

const StretchIconButton = (
  h: ReviewH,
  options: {
    readonly direction: 'above' | 'below'
    readonly field: LineField
    readonly fieldKey: string
    readonly target: ReviewAnchor | null
    readonly quote: ReturnType<typeof quotedLinesAt> | null
  },
) => {
  const { direction, field, fieldKey, target, quote } = options
  const message =
    target === null || quote === null
      ? null
      : reviewing(
          ReviewMessage.StretchedLines({
            from: field.anchor,
            to: target,
            quote,
            focusButton: direction,
          }),
        )
  return h.button
    .attr('type', 'button')
    .class(`${styles.stretchButton} ${phoneTargets}`)
    .ref((direction === 'above' ? LineAboveRef : LineBelowRef).at(fieldKey))
    .attr('aria-label', direction === 'above' ? 'Line above' : 'Line below')
    .attr('aria-disabled', String(message === null))
    .on('click', message === null ? () => undefined : message)
    .children(h.span.class(`${iconMasks.chevronDown} ${direction === 'above' ? styles.stretchUp : styles.stretchGlyph}`).attr('aria-hidden', 'true'))
}

const LineCommentForm = (h: ReviewH, context: ReviewContext, field: LineField, text: string) => {
  const key = reviewAnchorKey(field.anchor)
  const fieldKey = reviewFieldKey(field)
  const isKept = context.review.drafts.comments.some(({ anchor }) => reviewAnchorKey(anchor) === key)
  const chosen = context.facts.diff._tag === 'Read' ? chosenLinesInFilesOf(context.facts.diff.files, field.anchor) : null
  const picking = context.review.choosingLines?.fieldKey === fieldKey
  const stretchTarget = (direction: 'above' | 'below') => {
    if (chosen === null) {
      return null
    }
    const file = context.facts.diff._tag === 'Read' ? context.facts.diff.files.find(each => each.path === field.anchor.path) : undefined
    const rows =
      file === undefined || file.patch === null
        ? realRowsOf(chosen.hunk)
        : rowsOfFileHunk(file, chosen.hunk, context.diffSettings.hideWhitespaceChanges, context.revealedWhitespace)
    const target = neighbourAnchorOf(chosen.hunk, field.anchor, direction, rows)
    if (target === null || stretchedAnchorTaken(context.review, target)) {
      return null
    }
    const quote = quotedLinesAt([chosen.hunk], target)
    return quote === null ? null : { target, quote }
  }
  const above = stretchTarget('above')
  const below = stretchTarget('below')
  const controls = isKept
    ? null
    : [
        StretchIconButton(h, { direction: 'above', field, fieldKey, target: above?.target ?? null, quote: above?.quote ?? null }),
        StretchIconButton(h, { direction: 'below', field, fieldKey, target: below?.target ?? null, quote: below?.quote ?? null }),
      ]
  const feedback = chosen === null ? null : ChosenLinesFieldFeedback(h, { context, field, hunk: chosen.hunk, lines: chosen.lines })
  return ReviewFieldForm(h, {
    field,
    context,
    text,
    label: `Comment on ${anchorLabel(field.anchor)}`,
    placeholder: 'Write a comment',
    submit: isKept ? 'Update comment' : 'Add to review',
    submitting: 'Adding…',
    header: {
      label: picking ? 'Pick the other line' : chosenLinesLabelOf(field.anchor),
      ...(picking ? { accent: true } : null),
      ...(isKept
        ? null
        : {
            chooseLines: {
              pressed: picking,
              onPress: reviewing(ReviewMessage.ToggledChooseLines({ field })),
            },
          }),
      ...(controls === null ? null : { controls }),
    },
    ...(chosen === null
      ? null
      : {
          footerStart: ChosenLinesFieldButton(h, { context, field, hunk: chosen.hunk, lines: chosen.lines }),
        }),
    ...(feedback === null ? null : { feedback }),
    closes: true,
  }).key(`writing:${key}`)
}

const Spot = (h: ReviewH, context: ReviewContext, options: { readonly spot: ReviewSpot; readonly onItsLine: boolean; readonly lostClosedNote?: string }) => {
  const { spot, onItsLine } = options
  return [
    ...spot.threads.map(thread => ThreadCard(h, { thread, context, onItsLine })),
    ...spot.kept.map(({ comment, standing }) => KeptCommentCard(h, comment, standing, context.forgeName)),
    ...spot.closed.map(closed =>
      onItsLine
        ? ClosedTextLine(h, { closed, context })
        : LostClosedTextLine(h, {
            closed,
            context,
            kind: 'comment',
            note: options.lostClosedNote ?? 'The diff no longer shows these lines: copy what you need, then delete it.',
          }),
    ),
    ...spot.writing.map(({ field, text }) => LineCommentForm(h, context, field, text)),
  ]
}

export const HunkSpotUnder = (
  h: ReviewH,
  options: { readonly review: FileReview; readonly spot: ReviewSpot; readonly key: string; readonly refKey?: string },
) => {
  const block = h.div.key(options.key).class(styles.under).attr('data-diff-under-line', '').attr('tabIndex', '-1')
  const placed = options.refKey === undefined ? block : block.ref(DiffSpotUnderRef.at(options.refKey))
  return placed.children(Spot(h, options.review.context, { spot: options.spot, onItsLine: true }))
}

export const FileReviewLeftovers = (h: ReviewH, review: FileReview) =>
  !isEmptySpot(review.leftovers) &&
  h.div
    .key('leftovers')
    .class(styles.under)
    .attr('data-diff-leftovers', '')
    .children(Spot(h, review.context, { spot: review.leftovers, onItsLine: false }))

export const DraftsOffTheDiff = (
  h: ReviewH,
  paths: ReadonlySet<string>,
  context: ReviewContext,
  options: { readonly threads?: ReadonlyArray<ReviewThread>; readonly filesTruncated?: boolean; readonly filesAtLimit?: boolean } = {},
) => {
  const kept = context.review.drafts.comments.filter(({ anchor }) => !paths.has(anchor.path))
  const writing = lineFieldsOf(context).filter(({ field }) => !paths.has(field.anchor.path))
  const closed = closedLineFieldsOf(context.review.drafts)
    .filter(({ field }) => !paths.has(field.anchor.path))
    .map(({ closed }) => closed)
  if (options.filesTruncated === true) {
    const threads = (options.threads ?? []).filter(thread => !paths.has(thread.path))
    const atLimit = options.filesAtLimit === true
    const standing = atLimit ? ('not-listed' as const) : ('not-loaded' as const)
    const spot: ReviewSpot = { threads, kept: kept.map(comment => ({ comment, standing })), closed, writing }
    const forgeName = context.forgeName
    const limit = context.fileListLimit.toLocaleString('en-US')
    return (
      !isEmptySpot(spot) &&
      h.section
        .key(atLimit ? 'comments-not-listed' : 'comments-not-loaded')
        .class(styles.under)
        .attr('aria-label', atLimit ? `Comments and discussions on files ${forgeName} does not list` : 'Comments and discussions on files not loaded yet')
        .children(
          h.p
            .class(panelClasses.note)
            .children(
              atLimit
                ? `These are on files past the ${limit} that ${forgeName} lists for a pull request.`
                : 'These are on files not among the files loaded so far: load more files to check whether they are in this diff.',
            ),
          ...Spot(h, context, {
            spot,
            onItsLine: false,
            lostClosedNote: atLimit
              ? `This unfinished comment is on a file past the ${limit} that ${forgeName} lists: copy what you need, then delete it.`
              : 'This unfinished comment is on a file not loaded yet: copy what you need, then delete it.',
          }),
        )
    )
  }
  const spot: ReviewSpot = { threads: [], kept: kept.map(comment => ({ comment, standing: 'missing' as const })), closed, writing }
  return (
    !isEmptySpot(spot) &&
    h.section
      .key('drafts-off-the-diff')
      .class(styles.under)
      .attr('aria-label', 'Your comments on files no longer in this diff')
      .children(h.p.class(panelClasses.note).children('Your comments on files this diff no longer shows:'), ...Spot(h, context, { spot, onItsLine: false }))
  )
}
