import '../../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { quotedLinesAt } from '../../../src/domain/diff-placement.ts'
import { FIXTURE_HEAD_SHA, makePullRequestComment, makePullRequestFile, makePullRequestTarget, makeReviewThread } from '../../support/pull-request-fixtures.ts'
import { parseUnifiedPatch } from '../../../src/domain/unified-patch.ts'
import { initialChosenLinesState } from '../../../src/ui/pull-request-handoff/chosen-lines-state.ts'
import type { ChosenLinesState } from '../../../src/ui/pull-request-handoff/chosen-lines-state.ts'
import type { ReviewDrafts, ReviewField } from '../../../src/ui/pull-request-review/pull-request-review-message.ts'
import { initialReviewState } from '../../../src/ui/pull-request-review/pull-request-review-state.ts'
import { initialReactorsState } from '../../../src/ui/pull-request-reactors/reactor-state.ts'
import { noReviewPermissions } from '../../../src/ui/pull-request-review/review-context.ts'
import type { ReviewContext } from '../../../src/ui/pull-request-review/review-context.ts'
import { noReviewDrafts } from '../../../src/ui/pull-request-review/review-drafts-change.ts'
import { hiddenTestFilesOf, keptTestFilePathsOf, openCommentPathsOf } from '../../../src/ui/pull-request-detail/diff-visibility.ts'

const target = makePullRequestTarget(7)
const testFile = makePullRequestFile({ path: 'src/queue.test.ts' })
const anchor = { path: testFile.path, start: null, end: { side: 'new' as const, line: 2 } }
const quote = quotedLinesAt(parseUnifiedPatch(testFile.patch ?? ''), anchor) ?? { before: null, lines: [], after: null }

const contextOf = (
  options: {
    readonly drafts?: ReviewDrafts
    readonly laterComments?: ReviewContext['review']['laterComments']
    readonly shownDiff?: ReviewContext['shownDiff']
    readonly chosenLines?: ChosenLinesState
  } = {},
): ReviewContext => ({
  handoffView: { targets: { _tag: 'None' }, running: null, problem: null, chooser: null, threadStarting: false },
  reactors: initialReactorsState,
  review: {
    ...initialReviewState,
    ...(options.drafts === undefined ? null : { drafts: options.drafts }),
    ...(options.laterComments === undefined ? null : { laterComments: options.laterComments }),
  },
  facts: {
    headSha: FIXTURE_HEAD_SHA,
    shownHeadSha: FIXTURE_HEAD_SHA,
    newestHeadSha: FIXTURE_HEAD_SHA,
    detailHeadSha: FIXTURE_HEAD_SHA,
    detailReading: false,
    pullRequestOpen: true,
    dialogOpen: false,
    loadingNewCommits: false,
    viewerApproved: false,
    diffOnScreen: true,
    verdicts: [],
    diff: { _tag: 'Read', files: [testFile] },
    filesTruncated: false,
    filesAtLimit: false,
    newCommits: 'none',
  },
  shownDiff: options.shownDiff ?? { _tag: 'AllChanges', headSha: FIXTURE_HEAD_SHA },
  chosenLines: options.chosenLines ?? initialChosenLinesState,
  diffSettings: { wrapLines: true, hideTestFiles: false, hideWhitespaceChanges: false, showFileTree: false, sideBySide: false },
  revealedWhitespace: [],
  pullRequest: target,
  pullRequestUrl: 'https://github.com/octo-org/octo-repo/pull/7',
  newCommits: 'none',
  newestHeadSha: FIXTURE_HEAD_SHA,
  permissions: noReviewPermissions,
  nowMillis: 0,
  reviewRightsFailure: null,
  loadFailure: null,
  diffFailure: null,
  refusalNamesLoadedCommit: false,
})

describe('diff visibility', () => {
  it('keeps the file of an edit field open on a comment loaded later in its thread', () => {
    const thread = makeReviewThread({ path: testFile.path, comments: [], nextCommentsCursor: 'c1' })
    const later = makePullRequestComment({ id: 'later' })
    const field: ReviewField = { _tag: 'Edit', commentId: 'later', place: 'thread' }
    const context = contextOf({
      drafts: { comments: [], texts: [{ field, text: 'Edited' }], closedTexts: [], unanswered: [] },
      laterComments: { [thread.id]: { comments: [later], nextCommentsCursor: null } },
    })
    expect([...openCommentPathsOf(context, [thread])]).toEqual([testFile.path])
  })

  it('counts a hidden file holding an open edit field or an unsent edit of a later comment', () => {
    const thread = makeReviewThread({ path: testFile.path, comments: [], nextCommentsCursor: 'c1' })
    const later = makePullRequestComment({ id: 'later' })
    const laterComments = { [thread.id]: { comments: [later], nextCommentsCursor: null } }
    const openField = contextOf({
      drafts: { comments: [], texts: [{ field: { _tag: 'Edit', commentId: 'later', place: 'thread' }, text: 'Edited' }], closedTexts: [], unanswered: [] },
      laterComments,
    })
    expect(hiddenTestFilesOf({ files: [testFile], drawnPaths: new Set(), threads: [thread], context: openField })).toEqual({
      count: 1,
      withDiscussionOrComments: 1,
    })
    const unsentEdit = contextOf({
      drafts: {
        comments: [],
        texts: [],
        closedTexts: [],
        unanswered: [{ _tag: 'EditComment', commentId: 'later', place: 'thread', body: 'Edited' }],
      },
      laterComments,
    })
    expect(hiddenTestFilesOf({ files: [testFile], drawnPaths: new Set(), threads: [thread], context: unsentEdit })).toEqual({
      count: 1,
      withDiscussionOrComments: 1,
    })
  })

  it('keeps revealed files and open boxes only for all changes, and a chosen line only while it is visible', () => {
    const threads = [makeReviewThread({ path: testFile.path, comments: [] })]
    const drafts: ReviewDrafts = {
      comments: [],
      texts: [{ field: { _tag: 'Line', anchor, quote }, text: 'Why open?' }],
      closedTexts: [],
      unanswered: [],
    }
    const oneCommit = contextOf({ drafts, shownDiff: { _tag: 'OneCommit', sha: 'commit-sha', parentSha: 'parent-sha' } })
    expect(
      keptTestFilePathsOf({
        allChanges: false,
        revealedFiles: [testFile.path],
        context: oneCommit,
        threads,
        missingDraftPaths: new Set(),
      }),
    ).toEqual(new Set())

    const chosen = {
      selection: { anchor, commit: 'commit-sha', wholePullRequest: false },
    } satisfies ChosenLinesState
    const oneCommitChosen = contextOf({
      drafts: noReviewDrafts,
      shownDiff: { _tag: 'OneCommit', sha: 'commit-sha', parentSha: 'parent-sha' },
      chosenLines: chosen,
    })
    expect(
      keptTestFilePathsOf({
        allChanges: false,
        revealedFiles: [],
        context: oneCommitChosen,
        threads: [],
        missingDraftPaths: new Set(),
      }),
    ).toEqual(new Set([testFile.path]))

    const allChanges = contextOf({
      drafts,
      shownDiff: { _tag: 'AllChanges', headSha: 'head-sha' },
      chosenLines: chosen,
    })
    expect(
      keptTestFilePathsOf({
        allChanges: true,
        revealedFiles: ['src/other.test.ts'],
        context: allChanges,
        threads,
        missingDraftPaths: new Set(),
      }),
    ).toEqual(new Set([testFile.path, 'src/other.test.ts']))
  })
})
