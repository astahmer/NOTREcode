import type { Html } from '@effect/ui/html'
import { Dialog } from '@effect/ui-kit'
import { Match } from 'effect'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { closeButton, dialogClasses } from '@notrecode/web-plugin/dialog-chrome'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { panelClasses, panelIcons, PanelParts } from '@notrecode/web-plugin/panel'
import type { CurrentThreadPullRequest, ThreadPullRequestEntry, ThreadPullRequestsOutput } from '../../contracts/thread-pull-requests-contracts.ts'
import { permittedPullRequestActions } from '../../domain/forge-capabilities.ts'
import type { MergeMethod, PermittedPullRequestActions } from '../../domain/forge-capabilities.ts'
import type { ForgeSignIn } from '../../domain/forge-sign-in.ts'
import { pullRequestTargetKey } from '../../domain/pull-request-target.ts'
import type { PullRequestTarget } from '../../domain/pull-request-target.ts'
import type { ThreadPullRequestLink } from '../../domain/thread-pull-request-link.ts'
import { ForgeSignInState } from '../components/forge-sign-in-state.ts'
import { isPlainPrimaryClick } from '../components/pull-request-row.ts'
import { AuthorMark, ChangeSize } from '../components/pull-request-meta.ts'
import {
  ChecksStateIcon,
  PullRequestStateIcon,
  ReviewDecisionIcon,
  WAITING_FOR_FORGE_STATE_LABEL,
  WaitingForForgeStateIcon,
} from '../components/pull-request-status-icons.ts'
import { pullRequestStatusLine } from '../components/pull-request-status-line.ts'
import type { PullRequestStatusLine } from '../components/pull-request-status-line.ts'
import { RelativeTime } from '../components/relative-time.ts'
import { css } from '@notrecode/design/css'
import { handoffButtonText, idlePullRequestActionState, pullRequestActionControlOf } from '../pull-request-actions/pull-request-action-state.ts'
import type { HandoffThread, MergeDialogState, PullRequestActionControl, PullRequestActionState } from '../pull-request-actions/pull-request-action-state.ts'
import { MergePullRequestDialog, PullRequestActionPlace } from '../pull-request-actions/pull-request-action-view.ts'
import type { ThreadPullRequestsPage, ThreadPullRequestsUnreadable } from '../queries/list-thread-pull-requests.ts'
import type { RemoteAnswer } from '../queries/remote-answer.ts'
import { ThreadPullRequestsPanelMessage } from './thread-pull-requests-panel-message.ts'

type H = Html.H<ThreadPullRequestsPanelMessage>

export type ThreadPullRequestsResult = RemoteAnswer<ThreadPullRequestsPage, ThreadPullRequestsUnreadable>

export interface LinkDialogState {
  readonly open: boolean
  readonly text: string
  readonly submitting: boolean
  readonly refusal: string | null
}

export type ThreadPullRequestsDisplay =
  | { readonly _tag: 'Loading' }
  | { readonly _tag: 'NoThread' }
  | { readonly _tag: 'ThreadNotFound'; readonly message: string }
  | { readonly _tag: 'Failed'; readonly message: string }
  | { readonly _tag: 'SignInRequired'; readonly forges: ReadonlyArray<ForgeSignIn> }
  | {
      readonly _tag: 'Listed'
      readonly entries: ReadonlyArray<ThreadPullRequestEntry>
      readonly current: CurrentThreadPullRequest | null
      readonly receivedAtMillis: number
      readonly refetchFailure: string | null
    }

const displayOfAnswer = (answer: ThreadPullRequestsOutput, receivedAtMillis: number): ThreadPullRequestsDisplay =>
  Match.valueTags(answer, {
    ThreadNotFound: (notFound): ThreadPullRequestsDisplay => ({ _tag: 'ThreadNotFound', message: notFound.message }),
    Listed: (listed): ThreadPullRequestsDisplay =>
      listed.signIn.length > 0
        ? { _tag: 'SignInRequired', forges: listed.signIn }
        : { _tag: 'Listed', entries: listed.entries, current: listed.current, receivedAtMillis, refetchFailure: null },
  })

export const displayThreadPullRequests = (options: {
  readonly restored: boolean
  readonly hasThread: boolean
  readonly result: ThreadPullRequestsResult
}): ThreadPullRequestsDisplay => {
  if (!options.restored) {
    return { _tag: 'Loading' }
  }
  if (!options.hasThread) {
    return { _tag: 'NoThread' }
  }
  const { result } = options
  return Match.valueTags(result, {
    Initial: (): ThreadPullRequestsDisplay => ({ _tag: 'Loading' }),
    Success: (success): ThreadPullRequestsDisplay => displayOfAnswer(success.value.answer, success.value.receivedAtMillis),
    Failure: (failure): ThreadPullRequestsDisplay => {
      const { message } = failure.failure
      if (failure.previous === null) {
        return { _tag: 'Failed', message }
      }
      const display = displayOfAnswer(failure.previous.answer, failure.previous.receivedAtMillis)
      return display._tag === 'Listed' ? { ...display, refetchFailure: message } : { _tag: 'Failed', message }
    },
  })
}

export interface RowActionFacts {
  readonly status: PullRequestStatusLine
  readonly permitted: PermittedPullRequestActions
  readonly control: PullRequestActionControl
  readonly handoff: HandoffThread | null
}

export const rowActionFactsOf = (entry: ThreadPullRequestEntry, threadId: string): RowActionFacts | null => {
  const { snapshot } = entry.link
  if (snapshot === null) {
    return null
  }
  const permitted = entry.forge === null ? { actions: [], mergeMethods: [] } : permittedPullRequestActions(entry.forge.capabilities, snapshot.merge)
  const status = pullRequestStatusLine(snapshot, permitted, snapshot.checksState)
  const handoff = entry.forge === null ? null : { threadId, title: null, linkedCount: 1 }
  return {
    status,
    permitted,
    control: pullRequestActionControlOf({ status, mergeStatus: snapshot.merge.status, headSha: snapshot.headSha, handoff }),
    handoff,
  }
}

const describeLinkSource = (link: Pick<ThreadPullRequestLink, 'source' | 'linkedAt'>): string => {
  const when = new Date(link.linkedAt.epochMilliseconds).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
  return link.source === 'manual' ? `Linked by you on ${when}` : `Found from this thread’s branch on ${when}`
}

const describeLinkCounts = (entries: ReadonlyArray<ThreadPullRequestEntry>): string => {
  const open = entries.filter(entry => entry.link.snapshot?.state === 'open').length
  return `${open} open · ${entries.length} linked`
}

const styles = {
  list: css.class({ display: 'flex', flexDirection: 'column', margin: 0, padding: 0, listStyle: 'none' }),
  row: css.class({
    position: 'relative',
    boxSizing: 'border-box',
    display: 'flex',
    flexDirection: 'column',
    gap: 0.5,
    minWidth: 0,
    paddingBlock: 1.25,
    paddingInline: 1,
    isolation: 'isolate',
    transitionProperty: 'background-color',
    transitionDuration: 'fast',
    transitionTimingFunction: 'hover',
    '& + &': { borderTopWidth: '1px', borderTopStyle: 'solid', borderTopColor: 'border' },
    _hover: { backgroundColor: 'bg-hover' },
  }),
  line: css.class({ display: 'flex', alignItems: 'center', gap: 1, minWidth: 0 }),
  indented: css.class({ paddingLeft: 3, minWidth: 0 }),
  meta: css.class({ display: 'flex', alignItems: 'center', flexWrap: 'wrap', columnGap: 1, rowGap: 0.5, color: 'fg-muted', fontSize: 'xs' }),
  link: css.class({
    display: 'flex',
    alignItems: 'baseline',
    gap: 0.75,
    flex: '1 1 0',
    minWidth: 0,
    color: 'fg',
    textDecoration: 'none',
    outline: 'none',
    _after: { content: '""', position: 'absolute', inset: 0, borderRadius: 'md' },
    '&:focus-visible::after': { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '-2px' },
  }),
  number: css.class({ flex: 'none', color: 'fg-subtle', fontFamily: 'mono', fontSize: 'xs', fontVariantNumeric: 'tabular-nums' }),
  title: css.class({ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: 'md', fontWeight: 'medium' }),
  waiting: css.class({ color: 'fg-muted', fontStyle: 'italic' }),
  raised: css.class({ position: 'relative', zIndex: 1, display: 'inline-flex', alignItems: 'center', gap: 1, flex: 'none' }),
  branches: css.class({ fontFamily: 'mono', overflowWrap: 'anywhere' }),
  updated: css.class({ marginLeft: 'auto', color: 'fg-subtle', fontVariantNumeric: 'tabular-nums' }),
  menu: css.class({ position: 'relative', zIndex: 1, display: 'flex', flexWrap: 'wrap', gap: 1, paddingTop: 0.5 }),
  footer: css.class({
    display: 'flex',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 1.5,
    paddingTop: 1.5,
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: 'border',
  }),
  footerText: css.class({ margin: 0, color: 'fg-muted', fontSize: 'sm', fontVariantNumeric: 'tabular-nums' }),
  footerAction: css.class({ marginLeft: 'auto' }),
  form: css.class({ display: 'flex', flexDirection: 'column', gap: 1.5, margin: 0 }),
  field: css.class({ display: 'flex', flexDirection: 'column', gap: 0.75, fontSize: 'sm', fontWeight: 'medium' }),
  refusal: css.class({ margin: 0, color: 'danger-ink', fontSize: 'sm' }),
  note: css.class({ margin: 0, color: 'fg-muted', fontSize: 'sm' }),
}

interface RowState {
  readonly openMenu: string | null
  readonly unlinking: string | null
  readonly linkCopied: string | null
  readonly actions: Readonly<Record<string, PullRequestActionState>>
}

const rowActionMessages = (pullRequest: PullRequestTarget) => ({
  clickedReadyForReview: ThreadPullRequestsPanelMessage.ClickedReadyForReview({ pullRequest }),
  clickedMerge: ThreadPullRequestsPanelMessage.ClickedMerge({ pullRequest }),
  clickedFixChecks: ThreadPullRequestsPanelMessage.ClickedFixChecks({ pullRequest }),
  clickedResolveConflicts: ThreadPullRequestsPanelMessage.ClickedResolveConflicts({ pullRequest }),
  clickedRetry: ThreadPullRequestsPanelMessage.ClickedRetryPullRequestAction({ pullRequest }),
  clickedReviewNewCommits: ThreadPullRequestsPanelMessage.ClickedReviewNewCommits({ pullRequest }),
})

const mergeDialogMessages = {
  requestedClose: ThreadPullRequestsPanelMessage.RequestedCloseMergeDialog(),
  selectedMethod: (method: MergeMethod) => ThreadPullRequestsPanelMessage.SelectedMergeMethod({ method }),
  submitted: ThreadPullRequestsPanelMessage.SubmittedMergeForm(),
}

const RowMenu = (h: H, entry: ThreadPullRequestEntry, key: string, state: RowState) => {
  const { link } = entry
  return h.div
    .class(styles.menu)
    .attr('role', 'group')
    .attr('id', `thread-pr-menu-${key}`)
    .attr('aria-label', `Actions for #${link.pullRequest.number}`)
    .attr('data-thread-pr-menu', key)
    .on('keydown', ({ key: pressed }) => (pressed === 'Escape' ? ThreadPullRequestsPanelMessage.PressedEscapeInRowMenu() : undefined))
    .children(
      h.a
        .class(buttonClasses.secondarySm)
        .attr('href', link.url)
        .attr('target', '_blank')
        .attr('rel', 'noreferrer')
        .children(`Open on ${entry.forge?.forgeName ?? link.pullRequest.host}`),
      h.button
        .attr('type', 'button')
        .class(buttonClasses.secondarySm)
        .on('click', ThreadPullRequestsPanelMessage.ClickedCopyLink({ key, url: link.url }))
        .children(state.linkCopied === key ? 'Link copied' : 'Copy link'),
      h.button
        .attr('type', 'button')
        .class(buttonClasses.dangerGhost)
        .attr('aria-busy', String(state.unlinking === key))
        .on('click', ThreadPullRequestsPanelMessage.ClickedUnlink({ pullRequest: link.pullRequest }))
        .children(link.source === 'branch' ? 'Dismiss from thread' : 'Remove from thread'),
    )
}

const ThreadPullRequestRow = (h: H, entry: ThreadPullRequestEntry, nowMillis: number, state: RowState, threadId: string) => {
  const { link } = entry
  const { snapshot } = link
  const key = pullRequestTargetKey(link.pullRequest)
  const source = describeLinkSource(link)
  const menuOpen = state.openMenu === key
  const facts = rowActionFactsOf(entry, threadId)
  return h.li
    .key(key)
    .class(styles.row)
    .attr('data-thread-pull-request', key)
    .attr('data-thread-pr-source', link.source)
    .children(
      h.div.class(styles.line).children(
        h.span.class(styles.raised).children(snapshot === null ? WaitingForForgeStateIcon(h) : PullRequestStateIcon(h, snapshot)),
        h.a
          .class(styles.link)
          .attr('href', link.url)
          .attr('target', '_blank')
          .attr('rel', 'noreferrer')
          .attr('aria-description', source)
          .on(
            'click',
            click => (isPlainPrimaryClick(click) ? ThreadPullRequestsPanelMessage.ClickedPullRequest({ pullRequest: link.pullRequest }) : undefined),
            {
              preventDefault: true,
            },
          )
          .children(
            h.span.class(styles.number).attr('data-tip', source).children(`#${link.pullRequest.number}`),
            ' ',
            snapshot === null
              ? h.span.class(`${styles.title} ${styles.waiting}`).children(WAITING_FOR_FORGE_STATE_LABEL)
              : h.span.class(styles.title).children(snapshot.title),
          ),
        h.span
          .class(styles.raised)
          .children(
            snapshot !== null && snapshot.state === 'open' && ChecksStateIcon(h, snapshot.checksState),
            snapshot !== null && snapshot.state === 'open' && ReviewDecisionIcon(h, snapshot.reviewDecision),
            snapshot !== null && ChangeSize(h, snapshot.changeSize),
            h.button
              .attr('type', 'button')
              .class(buttonClasses.iconSm)
              .attr('aria-label', `Actions for #${link.pullRequest.number}`)
              .attr('aria-expanded', String(menuOpen))
              .attr('aria-controls', `thread-pr-menu-${key}`)
              .attr('data-tip', 'Actions')
              .on('click', ThreadPullRequestsPanelMessage.ToggledRowMenu({ key }))
              .children(h.span.class(iconMasks.chevronDown).attr('aria-hidden', 'true')),
          ),
      ),
      h.div
        .class(`${styles.indented} ${styles.meta}`)
        .children(
          snapshot !== null && AuthorMark(h, snapshot.author),
          h.span.attr('data-thread-pr-repository', link.pullRequest.repository).children(link.pullRequest.repository),
          snapshot !== null &&
            h.span
              .class(styles.branches)
              .attr('aria-label', `Merging ${snapshot.headBranch} into ${snapshot.baseBranch}`)
              .attr('data-thread-pr-branches', '')
              .children(`${snapshot.headBranch} → ${snapshot.baseBranch}`),
          snapshot !== null &&
            h.span.class(styles.updated).children(RelativeTime(h, { atMillis: snapshot.updatedAt.epochMilliseconds, nowMillis, verb: 'Updated' })),
        ),
      h.div
        .class(styles.indented)
        .attr('data-pr-action-slot', facts?.status.action ?? 'none')
        .children(
          facts === null
            ? h.p.class(styles.note).children('PR Cockpit reads it from its forge soon.')
            : PullRequestActionPlace(h, {
                status: facts.status,
                control: facts.control,
                handoff:
                  (facts.control === 'fix' || facts.control === 'resolve') && facts.handoff !== null ? handoffButtonText(facts.control, facts.handoff) : null,
                state: state.actions[key] ?? idlePullRequestActionState,
                compact: true,
                messages: rowActionMessages(link.pullRequest),
              }),
        ),
      menuOpen && RowMenu(h, entry, key, state),
    )
}

const LinksFooter = (h: H, entries: ReadonlyArray<ThreadPullRequestEntry>, nowMillis: number) => {
  const syncedAt = entries.reduce<number | null>((newest, entry) => {
    const synced = entry.link.snapshot?.syncedAt.epochMilliseconds ?? null
    return synced === null ? newest : Math.max(newest ?? synced, synced)
  }, null)
  return h.div.class(styles.footer).children(
    h.p
      .class(styles.footerText)
      .attr('data-thread-prs-footer', '')
      .children(
        `${describeLinkCounts(entries)} · `,
        syncedAt === null ? 'not synced yet' : ['synced ', RelativeTime(h, { atMillis: syncedAt, nowMillis, verb: 'Synced' })],
      ),
    LinkPullRequestButton(h).class(`${buttonClasses.secondarySm} ${styles.footerAction}`),
  )
}

const LinkPullRequestButton = (h: H) =>
  h.button
    .attr('type', 'button')
    .attr('data-thread-prs-link', '')
    .on('click', ThreadPullRequestsPanelMessage.ClickedLinkPullRequest())
    .children(h.span.class(iconMasks.plus).attr('aria-hidden', 'true'), ' Link pull request')

const LinkPullRequestDialog = (h: H, dialogState: LinkDialogState) =>
  Dialog(h, {
    key: 'link-pull-request',
    props: { open: true, id: 'thread-link-pull-request' },
    onEmit: { RequestedOpen: () => undefined, RequestedClose: () => ThreadPullRequestsPanelMessage.RequestedCloseLinkDialog(), Settled: () => undefined },
    view: dialog =>
      h.div.attr('data-thread-prs-link-dialog', '').children(
        dialog.portal(h.dialog)?.children(
          dialog.backdrop(h.div.class(dialogClasses.backdrop)),
          dialog.viewport(h.div.class(dialogClasses.layer)).children(
            dialog.popup(h.div.class(dialogClasses.sheet)).children(
              h.div
                .class(dialogClasses.head)
                .children(
                  dialog.title(h.h2.class(dialogClasses.title)).children('Link pull request'),
                  closeButton(h, { onPress: ThreadPullRequestsPanelMessage.RequestedCloseLinkDialog() }),
                ),
              h.form
                .class(styles.form)
                .attr('novalidate', '')
                .on('submit', () => ThreadPullRequestsPanelMessage.SubmittedLinkForm())
                .children(
                  h.label.class(styles.field).children(
                    'Pull request URL or #42',
                    dialog
                      .initialFocus(h.input)
                      .class(panelClasses.input)
                      .attr('type', 'text')
                      .attr('autocomplete', 'off')
                      .attr('spellcheck', 'false')
                      .attr('aria-invalid', String(dialogState.refusal !== null))
                      .attr('aria-describedby', 'thread-link-pull-request-refusal')
                      .attr('data-thread-prs-link-input', '')
                      .value(dialogState.text)
                      .on('input', ({ value }) => ThreadPullRequestsPanelMessage.UpdatedLinkText({ text: value })),
                  ),
                  h.p
                    .class(styles.refusal)
                    .attr('id', 'thread-link-pull-request-refusal')
                    .attr('role', 'alert')
                    .attr('data-thread-prs-link-refusal', '')
                    .children(dialogState.refusal ?? ''),
                  h.div.class(dialogClasses.actions).children(
                    h.button
                      .attr('type', 'button')
                      .class(buttonClasses.secondarySm)
                      .attr('data-thread-prs-link-cancel', '')
                      .on('click', ThreadPullRequestsPanelMessage.RequestedCloseLinkDialog())
                      .children('Cancel'),
                    h.button
                      .attr('type', 'submit')
                      .class(buttonClasses.primarySm)
                      .attr('aria-busy', String(dialogState.submitting))
                      .attr('data-thread-prs-link-submit', '')
                      .children(dialogState.submitting ? 'Linking…' : 'Link'),
                  ),
                ),
            ),
          ),
        ),
      ),
  })

export interface ThreadPullRequestsContentOptions extends RowState {
  readonly display: ThreadPullRequestsDisplay
  readonly threadId: string
  readonly linkDialog: LinkDialogState
  readonly mergeDialog: MergeDialogState | null
  readonly actionFailure: string | null
}

export const ThreadPullRequestsContent = (h: H, options: ThreadPullRequestsContentOptions) => {
  const { display } = options
  const header = PanelParts.header(h, {
    title: 'Linked pull requests',
    count: display._tag === 'Listed' ? display.entries.length : undefined,
  })
  const retry = { label: 'Retry', onPress: ThreadPullRequestsPanelMessage.ClickedRetry() }
  return Match.valueTags(display, {
    Loading: () => [header, PanelParts.loading(h, { label: 'Loading the linked pull requests', rows: 3, marker: 'data-thread-prs-loading' })],
    NoThread: () => [
      header,
      PanelParts.empty(h, {
        icon: panelIcons.search,
        title: 'No thread named',
        text: 'Open this panel from a thread’s header, or with a thread focused.',
        marker: 'data-thread-prs-no-thread',
      }),
    ],
    ThreadNotFound: notFound => [
      header,
      PanelParts.empty(h, { icon: panelIcons.xCircle, title: 'Thread not found', text: notFound.message, marker: 'data-thread-prs-not-found' }),
    ],
    Failed: failed => [header, PanelParts.error(h, { message: failed.message, recovery: 'Check that NOTREcode is reachable, then retry.', action: retry })],
    SignInRequired: signIn => [header, ForgeSignInState(h, { forges: signIn.forges, onRetry: ThreadPullRequestsPanelMessage.ClickedRetry() })],
    Listed: listed => [
      header,
      // `PanelParts.error` draws its action only beside a `recovery`.
      listed.refetchFailure !== null &&
        PanelParts.error(h, {
          message: `The links could not be read again: ${listed.refetchFailure}`,
          recovery: 'The links shown are the last that loaded.',
          action: retry,
        }),
      options.actionFailure !== null && PanelParts.error(h, { message: options.actionFailure }),
      listed.entries.length === 0 &&
        PanelParts.empty(h, {
          icon: iconMasks.branch,
          title: 'No linked pull requests',
          text: 'A pull request on this thread’s branch appears here on its own. Link another from a URL or a number.',
          action: { label: 'Link pull request', onPress: ThreadPullRequestsPanelMessage.ClickedLinkPullRequest() },
          marker: 'data-thread-prs-empty',
        }),
      listed.entries.length > 0 &&
        h.ul
          .class(styles.list)
          .attr('aria-label', 'Linked pull requests')
          .children(listed.entries.map(entry => ThreadPullRequestRow(h, entry, listed.receivedAtMillis, options, options.threadId))),
      listed.entries.length > 0 && LinksFooter(h, listed.entries, listed.receivedAtMillis),
      options.linkDialog.open && LinkPullRequestDialog(h, options.linkDialog),
      options.mergeDialog !== null &&
        MergePullRequestDialog(h, { id: 'thread-pull-request-merge', dialog: options.mergeDialog, messages: mergeDialogMessages }),
    ],
  })
}
