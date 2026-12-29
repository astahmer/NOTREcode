import type { Html } from '@effect/ui/html'
import { Dialog } from '@effect/ui-kit'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { closeButton, dialogClasses } from '@notrecode/web-plugin/dialog-chrome'
import { iconMasks } from '@notrecode/web-plugin/icons'
import type { MergeMethod } from '../../domain/forge-capabilities.ts'
import type { PullRequestAction } from '../../domain/pull-request-action.ts'
import { PullRequestStatusLineText } from '../components/pull-request-status-line.ts'
import type { PullRequestStatusLine } from '../components/pull-request-status-line.ts'
import { css } from '@notrecode/design/css'
import { autoMergeMethodLabel, autoMergeTooltip } from './auto-merge-state.ts'
import { confirmGuardRepeatedKey, inlineConfirmArmedKey } from './inline-confirm.ts'
import type { MergeDialogState, PullRequestActionControl, PullRequestActionOutcome, PullRequestActionState } from './pull-request-action-state.ts'
import { isNewPullRequestAction, pullRequestActionFailureWords } from './pull-request-action-state.ts'

interface PullRequestActionMessages<M> {
  readonly clickedReadyForReview: M
  readonly clickedMerge: M
  readonly clickedFixChecks: M
  readonly clickedResolveConflicts: M
  readonly clickedRetry: M
  readonly clickedReviewNewCommits: M
}

interface PullRequestAutoMergePlace<M> {
  readonly scopeKey: string
  readonly armedMethod: MergeMethod | null
  readonly enableMethod: MergeMethod | null
  readonly confirmArmed: boolean
  readonly confirmable: boolean
  readonly settling?: boolean
  readonly clickedEnable: M
  readonly disarmed: M
}

export interface PullRequestActionPlaceOptions<M> {
  readonly status: PullRequestStatusLine
  readonly control: PullRequestActionControl
  readonly handoff: { readonly label: string; readonly tip: string } | null
  readonly state: PullRequestActionState
  readonly autoMerge?: PullRequestAutoMergePlace<M>
  readonly disabled?: boolean
  readonly compact?: boolean
  readonly messages: PullRequestActionMessages<M>
}

const styles = {
  place: css.class({ position: 'relative', zIndex: 1, display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: 0.75, minWidth: 0 }),
  line: css.class({ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 1, minWidth: 0 }),
  icon: css.class({ marginRight: 0.5 }),
  autoMergeBadge: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    paddingInline: 0.75,
    paddingBlock: 0.25,
    borderRadius: 'xs',
    backgroundColor: 'accent-subtle',
    color: 'accent-ink',
    fontSize: 'xs',
    fontWeight: 'medium',
    lineHeight: 'snug',
    whiteSpace: 'nowrap',
  }),
  note: css.class({ margin: 0, color: 'fg-muted', fontSize: 'sm' }),
  refusal: css.class({ margin: 0, color: 'danger-ink', fontSize: 'sm', overflowWrap: 'anywhere' }),
  failure: css.class({ display: 'flex', flexDirection: 'column', gap: 0.25, minWidth: 0, flex: '1 1 0' }),
  dialogText: css.class({ margin: 0, fontSize: 'sm', overflowWrap: 'anywhere' }),
  dialogNumber: css.class({ fontFamily: 'mono', fontVariantNumeric: 'tabular-nums', fontWeight: 'medium' }),
  branches: css.class({ margin: 0, color: 'fg-muted', fontFamily: 'mono', fontSize: 'xs', overflowWrap: 'anywhere' }),
  form: css.class({ display: 'flex', flexDirection: 'column', gap: 1.5, margin: 0 }),
  methods: css.class({ display: 'flex', flexDirection: 'column', gap: 0.75, margin: 0, padding: 0, borderWidth: 0 }),
  legend: css.class({ marginBottom: 0.5, padding: 0, fontSize: 'sm', fontWeight: 'medium' }),
  method: css.class({ display: 'flex', alignItems: 'flex-start', gap: 1, fontSize: 'sm', cursor: 'pointer' }),
  methodHint: css.class({ display: 'block', color: 'fg-muted', fontSize: 'xs' }),
}

const runningLabels = {
  ready: 'Marking ready…',
  merge: 'Merging…',
  handoff: 'Preparing the prompt…',
  close: 'Closing…',
  reopen: 'Reopening…',
  'enable-auto-merge': 'Enabling…',
  'disable-auto-merge': 'Disabling…',
  'delete-branch': 'Deleting branch…',
  revert: 'Reverting…',
} as const

const AutoMergeBadge = <M>(h: Html.H<M>, method: MergeMethod) => {
  const label = autoMergeMethodLabel(method)
  const tooltip = autoMergeTooltip(label)
  return h.span
    .class(styles.autoMergeBadge)
    .attr('role', 'img')
    .attr('aria-label', label)
    .attr('aria-description', tooltip)
    .attr('data-tip', tooltip)
    .attr('data-pr-auto-merge-badge', method)
    .children(h.span.class(`${iconMasks.merge} ${styles.icon}`).attr('aria-hidden', 'true'), label)
}

const PrimaryControl = <M>(h: Html.H<M>, options: PullRequestActionPlaceOptions<M>) => {
  const { messages } = options
  switch (options.control) {
    case 'auto-merge-armed':
      return options.autoMerge?.armedMethod === null || options.autoMerge?.armedMethod === undefined ? null : AutoMergeBadge(h, options.autoMerge.armedMethod)
    case 'enable-auto-merge': {
      const autoMerge = options.autoMerge
      if (autoMerge === undefined) {
        return null
      }
      const armed = autoMerge.confirmArmed
      const label = autoMerge.enableMethod === null ? 'Auto-merge' : autoMergeMethodLabel(autoMerge.enableMethod)
      return h.button
        .attr('type', 'button')
        .class(buttonClasses.primarySm)
        .attr('data-pr-action-button', 'enable-auto-merge')
        .attr('data-pr-inline-confirm-armed', armed ? inlineConfirmArmedKey({ scopeKey: autoMerge.scopeKey, actionId: 'enable-auto-merge' }) : undefined)
        .attr('aria-label', armed ? 'Confirm auto-merge?' : label)
        .attr('aria-description', armed ? undefined : autoMergeTooltip(label))
        .attr('data-tip', armed ? undefined : label)
        .disabled(options.disabled === true || options.state.running !== null)
        .on('click', () => (armed && !autoMerge.confirmable ? undefined : autoMerge.clickedEnable))
        .on('keydown', ({ key, repeat }) => (confirmGuardRepeatedKey(key, repeat) ? autoMerge.disarmed : undefined), { preventDefault: true })
        .on('blur', () => (armed ? autoMerge.disarmed : undefined))
        .children(
          h.span.class(`${armed ? iconMasks.check : iconMasks.merge} ${styles.icon}`).attr('aria-hidden', 'true'),
          armed ? 'Confirm auto-merge?' : 'Auto-merge',
        )
    }
    case 'ready':
      return h.button
        .attr('type', 'button')
        .class(buttonClasses.primarySm)
        .attr('data-pr-action-button', 'ready')
        .on('click', messages.clickedReadyForReview)
        .children('Ready for review')
    case 'merge':
      return h.button
        .attr('type', 'button')
        .class(buttonClasses.primarySm)
        .attr('data-pr-action-button', 'merge')
        .attr('aria-haspopup', 'dialog')
        .on('click', messages.clickedMerge)
        .children(h.span.class(`${iconMasks.merge} ${styles.icon}`).attr('aria-hidden', 'true'), 'Merge')
    case 'fix':
    case 'resolve':
      return h.button
        .attr('type', 'button')
        .class(buttonClasses.secondarySm)
        .attr('data-pr-action-button', options.control)
        .attr('data-tip', options.handoff?.tip)
        .attr('aria-description', options.handoff?.tip)
        .on('click', options.control === 'fix' ? messages.clickedFixChecks : messages.clickedResolveConflicts)
        .children(options.handoff?.label ?? (options.control === 'fix' ? 'Fix checks' : 'Resolve conflicts'))
    case 'status':
      return PullRequestStatusLineText(h, { status: options.status, ...(options.compact === undefined ? null : { compact: options.compact }) })
  }
}

const successNoteTexts = {
  AutoMergeEnabled: { text: 'Auto-merge enabled', key: 'auto-merge-enabled' },
  AutoMergeDisabled: { text: 'Auto-merge disabled', key: 'auto-merge-disabled' },
  BranchDeleted: { text: 'Branch deleted', key: 'branch-deleted' },
  RevertOpened: { text: 'Revert pull request opened', key: 'revert-opened' },
} satisfies Readonly<
  Record<
    Extract<PullRequestActionOutcome, { readonly _tag: 'AutoMergeEnabled' | 'AutoMergeDisabled' | 'BranchDeleted' | 'RevertOpened' }>['_tag'],
    { readonly text: string; readonly key: string }
  >
>

interface ActionRefusalHints {
  readonly ready?: string
  readonly merge?: string
  readonly close?: string
  readonly reopen?: string
  readonly 'enable-auto-merge'?: string
  readonly 'disable-auto-merge'?: string
  readonly 'delete-branch'?: string
  readonly revert?: string
}

const actionRefusalHints: ActionRefusalHints = {
  'enable-auto-merge':
    'The host refused it. Check that this repository allows auto-merge, that you have write access, and that there is something left for it to wait on.',
  'disable-auto-merge': 'The host refused it. Check that you have write access, and that the merge has not already happened.',
  revert: 'The host refused it. Check that you have write access and that this pull request was merged on the host.',
  'delete-branch': 'The host refused it. Check that you have write access to the source repository and that the branch has not moved since this page loaded.',
}

const refusalHintOf = (action: PullRequestAction | null): string | null => (action === null ? null : (actionRefusalHints[action._tag] ?? null))

const withSentenceEnd = (text: string): string => (text.endsWith('.') || text.endsWith('!') || text.endsWith('?') ? text : `${text}.`)

const OutcomeNote = <M>(h: Html.H<M>, options: PullRequestActionPlaceOptions<M>) => {
  const { outcome, lastAction } = options.state
  const failureWords = lastAction !== null && isNewPullRequestAction(lastAction) ? pullRequestActionFailureWords(lastAction) : null
  const withFailureWords = (message: string): string => (failureWords === null ? message : `${failureWords}: ${message}`)
  switch (outcome?._tag) {
    case undefined:
    case 'MarkedReady':
    case 'Merged':
    case 'Closed':
    case 'Reopened':
      return null
    case 'AutoMergeEnabled':
    case 'AutoMergeDisabled':
    case 'BranchDeleted':
    case 'RevertOpened': {
      const note = successNoteTexts[outcome._tag]
      return h.p.class(styles.note).attr('role', 'status').attr('data-pr-action-outcome', note.key).children(note.text)
    }
    case 'HeadMoved':
      return h.div
        .class(styles.line)
        .attr('data-pr-action-outcome', 'head-moved')
        .children(
          h.p.class(styles.refusal).attr('role', 'alert').children('New commits were pushed since you opened this dialog.'),
          h.button.attr('type', 'button').class(buttonClasses.secondarySm).on('click', options.messages.clickedReviewNewCommits).children('Review new commits'),
        )
    case 'Refused': {
      const hint = refusalHintOf(lastAction)
      const reason = withFailureWords(outcome.message)
      return h.p
        .class(styles.refusal)
        .attr('role', 'alert')
        .attr('data-pr-action-outcome', 'refused')
        .children(hint === null ? reason : `${withSentenceEnd(reason)} ${hint}`)
    }
    case 'Failed': {
      const autoMerge = lastAction?._tag === 'enable-auto-merge' || lastAction?._tag === 'disable-auto-merge'
      const unknownResult = ((lastAction?._tag === 'revert' || lastAction?._tag === 'delete-branch') && outcome.unknown) || (autoMerge && outcome.unknown)
      const reason = withFailureWords(outcome.message)
      const message = unknownResult ? `${withSentenceEnd(reason)} The result is unknown: look at the pull request list first.` : reason
      const retry = !unknownResult || autoMerge
      return h.div
        .class(styles.line)
        .attr('data-pr-action-outcome', 'failed')
        .children(
          h.p.class(styles.refusal).attr('role', 'alert').children(message),
          retry && h.button.attr('type', 'button').class(buttonClasses.secondarySm).on('click', options.messages.clickedRetry).children('Retry'),
        )
    }
    case 'HandedOff':
      return h.p
        .class(styles.note)
        .attr('role', 'status')
        .attr('data-pr-action-outcome', 'handed-off')
        .children(
          `Prompt put in the message box of ${outcome.threadTitle === null ? 'the thread' : `“${outcome.threadTitle}”`}: review it there, then send it.`,
        )
  }
}

const settlingTexts = {
  merged: 'Merged',
  'marked-ready': 'Marked ready for review',
  'auto-merge-enabled': 'Auto-merge enabled',
  'auto-merge-disabled': 'Auto-merge disabled',
} as const

export const PullRequestActionPlace = <M>(h: Html.H<M>, options: PullRequestActionPlaceOptions<M>) => {
  const { running, outcome } = options.state
  const settling = ((): keyof typeof settlingTexts | null => {
    if (outcome?._tag === 'MarkedReady' && options.control === 'ready') return 'marked-ready'
    if (outcome?._tag === 'Merged' && (options.control === 'merge' || options.control === 'enable-auto-merge' || options.control === 'auto-merge-armed')) {
      return 'merged'
    }
    if (outcome?._tag === 'AutoMergeEnabled' && options.autoMerge?.settling === true) return 'auto-merge-enabled'
    if (outcome?._tag === 'AutoMergeDisabled' && options.autoMerge?.settling === true) return 'auto-merge-disabled'
    return null
  })()
  const settlingText = settling === null ? '' : settlingTexts[settling]
  const armedMethod = options.autoMerge?.armedMethod ?? null
  const extraBadge = armedMethod !== null && options.control !== 'auto-merge-armed' ? AutoMergeBadge(h, armedMethod) : null
  const primary = PrimaryControl(h, options)
  const control = extraBadge !== null && primary !== null ? h.div.class(styles.line).children(extraBadge, primary) : (extraBadge ?? primary)
  return h.div
    .class(styles.place)
    .attr('data-pr-action', options.control)
    .children(
      running !== null
        ? h.button
            .attr('type', 'button')
            .class(running === 'handoff' ? buttonClasses.secondarySm : buttonClasses.primarySm)
            .attr('aria-busy', 'true')
            .attr('data-pr-action-button', running)
            .disabled(true)
            .children(runningLabels[running])
        : settling !== null
          ? h.p.class(styles.note).attr('role', 'status').attr('data-pr-action-outcome', settling).children(settlingText)
          : control,
      running === null && settling === null && OutcomeNote(h, options),
    )
}

const mergeMethodTexts = {
  merge: { label: 'Merge commit', hint: () => 'Keeps every commit and adds a merge commit.' },
  squash: { label: 'Squash', hint: () => 'Combines every commit into one.' },
  rebase: { label: 'Rebase', hint: base => `Replays each commit onto ${base}.` },
} satisfies Readonly<Record<MergeMethod, { readonly label: string; readonly hint: (base: string) => string }>>

export interface MergeDialogMessages<M> {
  readonly requestedClose: M
  readonly selectedMethod: (method: MergeMethod) => M
  readonly submitted: M
}

export const MergePullRequestDialog = <M>(
  h: Html.H<M>,
  options: { readonly id: string; readonly dialog: MergeDialogState; readonly messages: MergeDialogMessages<M> },
) => {
  const { dialog, messages } = options
  return Dialog(h, {
    key: options.id,
    props: { open: true, id: options.id },
    onEmit: { RequestedOpen: () => undefined, RequestedClose: () => messages.requestedClose, Settled: () => undefined },
    view: kitDialog =>
      h.div.attr('data-pr-merge-dialog', `${dialog.pullRequest.repository}#${dialog.number}`).children(
        kitDialog.portal(h.dialog)?.children(
          kitDialog.backdrop(h.div.class(dialogClasses.backdrop)),
          kitDialog.viewport(h.div.class(dialogClasses.layer)).children(
            kitDialog.popup(h.div.class(dialogClasses.sheet)).children(
              h.div
                .class(dialogClasses.head)
                .children(
                  kitDialog.title(h.h2.class(dialogClasses.title)).children('Merge pull request?'),
                  closeButton(h, { onPress: messages.requestedClose }),
                ),
              h.p
                .class(styles.dialogText)
                .attr('data-pr-merge-dialog-pull-request', '')
                .children(h.span.class(styles.dialogNumber).children(`#${dialog.number}`), ` ${dialog.title}`),
              h.p
                .class(styles.branches)
                .attr('aria-label', `Merging ${dialog.headBranch} into ${dialog.baseBranch}`)
                .attr('data-pr-merge-dialog-branches', '')
                .children(`${dialog.baseBranch} ← ${dialog.headBranch}`),
              h.form
                .class(styles.form)
                .attr('novalidate', '')
                .on('submit', () => messages.submitted)
                .children(
                  h.fieldset.class(styles.methods).children(
                    h.legend.class(styles.legend).children('Merge method'),
                    dialog.methods.map(method =>
                      h.label
                        .key(method)
                        .class(styles.method)
                        .children(
                          h.input
                            .attr('type', 'radio')
                            .attr('name', `${options.id}-method`)
                            .attr('value', method)
                            .attr('data-pr-merge-method', method)
                            .checked(dialog.method === method)
                            .on('change', () => messages.selectedMethod(method)),
                          h.span.children(
                            mergeMethodTexts[method].label,
                            h.span.class(styles.methodHint).children(mergeMethodTexts[method].hint(dialog.baseBranch)),
                          ),
                        ),
                    ),
                  ),
                  h.div.class(dialogClasses.actions).children(
                    h.button
                      .attr('type', 'button')
                      .class(buttonClasses.secondarySm)
                      .attr('data-pr-merge-cancel', '')
                      .on('click', messages.requestedClose)
                      .children('Cancel'),
                    h.button
                      .attr('type', 'submit')
                      .class(buttonClasses.primarySm)
                      .attr('aria-busy', String(dialog.submitting))
                      .attr('data-pr-merge-confirm', '')
                      .disabled(dialog.submitting)
                      .children(dialog.submitting ? 'Merging…' : 'Merge'),
                  ),
                ),
            ),
          ),
        ),
      ),
  })
}
