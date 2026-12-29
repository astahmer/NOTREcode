import type { View } from '@effect/ui'
import { Dialog } from '@effect/ui-kit'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { closeButton, dialogClasses } from '@notrecode/web-plugin/dialog-chrome'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { panelClasses, PanelParts } from '@notrecode/web-plugin/panel'
import { newestCommitsFirst } from '../../domain/pull-request-commits.ts'
import type { PullRequestCommit } from '../../domain/pull-request-commits.ts'
import { commitsOfShownDiff } from '../../domain/shown-diff.ts'
import { RelativeTime } from '../components/relative-time.ts'
import { css } from '@notrecode/design/css'
import { PullRequestDetailPanelMessage } from '../pull-request-detail/pull-request-detail-panel-message.ts'
import type { ChangedImagesState } from '../pull-request-detail/changed-images-state.ts'
import type { PatchExpansionState } from '../pull-request-detail/patch-expansion-state.ts'
import type { LoadedDiffsState } from '../pull-request-detail/loaded-diffs-state.ts'
import { FilesChanged } from '../pull-request-detail/pull-request-files-view.ts'
import type { FileFolds, FilesDisplay, FilesLoadMore } from '../pull-request-detail/pull-request-files-view.ts'
import type { DiffSettings } from '../pull-request-detail/diff-settings-storage.ts'
import type { FileTreeState } from '../pull-request-file-tree/file-tree-state.ts'
import type { PullRequestFileTones } from '../pull-request-detail/pull-request-file-tones.ts'
import { choiceListClasses } from '../pull-requests/choice-list.ts'
import { MoveFocusWithArrows } from '../pull-requests/move-focus-with-arrows.ts'
import type { ActivityDisplay, ReviewContext, ReviewH } from '../pull-request-review/review-context.ts'
import { viewedFilesHereOf } from '../pull-request-viewed-files/viewed-files-state.ts'
import type { ViewedFilesState } from '../pull-request-viewed-files/viewed-files-state.ts'
import { CommitsMessage } from './commits-message.ts'
import { latestCommitsOf, shownDiffOf } from './commits-state.ts'
import type { PullRequestCommitsState } from './commits-state.ts'

const COMMITS_DIALOG_ID = 'pull-request-commits-chooser'

const styles = {
  content: css.class({ display: 'flex', flexDirection: 'column', gap: 1, minWidth: 0, maxWidth: '100%' }),
  chooser: css.class({ minWidth: 0, maxWidth: '100%', whiteSpace: 'normal', overflowWrap: 'anywhere' }),
  chooserButton: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'flex-start',
    alignSelf: 'flex-start',
    width: 'fit-content',
    maxWidth: '100%',
    minWidth: 0,
    textAlign: 'start',
  }),
  chooserLabel: css.class({ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }),
  chevron: css.class({ flex: 'none' }),
  notice: css.class({ margin: 0, color: 'warning-ink', fontSize: 'sm', overflowWrap: 'anywhere' }),
  commitNote: css.class({ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 0.75, margin: 0, minWidth: 0 }),
  sentence: css.class({ margin: 0, color: 'fg-muted', fontSize: 'sm', overflowWrap: 'anywhere' }),
  fact: css.class({ margin: 0, color: 'fg-muted', fontSize: 'sm', overflowWrap: 'anywhere' }),
  sha: css.class({ flex: 'none', color: 'fg-muted', fontFamily: 'mono', fontSize: 'xs' }),
  meta: css.class({ flex: 'none', color: 'fg-muted', fontSize: 'xs', overflowWrap: 'anywhere' }),
}

const commitsMessage = (message: CommitsMessage) => PullRequestDetailPanelMessage.GotCommitsMessage({ message })

const chooserLabelOf = (state: PullRequestCommitsState): string => {
  const shown = shownDiffOf(state.chosen, null)
  const { newSide } = commitsOfShownDiff(shown)
  if (shown._tag === 'AllChanges' || newSide === null) {
    return 'All changes'
  }
  const short = newSide.slice(0, 7)
  return state.chosen._tag === 'AllChanges' || state.chosen.headline === '' ? short : `${short} ${state.chosen.headline}`
}

const CommitChooserButton = (h: ReviewH, options: { readonly state: PullRequestCommitsState }) => {
  const label = chooserLabelOf(options.state)
  const open = commitsMessage(CommitsMessage.OpenedChooser())
  return h.button
    .attr('type', 'button')
    .attr('data-pr-commit-chooser', '')
    .attr('aria-haspopup', 'dialog')
    .attr('aria-expanded', String(options.state.dialogOpen))
    .attr('aria-controls', options.state.dialogOpen ? COMMITS_DIALOG_ID : undefined)
    .class(`${buttonClasses.secondarySm} ${styles.chooserButton}`)
    .on('click', open)
    .children(h.span.class(styles.chooserLabel).children(label), h.span.class(`${iconMasks.chevronDown} ${styles.chevron}`).attr('aria-hidden', 'true'))
}

const CurrentChoiceMark = (h: ReviewH) => h.span.class(`${iconMasks.check} ${choiceListClasses.picked}`).attr('aria-hidden', 'true')

const CommitChoiceButton = (h: ReviewH, options: { readonly commit: PullRequestCommit; readonly nowMillis: number; readonly current: boolean }) => {
  const { commit } = options
  const pick = commitsMessage(CommitsMessage.PickedCommit({ sha: commit.sha }))
  return h.button
    .attr('type', 'button')
    .class(choiceListClasses.choice)
    .attr('data-pr-commit', commit.sha)
    .attr('aria-current', options.current ? 'true' : undefined)
    .on('click', pick)
    .children(
      h.span.class(styles.sha).children(commit.sha.slice(0, 7)),
      h.span.class(choiceListClasses.name).children(commit.message),
      h.span.class(styles.meta).children(commit.author ?? 'Unknown author'),
      RelativeTime(h, { atMillis: commit.committedAt.epochMilliseconds, nowMillis: options.nowMillis, verb: 'Committed' }),
      commit.isMerge && h.span.class(panelClasses.chip).children('Merge'),
      options.current && CurrentChoiceMark(h),
    )
}

export const CommitChooserDialog = (h: ReviewH, options: { readonly state: PullRequestCommitsState; readonly nowMillis: number }) => {
  const { state, nowMillis } = options
  const cancel = commitsMessage(CommitsMessage.CancelledChooser())
  const shown = shownDiffOf(state.chosen, null)
  const currentSha = shown._tag === 'OneCommit' ? commitsOfShownDiff(shown).newSide : null
  const list = latestCommitsOf(state.list)
  const commits = list === null ? [] : newestCommitsFirst(list.commits)
  const focusSha = state.chooserFocusSha
  const pickAll = commitsMessage(CommitsMessage.PickedAllChanges())
  const allChangesButton = h.button
    .attr('type', 'button')
    .class(choiceListClasses.choice)
    .attr('data-pr-commit-all-changes', '')
    .attr('aria-current', state.chosen._tag === 'AllChanges' ? 'true' : undefined)
    .on('click', pickAll)
    .children(h.span.class(choiceListClasses.name).children('All changes'), state.chosen._tag === 'AllChanges' && CurrentChoiceMark(h))
  const loading = state.list._tag === 'Unread' || state.list._tag === 'Reading'
  return Dialog(h, {
    key: COMMITS_DIALOG_ID,
    props: { open: true, id: COMMITS_DIALOG_ID },
    onEmit: { RequestedOpen: () => undefined, RequestedClose: () => cancel, Settled: () => undefined },
    view: kitDialog =>
      h.div.attr('data-pr-commits-chooser', '').children(
        kitDialog.portal(h.dialog)?.children(
          kitDialog.backdrop(h.div.class(dialogClasses.backdrop)),
          kitDialog.viewport(h.div.class(dialogClasses.layer)).children(
            kitDialog.popup(h.div.class(dialogClasses.sheet)).children(
              h.div
                .class(dialogClasses.head)
                .children(kitDialog.title(h.h2.class(dialogClasses.title)).children('Choose a commit'), closeButton(h, { onPress: cancel })),
              h.div.class(styles.content).children(
                h.ul
                  .class(choiceListClasses.list)
                  .attr('aria-label', 'Commits')
                  .onMount(MoveFocusWithArrows({}))
                  .children([
                    h.li.key('all').children(focusSha === null ? kitDialog.initialFocus(allChangesButton) : allChangesButton),
                    ...commits.map(commit => {
                      const button = CommitChoiceButton(h, {
                        commit,
                        nowMillis,
                        current: commit.sha === currentSha,
                      })
                      return h.li.key(commit.sha).children(commit.sha === focusSha ? kitDialog.initialFocus(button) : button)
                    }),
                  ]),
                list === null && loading && PanelParts.loading(h, { label: 'Loading the commits', rows: 4, marker: 'data-pr-commits-loading' }),
                list !== null && loading && PanelParts.loading(h, { label: 'Loading the commits', rows: 1, marker: 'data-pr-commits-loading' }),
                list !== null &&
                  list.truncated &&
                  h.p.class(panelClasses.note).attr('data-pr-commits-truncated', '').children('Only the newest 300 commits are listed.'),
                state.list._tag === 'Failed' && PanelParts.error(h, { message: `The commits could not be read: ${state.list.message}` }),
                state.list._tag === 'Failed' &&
                  h.button
                    .attr('type', 'button')
                    .class(buttonClasses.secondarySm)
                    .on('click', commitsMessage(CommitsMessage.RetriedList()))
                    .children('Try again'),
                h.div
                  .class(dialogClasses.actions)
                  .children(h.button.attr('type', 'button').class(buttonClasses.secondarySm).on('click', cancel).children('Cancel')),
              ),
            ),
          ),
        ),
      ),
  })
}

export interface FilesChangedWithCommitsOptions {
  readonly commits: PullRequestCommitsState
  readonly display: FilesDisplay
  readonly folds: FileFolds
  readonly fileTree: FileTreeState
  readonly tones: PullRequestFileTones
  readonly diffSettings: DiffSettings
  readonly diffAreaNarrow?: boolean
  readonly diffOptionsOpen: boolean
  readonly revealedFiles: ReadonlyArray<string>
  readonly revealedWhitespace: ReadonlyArray<string>
  readonly activity: ActivityDisplay
  readonly context: ReviewContext
  readonly viewedFiles: ViewedFilesState
  readonly changedImages: ChangedImagesState
  readonly patchExpansion: PatchExpansionState
  readonly loadedDiffs: LoadedDiffsState
  readonly totalFiles?: number | null
  readonly allChangesLoadMore?: FilesLoadMore
  readonly commitLoadMore?: FilesLoadMore | null
}

export const FilesChangedWithCommits = (h: ReviewH, options: FilesChangedWithCommitsOptions) => {
  const { commits, context } = options
  const chosen = commits.chosen
  const allChanges = chosen._tag === 'AllChanges'
  const shown = shownDiffOf(chosen, context.facts.headSha)
  const { newSide, oldSide } = commitsOfShownDiff(shown)
  const chosenShort = newSide === null ? null : newSide.slice(0, 7)
  const mergeOrRoot: ReadonlyArray<string> = (() => {
    if (chosen._tag !== 'Found') return []
    if (chosen.files.isMerge) {
      return [
        oldSide === null
          ? 'This is a merge: it is compared with its first parent.'
          : `This is a merge: it is compared with its first parent, ${oldSide.slice(0, 7)}.`,
      ]
    }
    return oldSide === null ? ['This is the first commit of the repository.'] : []
  })()
  const header: View.Input<PullRequestDetailPanelMessage> = [
    CommitChooserButton(h, { state: commits }),
    commits.notice !== null &&
      !commits.dialogOpen &&
      h.p.class(styles.notice).attr('role', 'status').attr('data-pr-commits-notice', '').children(commits.notice),
    !allChanges &&
      h.div.class(styles.commitNote).children(
        h.p
          .class(styles.sentence)
          .attr('data-pr-commit-note-sentence', '')
          .children(`Only what commit ${chosenShort ?? ''} changed. To comment on lines, go back to all changes.`),
        h.button.attr('type', 'button').class(buttonClasses.secondarySm).on('click', commitsMessage(CommitsMessage.PickedAllChanges())).children('All changes'),
      ),
    ...mergeOrRoot.map(text => h.p.class(styles.fact).attr('data-pr-commit-note', '').children(text)),
  ]
  const display: FilesDisplay = (() => {
    if (chosen._tag === 'AllChanges') return options.display
    if (chosen._tag === 'Loading') return { _tag: 'Loading' }
    if (chosen._tag === 'Failed') return { _tag: 'Failed', message: chosen.problem }
    return {
      _tag: 'Found',
      files: { files: chosen.files.files, truncated: chosen.files.truncated },
      refetchFailure: null,
    }
  })()
  const viewed = allChanges ? viewedFilesHereOf(options.viewedFiles, context.facts.headSha) : null
  const loadMore = allChanges ? options.allChangesLoadMore : chosen._tag === 'Found' ? (options.commitLoadMore ?? undefined) : undefined
  return FilesChanged(h, {
    display,
    folds: allChanges ? options.folds : chosen._tag === 'Found' ? chosen.folds : {},
    fileTree: options.fileTree,
    tones: allChanges ? options.tones : chosen._tag === 'Found' ? chosen.tones : {},
    diffSettings: options.diffSettings,
    layoutNarrow: options.diffAreaNarrow ?? false,
    diffOptionsOpen: options.diffOptionsOpen,
    revealedFiles: options.revealedFiles,
    revealedWhitespace: options.revealedWhitespace,
    activity: options.activity,
    context,
    changedImages: options.changedImages,
    patchExpansion: options.patchExpansion,
    loadedDiffs: options.loadedDiffs,
    ...(viewed === null ? null : { viewed }),
    ...(allChanges && options.totalFiles !== undefined && options.totalFiles !== null ? { totalFiles: options.totalFiles } : null),
    ...(loadMore === undefined ? null : { loadMore }),
    toggleFile: allChanges
      ? (path, open) => PullRequestDetailPanelMessage.ToggledFile({ path, open })
      : (path, open) => commitsMessage(CommitsMessage.ToggledCommitFile({ path, open })),
    toggleAllFiles: allChanges
      ? (open, paths) => PullRequestDetailPanelMessage.ToggledAllFiles({ open, ...(paths === undefined ? null : { paths }) })
      : (open, paths) => commitsMessage(CommitsMessage.ToggledAllCommitFiles({ open, ...(paths === undefined ? null : { paths }) })),
    header,
    showReview: allChanges,
    ...(allChanges
      ? null
      : {
          emptyText: 'This commit changes no files.',
          failedPrefix: `The changes of commit ${chosenShort ?? ''} could not be read`,
          failedRetry: { label: 'Try again', message: commitsMessage(CommitsMessage.RetriedCommit()) },
        }),
  })
}
