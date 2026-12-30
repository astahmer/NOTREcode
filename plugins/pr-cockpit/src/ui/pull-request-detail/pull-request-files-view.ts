import type { View } from '@effect/ui'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { panelClasses, PanelParts } from '@notrecode/web-plugin/panel'
import { initiallyOpenPaths, missingPatchReasonOf } from '../../domain/pull-request-files.ts'
import { DIFF_LINES_PER_REVEAL } from '../../domain/pull-request-file-diff.ts'
import type { PullRequestFile } from '../../domain/pull-request-files.ts'
import { isImagePath } from '../../domain/pull-request-image.ts'
import { patchBlocksOf } from '../../domain/patch-expansion.ts'
import type { ReviewAnchor } from '../../domain/pull-request-review.ts'
import type { PatchLine } from '../../domain/unified-patch.ts'
import { sideBySideSingleColumnOf } from '../../domain/side-by-side.ts'
import { LineCounts } from '../components/pull-request-meta.ts'
import { css } from '@notrecode/design/css'
import { DraftsOffTheDiff, FileReviewLeftovers, fileCommentCountOf, fileReviewOf, hasFileReview } from '../pull-request-review/file-review-view.ts'
import type { FileReview } from '../pull-request-review/file-review-view.ts'
import { drawDiffBlocks, diffBelowText, hunkLineCountOf, hunkLinePlacesOf, showMoreLinesLabel } from './diff-draw-blocks.ts'
import type { DiffDrawAnnotation } from './diff-draw-blocks.ts'
import { phoneTargets } from '@notrecode/web-plugin/design'
import { isTestFilePath } from '../../domain/test-file.ts'
import { DiffOptionsMenu } from './diff-options-menu.ts'
import { defaultDiffSettings } from './diff-settings-storage.ts'
import type { DiffSettings } from './diff-settings-storage.ts'
import { hiddenTestFilesOf, visibleDiffFilesOf } from './diff-visibility.ts'
import { headerOffersLoadNewCommits, quickApprovalShowsLoadFailure } from '../pull-request-review/quick-approval.ts'
import { NewCommitsNotice } from '../pull-request-review/review-notices.ts'
import { chosenLinesInFileOf, shownCommitOf, visibleChosenLinesOf } from '../pull-request-handoff/chosen-lines-state.ts'
import type { ActivityDisplay, ReviewContext, ReviewH } from '../pull-request-review/review-context.ts'
import { commentCountLabel } from '../pull-request-review/review-thread-view.ts'
import {
  ViewedFileAside,
  ViewedFileToggle,
  ViewedFilesCount,
  ViewedFilesReadProblem,
  ViewedFilesTruncatedNote,
} from '../pull-request-viewed-files/viewed-files-view.ts'
import type { ViewedFilesHere } from '../pull-request-viewed-files/viewed-files-state.ts'
import type { ReviewThread } from '../../domain/pull-request-activity.ts'
import { ChangedImageArea } from './changed-image-view.ts'
import { changedImageEntryOf, changedImagesKeyOf } from './changed-images-state.ts'
import { PatchGapRow, PatchOpenedLines } from './patch-expansion-view.ts'
import type { PatchExpansionRequestFields } from './patch-expansion-message.ts'
import { LoadedDiffMessage } from './loaded-diff-message.ts'
import type { LoadedDiffRequestFields } from './loaded-diff-message.ts'
import { PullRequestDetailPanelMessage, gotLoadedDiffMessage } from './pull-request-detail-panel-message.ts'
import {
  filesWithoutLoadedPatches,
  initialLoadedDiffsState,
  loadedDiffCanRetry,
  loadedDiffFileOf,
  loadedDiffUnavailableSentence,
  revealLimitOf,
} from './loaded-diffs-state.ts'
import type { LoadedDiffFile, LoadedDiffsState } from './loaded-diffs-state.ts'
import { initialPatchExpansionState, patchExpansionFileOf } from './patch-expansion-state.ts'
import type { PatchExpansionFile, PatchExpansionState } from './patch-expansion-state.ts'
import type { ChangedImagesState } from './changed-images-state.ts'
import { parsedHunksOf } from './parsed-patch-hunks.ts'
import { realRowsOf } from '../../domain/whitespace-changes.ts'
import { HunkBlock } from './whitespace-diff-view.ts'
import { SideBySideScroller, SideBySideSelection } from './side-by-side-scroll.ts'
import { hunkHoldsOutline, isWhitespaceShown, whitespaceHunksOf, whitespaceRowsOf, whitespaceShownFor } from './whitespace-hunks.ts'
import { WhitespaceOnlyRow } from './whitespace-quiet-row.ts'
import { diffSpotUnderKeyOf, FileHeadRef } from './diff-focus-refs.ts'
import { encodeFileTreeFiles } from '../pull-request-file-tree/file-tree.ts'
import { FileTreeButton, FileTreePane } from '../pull-request-file-tree/file-tree-view.ts'
import { growRightWithinPane } from '../design/panel-layout.ts'
import { closedFoldersOf, fileTreeShownIn, initialFileTreeState } from '../pull-request-file-tree/file-tree-state.ts'
import type { FileTreeState } from '../pull-request-file-tree/file-tree-state.ts'
import { fileTreeIncompleteTextOf, filesLimitSentence, filesListedTextOf } from './files-listing-text.ts'
import { viewedFileStateIn } from '../pull-request-viewed-files/viewed-files-state.ts'
import type { FileTones, PullRequestFileTones } from './pull-request-file-tones.ts'

export interface FilesListing {
  readonly files: ReadonlyArray<PullRequestFile>
  readonly truncated: boolean
}

export type FilesDisplay =
  | { readonly _tag: 'Loading' }
  | { readonly _tag: 'Found'; readonly files: FilesListing; readonly refetchFailure: string | null }
  | { readonly _tag: 'Failed'; readonly message: string }

export interface FilesLoadMore {
  readonly loading: boolean
  readonly failure: string | null
  readonly limitReached: boolean
  readonly disabled: boolean
  readonly onClick: PullRequestDetailPanelMessage
}

/** What the person opened (`true`) or folded (`false`), by path; every other file is as `initiallyOpenPaths` has it. */
export type FileFolds = Readonly<Record<string, boolean>>

const styles = {
  files: css.class({ display: 'flex', flexDirection: 'column', gap: 1.5, minWidth: 0 }),
  split: css.class({ display: 'flex', alignItems: 'flex-start', gap: 2, minWidth: 0 }),
  diffColumn: css.class({ display: 'flex', flexDirection: 'column', gap: 1.5, flex: '1 1 auto', minWidth: 0 }),
  toolbar: css.class({
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    flexWrap: 'wrap',
    gap: 1,
    color: 'fg-muted',
    fontSize: 'sm',
  }),
  toolbarInfo: css.class({ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 1, minWidth: 0 }),
  countAndHidden: css.class({ display: 'inline-flex', alignItems: 'baseline', flexWrap: 'wrap', minWidth: 0 }),
  toolbarActions: css.class({ display: 'flex', alignItems: 'center', gap: 1, flex: 'none', marginLeft: 'auto' }),
  layoutSwitch: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    gap: 0.25,
    padding: 0.25,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    backgroundColor: 'bg-muted',
    flex: 'none',
  }),
  layoutButton: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: '28px',
    height: '24px',
    padding: 0,
    borderWidth: '0',
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    cursor: 'pointer',
    transitionProperty: 'background-color, color',
    transitionDuration: 'fast',
    transitionTimingFunction: 'hover',
    '&[aria-pressed="true"]': { backgroundColor: 'bg-raised', color: 'fg', $raw: { boxShadow: '0 1px 2px rgb(0 0 0 / 0.12)' } },
    _hover: { color: 'fg' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '-2px' },
    _motionReduce: { transitionProperty: 'none' },
    phone: { minWidth: 'tap', minHeight: 'tap' },
  }),
  layoutIcon: css.class({ position: 'relative', display: 'block', width: '14px', height: '12px' }),
  layoutUnifiedIcon: css.class({
    backgroundImage: 'linear-gradient(to bottom, currentColor 0 2px, transparent 2px 5px, currentColor 5px 7px, transparent 7px 10px, currentColor 10px 12px)',
  }),
  layoutSplitIcon: css.class({
    boxSizing: 'border-box',
    borderWidth: '2px',
    borderStyle: 'solid',
    borderColor: 'currentColor',
    borderRadius: 'xs',
    '&::after': {
      content: '""',
      position: 'absolute',
      top: '-2px',
      bottom: '-2px',
      left: 'calc(50% - 1px)',
      width: '2px',
      backgroundColor: 'currentColor',
    },
  }),
  file: css.class({
    minWidth: 0,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    overflow: 'hidden',
    '&[data-diff-sbs-file]': { overflow: 'clip' },
  }),
  fileHeading: css.class({
    margin: 0,
    display: 'flex',
    alignItems: 'center',
    gap: 0.75,
    minWidth: 0,
    backgroundColor: 'bg-muted',
    fontSize: 'sm',
    fontWeight: 'normal',
  }),
  fileHead: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 0.75,
    flex: '1 1 auto',
    minWidth: 0,
    paddingBlock: 0.75,
    paddingInline: 1,
    borderWidth: '0',
    backgroundColor: 'transparent',
    color: 'fg',
    fontSize: 'sm',
    textAlign: 'start',
    cursor: 'pointer',
    scrollMarginTop: 'var(--pr-file-tree-top, 54px)',
    _hover: { backgroundColor: 'bg-hover' },
    phone: { minHeight: 'tap' },
  }),
  filePath: css.class({ flex: '1 1 0', minWidth: 0, fontFamily: 'mono', fontSize: 'xs', overflowWrap: 'anywhere' }),
  previousPath: css.class({ color: 'fg-muted' }),
  patch: css.class({
    fontFamily: 'mono',
    fontSize: 'xs',
    lineHeight: 'code',
    '&[data-diff-dragging]': { userSelect: 'none' },
    '&[data-diff-sbs-select="old"] [data-diff-sbs-side="new"]': { userSelect: 'none' },
    '&[data-diff-sbs-select="new"] [data-diff-sbs-side="old"]': { userSelect: 'none' },
  }),
  patchContent: css.class({ minWidth: 0 }),
  sideBySideScroller: css.class({
    position: 'sticky',
    bottom: 0,
    zIndex: 4,
    display: 'none',
    width: '100%',
    overflowX: 'auto',
    overflowY: 'hidden',
    height: '12px',
    boxSizing: 'border-box',
    scrollbarWidth: 'thin',
    backgroundColor: 'bg',
  }),
  sideBySideSpacer: css.class({ height: '1px' }),
  patchUnwrapped: css.class({
    overflowX: 'auto',
    containerType: 'inline-size',
    '& [data-diff-content]': {
      width: 'max-content',
      minWidth: '100%',
    },
    '& [data-diff-content] > :is([data-diff-hunk-block], [data-diff-opened-lines])': {
      width: '100%',
      minWidth: 0,
    },
    '& :is([data-diff-hunk-block], [data-diff-opened-lines]) > [data-diff-line]': {
      width: '100%',
      gridTemplateColumns: '5ch 5ch 2ch minmax(max-content, 1fr)',
    },
    '& :is([data-diff-hunk-block], [data-diff-opened-lines]) > [data-diff-line] > [data-diff-text]': {
      gridColumn: '4',
      gridRow: '1',
      whiteSpace: 'pre',
      overflowWrap: 'normal',
    },
    '& :is([data-diff-hunk-block], [data-diff-opened-lines]) > [data-diff-line] > [data-diff-number-side="old"]': {
      position: 'sticky',
      left: 0,
      gridColumn: '1',
      gridRow: '1',
      zIndex: 2,
      backgroundColor: 'bg',
    },
    '& :is([data-diff-hunk-block], [data-diff-opened-lines]) > [data-diff-line] > [data-diff-number-side="new"]': {
      position: 'sticky',
      left: '5ch',
      gridColumn: '2',
      gridRow: '1',
      zIndex: 2,
      backgroundColor: 'bg',
    },
    '& :is([data-diff-hunk-block], [data-diff-opened-lines]) > [data-diff-line] > [data-diff-sign]': {
      position: 'sticky',
      left: '10ch',
      gridColumn: '3',
      gridRow: '1',
      zIndex: 2,
      backgroundColor: 'bg',
    },
    '& [data-diff-hunk-block] > [data-diff-line="added"][data-diff-row] > [data-diff-number-side], & [data-diff-hunk-block] > [data-diff-line="added"][data-diff-row] > [data-diff-sign]':
      {
        backgroundColor: 'success-subtle',
      },
    '& [data-diff-hunk-block] > [data-diff-line="removed"][data-diff-row] > [data-diff-number-side], & [data-diff-hunk-block] > [data-diff-line="removed"][data-diff-row] > [data-diff-sign]':
      {
        backgroundColor: 'danger-subtle',
      },
    '& [data-diff-hunk-block] > [data-diff-line][data-diff-row][data-diff-picking] > [data-diff-number-side="old"], & [data-diff-hunk-block] > [data-diff-line][data-diff-row][data-diff-picking] > [data-diff-number-side="new"]':
      {
        backgroundColor: 'accent-subtle',
      },
    '& [data-diff-hunk-block] > [data-diff-commented]::after': { display: 'none' },
    '& [data-diff-hunk-block] > [data-diff-commented] > [data-diff-number-side="old"]': {
      $raw: { boxShadow: 'inset 3px 0 0 var(--notre-color-accent)' },
    },
    '& [data-diff-hunk-block] > [data-diff-line="context"][data-diff-commented]::before, & [data-diff-hunk-block] > [data-diff-line="note"][data-diff-commented]::before':
      {
        zIndex: 4,
      },
    '& [data-diff-hunk-block] > [data-diff-line="added"][data-diff-commented]::before, & [data-diff-hunk-block] > [data-diff-line="removed"][data-diff-commented]::before':
      {
        display: 'none',
      },
    '& [data-diff-hunk-block] > [data-diff-line="added"][data-diff-commented] > [data-diff-number-side], & [data-diff-hunk-block] > [data-diff-line="removed"][data-diff-commented] > [data-diff-number-side]':
      {
        backgroundImage:
          'linear-gradient(color-mix(in srgb, var(--notre-color-accent) 10%, transparent), color-mix(in srgb, var(--notre-color-accent) 10%, transparent))',
      },
    '& [data-diff-hunk-block] > [data-diff-line] > [data-pr-line-button]:not([data-line-button-wide])': {
      position: 'sticky',
      insetBlock: 'auto',
      insetInlineStart: 0,
      gridColumn: '1 / 4',
      gridRow: '1',
      width: '12ch',
      zIndex: 3,
    },
    '& [data-diff-hunk-block] > [data-diff-line] > [data-pr-line-button][data-line-button-wide]': {
      position: 'sticky',
      insetBlock: 'auto',
      insetInlineStart: 0,
      insetInlineEnd: 'auto',
      gridColumn: '1 / -1',
      gridRow: '1',
      width: '100cqi',
      zIndex: 5,
    },
    '& [data-diff-hunk-block] > [data-diff-under-line], & [data-diff-hunk-block] > [data-pr-chosen-lines-bar], & [data-diff-hunk-block] > [data-diff-hunk], & [data-diff-content] > [data-diff-gap]':
      {
        position: 'sticky',
        left: 0,
        width: '100cqi',
        maxWidth: '100cqi',
        boxSizing: 'border-box',
        zIndex: 1,
      },
  }),
  hunkHeader: css.class({ paddingBlock: 0.25, paddingInline: 1, backgroundColor: 'accent-subtle', color: 'fg-muted', overflowWrap: 'anywhere' }),
  note: css.class({ margin: 0, paddingBlock: 1, paddingInline: 1.25, color: 'fg-muted', fontSize: 'sm' }),
  chooseHint: css.class({ margin: 0, color: 'fg-muted', fontSize: 'sm' }),
  allHidden: css.class({
    display: 'flex',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 1,
    paddingBlock: 1,
    paddingInline: 1.25,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    backgroundColor: 'bg-muted',
    color: 'fg-muted',
    fontSize: 'sm',
  }),
  allHiddenNote: css.class({ margin: 0, minWidth: 0, overflowWrap: 'anywhere' }),
  missingDiff: css.class({ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 1, minWidth: 0, paddingBlock: 0.5, paddingInline: 1 }),
  missingDiffNote: css.class({ margin: 0, flex: '1 1 auto', minWidth: 0, color: 'fg-muted', fontSize: 'sm', overflowWrap: 'anywhere' }),
  missingDiffProblem: css.class({ margin: 0, flex: '1 1 auto', minWidth: 0, color: 'danger-ink', fontSize: 'sm', overflowWrap: 'anywhere' }),
  missingDiffLoading: css.class({ flex: '1 1 auto', minWidth: 0, color: 'fg-muted', fontSize: 'sm' }),
  missingDiffLink: css.class({ flex: 'none' }),
  moreLines: css.class({
    display: 'flex',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 1,
    paddingBlock: 0.75,
    paddingInline: 1,
    borderBlockWidth: '1px',
    borderBlockStyle: 'solid',
    borderBlockColor: 'border',
    backgroundColor: 'bg-muted',
    color: 'fg-muted',
    fontSize: 'xs',
  }),
  moreFiles: css.class({ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 1, minWidth: 0, paddingBlock: 0.5 }),
  moreFilesProblem: css.class({ margin: 0, minWidth: 0, color: 'danger-ink', fontSize: 'sm', overflowWrap: 'anywhere' }),
}

const missingPatchTexts = {
  'too-large': 'This diff is too large to show here. Open the pull request on its forge to read it.',
  'moved-unchanged': 'Moved without changes.',
  'no-text': 'No text changes to show: a binary file, an empty file or a mode change.',
} as const satisfies Record<ReturnType<typeof missingPatchReasonOf>, string>

const FilePatch = (
  h: ReviewH,
  file: PullRequestFile,
  tones: FileTones | undefined,
  commentable: boolean,
  chooseLines: boolean,
  dragActive: boolean,
  choosingLinesActive: boolean,
  wrapLines: boolean,
  sideBySide: boolean,
  hideWhitespaceChanges: boolean,
  revealedWhitespace: string,
  patchEntry: PatchExpansionFile,
  loadedDiffEntry: LoadedDiffFile,
  revealLimit: number,
  diffKey: string,
  pullRequest: ReviewContext['pullRequest'],
  pullRequestUrl: string,
  forgeName: string,
  shownTag: 'AllChanges' | 'OneCommit',
  shownSha: string | null,
  shownParent: string | null,
) => {
  const shownDiff =
    shownTag === 'AllChanges' ? { _tag: 'AllChanges' as const, headSha: shownSha } : { _tag: 'OneCommit' as const, sha: shownSha ?? '', parentSha: shownParent }
  return DrawnPatch(h, {
    file,
    tones,
    commentable,
    chooseLines,
    review: null,
    context: null,
    choiceAnchor: null,
    dragActive,
    choosingLinesActive,
    wrapLines,
    sideBySide,
    hideWhitespaceChanges,
    revealedWhitespace,
    pullRequestUrl,
    forgeName,
    patchExpansion: {
      entry: patchEntry,
      request: {
        pullRequest,
        shownDiff,
        path: file.path,
        diffKey,
      },
    },
    loadedDiff: {
      entry: loadedDiffEntry,
      revealLimit,
      request: {
        pullRequest,
        shownDiff,
        path: file.path,
        previousPath: file.previousPath,
        status: file.status,
        additions: file.additions,
        deletions: file.deletions,
        diffKey,
      },
    },
  })
}

const DrawnPatch = (
  h: ReviewH,
  options: {
    readonly file: PullRequestFile
    readonly tones: FileTones | undefined
    readonly commentable: boolean
    readonly chooseLines: boolean
    readonly review: FileReview | null
    readonly context: ReviewContext | null
    readonly choiceAnchor: ReviewAnchor | null
    readonly dragActive?: boolean
    readonly choosingLinesActive?: boolean
    readonly wrapLines: boolean
    readonly sideBySide: boolean
    readonly hideWhitespaceChanges: boolean
    readonly revealedWhitespace: string
    readonly pullRequestUrl: string
    readonly forgeName: string
    readonly patchExpansion: {
      readonly entry: PatchExpansionFile
      readonly request: PatchExpansionRequestFields
    }
    readonly loadedDiff: {
      readonly entry: LoadedDiffFile
      readonly revealLimit: number
      readonly request: LoadedDiffRequestFields
    }
  },
) => {
  const { file, tones, commentable, chooseLines, review, context, choiceAnchor } = options
  const { entry: loadedDiffEntry, request: loadedDiffRequest, revealLimit } = options.loadedDiff
  const patch = file.patch ?? (loadedDiffEntry._tag === 'Loaded' ? loadedDiffEntry.patch : null)
  if (patch === null) {
    const reason = missingPatchReasonOf(file)
    if (reason !== 'too-large') {
      return h.p.class(styles.note).attr('data-diff-missing', reason).children(missingPatchTexts[reason])
    }
    if (loadedDiffEntry._tag === 'Idle') {
      return h.div.class(styles.missingDiff).children(
        h.p.class(styles.missingDiffNote).attr('data-diff-missing', 'too-large').children(missingPatchTexts['too-large']),
        h.button
          .attr('type', 'button')
          .class(`${buttonClasses.secondarySm} ${phoneTargets}`)
          .style({ flex: 'none', width: 'fit-content' })
          .attr('data-load-diff', file.path)
          .on('click', gotLoadedDiffMessage(LoadedDiffMessage.PressedLoadDiff(loadedDiffRequest)))
          .children('Load diff'),
      )
    }
    if (loadedDiffEntry._tag === 'Loading') {
      return h.div
        .class(styles.missingDiff)
        .children(
          h.div
            .class(styles.missingDiffLoading)
            .attr('role', 'status')
            .attr('aria-busy', 'true')
            .attr('data-diff-loading', file.path)
            .children('Loading the diff…'),
        )
    }
    if (loadedDiffEntry._tag === 'Failed') {
      const sentence =
        loadedDiffEntry.reason === null
          ? (loadedDiffEntry.message ?? 'This diff could not be read.')
          : loadedDiffUnavailableSentence(loadedDiffEntry.reason, options.forgeName)
      const canRetry = loadedDiffEntry.reason === null || loadedDiffCanRetry(loadedDiffEntry.reason)
      const forgeLink =
        loadedDiffEntry.reason === 'no-diff' && options.pullRequestUrl !== ''
          ? h.a
              .class(`${buttonClasses.ghostSm} ${styles.missingDiffLink}`)
              .attr('href', `${options.pullRequestUrl}/files`)
              .attr('target', '_blank')
              .attr('rel', 'noreferrer')
              .attr('data-diff-forge-link', file.path)
              .children('Open the file on the forge')
          : null
      return h.div.class(styles.missingDiff).children(
        h.p.class(styles.missingDiffProblem).attr('role', 'alert').attr('data-diff-load-error', file.path).children(sentence),
        forgeLink,
        canRetry &&
          h.button
            .attr('type', 'button')
            .class(`${buttonClasses.secondarySm} ${phoneTargets}`)
            .style({ flex: 'none', width: 'fit-content' })
            .attr('data-retry-diff', file.path)
            .on('click', gotLoadedDiffMessage(LoadedDiffMessage.PressedTryAgain(loadedDiffRequest)))
            .children('Try again'),
      )
    }
    return h.p.class(styles.note).attr('data-diff-missing', reason).children(missingPatchTexts[reason])
  }
  const patchFile = patch === file.patch ? file : { ...file, patch }
  const hunks = parsedHunksOf(patchFile, patch)
  const singleColumn = options.sideBySide ? sideBySideSingleColumnOf(hunks) : null
  const entry = options.patchExpansion.entry
  const ready = entry._tag === 'Ready' ? entry : null
  const display = patchBlocksOf({
    hunks,
    status: file.status,
    text: ready?.text ?? null,
    ...(ready === null ? null : { openings: ready.openings }),
  })
  const plain = display._tag === 'Blocks' ? display : patchBlocksOf({ hunks, status: file.status, text: null })
  const blocks = plain._tag === 'Blocks' ? plain.blocks : []
  const state = review?.context.review ?? context?.review ?? null
  const choosing = state?.choosing ?? null
  const picking = state?.choosingLines ?? null
  const dragActive = options.dragActive === true || choosing !== null
  const choosingLinesActive = options.choosingLinesActive === true || picking !== null
  const whitespaceHunks = options.hideWhitespaceChanges ? whitespaceHunksOf(patchFile, patch) : []
  const fileShown = options.hideWhitespaceChanges && isWhitespaceShown(options.revealedWhitespace, null)
  const hunkStates = hunks.map((hunk, hunkIndex) => {
    const whitespace = whitespaceHunks[hunkIndex]
    const whitespaceOnly = whitespace?.whitespaceOnly === true
    const shown = fileShown || isWhitespaceShown(options.revealedWhitespace, hunkIndex)
    const holds = options.hideWhitespaceChanges && hunkHoldsOutline(hunk, review, choiceAnchor)
    const quiet = options.hideWhitespaceChanges && whitespaceOnly && !shown && !holds
    return { hunk, hunkIndex, whitespace, whitespaceOnly, shown, holds, quiet }
  })
  const whollyQuiet = options.hideWhitespaceChanges && hunkStates.length > 0 && hunkStates.every(each => each.quiet)
  const rowsOfHunk = (hunkIndex: number, hunk: (typeof hunks)[number]) => {
    const hunkState = hunkStates[hunkIndex]
    return hunkState === undefined
      ? realRowsOf(hunk)
      : whitespaceRowsOf(hunk, hunkState.whitespace, options.hideWhitespaceChanges, hunkState.shown || (hunkState.whitespaceOnly && hunkState.holds))
  }
  const totalLines = hunkLineCountOf(hunks)
  const annotations: Array<DiffDrawAnnotation> = []
  if (totalLines > revealLimit && review !== null) {
    const places = new Map<PatchLine, { readonly hunkIndex: number; readonly lineIndex: number; readonly ordinal: number }>()
    for (const place of hunkLinePlacesOf(hunks)) {
      places.set(place.line, place)
    }
    const rowsByHunk = new Map<number, ReturnType<typeof rowsOfHunk>>()
    for (const [hunkIndex, hunk] of hunks.entries()) {
      rowsByHunk.set(hunkIndex, rowsOfHunk(hunkIndex, hunk))
    }
    for (const [line, spot] of review.byLine) {
      if (spot.threads.length === 0 && spot.kept.length === 0 && spot.closed.length === 0 && spot.writing.length === 0) {
        continue
      }
      const place = places.get(line)
      if (place === undefined) {
        continue
      }
      const rows = rowsByHunk.get(place.hunkIndex) ?? []
      const rowIndex = rows.findIndex(row => row.hunkLines.some(({ index }) => index === place.lineIndex))
      if (rowIndex === -1) {
        continue
      }
      annotations.push({
        line: place.ordinal,
        spotKey: diffSpotUnderKeyOf(file.path, place.hunkIndex, rowIndex),
        discussions: spot.threads.length,
        keptComments: spot.kept.length + spot.closed.length,
        openBoxes: spot.writing.length,
      })
    }
  }
  const draw = drawDiffBlocks({ blocks, rowsOf: rowsOfHunk, limit: revealLimit, annotations })
  const scroller =
    options.sideBySide && !options.wrapLines && typeof document !== 'undefined'
      ? h.div
          .class(styles.sideBySideScroller)
          .attr('data-diff-sbs-scroller', '')
          .onMount(SideBySideScroller({}))
          .children(h.div.class(styles.sideBySideSpacer).attr('data-diff-sbs-scroller-spacer', ''))
      : null
  const patchElement = h.div
    .class(options.sideBySide || options.wrapLines ? styles.patch : `${styles.patch} ${styles.patchUnwrapped}`)
    .attr('data-diff-patch', '')
    .attr('data-diff-layout', options.sideBySide ? 'side-by-side' : 'unified')
    .attr('data-diff-wrap', options.wrapLines ? 'on' : 'off')
    .attr('data-diff-dragging', dragActive ? '' : undefined)
    .children(
      h.div
        .class(styles.patchContent)
        .attr('data-diff-content', '')
        .children(
          whollyQuiet
            ? WhitespaceOnlyRow(h, { key: `whitespace:${file.path}:file`, path: file.path, hunkIndex: null })
            : draw.blocks.map(block => {
                if (block._tag === 'Gap') {
                  return PatchGapRow(h, { request: options.patchExpansion.request, gap: block.gap, entry })
                }
                if (block._tag === 'OpenedLines') {
                  return PatchOpenedLines(h, {
                    path: file.path,
                    gapIndex: block.gapIndex,
                    side: block.side,
                    lines: block.lines,
                    tones: ready?.tones,
                    sideBySide: options.sideBySide,
                    wrapLines: options.wrapLines,
                  })
                }
                const { hunk, hunkIndex, hideHeader } = block
                const hunkState = hunkStates[hunkIndex]
                if (hunkState?.quiet === true) {
                  return h.div
                    .key(`hunk:${hunkIndex}`)
                    .attr('data-diff-hunk-block', '')
                    .children(
                      !hideHeader && h.div.class(styles.hunkHeader).attr('data-diff-hunk', '').children(hunk.header),
                      WhitespaceOnlyRow(h, { key: `whitespace:${file.path}:${hunkIndex}`, path: file.path, hunkIndex }),
                    )
                }
                const fullRows = rowsOfHunk(hunkIndex, hunk)
                const rows = draw.rows.get(hunkIndex) ?? fullRows
                return HunkBlock(h, {
                  hunk,
                  hunkIndex,
                  hunks,
                  rows,
                  fullRows,
                  hideHeader,
                  filePath: file.path,
                  tones,
                  commentable,
                  chooseLines,
                  review,
                  context,
                  choiceAnchor,
                  dragActive,
                  choosingLinesActive,
                  sideBySide: options.sideBySide,
                  singleColumn,
                  wrapLines: options.wrapLines,
                })
              }),
          !whollyQuiet &&
            draw.hiddenLines > 0 &&
            h.div
              .class(styles.moreLines)
              .attr('data-diff-more-lines', '')
              .children(
                h.span.attr('data-diff-lines-below', '').children(diffBelowText(draw.below)),
                h.button
                  .attr('type', 'button')
                  .class(`${buttonClasses.ghostXs} ${phoneTargets}`)
                  .attr('data-show-more-lines', file.path)
                  .on('click', gotLoadedDiffMessage(LoadedDiffMessage.ShowMoreLines({ diffKey: loadedDiffRequest.diffKey, path: file.path })))
                  .children(showMoreLinesLabel(draw.hiddenLines, DIFF_LINES_PER_REVEAL)),
                draw.below.nextAnnotationLine !== null &&
                  h.button
                    .attr('type', 'button')
                    .class(`${buttonClasses.ghostXs} ${phoneTargets}`)
                    .attr('data-show-next-line', file.path)
                    .on(
                      'click',
                      gotLoadedDiffMessage(
                        LoadedDiffMessage.ShowNextLines({
                          diffKey: loadedDiffRequest.diffKey,
                          path: file.path,
                          through: draw.below.nextAnnotationLine,
                          spotKey: draw.below.nextSpotKey,
                        }),
                      ),
                    )
                    .children('Show the next one'),
              ),
        ),
      scroller,
    )
  return options.sideBySide && typeof document !== 'undefined' ? patchElement.onMount(SideBySideSelection({})) : patchElement
}

const CommentCount = (h: ReviewH, { commentCount, hasMoreComments }: FileReview) =>
  commentCount > 0 &&
  h.span.class(panelClasses.chip).attr('data-diff-comments', String(commentCount)).children(commentCountLabel(commentCount, hasMoreComments))

interface FilesReview {
  readonly context: ReviewContext
  readonly threads: ReadonlyArray<ReviewThread>
  readonly allThreadsRead: boolean
}

const ChangedFile = (
  h: ReviewH,
  options: {
    readonly file: PullRequestFile
    readonly open: boolean
    readonly tones: FileTones | undefined
    readonly review: FilesReview | null
    readonly context: ReviewContext
    readonly commentable: boolean
    readonly chooseLines: boolean
    readonly wrapLines: boolean
    readonly sideBySide: boolean
    readonly hideWhitespaceChanges: boolean
    readonly revealedWhitespace: string
    readonly viewed: ViewedFilesHere | undefined
    readonly changedImages: ChangedImagesState
    readonly changedImageDiffKey: string
    readonly patchExpansion: PatchExpansionState
    readonly loadedDiffs: LoadedDiffsState
    readonly toggleFile: (path: string, open: boolean) => PullRequestDetailPanelMessage
  },
) => {
  const { file, open, tones, review, context, commentable, chooseLines, wrapLines, sideBySide, viewed } = options
  const patchEntry = patchExpansionFileOf(options.patchExpansion, options.changedImageDiffKey, file.path)
  const loadedDiffEntry = loadedDiffFileOf(options.loadedDiffs, options.changedImageDiffKey, file.path)
  const loadedDiffRevealLimit = revealLimitOf(options.loadedDiffs, options.changedImageDiffKey, file.path)
  const shown = context.shownDiff
  const shownTag = shown._tag
  const shownSha = shown._tag === 'AllChanges' ? shown.headSha : shown.sha
  const shownParent = shown._tag === 'OneCommit' ? shown.parentSha : null
  const visibleChoice = chooseLines ? visibleChosenLinesOf(context.chosenLines, context.shownDiff) : null
  const holdsChoice = visibleChoice !== null && visibleChoice.anchor.path === file.path && chosenLinesInFileOf(file, visibleChoice.anchor) !== null
  const choiceAnchor = holdsChoice && visibleChoice !== null ? visibleChoice.anchor : null
  const fileReview = review === null ? null : fileReviewOf({ path: file.path, hunks: file.patch === null ? [] : parsedHunksOf(file, file.patch), ...review })
  const dragActive = context.review.choosing !== null
  const choosingLinesActive = context.review.choosingLines !== null
  const liveHere = (choosingLinesActive && context.review.choosingLines?.path === file.path) || (dragActive && context.review.choosing?.path === file.path)
  const replacesMissingNote = isImagePath(file.path) && file.patch === null && missingPatchReasonOf(file) === 'no-text'
  const imageArea = isImagePath(file.path)
    ? ChangedImageArea(h, {
        file,
        pullRequest: context.pullRequest,
        shownDiff: context.shownDiff,
        diffKey: options.changedImageDiffKey,
        entry: changedImageEntryOf(options.changedImages, options.changedImageDiffKey, file.path),
      })
    : null
  const shownDiffForFile =
    shown._tag === 'AllChanges'
      ? { _tag: 'AllChanges' as const, headSha: shown.headSha }
      : { _tag: 'OneCommit' as const, sha: shown.sha, parentSha: shown.parentSha }
  const patchExpansion = {
    entry: patchEntry,
    request: {
      pullRequest: context.pullRequest,
      shownDiff: shownDiffForFile,
      path: file.path,
      diffKey: options.changedImageDiffKey,
    },
  }
  const loadedDiff = {
    entry: loadedDiffEntry,
    revealLimit: loadedDiffRevealLimit,
    request: {
      pullRequest: context.pullRequest,
      shownDiff: shownDiffForFile,
      path: file.path,
      previousPath: file.previousPath,
      status: file.status,
      additions: file.additions,
      deletions: file.deletions,
      diffKey: options.changedImageDiffKey,
    },
  }
  const patchContent = () =>
    holdsChoice
      ? DrawnPatch(h, {
          file,
          tones,
          commentable,
          chooseLines,
          review: fileReview,
          context,
          choiceAnchor,
          wrapLines,
          sideBySide,
          hideWhitespaceChanges: options.hideWhitespaceChanges,
          revealedWhitespace: options.revealedWhitespace,
          pullRequestUrl: context.pullRequestUrl,
          forgeName: context.forgeName,
          patchExpansion,
          loadedDiff,
        })
      : fileReview !== null && (hasFileReview(fileReview) || liveHere)
        ? DrawnPatch(h, {
            file,
            tones,
            commentable,
            chooseLines,
            review: fileReview,
            context,
            choiceAnchor: null,
            wrapLines,
            sideBySide,
            hideWhitespaceChanges: options.hideWhitespaceChanges,
            revealedWhitespace: options.revealedWhitespace,
            pullRequestUrl: context.pullRequestUrl,
            forgeName: context.forgeName,
            patchExpansion,
            loadedDiff,
          })
        : h.lazy(
            FilePatch,
            file,
            tones,
            commentable,
            chooseLines,
            dragActive,
            choosingLinesActive,
            wrapLines,
            sideBySide,
            options.hideWhitespaceChanges,
            options.revealedWhitespace,
            patchEntry,
            loadedDiffEntry,
            loadedDiffRevealLimit,
            options.changedImageDiffKey,
            context.pullRequest,
            context.pullRequestUrl,
            context.forgeName,
            shownTag,
            shownSha,
            shownParent,
          )
  return h.section
    .key(file.path)
    .class(styles.file)
    .attr('aria-label', file.path)
    .attr('data-diff-file', file.path)
    .attr('data-diff-sbs-file', sideBySide && !wrapLines ? '' : undefined)
    .children(
      h.h3.class(styles.fileHeading).children(
        h.button
          .attr('type', 'button')
          .class(styles.fileHead)
          .ref(FileHeadRef.at(file.path))
          .attr('aria-expanded', open ? 'true' : 'false')
          .on('click', options.toggleFile(file.path, !open))
          .children(
            h.span.class(open ? iconMasks.chevronDown : iconMasks.chevron).attr('aria-hidden', 'true'),
            h.span
              .class(styles.filePath)
              .children(file.previousPath !== null && h.span.class(styles.previousPath).children(`${file.previousPath} → `), file.path),
            file.status !== 'modified' && h.span.class(panelClasses.chip).attr('data-diff-status', file.status).children(file.status),
            fileReview !== null && CommentCount(h, fileReview),
            LineCounts(h, file),
          ),
        ViewedFileToggle(h, { file, viewed }),
      ),
      ViewedFileAside(h, { file, viewed, forgeName: context.forgeName }),
      open && (replacesMissingNote ? imageArea : imageArea === null ? patchContent() : [imageArea, patchContent()]),
      open && fileReview !== null && FileReviewLeftovers(h, fileReview),
    )
}

const ReviewBar = (h: ReviewH, context: ReviewContext) => {
  const kept = context.review.drafts.comments.length
  return (
    context.permissions.verdicts.length > 0 &&
    h.div
      .class(styles.toolbar)
      .attr('data-pr-review-bar', String(kept))
      .children(
        h.span.children(
          kept === 0
            ? 'Comment on a line from its number, or drag over several. Then submit your review.'
            : `${kept} ${kept === 1 ? 'comment' : 'comments'} in your review, not sent yet.`,
        ),
      )
  )
}

const ShowTestFilesButton = (h: ReviewH, settings: DiffSettings) =>
  h.button
    .attr('type', 'button')
    .class(`${buttonClasses.ghostSm} ${phoneTargets}`)
    .attr('data-pr-test-files-show', '')
    .on('click', PullRequestDetailPanelMessage.ChangedDiffSettings({ settings: { ...settings, hideTestFiles: false } }))
    .children('Show')

const hiddenFilesSentence = (hidden: { readonly count: number; readonly withDiscussionOrComments: number }): string =>
  `${hidden.count} test ${hidden.count === 1 ? 'file' : 'files'} hidden${
    hidden.withDiscussionOrComments === 0 ? '' : `, ${hidden.withDiscussionOrComments} with discussions or comments not sent`
  }`

const LoadMoreFilesFooter = (
  h: ReviewH,
  options: { readonly files: FilesListing; readonly loadMore?: FilesLoadMore; readonly forgeName: string; readonly fileListLimit: number },
): false | ReturnType<ReviewH['div']> | ReturnType<ReviewH['p']> => {
  const { files, loadMore, forgeName, fileListLimit } = options
  if (!files.truncated) {
    return false
  }
  if (loadMore?.limitReached === true) {
    return h.p.class(styles.note).attr('data-pr-files-limit', '').children(filesLimitSentence(forgeName, fileListLimit))
  }
  if (loadMore === undefined) {
    return false
  }
  if (loadMore.failure !== null) {
    return h.div
      .class(styles.moreFiles)
      .attr('data-pr-load-more', '')
      .children(
        h.p
          .class(styles.moreFilesProblem)
          .attr('role', 'alert')
          .attr('data-pr-more-files-error', '')
          .children(`More files could not be read: ${loadMore.failure}`),
        h.button
          .attr('type', 'button')
          .class(`${buttonClasses.secondarySm} ${phoneTargets}`)
          .attr('data-load-more-files', '')
          .on('click', loadMore.onClick)
          .children('Try again'),
      )
  }
  return h.div
    .class(styles.moreFiles)
    .attr('data-pr-load-more', '')
    .children(
      h.button
        .attr('type', 'button')
        .class(`${buttonClasses.secondarySm} ${phoneTargets}`)
        .attr('data-load-more-files', '')
        .attr('aria-busy', String(loadMore.loading))
        .disabled(loadMore.loading || loadMore.disabled)
        .on('click', loadMore.onClick)
        .children(loadMore.loading ? 'Loading more files…' : 'Load more files'),
    )
}

const DiffLayoutSwitch = (h: ReviewH, options: { readonly settings: DiffSettings }) => {
  const { settings } = options
  const option = (sideBySide: boolean, label: string, icon: string) =>
    h.button
      .attr('type', 'button')
      .class(`${styles.layoutButton} ${phoneTargets}`)
      .attr('data-pr-diff-layout-option', sideBySide ? 'side-by-side' : 'unified')
      .attr('aria-label', label)
      .attr('aria-pressed', String(settings.sideBySide === sideBySide))
      .attr('data-tip', label)
      .on('click', PullRequestDetailPanelMessage.ChangedDiffSettings({ settings: { ...settings, sideBySide } }))
      .children(h.span.class(`${styles.layoutIcon} ${icon}`).attr('aria-hidden', 'true'))
  return h.div
    .class(styles.layoutSwitch)
    .attr('role', 'group')
    .attr('aria-label', 'Diff layout')
    .attr('data-pr-diff-layout-switch', '')
    .children(option(false, 'Unified', styles.layoutUnifiedIcon), option(true, 'Side by side', styles.layoutSplitIcon))
}

const FilesList = (
  h: ReviewH,
  options: {
    readonly files: FilesListing
    readonly folds: FileFolds
    readonly tones: PullRequestFileTones
    readonly review: FilesReview | null
    readonly context: ReviewContext
    readonly commentable: boolean
    readonly chooseLines: boolean
    readonly diffSettings: DiffSettings
    readonly diffOptionsOpen: boolean
    readonly fileTree: FileTreeState
    readonly revealedFiles: ReadonlyArray<string>
    readonly revealedWhitespace: ReadonlyArray<string>
    readonly viewed?: ViewedFilesHere
    readonly changedImages: ChangedImagesState
    readonly patchExpansion: PatchExpansionState
    readonly loadedDiffs: LoadedDiffsState
    readonly toggleFile: (path: string, open: boolean) => PullRequestDetailPanelMessage
    readonly toggleAllFiles: (open: boolean, paths: ReadonlyArray<string>) => PullRequestDetailPanelMessage
    readonly totalFiles?: number | null
    readonly loadMore?: FilesLoadMore
    readonly layoutNarrow: boolean
  },
) => {
  const {
    files,
    folds,
    tones,
    review,
    context,
    commentable,
    chooseLines,
    diffSettings,
    viewed,
    changedImages,
    patchExpansion,
    loadedDiffs,
    fileTree,
    layoutNarrow,
  } = options
  const sideBySide = diffSettings.sideBySide && !layoutNarrow
  const changedImageDiffKey = changedImagesKeyOf(context.pullRequest, context.shownDiff, context.baseBranch ?? null)
  const threads = review?.threads ?? []
  const drawnFiles = visibleDiffFilesOf({
    files: files.files,
    settings: diffSettings,
    allChanges: review !== null,
    revealedFiles: options.revealedFiles,
    context,
    threads,
  })
  const hidden = hiddenTestFilesOf({ files: files.files, drawnPaths: new Set(drawnFiles.map(file => file.path)), threads, context })
  const allHidden = files.files.length > 0 && drawnFiles.length === 0 && hidden.count > 0
  const hasTestFile = files.files.some(file => isTestFilePath(file.path))
  const initiallyOpen = initiallyOpenPaths(filesWithoutLoadedPatches(files.files, loadedDiffs, changedImageDiffKey))
  const isOpen = (path: string) => folds[path] ?? initiallyOpen.has(path)
  const anyOpen = drawnFiles.some(file => isOpen(file.path))
  const hiddenSentence = hiddenFilesSentence(hidden)
  const allHiddenSentence = `${
    files.files.length === 1 ? 'The only changed file is a test file' : `All ${files.files.length} changed files are test files`
  }, hidden${hidden.withDiscussionOrComments === 0 ? '' : `, ${hidden.withDiscussionOrComments} with discussions or comments not sent`}.`
  const treePane = fileTreeShownIn(fileTree, diffSettings)
    ? (() => {
        const counts =
          review === null
            ? []
            : drawnFiles.map(file => {
                const comments = fileCommentCountOf({
                  path: file.path,
                  threads: review.threads,
                  allThreadsRead: review.allThreadsRead,
                  review: context.review,
                })
                return [file.path, comments.commentCount, comments.hasMoreComments] as const
              })
        return FileTreePane(h, {
          filesKey: encodeFileTreeFiles(drawnFiles),
          foldsKey: JSON.stringify([...closedFoldersOf(fileTree.folds)].sort()),
          countsKey: JSON.stringify(counts),
          viewedKey: JSON.stringify(
            drawnFiles.flatMap(file =>
              viewed?.answer !== null && viewed?.answer !== undefined && viewedFileStateIn(viewed.answer, file.path) === 'viewed' ? [file.path] : [],
            ),
          ),
          activeKey: fileTree.activeKey ?? '',
          chosenPath: fileTree.chosenPath ?? '',
          drawer: fileTree.compact && fileTree.drawerOpen,
          hiddenCount: hidden.count,
          hiddenText: hiddenSentence,
          incompleteText: fileTreeIncompleteTextOf({
            filesCount: files.files.length,
            totalFiles: options.totalFiles,
            truncated: files.truncated,
            limitReached: options.loadMore?.limitReached === true,
            forgeName: context.forgeName,
            fileListLimit: context.fileListLimit,
          }),
        })
      })()
    : null
  return [
    h.div.class(styles.toolbar).children(
      h.div
        .class(styles.toolbarInfo)
        .children(
          h.span
            .class(styles.countAndHidden)
            .children(
              h.span
                .attr('data-pr-files-listed', String(files.files.length))
                .children(filesListedTextOf(files.files.length, options.totalFiles, files.truncated)),
              hidden.count > 0 && !allHidden && h.span.attr('data-pr-test-files-hidden', '').children(`, ${hiddenSentence}`),
            ),
          hidden.count > 0 && !allHidden && ShowTestFilesButton(h, diffSettings),
          viewed !== undefined && ViewedFilesCount(h, { files: files.files, viewed }),
        ),
      h.div.class(styles.toolbarActions).children(
        !layoutNarrow && DiffLayoutSwitch(h, { settings: diffSettings }),
        DiffOptionsMenu(h, {
          open: options.diffOptionsOpen,
          settings: diffSettings,
          showHideTestFiles: hasTestFile || diffSettings.hideTestFiles,
        }),
        drawnFiles.length > 0 &&
          h.button
            .attr('type', 'button')
            .class(`${buttonClasses.ghostSm} ${phoneTargets}`)
            .on(
              'click',
              options.toggleAllFiles(
                !anyOpen,
                drawnFiles.map(file => file.path),
              ),
            )
            .children(anyOpen ? 'Collapse all' : 'Expand all'),
        FileTreeButton(h, {
          pressed: fileTree.compact ? fileTree.drawerOpen : diffSettings.showFileTree,
          dialog: fileTree.compact,
        }),
      ),
    ),
    viewed !== undefined && ViewedFilesTruncatedNote(h, { viewed, forgeName: context.forgeName }),
    h.div.class(styles.split).children(
      h.div
        .class(styles.diffColumn)
        .attr('data-pr-diff-column', '')
        .children(
          allHidden &&
            h.div
              .class(styles.allHidden)
              .attr('data-pr-test-files-all-hidden', '')
              .children(h.p.class(styles.allHiddenNote).children(allHiddenSentence), ShowTestFilesButton(h, diffSettings)),
          ...drawnFiles.map(file =>
            ChangedFile(h, {
              file,
              open: isOpen(file.path),
              tones: tones[file.path],
              review,
              context,
              commentable,
              chooseLines,
              wrapLines: diffSettings.wrapLines,
              sideBySide,
              hideWhitespaceChanges: diffSettings.hideWhitespaceChanges,
              revealedWhitespace: whitespaceShownFor(options.revealedWhitespace, file.path),
              viewed,
              changedImages,
              changedImageDiffKey,
              patchExpansion,
              loadedDiffs,
              toggleFile: options.toggleFile,
            }),
          ),
          review !== null &&
            DraftsOffTheDiff(h, new Set(files.files.map(file => file.path)), review.context, {
              threads: review.threads,
              filesTruncated: files.truncated,
              filesAtLimit: review.context.facts.filesAtLimit,
            }),
          LoadMoreFilesFooter(h, {
            files,
            forgeName: context.forgeName,
            fileListLimit: context.fileListLimit,
            ...(options.loadMore === undefined ? null : { loadMore: options.loadMore }),
          }),
        ),
      treePane,
    ),
  ]
}

export interface FilesChangedOptions {
  readonly display: FilesDisplay
  readonly folds: FileFolds
  readonly tones: PullRequestFileTones
  readonly fileTree?: FileTreeState
  readonly diffSettings?: DiffSettings
  readonly diffOptionsOpen?: boolean
  readonly revealedFiles?: ReadonlyArray<string>
  readonly revealedWhitespace: ReadonlyArray<string>
  readonly activity: ActivityDisplay
  readonly context: ReviewContext
  readonly viewed?: ViewedFilesHere
  readonly changedImages?: ChangedImagesState
  readonly patchExpansion?: PatchExpansionState
  readonly loadedDiffs?: LoadedDiffsState
  readonly toggleFile: (path: string, open: boolean) => PullRequestDetailPanelMessage
  readonly toggleAllFiles: (open: boolean, paths: ReadonlyArray<string>) => PullRequestDetailPanelMessage
  readonly header?: View.Input<PullRequestDetailPanelMessage>
  readonly showReview: boolean
  readonly emptyText?: string
  readonly failedPrefix?: string
  readonly failedRetry?: { readonly label: string; readonly message: PullRequestDetailPanelMessage }
  readonly totalFiles?: number | null
  readonly loadMore?: FilesLoadMore
  readonly layoutNarrow?: boolean
}

const ONE_COMMIT_NEW_COMMITS_MESSAGE =
  'New commits were pushed; your review covers all the changes of the pull request, not only this commit; loading the new ones keeps your drafts and the commit on screen.'

export const FilesChanged = (h: ReviewH, options: FilesChangedOptions) => {
  const { display, activity, context } = options
  const diffSettings = options.diffSettings ?? defaultDiffSettings
  const layoutNarrow = options.layoutNarrow ?? false
  const review: FilesReview | null = !options.showReview
    ? null
    : activity._tag === 'Found'
      ? { context, threads: activity.activity.threads, allThreadsRead: !activity.activity.threadsTruncated }
      : { context, threads: [], allThreadsRead: false }
  const commentable = review !== null && context.permissions.verdicts.length > 0
  const chooseLines =
    !commentable && context.handoffView !== null && shownCommitOf(context.shownDiff) !== null && (!options.showReview || activity._tag !== 'Loading')
  const showsNewCommits = context.newCommits !== 'none' && !headerOffersLoadNewCommits(context.review, context.facts)
  const loadFailure =
    showsNewCommits &&
    context.loadFailure !== null &&
    context.review.dialog !== 'submit' &&
    !quickApprovalShowsLoadFailure(context.review, context.facts, context.loadFailure)
      ? context.loadFailure
      : null
  const fileTree = options.fileTree ?? initialFileTreeState
  const treeShown = display._tag === 'Found' && display.files.files.length > 0 && fileTreeShownIn(fileTree, diffSettings)
  return h.section
    .class(treeShown && !fileTree.compact ? `${styles.files} ${growRightWithinPane}` : styles.files)
    .attr('aria-label', 'Files changed')
    .children(
      options.header,
      review !== null && activity._tag === 'Failed' && PanelParts.error(h, { message: `The review comments could not be read: ${activity.message}` }),
      review !== null &&
        activity._tag === 'Found' &&
        activity.refetchFailure !== null &&
        PanelParts.error(h, { message: `The review comments could not be read again: ${activity.refetchFailure}` }),
      review !== null &&
        activity._tag === 'Found' &&
        activity.activity.threadsTruncated &&
        h.p.class(styles.note).children('Some discussions are not read yet, so their threads are missing from this diff. The Discussion view has the rest.'),
      showsNewCommits &&
        NewCommitsNotice(h, context.newCommits, {
          ...(options.showReview ? null : { message: ONE_COMMIT_NEW_COMMITS_MESSAGE }),
          loadFailure,
        }),
      review !== null && ReviewBar(h, context),
      display._tag === 'Found' &&
        display.files.files.length > 0 &&
        chooseLines &&
        h.p
          .class(styles.chooseHint)
          .attr('data-pr-choose-lines-hint', '')
          .children('Choose a line from its number to add it to a thread. Shift-click another number to cover several lines.'),
      options.viewed !== undefined && ViewedFilesReadProblem(h, { viewed: options.viewed }),
      display._tag === 'Loading' && PanelParts.loading(h, { label: 'Loading the changed files', rows: 6, marker: 'data-pr-files-loading' }),
      display._tag === 'Failed' && PanelParts.error(h, { message: `${options.failedPrefix ?? 'The changed files could not be read'}: ${display.message}` }),
      display._tag === 'Failed' &&
        options.failedRetry !== undefined &&
        h.button.attr('type', 'button').class(buttonClasses.secondarySm).on('click', options.failedRetry.message).children(options.failedRetry.label),
      display._tag === 'Found' &&
        display.refetchFailure !== null &&
        PanelParts.error(h, { message: `The changed files could not be read again: ${display.refetchFailure}` }),
      display._tag === 'Found' &&
        (display.files.files.length === 0
          ? h.p
              .class(styles.note)
              .attr('data-pr-files-empty', '')
              .children(options.emptyText ?? 'This pull request changes no files.')
          : FilesList(h, {
              files: display.files,
              folds: options.folds,
              tones: options.tones,
              diffSettings,
              fileTree: options.fileTree ?? initialFileTreeState,
              diffOptionsOpen: options.diffOptionsOpen ?? false,
              revealedFiles: options.revealedFiles ?? [],
              revealedWhitespace: options.revealedWhitespace,
              review,
              context,
              commentable,
              chooseLines,
              ...(options.viewed === undefined ? null : { viewed: options.viewed }),
              changedImages: options.changedImages ?? { diffKey: '', entries: {} },
              patchExpansion: options.patchExpansion ?? initialPatchExpansionState,
              loadedDiffs: options.loadedDiffs ?? initialLoadedDiffsState,
              toggleFile: options.toggleFile,
              toggleAllFiles: options.toggleAllFiles,
              ...(options.totalFiles === undefined ? null : { totalFiles: options.totalFiles }),
              ...(options.loadMore === undefined ? null : { loadMore: options.loadMore }),
              layoutNarrow,
            })),
    )
}
