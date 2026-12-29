import '../../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { DateTime } from 'effect'
import type { ReviewAnchor } from '../../../src/domain/pull-request-review.ts'
import { parseUnifiedPatch } from '../../../src/domain/unified-patch.ts'
import type { PatchHunk, PatchLine } from '../../../src/domain/unified-patch.ts'
import { whitespaceHunkOf } from '../../../src/domain/whitespace-changes.ts'
import { ThreadId } from '../../../src/domain/thread-pull-request-link.ts'
import type { LinkedThread } from '../../../src/domain/thread-pull-request-link.ts'
import { makePullRequestFile } from '../../support/pull-request-fixtures.ts'
import { noReviewDrafts } from '../../../src/ui/pull-request-review/review-drafts-change.ts'
import { ChosenLinesMessage } from '../../../src/ui/pull-request-handoff/chosen-lines-message.ts'
import {
  chooseLineLabelOf,
  chosenLinesButtonWordsOf,
  chosenLinesInFileOf,
  chosenLinesLabelOf,
  chosenLinesSubjectOf,
  chosenLinesTransition,
  clearChosenLines,
  initialChosenLinesState,
  neighbourAnchorOf,
  pickChosenLine,
  shownCommitOf,
  stretchChosenLines,
  stretchedAnchorTaken,
  visibleChosenLinesOf,
} from '../../../src/ui/pull-request-handoff/chosen-lines-state.ts'
import { handoffNoteTextOf, handoffSubjectKey } from '../../../src/ui/pull-request-handoff/handoff-state.ts'
import type { HandoffSubject } from '../../../src/ui/pull-request-handoff/handoff-state.ts'
import type { ChosenLinesState } from '../../../src/ui/pull-request-handoff/chosen-lines-state.ts'

const path = 'src/queue.ts'
const commit = 'f3c2a1b0d9e8f7a6b5c4d3e2f1a0b9c8d7e6f5a4'
const parent = '1111111111111111111111111111111111111111'
const otherCommit = '2222222222222222222222222222222222222222'

const patch = '@@ -1,4 +1,4 @@\n const one = 1\n-const two = 2\n\\ No newline at end of file\n+const two = 3\n const three = 3'
const hunkOf = (text: string): PatchHunk => {
  const hunk = parseUnifiedPatch(text)[0]
  if (hunk === undefined) {
    throw new Error('hunk missing')
  }
  return hunk
}
const hunk = hunkOf(patch)
const lines = hunk.lines
const lineAt = (index: number): PatchLine => {
  const line = lines[index]
  if (line === undefined) {
    throw new Error('line missing')
  }
  return line
}
const refAt = (index: number) => {
  const line = lineAt(index)
  return line.newLine !== null ? { side: 'new' as const, line: line.newLine } : { side: 'old' as const, line: line.oldLine ?? 0 }
}

const selectionOf = (state: ChosenLinesState) => {
  if (state.selection === null) {
    throw new Error('selection missing')
  }
  return state.selection
}

const single = (index: number, shift = false, state = initialChosenLinesState, wholePullRequest = false) =>
  pickChosenLine(state, { commit, wholePullRequest, path, hunk, ref: refAt(index), shift })

const thread = (id: string, title: string, at: string): LinkedThread => ({ threadId: ThreadId.make(id), title, linkedAt: DateTime.makeUnsafe(at) })
const queueMerges = thread('t1', 'Queue merges', '2026-12-13T09:00:00Z')

describe('chosen lines state', () => {
  it('chooses one line, stretches down and up across a note line, and starts again without shift', () => {
    const chosen = single(1)
    expect(chosen.selection?.anchor).toEqual({ path, start: null, end: { side: 'old', line: 2 } })

    const down = single(3, true, chosen)
    expect(down.selection?.anchor).toEqual({ path, start: { side: 'old', line: 2 }, end: { side: 'new', line: 2 } })
    expect(chosenLinesLabelOf(selectionOf(down).anchor)).toBe('Lines removed 2 to 2')

    const up = single(0, true, down)
    expect(up.selection?.anchor).toEqual({ path, start: { side: 'new', line: 1 }, end: { side: 'new', line: 2 } })

    const again = single(4, false, up)
    expect(again.selection?.anchor).toEqual({ path, start: null, end: { side: 'new', line: 3 } })
  })

  it('starts a new choice when shift is held for another path, commit or hunk', () => {
    const chosen = single(1)
    expect(single(3, true, { selection: { ...selectionOf(chosen), commit: otherCommit } }).selection?.anchor).toEqual({
      path,
      start: null,
      end: refAt(3),
    })
    expect(single(3, true, { selection: { ...selectionOf(chosen), anchor: { ...selectionOf(chosen).anchor, path: 'other.ts' } } }).selection?.anchor).toEqual({
      path,
      start: null,
      end: refAt(3),
    })
    expect(
      pickChosenLine(chosen, { commit, wholePullRequest: false, path, hunk: { header: '@@ -9 +9 @@', lines: [lineAt(0)] }, ref: refAt(0), shift: true })
        .selection?.anchor,
    ).toEqual({
      path,
      start: null,
      end: refAt(0),
    })
  })

  it('adds the line above or below, skipping note lines and stopping at hunk edges', () => {
    const middle = single(1)
    expect(neighbourAnchorOf(hunk, selectionOf(middle).anchor, 'above')).toEqual({ path, start: { side: 'new', line: 1 }, end: { side: 'old', line: 2 } })
    const below = stretchChosenLines(middle, hunk, 'below')
    expect(below.selection?.anchor).toEqual({ path, start: { side: 'old', line: 2 }, end: { side: 'new', line: 2 } })
    const above = stretchChosenLines(below, hunk, 'above')
    expect(above.selection?.anchor).toEqual({ path, start: { side: 'new', line: 1 }, end: { side: 'new', line: 2 } })

    const first = single(0)
    expect(stretchChosenLines(first, hunk, 'above')).toBe(first)
    expect(neighbourAnchorOf(hunk, selectionOf(first).anchor, 'above')).toBeNull()

    const last = single(4)
    expect(stretchChosenLines(last, hunk, 'below')).toBe(last)
    expect(neighbourAnchorOf(hunk, selectionOf(last).anchor, 'below')).toBeNull()

    const trailingNote = hunkOf('@@ -1 +1 @@\n-const a = 1\n+const a = 2\n\\ No newline at end of file')
    const trailingAnchor: ReviewAnchor = { path, start: null, end: { side: 'new', line: 1 } }
    expect(neighbourAnchorOf(trailingNote, trailingAnchor, 'below')).toBeNull()
  })

  it('reaches the removed line of a matched pair beside an old-side anchor, both above and below', () => {
    const pairHunk = hunkOf('@@ -1,6 +1,6 @@\n const top = 1\n-  r1\n-  r2\n+ r1\n+ r2\n const keep = 1\n-const flag = true\n+const flag = false')
    const rows = whitespaceHunkOf(pairHunk).lines.filter(row => row.matched)
    const oldR1: ReviewAnchor = { path, start: null, end: { side: 'old', line: 2 } }
    const oldR2: ReviewAnchor = { path, start: null, end: { side: 'old', line: 3 } }
    expect(neighbourAnchorOf(pairHunk, oldR2, 'above', rows)).toEqual({ path, start: { side: 'old', line: 2 }, end: { side: 'old', line: 3 } })
    expect(neighbourAnchorOf(pairHunk, oldR1, 'below', rows)).toEqual({ path, start: { side: 'old', line: 2 }, end: { side: 'old', line: 3 } })
    expect(rows.map(row => row.drawnLine.text)).toEqual([' r1', ' r2'])
    expect(rows.map(row => row.hunkLines.map(({ line }) => [line.kind, line.oldLine, line.newLine]))).toEqual([
      [
        ['removed', 2, null],
        ['added', null, 2],
      ],
      [
        ['removed', 3, null],
        ['added', null, 3],
      ],
    ])
    const state = { selection: { anchor: oldR2, commit, wholePullRequest: false } }
    expect(stretchChosenLines(state, pairHunk, 'above', whitespaceHunkOf(pairHunk).lines)?.selection?.anchor).toEqual({
      path,
      start: { side: 'old', line: 2 },
      end: { side: 'old', line: 3 },
    })
  })

  it('focuses the drawn pair row when Clear maps an old-side end to the visible button', () => {
    const pairPatch = '@@ -1,5 +1,5 @@\n const top = 1\n-  r1\n-  r2\n+ r1\n+ r2\n const keep = 1\n-const flag = true\n+const flag = false'
    const pairHunk = hunkOf(pairPatch)
    const pairFile = makePullRequestFile({ path, patch: pairPatch })
    const shown = { _tag: 'OneCommit' as const, sha: commit, parentSha: parent }
    const fileFacts = { shownDiff: shown, files: [pairFile], hideWhitespaceChanges: true, revealedWhitespace: [] }
    const initial = pickChosenLine(initialChosenLinesState, {
      commit,
      wholePullRequest: false,
      path,
      hunk: pairHunk,
      ref: { side: 'old', line: 2 },
      shift: false,
    })
    const stretched = chosenLinesTransition(initial, ChosenLinesMessage.LineBelow(), fileFacts)
    expect(stretched.state.selection?.anchor).toEqual({ path, start: { side: 'old', line: 2 }, end: { side: 'old', line: 3 } })
    const cleared = chosenLinesTransition(stretched.state, ChosenLinesMessage.Cleared(), fileFacts)
    expect(cleared.state).toEqual(initialChosenLinesState)
    expect(cleared.focus).toEqual({ _tag: 'ChooseLine', path, ref: { side: 'new', line: 3 } })
  })

  it('clears the choice and leaves an empty state', () => {
    expect(clearChosenLines(single(1))).toEqual(initialChosenLinesState)
    expect(clearChosenLines(initialChosenLinesState)).toEqual(initialChosenLinesState)
  })

  it('keeps only the choice made in the shown commit', () => {
    const chosen = single(1)
    const shown = { _tag: 'OneCommit' as const, sha: commit, parentSha: parent }
    expect(visibleChosenLinesOf(chosen, shown)).toEqual(chosen.selection)
    expect(visibleChosenLinesOf(chosen, { _tag: 'OneCommit', sha: otherCommit, parentSha: parent })).toBeNull()
    expect(shownCommitOf({ _tag: 'AllChanges', headSha: null })).toBeNull()
    expect(shownCommitOf({ _tag: 'AllChanges', headSha: commit })).toBe(commit)
  })

  it('keeps a choice to the view it was made in, whole pull request or one commit', () => {
    const allChanges = { _tag: 'AllChanges' as const, headSha: commit }
    const oneCommit = { _tag: 'OneCommit' as const, sha: commit, parentSha: parent }
    const inWhole = pickChosenLine(initialChosenLinesState, { commit, wholePullRequest: true, path, hunk, ref: refAt(3), shift: false })
    expect(selectionOf(inWhole).wholePullRequest).toBe(true)
    expect(visibleChosenLinesOf(inWhole, allChanges)).not.toBeNull()
    expect(visibleChosenLinesOf(inWhole, oneCommit)).toBeNull()

    const inOne = pickChosenLine(initialChosenLinesState, { commit, wholePullRequest: false, path, hunk, ref: refAt(3), shift: false })
    expect(selectionOf(inOne).wholePullRequest).toBe(false)
    expect(visibleChosenLinesOf(inOne, oneCommit)).not.toBeNull()
    expect(visibleChosenLinesOf(inOne, allChanges)).toBeNull()

    const restarted = pickChosenLine(inWhole, { commit, wholePullRequest: false, path, hunk, ref: refAt(4), shift: true })
    expect(selectionOf(restarted).wholePullRequest).toBe(false)
    expect(selectionOf(restarted).anchor).toEqual({ path, start: null, end: refAt(4) })
  })

  it('reads the chosen lines from the cached hunks of the same file', () => {
    const file = makePullRequestFile()
    const anchor: ReviewAnchor = { path: 'src/queue.ts', start: null, end: { side: 'new', line: 2 } }
    const first = chosenLinesInFileOf(file, anchor)
    const second = chosenLinesInFileOf(file, anchor)
    expect(first).not.toBeNull()
    expect(second?.hunk).toBe(first?.hunk)
  })

  it('focuses the pressed line button after the first pick, a stretch down, a stretch up and a pick in another file', () => {
    const otherPath = 'src/other.ts'
    const files = [
      { path, previousPath: null, status: 'modified' as const, additions: 1, deletions: 1, patch },
      { path: otherPath, previousPath: null, status: 'modified' as const, additions: 1, deletions: 1, patch: '@@ -1 +1 @@\n const other = 1' },
    ]
    const shown = { _tag: 'OneCommit' as const, sha: commit, parentSha: parent }
    const firstRef = refAt(3)
    const first = chosenLinesTransition(initialChosenLinesState, ChosenLinesMessage.PickedLine({ path, ref: firstRef, shift: false }), {
      shownDiff: shown,
      files,
      hideWhitespaceChanges: false,
      revealedWhitespace: [],
    })
    expect(first.focus).toEqual({ _tag: 'ChooseLine', path, ref: firstRef })

    const downRef = refAt(4)
    const down = chosenLinesTransition(first.state, ChosenLinesMessage.PickedLine({ path, ref: downRef, shift: true }), {
      shownDiff: shown,
      files,
      hideWhitespaceChanges: false,
      revealedWhitespace: [],
    })
    expect(down.state.selection?.anchor).toEqual({ path, start: firstRef, end: downRef })
    expect(down.focus).toEqual({ _tag: 'ChooseLine', path, ref: downRef })

    const upRef = refAt(0)
    const up = chosenLinesTransition(down.state, ChosenLinesMessage.PickedLine({ path, ref: upRef, shift: true }), {
      shownDiff: shown,
      files,
      hideWhitespaceChanges: false,
      revealedWhitespace: [],
    })
    expect(up.state.selection?.anchor).toEqual({ path, start: upRef, end: downRef })
    expect(up.focus).toEqual({ _tag: 'ChooseLine', path, ref: upRef })

    const otherRef = { side: 'new' as const, line: 1 }
    const other = chosenLinesTransition(up.state, ChosenLinesMessage.PickedLine({ path: otherPath, ref: otherRef, shift: false }), {
      shownDiff: shown,
      files,
      hideWhitespaceChanges: false,
      revealedWhitespace: [],
    })
    expect(other.state.selection?.anchor).toEqual({ path: otherPath, start: null, end: otherRef })
    expect(other.focus).toEqual({ _tag: 'ChooseLine', path: otherPath, ref: otherRef })
  })

  it('focuses the pressed line button while it stays enabled, and the add button once it is disabled', () => {
    const files = [
      {
        path,
        previousPath: null,
        status: 'modified' as const,
        additions: 1,
        deletions: 1,
        patch,
      },
    ]
    const shown = { _tag: 'OneCommit' as const, sha: commit, parentSha: parent }
    const chosen = single(1)
    const toLast = chosenLinesTransition(chosen, ChosenLinesMessage.LineBelow(), {
      shownDiff: shown,
      files,
      hideWhitespaceChanges: false,
      revealedWhitespace: [],
    })
    expect(toLast.state.selection?.anchor.end).toEqual({ side: 'new', line: 2 })
    expect(toLast.focus).toEqual({ _tag: 'Below' })
    const atLast = chosenLinesTransition(toLast.state, ChosenLinesMessage.LineBelow(), {
      shownDiff: shown,
      files,
      hideWhitespaceChanges: false,
      revealedWhitespace: [],
    })
    expect(atLast.state.selection?.anchor).toEqual({ path, start: { side: 'old', line: 2 }, end: { side: 'new', line: 3 } })
    expect(atLast.focus).toEqual({ _tag: 'Action' })
    const cleared = chosenLinesTransition(chosen, ChosenLinesMessage.Cleared(), {
      shownDiff: shown,
      files,
      hideWhitespaceChanges: false,
      revealedWhitespace: [],
    })
    expect(cleared.state).toEqual(initialChosenLinesState)
    expect(cleared.focus).toEqual({ _tag: 'ChooseLine', path, ref: { side: 'old', line: 2 } })
  })

  it('finds a kept comment or an open line field at the place a stretch would reach', () => {
    const to: ReviewAnchor = { path, start: null, end: { side: 'new', line: 1 } }
    expect(stretchedAnchorTaken({ drafts: noReviewDrafts }, to)).toBe(false)
    expect(
      stretchedAnchorTaken(
        {
          drafts: {
            ...noReviewDrafts,
            comments: [{ anchor: to, quote: '', body: 'Why?' }],
          },
        },
        to,
      ),
    ).toBe(true)
    expect(
      stretchedAnchorTaken(
        {
          drafts: {
            ...noReviewDrafts,
            texts: [{ field: { _tag: 'Line', anchor: to, quote: '' }, text: 'Why?' }],
          },
        },
        to,
      ),
    ).toBe(true)
  })

  it('names a line to choose and capitalizes an anchor label', () => {
    expect(chooseLineLabelOf({ end: { side: 'new', line: 12 } })).toBe('Choose line 12')
    expect(chooseLineLabelOf({ end: { side: 'old', line: 12 } })).toBe('Choose removed line 12')
    expect(chosenLinesLabelOf({ path, start: { side: 'new', line: 3 }, end: { side: 'new', line: 5 } })).toBe('Lines 3 to 5')
    expect(chosenLinesLabelOf({ path, start: null, end: { side: 'old', line: 2 } })).toBe('Removed line 2')
  })
})

describe('chosen lines subject, words and note', () => {
  const oneLine = lineAt(0)
  const anchor: ReviewAnchor = { path, start: { side: 'new', line: 1 }, end: { side: 'new', line: 2 } }
  const subject: Extract<HandoffSubject, { readonly _tag: 'Lines' }> = {
    _tag: 'Lines',
    anchor,
    wholePullRequest: false,
    newSide: commit,
    oldSide: parent,
    lines: [oneLine],
  }

  it('copies the shown commit, sides, anchor and lines into the subject, and returns null without a new side', () => {
    expect(chosenLinesSubjectOf({ _tag: 'OneCommit', sha: commit, parentSha: parent }, anchor, [oneLine])).toEqual(subject)
    expect(chosenLinesSubjectOf({ _tag: 'AllChanges', headSha: commit }, anchor, [oneLine])).toMatchObject({
      wholePullRequest: true,
      newSide: commit,
      oldSide: null,
    })
    expect(chosenLinesSubjectOf({ _tag: 'AllChanges', headSha: null }, anchor, [oneLine])).toBeNull()
  })

  it('keys a lines subject by its mode, commit and anchor', () => {
    expect(handoffSubjectKey(subject)).toBe(handoffSubjectKey({ ...subject, lines: [lineAt(1)] }))
    expect(handoffSubjectKey(subject)).not.toBe(handoffSubjectKey({ ...subject, newSide: otherCommit }))
    expect(handoffSubjectKey(subject)).not.toBe(handoffSubjectKey({ ...subject, anchor: { ...anchor, end: { side: 'new', line: 3 } } }))
    expect(handoffSubjectKey(subject)).not.toBe(handoffSubjectKey({ ...subject, wholePullRequest: true }))
  })

  it('words the button and tip for none, one, several, reading and unreadable, in plural and singular', () => {
    const plural = 'lines'
    const thisPlural = 'these lines'
    expect(chosenLinesButtonWordsOf({ _tag: 'None' }, false)).toEqual({
      label: `Add ${plural} to new thread`,
      tip: `Starts a thread on this pull request's branch and puts ${thisPlural} in its message box as context, for you to ask your question`,
      hasPopup: false,
    })
    expect(chosenLinesButtonWordsOf({ _tag: 'None' }, true)).toEqual({
      label: 'Add line to new thread',
      tip: "Starts a thread on this pull request's branch and puts this line in its message box as context, for you to ask your question",
      hasPopup: false,
    })
    expect(chosenLinesButtonWordsOf({ _tag: 'One', thread: queueMerges }, false)).toEqual({
      label: 'Add lines to thread',
      tip: 'Puts these lines in the message box of “Queue merges” as context, for you to ask your question',
      hasPopup: false,
    })
    expect(chosenLinesButtonWordsOf({ _tag: 'One', thread: queueMerges }, true)).toEqual({
      label: 'Add line to thread',
      tip: 'Puts this line in the message box of “Queue merges” as context, for you to ask your question',
      hasPopup: false,
    })
    expect(chosenLinesButtonWordsOf({ _tag: 'One', thread: thread('t3', '  ', '2026-12-13T09:00:00Z') }, true).tip).toBe(
      'Puts this line in the message box of the linked thread as context, for you to ask your question',
    )
    expect(chosenLinesButtonWordsOf({ _tag: 'Several', threads: [queueMerges, thread('t2', 'Other', '2026-12-13T10:00:00Z')] }, false)).toEqual({
      label: 'Add lines to thread',
      tip: 'Choose which of the 2 linked threads gets these lines',
      hasPopup: true,
    })
    expect(chosenLinesButtonWordsOf({ _tag: 'Several', threads: [queueMerges, thread('t2', 'Other', '2026-12-13T10:00:00Z')] }, true)).toEqual({
      label: 'Add line to thread',
      tip: 'Choose which of the 2 linked threads gets this line',
      hasPopup: true,
    })
    expect(chosenLinesButtonWordsOf({ _tag: 'Reading' }, false)).toEqual({
      label: 'Add lines to thread',
      tip: 'Reads the linked threads, then puts these lines in a message box',
      hasPopup: false,
    })
    expect(chosenLinesButtonWordsOf({ _tag: 'Unreadable' }, true)).toEqual({
      label: 'Add line to thread',
      tip: 'Reads the linked threads, then puts this line in a message box',
      hasPopup: false,
    })
  })

  it('words the note for one line or several, with the thread name and the cut sentence', () => {
    expect(
      handoffNoteTextOf({
        subject: { ...subject, anchor: { path, start: null, end: { side: 'new', line: 2 } } },
        threadTitle: 'Queue merges',
        unread: false,
        cut: false,
      }),
    ).toBe('The line was added to the message box of “Queue merges”: write your question there, then send it.')
    expect(handoffNoteTextOf({ subject, threadTitle: 'Queue merges', unread: false, cut: false })).toBe(
      'The lines were added to the message box of “Queue merges”: write your question there, then send it.',
    )
    expect(handoffNoteTextOf({ subject, threadTitle: null, unread: false, cut: true })).toBe(
      'The lines were added to the message box of the thread: write your question there, then send it. It was too long to hold everything: it says what is missing.',
    )
  })
})
