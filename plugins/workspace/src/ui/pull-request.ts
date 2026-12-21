import { Command, Component, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { Button } from '@effect/ui-kit'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule, IslandParams, PluginUrl } from '@notrecode/web-plugin'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { KernelClient } from '@notrecode/web-plugin/client'
import { classes, phoneTargets } from '@notrecode/web-plugin/design'
import { panelClasses, PanelParts } from '@notrecode/web-plugin/panel'
import { describeError } from '@notrecode/web-plugin/errors'
import { pageMenuItems } from '@notrecode/web-plugin/menu-items'
import { Effect, Option, Schema } from 'effect'
import { PullRequestSummary, threadPullRequestList, threadPullRequestOpen } from '../pull-request-contracts.ts'

/**
 * The Pull request panel (work order N7): one thread workspace's pull request on GitHub — its number, title, state and
 * the link to it — or, with none, the form that opens one, behind a confirmation that says who will see it. An Effect UI
 * island (`effect-ui/island.ts`): the plugin declares the panel kind (`ui-metadata.ts`), and its code loads only when a
 * panel first draws it.
 *
 * Two rules this panel keeps. The token never reaches the page: every read and write is a kernel operation
 * (`thread.pullRequest.list` / `thread.pullRequest.open`), and the token reference stays server-side. And a refusal is
 * never a dead end: when the operation refuses — no token reference configured, a missing token, a dirty workspace, a
 * branch with a pull request already open — the panel draws the refusal's own `hint`, the one command that unblocks it,
 * and offers no Open where opening cannot work.
 *
 * The thread is a parameter (`IslandParams['threadId']`): the panel also declares it as its own URL parameter
 * (`p.pull-request.threadId`), so a link to a thread's pull request panel survives a reload.
 */

/** The refusal shape every `thread.pullRequest.*` refusal has: what happened, and the one next step. */
const Refusal = Schema.Struct({ message: Schema.String, hint: Schema.String })

const refusalOf = (error: unknown) => Schema.decodeUnknownOption(Refusal)(error)

/** Why publishing refused, in the operation's own words: the thread it was about, what happened and the next step. */
const refused = (threadId: string, message: string, hint: string) => PullRequestMessage.Refused({ threadId, message, hint })

/** A failure that is not the operation's own refusal keeps the page's one line for it. */
const failed = (threadId: string, error: unknown) => PullRequestMessage.Failed({ threadId, message: describeError(error) })

/**
 * The pair a person confirmed, kept as its own value: the thread it publishes on, the title as it will be sent (trimmed)
 * and the body byte for byte. Review takes it, the confirmation draws it, and Confirm sends exactly it — never the draft,
 * which stays free to change behind it.
 */
const Reviewed = Schema.Struct({ thread: Schema.String, title: Schema.String, body: Schema.String })
type Reviewed = typeof Reviewed.Type

export const PullRequestMessage = UiSchema.TaggedEnum({
  Loaded: { threadId: Schema.String, pullRequests: Schema.Array(PullRequestSummary) },
  Refused: { threadId: Schema.String, message: Schema.String, hint: Schema.String },
  Failed: { threadId: Schema.String, message: Schema.String },
  ClickedCompose: {},
  Cancelled: {},
  TypedTitle: { title: Schema.String },
  TypedBody: { body: Schema.String },
  ClickedReview: {},
  /** Back from the confirmation to the draft it came from: nothing is sent, and no typing is lost. */
  ClickedBack: {},
  ClickedConfirm: {},
  Opened: { pullRequest: PullRequestSummary },
  /** A plugin's entry on a pull request row (`MenuItem` on `pull-request`, "Open in viewer"). */
  PickedEntry: { command: Schema.String, input: Schema.Record(Schema.String, Schema.Json) },
})

/** The thread's pull requests; the panel's `threadId` param is the thread it reads. */
export class LoadPullRequest extends Command.Service<LoadPullRequest>()('pull-request-island/LoadPullRequest', {
  args: {},
  success: PullRequestMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      const params = yield* IslandParams

      const threadId = params['threadId'] ?? ''
      return () =>
        threadId === ''
          ? Effect.succeed(PullRequestMessage.Loaded({ threadId: '', pullRequests: [] }))
          : client.invoke(threadPullRequestList, { thread: threadId, state: 'all' }).pipe(
              Effect.match({
                onSuccess: answered => PullRequestMessage.Loaded({ threadId, pullRequests: answered.pullRequests }),
                onFailure: error =>
                  Option.match(refusalOf(error), {
                    onSome: refusal => refused(threadId, refusal.message, refusal.hint),
                    onNone: () => failed(threadId, error),
                  }),
              }),
            )
    }),
  )
}

/** Opens the pull request the person confirmed: the title and body are theirs, and `confirm: true` says so. */
export class OpenPullRequest extends Command.Service<OpenPullRequest>()('pull-request-island/OpenPullRequest', {
  args: { thread: Schema.String, title: Schema.String, body: Schema.String },
  success: PullRequestMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ thread, title, body }: { readonly thread: string; readonly title: string; readonly body: string }) =>
        client.invoke(threadPullRequestOpen, { thread, title, body, confirm: true }).pipe(
          Effect.match({
            onSuccess: (pullRequest: PullRequestSummary) => PullRequestMessage.Opened({ pullRequest }),
            onFailure: error =>
              Option.match(refusalOf(error), {
                onSome: refusal => refused(thread, refusal.message, refusal.hint),
                onNone: () => failed(thread, error),
              }),
          }),
        )
    }),
  )
}

const styles = {
  row: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 1,
    paddingBlock: 1.25,
    paddingInline: 1.75,
    '& + &': { borderTopWidth: '1px', borderTopStyle: 'solid', borderTopColor: 'border' },
  }),
  head: css.class({ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 1.5, flexWrap: 'wrap' }),
  title: css.class({ fontWeight: 'medium', fontSize: 'md', overflowWrap: 'anywhere' }),
  facts: css.class({ color: 'fg-muted', fontSize: 'sm', fontVariantNumeric: 'tabular-nums', overflowWrap: 'anywhere' }),
  actions: css.class({ display: 'flex', flexWrap: 'wrap', gap: 1, alignItems: 'center' }),
  link: css.class({ color: 'fg', fontSize: 'sm', textUnderlineOffset: '2px' }),
  form: css.class({ display: 'flex', flexDirection: 'column', gap: 1.5 }),
  field: css.class({ display: 'flex', flexDirection: 'column', gap: 0.5, fontSize: 'sm', color: 'fg-muted' }),
  input: css.class({
    paddingBlock: 0.75,
    paddingInline: 1,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    backgroundColor: 'bg',
    color: 'fg',
    fontSize: 'md',
  }),
  textarea: css.class({
    minHeight: '96px',
    paddingBlock: 0.75,
    paddingInline: 1,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    backgroundColor: 'bg',
    color: 'fg',
    fontSize: 'md',
    fontFamily: 'mono',
  }),
  confirm: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 1.5,
    paddingBlock: 1.25,
    paddingInline: 1.5,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'danger',
    borderRadius: 'md',
  }),
  hint: css.class({ margin: 0, fontFamily: 'mono', fontSize: 'xs', lineHeight: 'code', overflowWrap: 'anywhere' }),
  review: css.class({ display: 'flex', flexDirection: 'column', gap: 1 }),
  reviewTitle: css.class({ fontSize: 'md', fontWeight: 'medium', overflowWrap: 'anywhere' }),
  preview: css.class({
    margin: 0,
    minHeight: '1.5rem',
    maxHeight: '40vh',
    overflowY: 'auto',
    paddingBlock: 0.75,
    paddingInline: 1,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    backgroundColor: 'bg',
    color: 'fg',
    fontSize: 'sm',
    fontFamily: 'mono',
    lineHeight: 'code',
    whiteSpace: 'pre-wrap',
    overflowWrap: 'anywhere',
  }),
}

const PullRequestModel = Schema.Struct({
  threadId: Schema.String,
  pullRequests: Schema.Array(PullRequestSummary),
  /** Why publishing refused, when it did: the operation's message and the one next step. */
  refusal: Schema.NullOr(Refusal),
  /** The title and body form is showing. */
  composing: Schema.Boolean,
  /** The pair Review took, while the confirmation shows it: nothing has left the machine yet. */
  reviewed: Schema.NullOr(Reviewed),
  title: Schema.String,
  body: Schema.String,
  notice: Schema.String,
  error: Schema.String,
  busy: Schema.Boolean,
})

type PullRequestModel = typeof PullRequestModel.Type

const PullRequestDef = Html.component({ name: 'PullRequest', model: PullRequestModel, message: PullRequestMessage, events: IslandEvents })

/** The plugins' entries on one pull request row, filled with its number and thread. */
const rowEntries = (threadId: string, pullRequest: PullRequestSummary) =>
  pageMenuItems.entries({ menu: 'pull-request', facts: { number: String(pullRequest.number), threadId } })

/**
 * One pull request as a row: its number and title, its state and the branch, the way to it on GitHub, and what plugins
 * add to a pull request (GitHub Desktop's row actions), as buttons a phone reaches too.
 */
const rowView = PullRequestDef.fragment((h, threadId: string, pullRequest: PullRequestSummary) =>
  h.li
    .key(String(pullRequest.number))
    .attr('data-pull-request', String(pullRequest.number))
    .class(styles.row)
    .children(
      h.div.class(styles.head).children(
        h.span.attr('data-pull-request-number', '').class(styles.title).children(`#${pullRequest.number}`),
        h.span
          .attr('data-pull-request-state', '')
          .class(styles.facts)
          .children(pullRequest.state === 'open' ? 'Open' : 'Closed'),
      ),
      h.span.attr('data-pull-request-title', '').class(styles.title).children(pullRequest.title),
      h.span.attr('data-pull-request-branch', '').class(styles.facts).children(`${pullRequest.head} → ${pullRequest.base}`),
      h.a
        .attr('data-pull-request-link', '')
        .attr('href', pullRequest.url)
        .attr('target', '_blank')
        .attr('rel', 'noreferrer')
        .class(styles.link)
        .children('See it on GitHub'),
      rowActions(h, threadId, pullRequest),
    ),
)

const rowActions = PullRequestDef.fragment((h, threadId: string, pullRequest: PullRequestSummary) => {
  const entries = rowEntries(threadId, pullRequest)
  return entries.length === 0
    ? []
    : h.div.class(styles.actions).children(
        ...entries.map(entry =>
          Button(h, { props: { type: 'button' }, onPress: PullRequestMessage.PickedEntry(pageMenuItems.runArgs(entry)) })
            .key(entry.value)
            .attr('data-pull-request-entry', entry.value)
            .class(buttonClasses.secondarySm)
            .children(entry.label),
        ),
      )
})

/** The title and body form: what opening one needs, and the confirmation is one step after it. */
const formView = PullRequestDef.fragment((h, model: PullRequestModel) =>
  h.div
    .attr('data-pull-request-form', '')
    .class(styles.form)
    .children(
      h.label.class(styles.field).children(
        'Title',
        h.input
          .attr('id', 'pull-request-title')
          .attr('type', 'text')
          .attr('aria-label', 'Pull request title')
          .attr('placeholder', 'What this change does')
          .class(styles.input)
          .value(model.title)
          .on('input', ({ value }) => PullRequestMessage.TypedTitle({ title: value })),
      ),
      h.label.class(styles.field).children(
        'Body',
        h.textarea
          .attr('id', 'pull-request-body')
          .attr('aria-label', 'Pull request body')
          .attr('rows', '5')
          .class(styles.textarea)
          .value(model.body)
          .on('input', ({ value }) => PullRequestMessage.TypedBody({ body: value })),
      ),
      h.p.class(panelClasses.note).children('The body is markdown. Nothing leaves this machine until you confirm on the next step.'),
      h.div.class(styles.actions).children(
        Button(h, { props: { type: 'button', disabled: model.busy || model.title.trim() === '' }, onPress: PullRequestMessage.ClickedReview() })
          .attr('data-pull-request-action', 'review')
          .class(buttonClasses.primarySm)
          .children('Continue'),
        Button(h, { props: { type: 'button' }, onPress: PullRequestMessage.Cancelled() })
          .attr('data-pull-request-action', 'cancel')
          .class(buttonClasses.secondarySm)
          .children('Cancel'),
      ),
    ),
)

/** The confirmation says who will see it, and shows the pair Review took: a pull request is public to everyone with repository access. */
const confirmView = PullRequestDef.fragment((h, reviewed: Reviewed, busy: boolean) =>
  h.div
    .attr('data-pull-request-confirm', '')
    .attr('role', 'alertdialog')
    .attr('aria-label', 'Open the pull request')
    .class(styles.confirm)
    .children(
      h.p
        .class(panelClasses.note)
        .children(
          `Everyone with access to the repository sees this pull request: it carries the branch and its commits, and it cannot be closed or deleted from here.`,
        ),
      // The snapshot as text, and only as text: no field here can change what Confirm sends.
      h.div
        .class(styles.review)
        .children(
          h.div.class(styles.field).children('Title', h.p.attr('data-pull-request-confirm-title', '').class(styles.reviewTitle).children(reviewed.title)),
          h.div.class(styles.field).children('Body', h.pre.attr('data-pull-request-confirm-body', '').class(styles.preview).children(reviewed.body)),
        ),
      h.div.class(styles.actions).children(
        Button(h, { props: { type: 'button', disabled: busy }, onPress: PullRequestMessage.ClickedConfirm() })
          .attr('data-pull-request-action', 'confirm')
          .class(buttonClasses.primarySm)
          .children('Open pull request'),
        // Back to the draft, not away from it: the typing is still there to change.
        Button(h, { props: { type: 'button' }, onPress: PullRequestMessage.ClickedBack() })
          .attr('data-pull-request-action', 'back')
          .class(buttonClasses.secondarySm)
          .children('Back'),
      ),
    ),
)

export const PullRequestNoDeps = PullRequestDef.make({
  init: $ =>
    $.set({
      threadId: '',
      pullRequests: [],
      refusal: null,
      composing: false,
      reviewed: null,
      title: '',
      body: '',
      notice: '',
      error: '',
      busy: false,
    }).run(LoadPullRequest.make()),
  update: {
    Loaded: ($, { threadId, pullRequests }) => $.evolve({ threadId, pullRequests, busy: false, error: '', refusal: null }),
    PickedEntry: ($, { command, input }) => $.evolve({}).emit(IslandEvents.RunCommand({ command, input })),
    // A refusal after a confirm hands the draft back, fields and all: the retry costs no typing.
    Refused: ($, { threadId, message, hint }) =>
      $.evolve({
        threadId,
        busy: false,
        composing: $.model.title !== '' || $.model.body !== '',
        reviewed: null,
        error: '',
        refusal: { message, hint },
      }),
    Failed: ($, { threadId, message }) =>
      $.evolve({ threadId, busy: false, composing: $.model.title !== '' || $.model.body !== '', reviewed: null, error: message }),
    ClickedCompose: $ =>
      // One branch, one open pull request: the operation refuses a second, so the panel does not offer the form either.
      $.model.pullRequests.some(pullRequest => pullRequest.state === 'open')
        ? $.evolve({})
        : $.evolve({ composing: true, reviewed: null, notice: '', refusal: null, error: '' }),
    Cancelled: $ => $.evolve({ composing: false, reviewed: null }),
    TypedTitle: ($, { title }) => $.evolve({ title }),
    TypedBody: ($, { body }) => $.evolve({ body }),
    // Review takes the pair and hands it to the confirmation: the document that publishes is this snapshot, so a
    // keystroke after it cannot change what Confirm sends.
    ClickedReview: $ => {
      const title = $.model.title.trim()
      const threadId = $.model.threadId
      if (title === '' || threadId === '') return $.evolve({})
      return $.evolve({ reviewed: { thread: threadId, title, body: $.model.body }, notice: '', refusal: null, error: '' })
    },
    ClickedBack: $ => $.evolve({ reviewed: null }),
    ClickedConfirm: $ => {
      const reviewed = $.model.reviewed
      // Confirm publishes what was reviewed, once: with no snapshot there is nothing to send.
      if (reviewed === null) return $.evolve({})
      return $.evolve({ busy: true, composing: false, reviewed: null, notice: '', error: '' }).run(
        OpenPullRequest.make({ thread: reviewed.thread, title: reviewed.title, body: reviewed.body }),
      )
    },
    Opened: ($, { pullRequest }) => {
      const known = $.model.pullRequests
      return $.evolve({
        busy: false,
        composing: false,
        reviewed: null,
        title: '',
        body: '',
        refusal: null,
        error: '',
        notice: `Opened pull request #${pullRequest.number} for ${pullRequest.head}: ${pullRequest.title}. Everyone with access to the repository can see it.`,
        pullRequests: known.some(known => known.number === pullRequest.number) ? known : [pullRequest, ...known],
      })
    },
  },
  view: (h, model) => {
    const refusal = model.refusal
    const pullRequests = model.pullRequests
    const reviewed = model.reviewed
    const open = pullRequests.some(pullRequest => pullRequest.state === 'open')
    return h.section
      .attr('id', 'pull-request-panel')
      .attr('data-pull-request-thread', model.threadId)
      .attr('aria-busy', String(model.busy))
      .attr('data-panel-page', '')
      .class(classes(panelClasses.pageLane, phoneTargets))
      .children(
        PanelParts.header(h, { title: 'Pull request', subtitle: 'The pull request of this thread’s workspace, its checks and its review.' }),
        model.threadId === ''
          ? h.p
              .attr('data-pull-request-no-thread', '')
              .class(panelClasses.note)
              .children('Open a thread to see its pull request: this panel shows one thread workspace, named by its thread.')
          : [],
        model.error === '' ? h.p.attr('id', 'pull-request-error') : PanelParts.error(h, { message: model.error, id: 'pull-request-error' }),
        refusal === null
          ? []
          : [
              h.p.attr('data-pull-request-refusal', '').attr('role', 'alert').class(panelClasses.note).children(refusal.message),
              // The one next step, in the operation's own words: a command to copy, never a dead end.
              h.p.attr('data-pull-request-hint', '').class(styles.hint).children(refusal.hint),
            ],
        model.notice === '' ? [] : h.p.attr('data-pull-request-notice', '').attr('role', 'status').class(panelClasses.note).children(model.notice),
        pullRequests.length === 0
          ? refusal === null && model.threadId !== ''
            ? h.p
                .attr('data-pull-request-empty', '')
                .class(panelClasses.note)
                .children('No pull request yet: opening one needs a committed, pushed bookmark on a branch of this workspace, a title and a body.')
            : []
          : h.ul
              .attr('data-pull-request-list', '')
              .class(panelClasses.list)
              .children(...pullRequests.map(pullRequest => rowView(h, model.threadId, pullRequest))),
        // Open is offered only where it can work: a token is configured (no refusal), no open pull request exists, and
        // the panel knows its thread.
        refusal === null && model.threadId !== '' && !open && !model.composing
          ? h.div.class(styles.actions).children(
              Button(h, { props: { type: 'button', disabled: model.busy }, onPress: PullRequestMessage.ClickedCompose() })
                .attr('data-pull-request-action', 'open')
                .class(buttonClasses.primarySm)
                .children('Open pull request'),
            )
          : [],
        // One step at a time: the draft, or the snapshot it was reviewed into, never both.
        model.composing && reviewed === null ? formView(h, model) : [],
        // The confirmation replaces the form rather than sitting beside it: nothing editable is left to change the pair.
        reviewed === null ? [] : confirmView(h, reviewed, model.busy),
      )
  },
})

/** What the panel tells the shell: nothing yet, so the page's own event vocabulary. */
export const PullRequestEvents = IslandEvents

/** Pull request on Effect UI: its Commands read and write through the page's own connection. */
export const PullRequest = PullRequestNoDeps.pipe(Component.provide([LoadPullRequest.layer, OpenPullRequest.layer], { local: true }))

export default {
  component: PullRequest,
  events: PullRequestEvents,
  // The thread as this plugin's own URL parameter (`p.pull-request.threadId`): a link to a thread's pull request opens
  // on that thread, and a reload restores it.
  urlParams: PluginUrl.declare({ threadId: Schema.String }),
} satisfies IslandModule
