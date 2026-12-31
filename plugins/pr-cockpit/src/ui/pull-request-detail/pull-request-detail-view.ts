import { Match } from 'effect'
import type { View } from '@effect/ui'
import type { Html } from '@effect/ui/html'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { panelClasses, panelIcons, PanelParts } from '@notrecode/web-plugin/panel'
import type { PullRequestChecksOutput } from '../../contracts/pull-request-checks-contract.ts'
import type { PullRequestFilesOutput } from '../../contracts/pull-request-files-contract.ts'
import type { PullRequestLinkedThreadsOutput } from '../../contracts/pull-request-linked-threads-contract.ts'
import type { PullRequestDetailOutput } from '../../contracts/pull-request-detail-contract.ts'
import type { ForgeCapabilities, MergeMethod, PermittedPullRequestActions } from '../../domain/forge-capabilities.ts'
import { permittedPullRequestActions } from '../../domain/forge-capabilities.ts'
import type { ForgeLinks } from '../../domain/forge-links.ts'
import type { ForgeSignIn } from '../../domain/forge-sign-in.ts'
import { countChecksByStanding, sortChecksFailingFirst } from '../../domain/pull-request-checks.ts'
import type { PullRequestCheck, PullRequestChecks } from '../../domain/pull-request-checks.ts'
import { headBranchLabelOf } from '../../domain/pull-request-branch-checkout.ts'
import type { PullRequestDetail } from '../../domain/pull-request-detail.ts'
import type { PullRequestTimelineState } from '../pull-request-timeline/timeline-state.ts'
import type { ChecksState } from '../../domain/pull-request.ts'
import { pullRequestTargetKey } from '../../domain/pull-request-target.ts'
import type { PullRequestTarget } from '../../domain/pull-request-target.ts'
import type { LinkedThread } from '../../domain/thread-pull-request-link.ts'
import { localMentionSuggestions } from '../../domain/writing-completion.ts'
import type { MentionSuggestion } from '../../domain/writing-completion.ts'
import { ForgeSignInState } from '../components/forge-sign-in-state.ts'
import { PullRequestBranches } from '../components/pull-request-branches.ts'
import { AuthorMark, ChangeSize, LabelChips } from '../components/pull-request-meta.ts'
import {
  CheckStatusIcon,
  ChecksStateIcon,
  conflictLabelOf,
  pullRequestDisplayState,
  PullRequestStateIcon,
  pullRequestStateLabel,
  pullRequestStateTones,
} from '../components/pull-request-status-icons.ts'
import { pullRequestStatusLine } from '../components/pull-request-status-line.ts'
import type { PullRequestStatusLine } from '../components/pull-request-status-line.ts'
import { RefreshButton } from '../components/refresh-button.ts'
import { RelativeTime } from '../components/relative-time.ts'
import { css } from '@notrecode/design/css'
import { handoffButtonText, pullRequestActionControlOf } from '../pull-request-actions/pull-request-action-state.ts'
import { closeReopenIsRunning, closeReopenOfferOf } from '../pull-request-review/close-reopen.ts'
import type { HandoffThread, MergeDialogState, PullRequestActionControl, PullRequestActionState } from '../pull-request-actions/pull-request-action-state.ts'
import { DeleteBranchDialog, DeleteBranchMessage, deleteBranchDialogIdOf } from '../pull-request-actions/delete-branch-dialog.ts'
import type { DeleteBranchDialogState } from '../pull-request-actions/delete-branch-dialog.ts'
import { MergePullRequestDialog, PullRequestActionPlace } from '../pull-request-actions/pull-request-action-view.ts'
import { PullRequestActionsMenu, PullRequestActionsMenuMessage, pullRequestActionsMenuEntries } from '../pull-request-actions/pull-request-actions-menu.ts'
import type { PullRequestActionsMenuChoice, PullRequestActionsMenuState } from '../pull-request-actions/pull-request-actions-menu.ts'
import { AutoMergeMessage, autoMergeControlOf, initialAutoMergeState } from '../pull-request-actions/auto-merge-state.ts'
import type { AutoMergeControlFacts, AutoMergeState } from '../pull-request-actions/auto-merge-state.ts'
import { isInlineConfirmArmed } from '../pull-request-actions/inline-confirm.ts'
import type { ChosenLinesState } from '../pull-request-handoff/chosen-lines-state.ts'
import { FixAllRemarks } from '../pull-request-handoff/fix-all-remarks.ts'
import { HandoffChooserDialog } from '../pull-request-handoff/handoff-chooser-dialog.ts'
import { handoffViewOf } from '../pull-request-handoff/handoff-state.ts'
import type { HandoffTargets, PullRequestHandoffState } from '../pull-request-handoff/handoff-state.ts'
import { shownDiffOf } from '../pull-request-commits/commits-state.ts'
import type { PullRequestCommitsState } from '../pull-request-commits/commits-state.ts'
import { CommitChooserDialog, FilesChangedWithCommits } from '../pull-request-commits/commits-view.ts'
import type { ViewedFilesState } from '../pull-request-viewed-files/viewed-files-state.ts'
import type { PullRequestChecksPage, PullRequestChecksUnreadable } from '../queries/get-pull-request-checks.ts'
import type { PullRequestDetailPage, PullRequestDetailUnreadable } from '../queries/get-pull-request-detail.ts'
import type { PullRequestFilesUnreadable } from '../queries/get-pull-request-files.ts'
import type { PullRequestLinkedThreadsUnreadable } from '../queries/list-pull-request-linked-threads.ts'
import { readFailureMessage } from '../queries/read-failure-message.ts'
import type { RemoteAnswer } from '../queries/remote-answer.ts'
import { Conversation } from '../pull-request-review/conversation-view.ts'
import type { ConversationLoadState } from '../pull-request-conversation/conversation-load-more.ts'
import type { ConversationState } from '../pull-request-conversation/conversation-state.ts'
import type { ReactorsState } from '../pull-request-reactors/reactor-state.ts'
import type { RemarkArrival } from '../pull-request-conversation/remark-arrival.ts'
import type { PullRequestReviewState, ReviewFacts } from '../pull-request-review/pull-request-review-state.ts'
import { loadedHeadShaOf, refusalNamesLoadedCommit, taskOf } from '../pull-request-review/pull-request-review-state.ts'
import { noReviewPermissions } from '../pull-request-review/review-context.ts'
import type { ActivityDisplay, ReviewContext } from '../pull-request-review/review-context.ts'
import { LabelFailureNotice, LabelPicker } from '../pull-request-labels/labels-view.ts'
import { shownLabelsOf } from '../pull-request-labels/labels-state.ts'
import type { PullRequestLabelsState } from '../pull-request-labels/labels-state.ts'
import { ReviewerPickerDialog } from '../pull-request-review/reviewer-picker-dialog.ts'
import { ReviewActions } from '../pull-request-review/review-actions.ts'
import { ViewButtonRef } from '../pull-request-review/closed-text-view.ts'
import { MaybeSentNotice, DraftStorageNotices } from '../pull-request-review/review-notices.ts'
import { SubmitReviewDialog } from '../pull-request-review/submit-review-dialog.ts'
import { PullRequestDetailPanelMessage } from './pull-request-detail-panel-message.ts'
import type { PullRequestPanelView } from './pull-request-detail-panel-message.ts'
import { DescriptionContent } from './description-edit-view.ts'
import type { DescriptionEditState } from './description-edit-state.ts'
import type { DiffSettings } from './diff-settings-storage.ts'
import type { PullRequestFileTones } from './pull-request-file-tones.ts'
import { ReviewersLine } from './reviewers-line.ts'
import type { ChangedImagesState } from './changed-images-state.ts'
import type { PatchExpansionState } from './patch-expansion-state.ts'
import type { LoadedDiffsState } from './loaded-diffs-state.ts'
import type { FileFolds, FilesDisplay, FilesLoadMore } from './pull-request-files-view.ts'
import type { FileTreeState } from '../pull-request-file-tree/file-tree-state.ts'
import { PullRequestTitleHeader } from './pull-request-title-editor.ts'
import type { TitleEditState } from './pull-request-title-edit.ts'

type H = Html.H<PullRequestDetailPanelMessage>

export type PullRequestDetailResult = RemoteAnswer<PullRequestDetailPage, PullRequestDetailUnreadable>

export type PullRequestChecksResult = RemoteAnswer<PullRequestChecksPage, PullRequestChecksUnreadable>

export type PullRequestFilesResult = RemoteAnswer<PullRequestFilesOutput, PullRequestFilesUnreadable>

export type PullRequestLinkedThreadsResult = RemoteAnswer<PullRequestLinkedThreadsOutput, PullRequestLinkedThreadsUnreadable>

export interface FoundPullRequest {
  readonly detail: PullRequestDetail
  readonly forgeName: string
  readonly capabilities: ForgeCapabilities
  readonly fileListLimit: number
  readonly links: ForgeLinks
  readonly receivedAtMillis: number
}

export type PullRequestDetailDisplay =
  | { readonly _tag: 'Loading' }
  | { readonly _tag: 'NoPullRequest' }
  | { readonly _tag: 'SignInRequired'; readonly forge: ForgeSignIn }
  | { readonly _tag: 'NotFound'; readonly message: string }
  | { readonly _tag: 'Failed'; readonly message: string }
  | {
      readonly _tag: 'Found'
      readonly found: FoundPullRequest
      readonly openedPullRequest: PullRequestTarget
      readonly refetchFailure: string | null
    }

const displayOfAnswer = (answer: PullRequestDetailOutput, receivedAtMillis: number, openedPullRequest: PullRequestTarget): PullRequestDetailDisplay => {
  return Match.valueTags(answer, {
    Found: answer => {
      return {
        _tag: 'Found',
        found: {
          detail: answer.detail,
          forgeName: answer.forgeName,
          capabilities: answer.capabilities,
          fileListLimit: answer.fileListLimit,
          links: answer.links,
          receivedAtMillis,
        },
        openedPullRequest,
        refetchFailure: null,
      } as const
    },
    SignInRequired: answer => {
      return {
        _tag: 'SignInRequired',
        forge: { host: answer.host, forgeName: answer.forgeName, reason: answer.reason, message: answer.message, hint: answer.hint },
      } as const
    },
    NotFound: answer => {
      return { _tag: 'NotFound', message: answer.message } as const
    },
    UnsupportedHost: answer => {
      return { _tag: 'Failed', message: answer.message } as const
    },
    ForgeRequestFailed: answer => {
      return { _tag: 'Failed', message: `${answer.forgeName} could not be read: ${answer.message}` } as const
    },
  })
}

// oxlint-disable-next-line antislop/no-export-bag -- the detail display seam: the detail panel renders these display builders for detail, checks, files, linked threads and actions, and the story tests check their output
export const displayPullRequestDetail = (options: {
  readonly restored: boolean
  readonly openedPullRequest: PullRequestTarget | null
  readonly result: PullRequestDetailResult
}): PullRequestDetailDisplay => {
  if (!options.restored) {
    return { _tag: 'Loading' } as const
  }
  const { result, openedPullRequest } = options
  if (openedPullRequest === null) {
    return { _tag: 'NoPullRequest' } as const
  }
  return Match.valueTags(result, {
    Initial: () => {
      return { _tag: 'Loading' } as const
    },
    Success: result => {
      return displayOfAnswer(result.value.answer, result.value.receivedAtMillis, openedPullRequest)
    },
    Failure: result => {
      const { message } = result.failure
      if (result.previous === null) {
        return { _tag: 'Failed', message } as const
      }
      const display = displayOfAnswer(result.previous.answer, result.previous.receivedAtMillis, openedPullRequest)
      return display._tag === 'Found' ? ({ ...display, refetchFailure: message } as const) : ({ _tag: 'Failed', message } as const)
    },
  })
}

export const tabTitleOf = (page: PullRequestDetailPage): string | null =>
  page.answer._tag === 'Found' ? `#${page.answer.detail.number} ${page.answer.detail.title}` : null

export type ChecksDisplay =
  | { readonly _tag: 'Loading' }
  | { readonly _tag: 'Found'; readonly checks: PullRequestChecks; readonly receivedAtMillis: number }
  | { readonly _tag: 'Failed'; readonly message: string }

const checksDisplayOfPage = (page: { readonly answer: PullRequestChecksOutput; readonly receivedAtMillis: number }): ChecksDisplay =>
  page.answer._tag === 'Found'
    ? { _tag: 'Found', checks: page.answer.checks, receivedAtMillis: page.receivedAtMillis }
    : { _tag: 'Failed', message: readFailureMessage(page.answer) }

export const displayPullRequestChecks = (result: PullRequestChecksResult): ChecksDisplay => {
  return Match.valueTags(result, {
    Initial: () => {
      return { _tag: 'Loading' } as const
    },
    Success: result => {
      return checksDisplayOfPage(result.value)
    },
    Failure: result => {
      return result.previous === null ? ({ _tag: 'Failed', message: result.failure.message } as const) : checksDisplayOfPage(result.previous)
    },
  })
}

const filesDisplayOfAnswer = (answer: PullRequestFilesOutput, refetchFailure: string | null): FilesDisplay =>
  answer._tag === 'Found'
    ? { _tag: 'Found', files: answer.files, refetchFailure }
    : answer._tag === 'HeadMoved'
      ? { _tag: 'Failed', message: 'The changed files are at another head.' }
      : { _tag: 'Failed', message: readFailureMessage(answer) }

export const displayPullRequestFiles = (result: PullRequestFilesResult): FilesDisplay => {
  return Match.valueTags(result, {
    Initial: () => {
      return { _tag: 'Loading' } as const
    },
    Success: result => {
      return filesDisplayOfAnswer(result.value, null)
    },
    Failure: result => {
      return result.previous === null
        ? ({ _tag: 'Failed', message: result.failure.message } as const)
        : filesDisplayOfAnswer(result.previous, result.failure.message)
    },
  })
}

export const linkedThreadsOf = (result: PullRequestLinkedThreadsResult): ReadonlyArray<LinkedThread> => {
  return Match.valueTags(result, {
    Initial: () => {
      return []
    },
    Success: result => {
      return result.value.threads
    },
    Failure: result => {
      return result.previous?.threads ?? []
    },
  })
}

export interface DetailActionFacts {
  readonly status: PullRequestStatusLine
  readonly permitted: PermittedPullRequestActions
  readonly control: PullRequestActionControl
  readonly baseControl: PullRequestActionControl
  readonly handoff: HandoffThread | null
  readonly autoMerge: AutoMergeControlFacts
}

export const detailActionFactsOf = (
  found: FoundPullRequest,
  checksRollup: ChecksState,
  linkedThreads: ReadonlyArray<LinkedThread>,
  autoMergeState: AutoMergeState = initialAutoMergeState,
): DetailActionFacts => {
  const { detail } = found
  const permitted = permittedPullRequestActions(found.capabilities, detail.merge)
  const status = pullRequestStatusLine(detail, permitted, checksRollup)
  const [newest] = linkedThreads
  const handoff = newest === undefined ? null : { threadId: newest.threadId, title: newest.title, linkedCount: linkedThreads.length }
  const baseControl = pullRequestActionControlOf({ status, mergeStatus: detail.merge.status, headSha: detail.headSha, handoff })
  const autoMerge = autoMergeControlOf({
    detail,
    capabilities: found.capabilities,
    checksRollup,
    selectedMethod: autoMergeState.selectedMethod,
    baseControl,
    forgeName: found.forgeName,
  })
  return { status, permitted, control: autoMerge.control, baseControl, handoff, autoMerge }
}

export const newestChecksRollupOf = (detail: PullRequestDetail, checks: ChecksDisplay): ChecksState =>
  checks._tag === 'Found' ? checks.checks.rollup : detail.checksState

const styles = {
  content: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 2.5,
    minWidth: 0,
    isolation: 'isolate',
  }),
  actionRow: css.class({ position: 'relative', display: 'flex', alignItems: 'flex-start', flexWrap: 'wrap', gap: 1, minWidth: 0 }),
  facts: css.class({
    display: 'flex',
    alignItems: 'center',
    flexWrap: 'wrap',
    columnGap: 1.25,
    rowGap: 0.5,
    margin: 0,
    color: 'fg-muted',
    fontSize: 'sm',
    minWidth: 0,
  }),
  number: css.class({ fontFamily: 'mono', fontVariantNumeric: 'tabular-nums', fontWeight: 'medium' }),
  stateLabel: css.class({ fontWeight: 'medium' }),
  conflict: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 0.75,
    margin: 0,
    paddingBlock: 1,
    paddingInline: 1.5,
    borderRadius: 'md',
    backgroundColor: 'danger-subtle',
    color: 'danger-ink',
    fontSize: 'sm',
    fontWeight: 'medium',
  }),
  labelsRow: css.class({ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 1, minWidth: 0 }),
  links: css.class({ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 1 }),
  linkIcon: css.class({ marginRight: 0.5 }),
  copyNote: css.class({ color: 'fg-muted', fontSize: 'sm' }),
  quiet: css.class({ margin: 0, color: 'fg-muted', fontSize: 'sm' }),
  rollup: css.class({ display: 'flex', alignItems: 'center', gap: 0.75, margin: 0, fontSize: 'sm' }),
  checks: css.class({ display: 'flex', flexDirection: 'column', margin: 0, padding: 0, listStyle: 'none' }),
  check: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1,
    minWidth: 0,
    paddingBlock: 0.75,
    fontSize: 'sm',
    '& + &': { borderTopWidth: '1px', borderTopStyle: 'solid', borderTopColor: 'border' },
  }),
  checkName: css.class({ flex: '1 1 0', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }),
  checkWorkflow: css.class({ color: 'fg-muted' }),
  checkTime: css.class({ flex: 'none', color: 'fg-subtle', fontSize: 'xs', fontVariantNumeric: 'tabular-nums' }),
}

const Section = <C extends View.Children<PullRequestDetailPanelMessage>>(
  h: H,
  options: { readonly key: string; readonly title: string; readonly children: C },
) =>
  h.section
    .class(panelClasses.section)
    .attr('aria-label', options.title)
    .attr('data-pr-section', options.key)
    .children(h.div.class(panelClasses.sectionHead).children(h.h2.class(panelClasses.sectionTitle).children(options.title)), options.children)

const HeaderFacts = (h: H, found: FoundPullRequest) => {
  const { detail } = found
  const state = pullRequestDisplayState(detail)
  return h.div.children(
    h.p
      .class(styles.facts)
      .attr('data-pr-facts', '')
      .children(
        h.span.attr('data-pr-repository', '').children(`${detail.repository.owner}/${detail.repository.name}`),
        h.span.class(`${styles.number} ${pullRequestStateTones[state]}`).attr('data-pr-number', String(detail.number)).children(`#${detail.number}`),
        h.span.class(`${styles.stateLabel} ${pullRequestStateTones[state]}`).attr('data-pr-state', state).children(pullRequestStateLabel(state)),
        AuthorMark(h, detail.author),
        RelativeTime(h, { atMillis: detail.updatedAt.epochMilliseconds, nowMillis: found.receivedAtMillis, verb: 'Updated' }),
      ),
    h.p
      .class(styles.facts)
      .children(
        PullRequestBranches(h, { pullRequest: detail, form: 'full' }),
        detail.changeSize !== null &&
          h.span
            .attr('data-pr-files-changed', String(detail.changeSize.changedFiles))
            .children(`${detail.changeSize.changedFiles} ${detail.changeSize.changedFiles === 1 ? 'file' : 'files'} changed`),
        ChangeSize(h, detail.changeSize),
      ),
  )
}

const StartThreadButton = (h: H, detail: PullRequestDetail, threadStart: ThreadStartView, handoffBusy: boolean) =>
  h.button
    .attr('type', 'button')
    .class(buttonClasses.secondarySm)
    .attr('data-tip', `Start a thread in a new workspace on ${headBranchLabelOf(detail)}`)
    .attr('data-pr-start-thread', '')
    .attr('aria-busy', threadStart.starting ? 'true' : 'false')
    .disabled(threadStart.starting || handoffBusy)
    .on('click', PullRequestDetailPanelMessage.ClickedStartThread())
    .children(h.span.class(`${iconMasks.branch} ${styles.linkIcon}`).attr('aria-hidden', 'true'), threadStart.starting ? 'Starting thread…' : 'Start thread')

const PullRequestLinks = (h: H, found: FoundPullRequest, linkCopy: 'idle' | 'copied' | 'failed', threadStart: ThreadStartView, handoffBusy: boolean) =>
  h.div.class(styles.links).children(
    found.detail.state === 'open' && StartThreadButton(h, found.detail, threadStart, handoffBusy),
    h.a
      .class(buttonClasses.secondarySm)
      .attr('href', found.detail.url)
      .attr('target', '_blank')
      .attr('rel', 'noreferrer')
      .attr('data-pr-open-on-forge', '')
      .children(h.span.class(`${iconMasks.globe} ${styles.linkIcon}`).attr('aria-hidden', 'true'), `Open on ${found.forgeName}`),
    h.button
      .attr('type', 'button')
      .class(buttonClasses.secondarySm)
      .on('click', PullRequestDetailPanelMessage.ClickedCopyLink({ url: found.detail.url }))
      .children(h.span.class(`${iconMasks.copy} ${styles.linkIcon}`).attr('aria-hidden', 'true'), 'Copy link'),
    h.span
      .class(styles.copyNote)
      .attr('role', 'status')
      .children(linkCopy === 'copied' ? 'Link copied' : linkCopy === 'failed' ? 'Could not copy the link: select it in your browser and copy it.' : ''),
  )

const DescriptionSection = (
  h: H,
  options: {
    readonly detail: PullRequestDetail
    readonly pullRequest: PullRequestTarget
    readonly forgeName: string
    readonly links: ForgeLinks
    readonly description: DescriptionEditState
    readonly people: ReadonlyArray<MentionSuggestion>
  },
) =>
  Section(h, {
    key: 'description',
    title: 'Description',
    children: [
      DescriptionContent(h, {
        detail: options.detail,
        pullRequest: options.pullRequest,
        forgeName: options.forgeName,
        links: options.links,
        state: options.description,
        people: options.people,
      }),
    ],
  })

const LabelsSection = (h: H, detail: PullRequestDetail, labels: PullRequestLabelsState, pullRequest: PullRequestTarget) => {
  const shown = shownLabelsOf(labels, detail.labels)
  return Section(h, {
    key: 'labels',
    title: 'Labels',
    children: [
      h.div
        .class(styles.labelsRow)
        .children(
          shown.length === 0 ? h.span.class(styles.quiet).children('None') : LabelChips(h, shown, shown.length),
          LabelPicker(h, { detail, labels, pullRequest }),
        ),
      LabelFailureNotice(h, labels.failure),
    ],
  })
}

const describeChecksRollup = (checks: ReadonlyArray<PullRequestCheck>): string => {
  if (checks.length === 0) {
    return 'No checks have reported on the head commit yet.'
  }
  const counts = countChecksByStanding(checks)
  return [
    counts.failing > 0 && `${counts.failing} failing`,
    counts.waiting > 0 && `${counts.waiting} in progress`,
    counts.passing > 0 && `${counts.passing} successful`,
    counts.skipped > 0 && `${counts.skipped} skipped`,
  ]
    .filter(part => part !== false)
    .join(', ')
}

const CheckRow = (h: H, check: PullRequestCheck, nowMillis: number, index: number) => {
  const name = [check.workflow !== null && h.span.class(styles.checkWorkflow).children(`${check.workflow} / `), check.name]
  const finished = check.completedAt === null ? null : check.completedAt.epochMilliseconds
  const started = check.startedAt === null ? null : check.startedAt.epochMilliseconds
  return h.li
    .key(`${index}:${check.workflow ?? ''}/${check.name}`)
    .class(styles.check)
    .attr('data-pr-check', check.name)
    .children(
      CheckStatusIcon(h, check.status),
      check.detailsUrl === null
        ? h.span.class(styles.checkName).children(name)
        : h.a.class(styles.checkName).attr('href', check.detailsUrl).attr('target', '_blank').attr('rel', 'noreferrer').children(name),
      check.isRequired === true && h.span.class(panelClasses.chip).attr('data-pr-required', '').children('Required'),
      h.span
        .class(styles.checkTime)
        .children(
          finished !== null
            ? RelativeTime(h, { atMillis: finished, nowMillis, verb: 'Finished' })
            : started !== null && RelativeTime(h, { atMillis: started, nowMillis, verb: 'Started' }),
        ),
    )
}

const ChecksSection = (h: H, display: ChecksDisplay) =>
  Section(h, {
    key: 'checks',
    title: 'Checks',
    children: [
      display._tag === 'Loading' && PanelParts.loading(h, { label: 'Loading checks', rows: 3, marker: 'data-pr-checks-loading' }),
      display._tag === 'Failed' && PanelParts.error(h, { message: `The checks could not be read: ${display.message}` }),
      display._tag === 'Found' &&
        h.p
          .class(styles.rollup)
          .attr('data-pr-checks-rollup', display.checks.rollup)
          .children(ChecksStateIcon(h, display.checks.rollup), describeChecksRollup(display.checks.checks)),
      display._tag === 'Found' &&
        display.checks.checks.length > 0 &&
        h.ul
          .class(styles.checks)
          .attr('aria-label', 'Checks')
          .children(sortChecksFailingFirst(display.checks.checks).map((check, index) => CheckRow(h, check, display.receivedAtMillis, index))),
    ],
  })

const CommentsSection = (h: H, detail: PullRequestDetail) =>
  Section(h, {
    key: 'comments',
    title: 'Comments',
    children: [
      h.p
        .class(styles.quiet)
        .attr('data-pr-comment-count', String(detail.commentCount))
        .children(
          `${detail.commentCount === 0 ? 'No' : detail.commentCount} ${detail.commentCount === 1 ? 'comment' : 'comments'} on the discussion, ${detail.commitCount} ${detail.commitCount === 1 ? 'commit' : 'commits'}`,
        ),
    ],
  })

interface ThreadStartView {
  readonly starting: boolean
  readonly problem: string | null
}

export interface FoundPullRequestOptions {
  readonly found: FoundPullRequest
  readonly openedPullRequest: PullRequestTarget
  readonly handoffTargets: HandoffTargets
  readonly handoffState: PullRequestHandoffState
  readonly view: PullRequestPanelView
  readonly commits: PullRequestCommitsState
  readonly conversation: ConversationState
  readonly conversationLoad: ConversationLoadState
  readonly remarkArrival: RemarkArrival
  readonly activityDepth: number
  readonly titleEdit: TitleEditState
  readonly chosenLines: ChosenLinesState
  readonly checks: ChecksDisplay
  readonly files: FilesDisplay
  readonly fileFolds: FileFolds
  readonly fileTree: FileTreeState
  readonly fileTones: PullRequestFileTones
  readonly diffSettings: DiffSettings
  readonly diffAreaNarrow: boolean
  readonly diffOptionsOpen: boolean
  readonly revealedFiles: ReadonlyArray<string>
  readonly revealedWhitespace: ReadonlyArray<string>
  readonly viewedFiles: ViewedFilesState
  readonly changedImages: ChangedImagesState
  readonly patchExpansion: PatchExpansionState
  readonly loadedDiffs: LoadedDiffsState
  readonly filesTotalFiles: number | null
  readonly allChangesLoadMore: FilesLoadMore
  readonly commitLoadMore: FilesLoadMore | null
  readonly activity: ActivityDisplay
  readonly timeline: PullRequestTimelineState
  readonly reactors: ReactorsState
  readonly review: PullRequestReviewState
  readonly reviewFacts: ReviewFacts
  readonly labels: PullRequestLabelsState
  readonly newestHeadSha: string | null
  readonly linkedThreads: ReadonlyArray<LinkedThread>
  readonly refreshing: boolean
  readonly refreshFailure: string | null
  readonly loadFailure: string | null
  readonly refetchFailure: string | null
  readonly linkCopy: 'idle' | 'copied' | 'failed'
  readonly action: PullRequestActionState
  readonly actionsMenu: PullRequestActionsMenuState
  readonly autoMerge: AutoMergeState
  readonly mergeDialog: MergeDialogState | null
  readonly deleteBranchDialog: DeleteBranchDialogState | null
  readonly threadStart: ThreadStartView
  readonly description: DescriptionEditState
}

const actionMessages = {
  clickedReadyForReview: PullRequestDetailPanelMessage.ClickedReadyForReview(),
  clickedMerge: PullRequestDetailPanelMessage.ClickedMerge(),
  clickedFixChecks: PullRequestDetailPanelMessage.ClickedFixChecks(),
  clickedResolveConflicts: PullRequestDetailPanelMessage.ClickedResolveConflicts(),
  clickedRetry: PullRequestDetailPanelMessage.ClickedRetryPullRequestAction(),
  clickedReviewNewCommits: PullRequestDetailPanelMessage.ClickedReviewNewCommits(),
}
const mergeDialogMessages = {
  requestedClose: PullRequestDetailPanelMessage.RequestedCloseMergeDialog(),
  selectedMethod: (method: MergeMethod) => PullRequestDetailPanelMessage.SelectedMergeMethod({ method }),
  submitted: PullRequestDetailPanelMessage.SubmittedMergeForm(),
}
const deleteBranchDialogMessages = {
  cancelled: PullRequestDetailPanelMessage.GotDeleteBranchMessage({ message: DeleteBranchMessage.Cancelled() }),
  confirmed: PullRequestDetailPanelMessage.GotDeleteBranchMessage({ message: DeleteBranchMessage.Confirmed() }),
}
const actionsMenuMessages = {
  opened: PullRequestDetailPanelMessage.GotPullRequestActionsMenuMessage({ message: PullRequestActionsMenuMessage.Opened() }),
  closed: PullRequestDetailPanelMessage.GotPullRequestActionsMenuMessage({ message: PullRequestActionsMenuMessage.Closed() }),
  armed: (scopeKey: string, actionId: string) =>
    PullRequestDetailPanelMessage.GotPullRequestActionsMenuMessage({ message: PullRequestActionsMenuMessage.Armed({ scopeKey, actionId }) }),
  disarmed: () => PullRequestDetailPanelMessage.GotPullRequestActionsMenuMessage({ message: PullRequestActionsMenuMessage.Disarmed() }),
  chosen: (scopeKey: string, actionId: string, choice: PullRequestActionsMenuChoice) =>
    PullRequestDetailPanelMessage.GotPullRequestActionsMenuMessage({ message: PullRequestActionsMenuMessage.Chosen({ scopeKey, actionId, choice }) }),
}

const ViewSwitch = (h: H, detail: PullRequestDetail, view: PullRequestPanelView) =>
  h.div
    .attr('role', 'group')
    .attr('aria-label', 'Pull request panel')
    .class(panelClasses.segmented)
    .children(
      [
        { value: 'summary' as const, label: 'Summary' },
        { value: 'conversation' as const, label: 'Discussion' },
        { value: 'files' as const, label: detail.changeSize === null ? 'Files changed' : `Files changed (${detail.changeSize.changedFiles})` },
      ].map(option =>
        h.button
          .key(option.value)
          .attr('type', 'button')
          .attr('aria-pressed', String(option.value === view))
          .attr('data-pr-view', option.value)
          .class(panelClasses.segment)
          .ref(ViewButtonRef.at(option.value))
          .on('click', PullRequestDetailPanelMessage.SelectedView({ view: option.value }))
          .children(option.label),
      ),
    )

const ShownView = (h: H, options: FoundPullRequestOptions, context: ReviewContext) => {
  const { detail } = options.found
  switch (options.view) {
    case 'summary':
      return [
        ReviewersLine(h, {
          reviewers: detail.reviewers,
          newestHeadSha: context.newestHeadSha,
          choice:
            options.activity._tag === 'Loading' ? 'unknown' : options.activity._tag === 'Found' && context.permissions.requestReviewers ? 'allowed' : 'none',
          allShown: context.review.allReviewersShown,
        }),
        DescriptionSection(h, {
          detail,
          pullRequest: context.pullRequest,
          forgeName: options.found.forgeName,
          links: options.found.links,
          description: options.description,
          people: context.writingPeople ?? [],
        }),
        LabelsSection(h, detail, options.labels, context.pullRequest),
        ChecksSection(h, options.checks),
        CommentsSection(h, detail),
      ]
    case 'conversation':
      return [
        Conversation(
          h,
          options.activity,
          context,
          options.conversation,
          { detail, timeline: options.timeline },
          options.conversationLoad,
          options.activityDepth,
          options.remarkArrival,
        ),
      ]
    case 'files':
      return [
        FilesChangedWithCommits(h, {
          display: options.files,
          folds: options.fileFolds,
          fileTree: options.fileTree,
          tones: options.fileTones,
          diffSettings: options.diffSettings,
          diffAreaNarrow: options.diffAreaNarrow,
          diffOptionsOpen: options.diffOptionsOpen,
          revealedFiles: options.revealedFiles,
          revealedWhitespace: options.revealedWhitespace,
          activity: options.activity,
          context,
          commits: options.commits,
          viewedFiles: options.viewedFiles,
          changedImages: options.changedImages,
          patchExpansion: options.patchExpansion,
          loadedDiffs: options.loadedDiffs,
          totalFiles: options.filesTotalFiles,
          allChangesLoadMore: options.allChangesLoadMore,
          commitLoadMore: options.commitLoadMore,
        }),
      ]
  }
}

const titleHeaderFactsOf = (detail: PullRequestDetail, titleEdit: TitleEditState) => ({
  number: detail.number,
  detailTitle: detail.title,
  viewerMayEdit: detail.viewerMayEdit,
  titleEdit,
})

const FoundPullRequestContent = (h: H, options: FoundPullRequestOptions) => {
  const { detail } = options.found
  const panelKey = pullRequestTargetKey(options.openedPullRequest)
  const checksRollup = newestChecksRollupOf(detail, options.checks)
  const facts = detailActionFactsOf(options.found, checksRollup, options.linkedThreads, options.autoMerge)
  const menuEntries = pullRequestActionsMenuEntries(detail, {
    capabilities: options.found.capabilities,
    actionState: options.action,
    selectedMergeMethod: facts.autoMerge.selectedMethod ?? detail.merge.defaultMergeMethod ?? detail.merge.allowedMergeMethods[0] ?? 'merge',
    checksRollup,
    baseControl: facts.baseControl,
    forgeName: options.found.forgeName,
  })
  const autoMergeSettling =
    (options.action.outcome?._tag === 'AutoMergeEnabled' && detail.autoMerge === null) ||
    (options.action.outcome?._tag === 'AutoMergeDisabled' && detail.autoMerge !== null)
  const conflict = conflictLabelOf(detail)
  const { activity, review } = options
  const handoffView = detail.state === 'open' ? handoffViewOf(options.handoffState, options.handoffTargets, options.threadStart.starting) : null
  const context: ReviewContext = {
    handoffView,
    reactors: options.reactors,
    review,
    facts: options.reviewFacts,
    shownDiff: shownDiffOf(options.commits.chosen, options.reviewFacts.headSha),
    chosenLines: options.chosenLines,
    diffSettings: options.diffSettings,
    revealedWhitespace: options.revealedWhitespace,
    pullRequest: options.openedPullRequest,
    pullRequestUrl: detail.url,
    forgeName: options.found.forgeName,
    fileListLimit: options.found.fileListLimit,
    links: options.found.links,
    baseBranch: detail.baseBranch,
    newCommits: options.reviewFacts.newCommits,
    newestHeadSha: options.newestHeadSha,
    permissions: activity._tag === 'Found' ? activity.activity.permissions : noReviewPermissions,
    nowMillis: activity._tag === 'Found' ? activity.receivedAtMillis : options.found.receivedAtMillis,
    reviewRightsFailure: activity._tag === 'Failed' ? activity.message : null,
    loadFailure: options.loadFailure,
    diffFailure: options.files._tag === 'Failed' ? options.files.message : null,
    refusalNamesLoadedCommit: refusalNamesLoadedCommit(taskOf(review, 'summary')?.failure ?? null, loadedHeadShaOf(options.reviewFacts)),
    closeReopen: closeReopenOfferOf(detail.state, facts.permitted.actions),
    actionRunning: options.action.running !== null,
    writingPeople: localMentionSuggestions(detail.author, activity._tag === 'Found' ? activity.activity : null),
  }
  return [
    PullRequestTitleHeader(h, {
      ...titleHeaderFactsOf(detail, options.titleEdit),
      forgeName: options.found.forgeName,
      panelKey,
      titleAreaFinalFocus: menuEntries.length === 0 ? deleteBranchDialogIdOf(panelKey) : null,
      leading: [PullRequestStateIcon(h, detail)],
      actions: [RefreshButton(h, { refreshing: options.refreshing, onPress: PullRequestDetailPanelMessage.ClickedRefresh() })],
    }),
    h.div.class(styles.content).children(
      HeaderFacts(h, options.found),
      options.refreshFailure !== null && PanelParts.error(h, { message: `Refresh failed: ${options.refreshFailure}` }),
      options.refetchFailure !== null && PanelParts.error(h, { message: `The pull request could not be read again: ${options.refetchFailure}` }),
      conflict !== null &&
        h.p
          .class(styles.conflict)
          .attr('role', 'note')
          .attr('data-pr-conflict', '')
          .children(h.span.class(iconMasks.alert).attr('aria-hidden', 'true'), conflict),
      h.div.class(styles.actionRow).children(
        PullRequestActionPlace(h, {
          status: facts.status,
          control: facts.control,
          handoff: (facts.control === 'fix' || facts.control === 'resolve') && facts.handoff !== null ? handoffButtonText(facts.control, facts.handoff) : null,
          state: options.action,
          autoMerge: {
            scopeKey: panelKey,
            armedMethod: facts.autoMerge.armedMethod,
            enableMethod: facts.autoMerge.enableMethod,
            confirmArmed: isInlineConfirmArmed(options.actionsMenu.confirm, panelKey, 'enable-auto-merge'),
            confirmable: options.actionsMenu.confirm?.confirmable === true,
            settling: autoMergeSettling,
            clickedEnable: PullRequestDetailPanelMessage.GotAutoMergeMessage({ message: AutoMergeMessage.PressedEnableAutoMerge() }),
            disarmed: PullRequestDetailPanelMessage.GotAutoMergeMessage({ message: AutoMergeMessage.Disarmed() }),
          },
          disabled: options.action.running !== null || closeReopenIsRunning(options.review.closeReopen),
          messages: actionMessages,
        }),
        menuEntries.length > 0 &&
          PullRequestActionsMenu(h, {
            open: options.actionsMenu.open,
            scopeKey: panelKey,
            confirm: options.actionsMenu.confirm,
            entries: menuEntries,
            runningAction: options.action.running === null ? null : options.action.lastAction,
            disabled: options.action.running !== null || closeReopenIsRunning(options.review.closeReopen) || autoMergeSettling,
            messages: actionsMenuMessages,
          }),
      ),
      PullRequestLinks(h, options.found, options.linkCopy, options.threadStart, handoffView !== null && handoffView.running !== null),
      options.threadStart.problem !== null &&
        PanelParts.error(h, { id: 'pull-request-start-thread-problem', message: `Start thread: ${options.threadStart.problem}` }),
      ReviewActions(h, context, options.view === 'summary'),
      MaybeSentNotice(h, context, 'summary'),
      DraftStorageNotices(h, review),
      ViewSwitch(h, detail, options.view),
      options.view !== 'summary' && FixAllRemarks(h, { activity: options.activity, context }),
      ShownView(h, options, context),
    ),
    options.mergeDialog !== null && MergePullRequestDialog(h, { id: 'pull-request-merge', dialog: options.mergeDialog, messages: mergeDialogMessages }),
    options.deleteBranchDialog !== null && DeleteBranchDialog(h, { dialog: options.deleteBranchDialog, messages: deleteBranchDialogMessages }),
    review.dialog === 'submit' && SubmitReviewDialog(h, { context, facts: options.reviewFacts }),
    review.dialog === 'reviewers' && ReviewerPickerDialog(h, review),
    handoffView !== null && handoffView.chooser !== null && HandoffChooserDialog(h, { chooser: handoffView.chooser, nowMillis: context.nowMillis }),
    options.commits.dialogOpen && CommitChooserDialog(h, { state: options.commits, nowMillis: context.nowMillis }),
  ]
}

const PlainHeader = (h: H, refreshing: boolean) =>
  PanelParts.header(h, {
    title: 'Pull request',
    actions: [RefreshButton(h, { refreshing, onPress: PullRequestDetailPanelMessage.ClickedRefresh() })],
  })

const LoadingPullRequest = (h: H) => PanelParts.loading(h, { label: 'Loading the pull request', rows: 8, marker: 'data-pr-loading' })

export const PullRequestDetailContent = (
  h: H,
  options: Omit<FoundPullRequestOptions, 'found' | 'openedPullRequest' | 'refetchFailure'> & { readonly display: PullRequestDetailDisplay },
) => {
  const { display } = options
  return Match.valueTags(display, {
    Loading: () => {
      return [PanelParts.header(h, { title: 'Pull request' }), LoadingPullRequest(h)]
    },
    NoPullRequest: () => {
      return [
        PanelParts.header(h, { title: 'Pull request' }),
        PanelParts.empty(h, {
          icon: panelIcons.search,
          title: 'No pull request named',
          text: 'Open a pull request from the Pull requests panel.',
          marker: 'data-pr-no-pull-request',
        }),
      ]
    },
    SignInRequired: display => {
      return [PlainHeader(h, options.refreshing), ForgeSignInState(h, { forges: [display.forge], onRetry: PullRequestDetailPanelMessage.ClickedRetry() })]
    },
    NotFound: display => {
      return [
        PlainHeader(h, options.refreshing),
        PanelParts.empty(h, {
          icon: panelIcons.xCircle,
          title: 'Pull request not found',
          text: display.message,
          action: { label: 'Retry', onPress: PullRequestDetailPanelMessage.ClickedRetry() },
          marker: 'data-pr-not-found',
        }),
      ]
    },
    Failed: display => {
      return [
        PlainHeader(h, options.refreshing),
        PanelParts.error(h, {
          message: display.message,
          recovery: 'Check that NOTREcode is reachable and the forge answers, then retry.',
          action: { label: 'Retry', onPress: PullRequestDetailPanelMessage.ClickedRetry() },
        }),
      ]
    },
    Found: display => {
      return FoundPullRequestContent(h, {
        ...options,
        found: display.found,
        openedPullRequest: display.openedPullRequest,
        refetchFailure: display.refetchFailure,
      })
    },
  })
}
