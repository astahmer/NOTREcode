import { Match, Schema } from 'effect'
import { anchorInHunks, anchorLabel, anchorReaching, diffLineKey, diffLineRefOf, isDiffLineAt } from '../../domain/diff-placement.ts'
import type { PullRequestFile } from '../../domain/pull-request-files.ts'
import { ReviewAnchor, reviewAnchorKey } from '../../domain/pull-request-review.ts'
import type { DiffLineRef } from '../../domain/pull-request-review.ts'
import { commitsOfShownDiff } from '../../domain/shown-diff.ts'
import type { ShownDiff } from '../../domain/shown-diff.ts'
import { parsedHunksOf } from '../pull-request-detail/parsed-patch-hunks.ts'
import { rowsOfFileHunk } from '../pull-request-detail/whitespace-hunks.ts'
import type { PatchHunk, PatchLine } from '../../domain/unified-patch.ts'
import { realRowsOf, rowMarkedInSpan } from '../../domain/whitespace-changes.ts'
import type { WhitespaceLine } from '../../domain/whitespace-changes.ts'
import type { PullRequestReviewState } from '../pull-request-review/pull-request-review-state.ts'
import { handoffThreadLabelOf } from './handoff-state.ts'
import type { HandoffButtonWords, HandoffSubject, HandoffTargets } from './handoff-state.ts'
import type { ChosenLinesMessage } from './chosen-lines-message.ts'

export const ChosenLinesSelection = Schema.Struct({
  anchor: ReviewAnchor,
  commit: Schema.String,
  wholePullRequest: Schema.Boolean,
})
export type ChosenLinesSelection = typeof ChosenLinesSelection.Type

export const ChosenLinesState = Schema.Struct({
  selection: Schema.NullOr(ChosenLinesSelection),
})
export type ChosenLinesState = typeof ChosenLinesState.Type

export const initialChosenLinesState: ChosenLinesState = { selection: null }

export type ChosenLinesDirection = 'above' | 'below'

export const chosenLineButtonKey = diffLineKey

// oxlint-disable-next-line antislop/no-export-bag -- the chosen lines state seam: the detail views, review context, handoff views and chosen lines tests share the selection state, picking, stretching and subject helpers
export const chooseLineLabelOf = (anchor: Pick<ReviewAnchor, 'end'>): string => `Choose ${anchorLabel({ start: null, end: anchor.end })}`

export const chosenLinesLabelOf = (anchor: ReviewAnchor): string => {
  const label = anchorLabel(anchor)
  return `${label.charAt(0).toUpperCase()}${label.slice(1)}`
}

export const chosenLinesButtonWordsOf = (targets: HandoffTargets, one: boolean): HandoffButtonWords => {
  const line = one ? 'line' : 'lines'
  const thisLine = one ? 'this line' : 'these lines'
  return Match.value(targets).pipe(
    Match.tag('None', () => ({
      label: `Add ${line} to new thread`,
      tip: `Starts a thread on this pull request's branch and puts ${thisLine} in its message box as context, for you to ask your question`,
      hasPopup: false,
    })),
    Match.tag('One', targets => ({
      label: `Add ${line} to thread`,
      tip: `Puts ${thisLine} in the message box of ${handoffThreadLabelOf(targets.thread.title, 'the linked thread')} as context, for you to ask your question`,
      hasPopup: false,
    })),
    Match.tag('Several', targets => ({
      label: `Add ${line} to thread`,
      tip: `Choose which of the ${targets.threads.length} linked threads gets ${thisLine}`,
      hasPopup: true,
    })),
    Match.tag('Reading', 'Unreadable', () => ({
      label: `Add ${line} to thread`,
      tip: `Reads the linked threads, then puts ${thisLine} in a message box`,
      hasPopup: false,
    })),
    Match.exhaustive,
  )
}

const startNewChoice = (commit: string, wholePullRequest: boolean, path: string, ref: DiffLineRef): ChosenLinesState => ({
  selection: { anchor: { path, start: null, end: ref }, commit, wholePullRequest },
})

export const pickChosenLine = (
  state: ChosenLinesState,
  options: {
    readonly commit: string
    readonly wholePullRequest: boolean
    readonly path: string
    readonly hunk: PatchHunk
    readonly ref: DiffLineRef
    readonly shift: boolean
  },
): ChosenLinesState => {
  const current = state.selection
  if (
    !options.shift ||
    current === null ||
    current.commit !== options.commit ||
    current.wholePullRequest !== options.wholePullRequest ||
    current.anchor.path !== options.path
  ) {
    return startNewChoice(options.commit, options.wholePullRequest, options.path, options.ref)
  }
  const stretched = anchorReaching(options.hunk.lines, current.anchor, options.ref)
  return stretched === null
    ? startNewChoice(options.commit, options.wholePullRequest, options.path, options.ref)
    : { selection: { anchor: stretched, commit: options.commit, wholePullRequest: options.wholePullRequest } }
}

export const neighbourAnchorOf = (
  hunk: PatchHunk,
  anchor: ReviewAnchor,
  direction: ChosenLinesDirection,
  rows: ReadonlyArray<WhitespaceLine> = realRowsOf(hunk),
): ReviewAnchor | null => {
  const found = anchorInHunks([hunk], anchor)
  if (found === null) {
    return null
  }
  const endsOnOld = anchor.end.side === 'old'
  let firstRow: number | null = null
  let lastRow: number | null = null
  rows.forEach((row, index) => {
    if (rowMarkedInSpan(row, found, endsOnOld)) {
      if (firstRow === null) {
        firstRow = index
      }
      lastRow = index
    }
  })
  if (firstRow === null || lastRow === null) {
    return null
  }
  const step = direction === 'above' ? -1 : 1
  let index = direction === 'above' ? firstRow - 1 : lastRow + 1
  while (index >= 0 && index < rows.length) {
    const row = rows[index]
    const ref = row === undefined ? null : endsOnOld && row.matched ? diffLineRefOf(row.hunkLines[0].line) : diffLineRefOf(row.drawnLine)
    if (ref !== null) {
      return anchorReaching(hunk.lines, anchor, ref)
    }
    index += step
  }
  return null
}

export const stretchChosenLines = (
  state: ChosenLinesState,
  hunk: PatchHunk,
  direction: ChosenLinesDirection,
  rows: ReadonlyArray<WhitespaceLine> = realRowsOf(hunk),
): ChosenLinesState => {
  const selection = state.selection
  if (selection === null) {
    return state
  }
  const anchor = neighbourAnchorOf(hunk, selection.anchor, direction, rows)
  return anchor === null ? state : { selection: { ...selection, anchor } }
}

export const clearChosenLines = (state: ChosenLinesState): ChosenLinesState => (state.selection === null ? state : initialChosenLinesState)

export const keptCommentAt = (review: Pick<PullRequestReviewState, 'drafts'>, anchor: ReviewAnchor): boolean => {
  const key = reviewAnchorKey(anchor)
  return review.drafts.comments.some(comment => reviewAnchorKey(comment.anchor) === key)
}

export const stretchedAnchorTaken = (review: Pick<PullRequestReviewState, 'drafts'>, to: ReviewAnchor): boolean => {
  const key = reviewAnchorKey(to)
  return (
    review.drafts.comments.some(comment => reviewAnchorKey(comment.anchor) === key) ||
    review.drafts.texts.some(entry => entry.field._tag === 'Line' && reviewAnchorKey(entry.field.anchor) === key) ||
    review.drafts.closedTexts.some(entry => entry.field._tag === 'Line' && reviewAnchorKey(entry.field.anchor) === key)
  )
}

export const chosenLinesInFileOf = (
  file: Pick<PullRequestFile, 'path' | 'patch'>,
  anchor: ReviewAnchor,
): { readonly hunk: PatchHunk; readonly lines: ReadonlyArray<PatchLine> } | null => {
  if (file.path !== anchor.path || file.patch === null) {
    return null
  }
  for (const hunk of parsedHunksOf(file, file.patch)) {
    const found = anchorInHunks([hunk], anchor)
    if (found !== null) {
      return { hunk, lines: found.lines.slice(found.first, found.last + 1) }
    }
  }
  return null
}

export const chosenLinesInFilesOf = (
  files: ReadonlyArray<PullRequestFile>,
  anchor: ReviewAnchor,
): { readonly hunk: PatchHunk; readonly lines: ReadonlyArray<PatchLine> } | null => {
  const file = files.find(each => each.path === anchor.path)
  return file === undefined ? null : chosenLinesInFileOf(file, anchor)
}

export const shownCommitOf = (shownDiff: ShownDiff): string | null => commitsOfShownDiff(shownDiff).newSide

export const visibleChosenLinesOf = (state: ChosenLinesState, shownDiff: ShownDiff): ChosenLinesSelection | null => {
  const selection = state.selection
  const commit = shownCommitOf(shownDiff)
  const wholePullRequest = shownDiff._tag === 'AllChanges'
  return selection !== null && commit !== null && selection.commit === commit && selection.wholePullRequest === wholePullRequest ? selection : null
}

export const chosenLinesSubjectOf = (
  shownDiff: ShownDiff,
  anchor: ReviewAnchor,
  lines: ReadonlyArray<PatchLine>,
): Extract<HandoffSubject, { readonly _tag: 'Lines' }> | null => {
  const { newSide, oldSide } = commitsOfShownDiff(shownDiff)
  if (newSide === null) {
    return null
  }
  return {
    _tag: 'Lines',
    anchor,
    wholePullRequest: shownDiff._tag === 'AllChanges',
    newSide,
    oldSide,
    lines: lines.map(line => ({ ...line })),
  }
}

type ChosenLinesFocus =
  | { readonly _tag: 'ChooseLine'; readonly path: string; readonly ref: DiffLineRef }
  | { readonly _tag: 'Action' }
  | { readonly _tag: 'Above' }
  | { readonly _tag: 'Below' }

export interface ChosenLinesTransition {
  readonly state: ChosenLinesState
  readonly focus: ChosenLinesFocus | null
}

export interface ChosenLinesFacts {
  readonly shownDiff: ShownDiff
  readonly files: ReadonlyArray<PullRequestFile>
  readonly hideWhitespaceChanges: boolean
  readonly revealedWhitespace: ReadonlyArray<string>
}

export const chosenLinesTransition = (state: ChosenLinesState, message: ChosenLinesMessage, facts: ChosenLinesFacts): ChosenLinesTransition => {
  const commit = shownCommitOf(facts.shownDiff)
  const handleLineAboveOrLineBelow = (value: Extract<typeof message, { readonly _tag: 'LineAbove' | 'LineBelow' }>) => {
    const selection = visibleChosenLinesOf(state, facts.shownDiff)
    if (selection === null) {
      return { state, focus: null } as const
    }
    const file = facts.files.find(each => each.path === selection.anchor.path)
    if (file === undefined) {
      return { state, focus: null } as const
    }
    const place = chosenLinesInFileOf(file, selection.anchor)
    if (place === null) {
      return { state, focus: null } as const
    }
    const direction: ChosenLinesDirection = value._tag === 'LineAbove' ? 'above' : 'below'
    const rows = rowsOfFileHunk(file, place.hunk, facts.hideWhitespaceChanges, facts.revealedWhitespace)
    const next = stretchChosenLines(state, place.hunk, direction, rows)
    if (next === state || next.selection === null) {
      return { state, focus: null } as const
    }
    return {
      state: next,
      focus:
        neighbourAnchorOf(place.hunk, next.selection.anchor, direction, rows) === null
          ? ({ _tag: 'Action' } as const)
          : direction === 'above'
            ? ({ _tag: 'Above' } as const)
            : ({ _tag: 'Below' } as const),
    } as const
  }
  return Match.valueTags(message, {
    PickedLine: message => {
      if (commit === null) {
        return { state, focus: null } as const
      }
      const file = facts.files.find(each => each.path === message.path)
      if (file === undefined || file.patch === null) {
        return { state, focus: null } as const
      }
      const hunk = parsedHunksOf(file, file.patch).find(each => each.lines.some(line => isDiffLineAt(line, message.ref.side, message.ref.line)))
      if (hunk === undefined) {
        return { state, focus: null } as const
      }
      const wholePullRequest = facts.shownDiff._tag === 'AllChanges'
      const next = pickChosenLine(state, { commit, wholePullRequest, path: message.path, hunk, ref: message.ref, shift: message.shift })
      const changed =
        next.selection !== null &&
        (state.selection === null ||
          state.selection.commit !== next.selection.commit ||
          state.selection.wholePullRequest !== next.selection.wholePullRequest ||
          reviewAnchorKey(state.selection.anchor) !== reviewAnchorKey(next.selection.anchor))
      return {
        state: next,
        focus: changed ? ({ _tag: 'ChooseLine', path: message.path, ref: message.ref } as const) : null,
      } as const
    },
    LineAbove: handleLineAboveOrLineBelow,
    LineBelow: handleLineAboveOrLineBelow,
    Cleared: () => {
      const selection = visibleChosenLinesOf(state, facts.shownDiff)
      if (selection === null) {
        return { state: clearChosenLines(state), focus: null } as const
      }
      const file = facts.files.find(each => each.path === selection.anchor.path)
      const place = file === undefined ? null : chosenLinesInFileOf(file, selection.anchor)
      const row =
        file === undefined || place === null
          ? undefined
          : rowsOfFileHunk(file, place.hunk, facts.hideWhitespaceChanges, facts.revealedWhitespace).find(candidate =>
              candidate.hunkLines.some(({ line }) => isDiffLineAt(line, selection.anchor.end.side, selection.anchor.end.line)),
            )
      const ref = row === undefined ? selection.anchor.end : (diffLineRefOf(row.drawnLine) ?? selection.anchor.end)
      return {
        state: clearChosenLines(state),
        focus: { _tag: 'ChooseLine', path: selection.anchor.path, ref } as const,
      } as const
    },
  })
}
