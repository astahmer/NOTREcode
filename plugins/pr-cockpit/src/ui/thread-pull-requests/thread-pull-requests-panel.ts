import { Command, Component, Subscription } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { IslandEvents, IslandParams } from '@notrecode/web-plugin'
import type { IslandModule } from '@notrecode/web-plugin'
import { KernelClient } from '@notrecode/web-plugin/client'
import { explainError } from '@notrecode/web-plugin/errors'
import { panelClasses } from '@notrecode/web-plugin/panel'
import { Effect, Match, Option, Schema, Stream } from 'effect'
import { PULL_REQUEST_PANEL_KIND } from '../../contracts/pr-cockpit-panels.ts'
import { prCockpitPullRequestsRunAction } from '../../contracts/pull-request-action-contract.ts'
import { prCockpitPullRequestsChecks } from '../../contracts/pull-request-checks-contract.ts'
import { prCockpitThreadsLinkPullRequest, prCockpitThreadsUnlinkPullRequest } from '../../contracts/thread-pull-requests-contracts.ts'
import type { LinkThreadPullRequestOutput, ThreadPullRequestEntry } from '../../contracts/thread-pull-requests-contracts.ts'
import { PullRequestAction } from '../../domain/pull-request-action.ts'
import { parsePullRequestLinkText } from '../../domain/pull-request-link-text.ts'
import { PullRequestTarget, pullRequestTargetKey } from '../../domain/pull-request-target.ts'
import { ThreadId } from '../../domain/thread-pull-request-link.ts'
import { copyTextToClipboard } from '../components/copy-to-clipboard.ts'
import {
  failedPullRequestAction,
  idlePullRequestActionState,
  MergeDialogState,
  mergeActionOfDialog,
  openedMergeDialog,
  PullRequestActionState,
  settledPullRequestAction,
  startedPullRequestAction,
} from '../pull-request-actions/pull-request-action-state.ts'
import { failingChecksOf, fixChecksPrompt, resolveConflictsPrompt, threadHandoffEvents } from '../pull-request-actions/thread-handoff.ts'
import type { FailingCheckForPrompt } from '../pull-request-actions/thread-handoff.ts'
import { writePullRequestPanelParams } from '../pull-request-detail/pull-request-panel-params.ts'
import { readThreadPullRequests, ThreadPullRequestsPage, ThreadPullRequestsUnreadable } from '../queries/list-thread-pull-requests.ts'
import { readAgainEvery } from '../queries/read-again-every.ts'
import { answeredWith, failedWith, notAskedAnswer, readingAnswer, RemoteAnswer } from '../queries/remote-answer.ts'
import { threadBadgeUpdates } from '../thread-pull-request-badge/thread-pull-request-badges-feed.ts'
import { ThreadPullRequestsPanelMessage } from './thread-pull-requests-panel-message.ts'
import { readThreadPullRequestsPanelParams } from './thread-pull-requests-panel-params.ts'
import { displayThreadPullRequests, rowActionFactsOf, ThreadPullRequestsContent } from './thread-pull-requests-view.ts'

export class ReadThreadPanelParams extends Command.Service<ReadThreadPanelParams>()('pr-cockpit/ReadThreadPanelParams', {
  args: {},
  success: ThreadPullRequestsPanelMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const params = yield* IslandParams

      return () => Effect.succeed(ThreadPullRequestsPanelMessage.CompletedReadThreadPanelParams({ params }))
    }),
  )
}

export class LinkThreadPullRequest extends Command.Service<LinkThreadPullRequest>()('pr-cockpit/LinkThreadPullRequest', {
  args: { threadId: ThreadId, text: Schema.String },
  success: ThreadPullRequestsPanelMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ threadId, text }) =>
        client.invoke(prCockpitThreadsLinkPullRequest, { threadId, text }).pipe(
          Effect.match({
            onSuccess: outcome => ThreadPullRequestsPanelMessage.SucceededLinkThreadPullRequest({ outcome }),
            onFailure: error =>
              ThreadPullRequestsPanelMessage.FailedLinkThreadPullRequest({
                message: error._tag === 'PrCockpitThreadLinksUnavailable' ? `${error.message}. ${error.hint}` : explainError(error).text,
              }),
          }),
        )
    }),
  )
}

export class UnlinkThreadPullRequest extends Command.Service<UnlinkThreadPullRequest>()('pr-cockpit/UnlinkThreadPullRequest', {
  args: { threadId: ThreadId, pullRequest: PullRequestTarget },
  success: ThreadPullRequestsPanelMessage,
  mode: 'queue',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ threadId, pullRequest }) =>
        client.invoke(prCockpitThreadsUnlinkPullRequest, { threadId, pullRequest }).pipe(
          Effect.match({
            onSuccess: outcome => ThreadPullRequestsPanelMessage.SucceededUnlinkThreadPullRequest({ outcome }),
            onFailure: error =>
              ThreadPullRequestsPanelMessage.FailedUnlinkThreadPullRequest({
                message: error._tag === 'PrCockpitThreadLinksUnavailable' ? `${error.message}. ${error.hint}` : explainError(error).text,
              }),
          }),
        )
    }),
  )
}

export class ReadThreadPullRequests extends Command.Service<ReadThreadPullRequests>()('pr-cockpit/ReadThreadPullRequests', {
  args: { threadId: ThreadId },
  success: ThreadPullRequestsPanelMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ threadId }) =>
        readThreadPullRequests(threadId).pipe(
          Effect.match({
            onSuccess: page => ThreadPullRequestsPanelMessage.SucceededReadThreadPullRequests({ page }),
            onFailure: failure => ThreadPullRequestsPanelMessage.FailedReadThreadPullRequests({ failure }),
          }),
          Effect.provideService(KernelClient, client),
        )
    }),
  )
}

const LINKS_READ_AGAIN_EVERY_MILLIS = 60_000

export class RunThreadPullRequestAction extends Command.Service<RunThreadPullRequestAction>()('pr-cockpit/RunThreadPullRequestAction', {
  args: { threadId: ThreadId, key: Schema.String, pullRequest: PullRequestTarget, action: PullRequestAction },
  success: ThreadPullRequestsPanelMessage,
  mode: 'queue',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ key, pullRequest, action }) =>
        client.invoke(prCockpitPullRequestsRunAction, { pullRequest, action }).pipe(
          Effect.match({
            onSuccess: output => ThreadPullRequestsPanelMessage.SucceededRunThreadPullRequestAction({ key, output }),
            onFailure: error => ThreadPullRequestsPanelMessage.FailedRunThreadPullRequestAction({ key, message: explainError(error).text }),
          }),
        )
    }),
  )
}

export class ReadFailingChecks extends Command.Service<ReadFailingChecks>()('pr-cockpit/ReadFailingChecks', {
  args: { key: Schema.String, pullRequest: PullRequestTarget },
  success: ThreadPullRequestsPanelMessage,
  mode: 'queue',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ key, pullRequest }) =>
        client.invoke(prCockpitPullRequestsChecks, pullRequest).pipe(
          Effect.match({
            onSuccess: answer =>
              answer._tag === 'Found'
                ? ThreadPullRequestsPanelMessage.SucceededReadFailingChecks({ key, failingChecks: failingChecksOf(answer.checks.checks) })
                : ThreadPullRequestsPanelMessage.FailedReadFailingChecks({ key, message: answer.message }),
            onFailure: error => ThreadPullRequestsPanelMessage.FailedReadFailingChecks({ key, message: explainError(error).text }),
          }),
        )
    }),
  )
}

export class CopyThreadPullRequestLink extends Command.Service<CopyThreadPullRequestLink>()('pr-cockpit/CopyThreadPullRequestLink', {
  args: { key: Schema.String, url: Schema.String },
  success: ThreadPullRequestsPanelMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(({ key, url }) =>
    copyTextToClipboard(url).pipe(
      Effect.match({
        onSuccess: () => ThreadPullRequestsPanelMessage.SucceededCopyThreadPullRequestLink({ key }),
        onFailure: error => ThreadPullRequestsPanelMessage.FailedCopyThreadPullRequestLink({ message: error.message }),
      }),
    ),
  )
}

const threadLinksChanges = (threadId: string) =>
  threadBadgeUpdates(threadId).pipe(
    Stream.map(() => ThreadPullRequestsPanelMessage.ChangedThreadPullRequests()),
    Stream.catchCause(() => Stream.empty),
  )

const linkRefusalOf = (outcome: LinkThreadPullRequestOutput): string | null =>
  Match.valueTags(outcome, {
    Linked: () => null,
    SignInRequired: signIn => `${signIn.message}. ${signIn.hint}`,
    ForgeRequestFailed: failure => `${failure.forgeName} could not be read: ${failure.message}`,
    AlreadyLinked: refused => refused.message,
    InvalidText: refused => refused.message,
    UnsupportedHost: refused => refused.message,
    NoProjectRepository: refused => refused.message,
    PullRequestNotFound: refused => refused.message,
    ThreadNotFound: refused => refused.message,
  })

const LinkDialog = Schema.Struct({
  open: Schema.Boolean,
  text: Schema.String,
  submitting: Schema.Boolean,
  refusal: Schema.NullOr(Schema.String),
})

const closedLinkDialog = { open: false, text: '', submitting: false, refusal: null }

const ThreadPullRequestsPanelModel = Schema.Struct({
  restored: Schema.Boolean,
  threadId: Schema.NullOr(ThreadId),
  openMenu: Schema.NullOr(Schema.String),
  unlinking: Schema.NullOr(Schema.String),
  linkCopied: Schema.NullOr(Schema.String),
  actionFailure: Schema.NullOr(Schema.String),
  linkDialog: LinkDialog,
  actions: Schema.Record(Schema.String, PullRequestActionState),
  mergeDialog: Schema.NullOr(MergeDialogState),
  links: RemoteAnswer(ThreadPullRequestsPage, ThreadPullRequestsUnreadable),
})
type ThreadPullRequestsPanelModel = typeof ThreadPullRequestsPanelModel.Type

const ThreadPullRequestsPanelDef = Html.component({
  name: 'ThreadPullRequestsPanel',
  model: ThreadPullRequestsPanelModel,
  message: ThreadPullRequestsPanelMessage,
  events: IslandEvents,
})

const readParamsCompleted = ThreadPullRequestsPanelDef.update('CompletedReadThreadPanelParams', ($, { params }) => {
  const threadId = Option.getOrNull(readThreadPullRequestsPanelParams(params))
  const restored = $.evolve({ restored: true, threadId })
  return threadId === null ? restored : restored.evolve({ links: readingAnswer }).run(ReadThreadPullRequests.make({ threadId }))
})

const submittedLinkForm = ThreadPullRequestsPanelDef.update('SubmittedLinkForm', $ => {
  const { threadId, linkDialog } = $.model
  if (threadId === null || linkDialog.submitting) {
    return $.model
  }
  const text = parsePullRequestLinkText(linkDialog.text)
  return text._tag === 'Invalid'
    ? $.evolve({ linkDialog: { ...linkDialog, refusal: text.message } })
    : $.evolve({ linkDialog: { ...linkDialog, submitting: true, refusal: null } }).run(LinkThreadPullRequest.make({ threadId, text: linkDialog.text }))
})

const succeededLink = ThreadPullRequestsPanelDef.update('SucceededLinkThreadPullRequest', ($, { outcome }) => {
  const refusal = linkRefusalOf(outcome)
  return readLinks(
    refusal === null ? $.evolve({ linkDialog: closedLinkDialog }) : $.evolve({ linkDialog: { ...$.model.linkDialog, submitting: false, refusal } }),
    $.model.threadId,
  )
})

const clickedUnlink = ThreadPullRequestsPanelDef.update('ClickedUnlink', ($, { pullRequest }) => {
  const { threadId } = $.model
  return threadId === null
    ? $.model
    : $.evolve({ unlinking: pullRequestTargetKey(pullRequest), actionFailure: null }).run(UnlinkThreadPullRequest.make({ threadId, pullRequest }))
})

type ThreadPullRequestsPanelUpdate = Parameters<typeof clickedUnlink>[0]

type ThreadPullRequestsPanelStep = ReturnType<ThreadPullRequestsPanelUpdate['evolve']>

const readLinks = (step: ThreadPullRequestsPanelStep | ThreadPullRequestsPanelUpdate, threadId: ThreadId | null) =>
  threadId === null ? step : step.evolve({ links: readingAnswer }).run(ReadThreadPullRequests.make({ threadId }))

const actionOf = (model: ThreadPullRequestsPanelModel, key: string): PullRequestActionState => model.actions[key] ?? idlePullRequestActionState

const withAction = (model: ThreadPullRequestsPanelModel, key: string, state: PullRequestActionState) => ({ ...model.actions, [key]: state })

const rowOf = ($: ThreadPullRequestsPanelUpdate, key: string) => {
  const display = displayThreadPullRequests({ restored: true, hasThread: true, result: $.model.links })
  const { threadId } = $.model
  if (display._tag !== 'Listed' || threadId === null) {
    return null
  }
  const entry: ThreadPullRequestEntry | undefined = display.entries.find(each => pullRequestTargetKey(each.link.pullRequest) === key)
  const facts = entry === undefined ? null : rowActionFactsOf(entry, threadId)
  return entry === undefined || facts === null || entry.link.snapshot === null ? null : { threadId, key, entry, snapshot: entry.link.snapshot, facts }
}

const sendAction = ($: ThreadPullRequestsPanelUpdate, pullRequest: PullRequestTarget, action: PullRequestAction) => {
  const { threadId } = $.model
  const key = pullRequestTargetKey(pullRequest)
  return threadId === null || actionOf($.model, key).running !== null
    ? $.model
    : $.evolve({ actions: withAction($.model, key, startedPullRequestAction(action)) }).run(
        RunThreadPullRequestAction.make({ threadId, key, pullRequest, action }),
      )
}

const clickedMerge = ThreadPullRequestsPanelDef.update('ClickedMerge', ($, { pullRequest }) => {
  const row = rowOf($, pullRequestTargetKey(pullRequest))
  if (row === null || row.facts.control !== 'merge' || actionOf($.model, row.key).running !== null || $.model.mergeDialog !== null) {
    return $.model
  }
  const dialog = openedMergeDialog({
    pullRequest: row.entry.link.pullRequest,
    number: row.entry.link.pullRequest.number,
    title: row.snapshot.title,
    baseBranch: row.snapshot.baseBranch,
    headBranch: row.snapshot.headBranch,
    headSha: row.snapshot.headSha,
    methods: row.facts.permitted.mergeMethods,
    defaultMethod: row.snapshot.merge.defaultMergeMethod,
  })
  return dialog === null ? $.model : $.evolve({ mergeDialog: dialog, actions: withAction($.model, row.key, idlePullRequestActionState) })
})

const selectedMergeMethod = ThreadPullRequestsPanelDef.update('SelectedMergeMethod', ($, { method }) => {
  const dialog = $.model.mergeDialog
  return dialog === null || dialog.submitting || !dialog.methods.includes(method) ? $.model : $.evolve({ mergeDialog: { ...dialog, method } })
})

const submittedMergeForm = ThreadPullRequestsPanelDef.update('SubmittedMergeForm', $ => {
  const dialog = $.model.mergeDialog
  const { threadId } = $.model
  const key = dialog === null ? '' : pullRequestTargetKey(dialog.pullRequest)
  if (dialog === null || threadId === null || dialog.submitting || actionOf($.model, key).running !== null) {
    return $.model
  }
  const action = mergeActionOfDialog(dialog)
  return $.evolve({ mergeDialog: { ...dialog, submitting: true }, actions: withAction($.model, key, startedPullRequestAction(action)) }).run(
    RunThreadPullRequestAction.make({ threadId, key, pullRequest: dialog.pullRequest, action }),
  )
})

const closedMergeDialogFor = (model: ThreadPullRequestsPanelModel, key: string) =>
  model.mergeDialog !== null && pullRequestTargetKey(model.mergeDialog.pullRequest) === key ? null : model.mergeDialog

const succeededRunAction = ThreadPullRequestsPanelDef.update('SucceededRunThreadPullRequestAction', ($, { key, output }) => {
  const state = actionOf($.model, key)
  return readLinks(
    state.lastAction === null
      ? $.evolve({})
      : $.evolve({
          actions: withAction($.model, key, settledPullRequestAction(state, state.lastAction, output)),
          mergeDialog: closedMergeDialogFor($.model, key),
        }),
    $.model.threadId,
  )
})

const failedRunAction = ThreadPullRequestsPanelDef.update('FailedRunThreadPullRequestAction', ($, { key, message }) =>
  readLinks(
    $.evolve({
      actions: withAction($.model, key, failedPullRequestAction(actionOf($.model, key), message, true)),
      mergeDialog: closedMergeDialogFor($.model, key),
    }),
    $.model.threadId,
  ),
)

const clickedRetryAction = ThreadPullRequestsPanelDef.update('ClickedRetryPullRequestAction', ($, { pullRequest }) => {
  const sent = actionOf($.model, pullRequestTargetKey(pullRequest)).lastAction
  return sent === null ? $.model : sendAction($, pullRequest, sent)
})

const clickedReviewNewCommits = ThreadPullRequestsPanelDef.update('ClickedReviewNewCommits', ($, { pullRequest }) => {
  const { threadId } = $.model
  return threadId === null
    ? $.model
    : readLinks($.evolve({ actions: withAction($.model, pullRequestTargetKey(pullRequest), idlePullRequestActionState) }), threadId)
})

const handOff = ($: ThreadPullRequestsPanelUpdate, key: string, threadId: string, prompt: string) =>
  $.evolve({ actions: withAction($.model, key, { ...idlePullRequestActionState, outcome: { _tag: 'HandedOff', threadTitle: null } }) }).emit(
    ...threadHandoffEvents({ threadId, threadTitle: null, prompt }),
  )

const promptFactsOf = (row: NonNullable<ReturnType<typeof rowOf>>) => ({
  number: row.entry.link.pullRequest.number,
  title: row.snapshot.title,
  url: row.entry.link.url,
  headBranch: row.snapshot.headBranch,
  baseBranch: row.snapshot.baseBranch,
})

const clickedFixChecks = ThreadPullRequestsPanelDef.update('ClickedFixChecks', ($, { pullRequest }) => {
  const row = rowOf($, pullRequestTargetKey(pullRequest))
  return row === null || row.facts.control !== 'fix' || actionOf($.model, row.key).running !== null
    ? $.model
    : $.evolve({ actions: withAction($.model, row.key, { ...idlePullRequestActionState, running: 'handoff' }) }).run(
        ReadFailingChecks.make({ key: row.key, pullRequest: row.entry.link.pullRequest }),
      )
})

const readFailingChecks = ($: ThreadPullRequestsPanelUpdate, key: string, failingChecks: ReadonlyArray<FailingCheckForPrompt>) => {
  const row = rowOf($, key)
  if (row === null) {
    return $.evolve({ actions: withAction($.model, key, idlePullRequestActionState) })
  }
  return handOff($, key, row.threadId, fixChecksPrompt(promptFactsOf(row), failingChecks))
}

const clickedResolveConflicts = ThreadPullRequestsPanelDef.update('ClickedResolveConflicts', ($, { pullRequest }) => {
  const row = rowOf($, pullRequestTargetKey(pullRequest))
  return row === null || row.facts.control !== 'resolve' || actionOf($.model, row.key).running !== null
    ? $.model
    : handOff($, row.key, row.threadId, resolveConflictsPrompt(promptFactsOf(row)))
})

const refetchRequested = ThreadPullRequestsPanelDef.update($ => readLinks($, $.model.threadId))

const linksTimerTicked = ThreadPullRequestsPanelDef.update('TickedLinksTimer', $ => ($.model.links.waiting ? $.model : readLinks($, $.model.threadId)))

const ThreadPullRequestsPanelNoDeps = ThreadPullRequestsPanelDef.make({
  init: $ =>
    $.set({
      restored: false,
      threadId: null,
      openMenu: null,
      unlinking: null,
      linkCopied: null,
      actionFailure: null,
      linkDialog: closedLinkDialog,
      actions: {},
      mergeDialog: null,
      links: notAskedAnswer,
    }).run(ReadThreadPanelParams.make()),
  subscriptions: $ =>
    $.model.threadId === null
      ? []
      : [
          Subscription.make('thread-pull-requests-changes', $.model.threadId, threadLinksChanges),
          readAgainEvery('thread-pull-requests-timer', $.model.threadId, LINKS_READ_AGAIN_EVERY_MILLIS, () =>
            ThreadPullRequestsPanelMessage.TickedLinksTimer(),
          ),
        ],
  update: {
    CompletedReadThreadPanelParams: readParamsCompleted,
    ClickedPullRequest: ($, { pullRequest }) =>
      $.emit(IslandEvents.OpenPanel({ kind: PULL_REQUEST_PANEL_KIND, params: writePullRequestPanelParams(pullRequest), beside: true, besideSameKind: true })),
    ToggledRowMenu: ($, { key }) => $.evolve({ openMenu: $.model.openMenu === key ? null : key, linkCopied: null }),
    PressedEscapeInRowMenu: $ => $.evolve({ openMenu: null }),
    ClickedCopyLink: ($, { key, url }) => $.evolve({ linkCopied: null, actionFailure: null }).run(CopyThreadPullRequestLink.make({ key, url })),
    SucceededCopyThreadPullRequestLink: ($, { key }) => $.evolve({ linkCopied: key }),
    FailedCopyThreadPullRequestLink: ($, { message }) => $.evolve({ actionFailure: message }),
    ClickedUnlink: clickedUnlink,
    SucceededUnlinkThreadPullRequest: ($, { outcome }) =>
      readLinks($.evolve({ unlinking: null, openMenu: null, actionFailure: outcome._tag === 'NotLinked' ? outcome.message : null }), $.model.threadId),
    FailedUnlinkThreadPullRequest: ($, { message }) =>
      readLinks($.evolve({ unlinking: null, actionFailure: `Could not unlink: ${message}` }), $.model.threadId),
    ClickedLinkPullRequest: $ => $.evolve({ linkDialog: { ...closedLinkDialog, open: true } }),
    RequestedCloseLinkDialog: $ => $.evolve({ linkDialog: closedLinkDialog }),
    UpdatedLinkText: ($, { text }) => $.evolve({ linkDialog: { ...$.model.linkDialog, text, refusal: null } }),
    SubmittedLinkForm: submittedLinkForm,
    SucceededLinkThreadPullRequest: succeededLink,
    FailedLinkThreadPullRequest: ($, { message }) =>
      readLinks($.evolve({ linkDialog: { ...$.model.linkDialog, submitting: false, refusal: message } }), $.model.threadId),
    ChangedThreadPullRequests: refetchRequested,
    SucceededReadThreadPullRequests: ($, { page }) => $.evolve({ links: answeredWith(page) }),
    FailedReadThreadPullRequests: ($, { failure }) => $.evolve({ links: answer => failedWith(answer, failure) }),
    TickedLinksTimer: linksTimerTicked,
    ClickedRetry: refetchRequested,
    ClickedReadyForReview: ($, { pullRequest }) => {
      const row = rowOf($, pullRequestTargetKey(pullRequest))
      return row === null || row.facts.control !== 'ready' ? $.model : sendAction($, pullRequest, PullRequestAction.cases.ready.make({}))
    },
    ClickedMerge: clickedMerge,
    RequestedCloseMergeDialog: $ => $.evolve({ mergeDialog: null }),
    SelectedMergeMethod: selectedMergeMethod,
    SubmittedMergeForm: submittedMergeForm,
    SucceededRunThreadPullRequestAction: succeededRunAction,
    FailedRunThreadPullRequestAction: failedRunAction,
    ClickedRetryPullRequestAction: clickedRetryAction,
    ClickedReviewNewCommits: clickedReviewNewCommits,
    ClickedFixChecks: clickedFixChecks,
    SucceededReadFailingChecks: ($, { key, failingChecks }) => readFailingChecks($, key, failingChecks),
    FailedReadFailingChecks: ($, { key }) => readFailingChecks($, key, []),
    ClickedResolveConflicts: clickedResolveConflicts,
  },
  view: (h, model) =>
    h.main
      .class(panelClasses.pageLane)
      .attr('data-pr-cockpit', 'thread-pull-requests')
      .children(
        ThreadPullRequestsContent(h, {
          display: displayThreadPullRequests({ restored: model.restored, hasThread: model.threadId !== null, result: model.links }),
          threadId: model.threadId ?? '',
          linkDialog: model.linkDialog,
          mergeDialog: model.mergeDialog,
          actions: model.actions,
          openMenu: model.openMenu,
          unlinking: model.unlinking,
          linkCopied: model.linkCopied,
          actionFailure: model.actionFailure,
        }),
      ),
})

export const ThreadPullRequestsPanel = ThreadPullRequestsPanelNoDeps.pipe(
  Component.provide(
    [
      ReadThreadPanelParams.layer,
      LinkThreadPullRequest.layer,
      UnlinkThreadPullRequest.layer,
      ReadThreadPullRequests.layer,
      CopyThreadPullRequestLink.layer,
      RunThreadPullRequestAction.layer,
      ReadFailingChecks.layer,
    ],
    { local: true },
  ),
)

export default { component: ThreadPullRequestsPanel, events: IslandEvents } satisfies IslandModule
