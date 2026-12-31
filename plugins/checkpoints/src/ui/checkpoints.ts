import { Command, Component, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { Button } from '@effect/ui-kit'
import { Checkpoint, CheckpointDiffResult, checkpointsDiff, checkpointsList, checkpointsRewind, RewindResult } from '../contracts.ts'
import { Effect, Layer, Schema } from 'effect'
import { askPerson } from '@notrecode/web-plugin/ask-person'
import { PageDialog } from '@notrecode/web-plugin/dialog'
import { srOnly } from '@notrecode/web-plugin/design'
import { panelClasses, PanelParts } from '@notrecode/web-plugin/panel'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { ThreadId, islandParams } from '@notrecode/web-plugin/island-params'
import { describeError } from '@notrecode/web-plugin/errors'
import { KernelClient } from '@notrecode/web-plugin/client'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'

/**
 * The Checkpoints panel (`plans/work/ui-parity.md` §4.2): one thread's rewind points (`checkpoints.list`), what changed since
 * one (`checkpoints.diff`), and "Rewind to here" (`checkpoints.rewind`) behind a confirmation. An Effect UI island whose
 * `threadId` is a panel param (`IslandParams`): two panels of two threads read their own list, and the fork a rewind
 * creates is opened through the island's one upward event.
 */

/** The shell's thread panel kind (`layout.ts` `shellKinds.thread`): the panel a conversation rewind continues in. */
const threadKind = 'thread'

export const CheckpointsMessage = UiSchema.TaggedEnum({
  Loaded: { threadId: Schema.String, checkpoints: Schema.Array(Checkpoint) },
  LoadedDiff: { checkpointId: Schema.String, diff: CheckpointDiffResult },
  ClickedDiff: { checkpointId: Schema.String },
  /** A diff read failed; `checkpointId` names the request it settles, so a stale one leaves the selected row alone. */
  DiffFailed: { checkpointId: Schema.String, message: Schema.String },
  ClickedRewind: { checkpointId: Schema.String },
  Cancelled: {},
  Confirmed: {},
  Rewound: { result: RewindResult },
  /** The panel was opened without its `threadId` param: its one line is the hint that names it. */
  Refused: { hint: Schema.String },
  Failed: { message: Schema.String },
})

/** The parameters this panel reads: the thread whose rewind points they are. */
const ThreadParams = Schema.Struct({ threadId: ThreadId })

/** The thread's rewind points; the panel's `threadId` param is the thread it reads. */
export class LoadCheckpoints extends Command.Service<LoadCheckpoints>()('checkpoints-island/LoadCheckpoints', {
  args: {},
  success: CheckpointsMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      // The panel's params are fixed when its host builds this layer: the panel is refused here, not retried later.
      const params = yield* IslandParams

      return () =>
        islandParams(ThreadParams).pipe(
          Effect.provideService(IslandParams, params),
          Effect.flatMap(({ threadId }) =>
            client.invoke(checkpointsList, { threadId }).pipe(
              Effect.match({
                onSuccess: checkpoints => CheckpointsMessage.Loaded({ threadId, checkpoints }),
                onFailure: error => CheckpointsMessage.Failed({ message: describeError(error) }),
              }),
            ),
          ),
          Effect.catchTag('notrecode/web/IslandParamsInvalid', error => Effect.succeed(CheckpointsMessage.Refused({ hint: error.hint }))),
        )
    }),
  )
}

/** What changed since one checkpoint: the files it would restore and the messages after it. */
export class LoadDiff extends Command.Service<LoadDiff>()('checkpoints-island/LoadDiff', {
  args: { checkpointId: Schema.String },
  success: CheckpointsMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ checkpointId }: { readonly checkpointId: string }) =>
        client.invoke(checkpointsDiff, { checkpointId }).pipe(
          Effect.match({
            onSuccess: diff => CheckpointsMessage.LoadedDiff({ checkpointId, diff }),
            onFailure: error => CheckpointsMessage.DiffFailed({ checkpointId, message: describeError(error) }),
          }),
        )
    }),
  )
}

/** Restore the files and fork the conversation at one checkpoint: both halves the CLI's rewind does, confirmed first. */
/** Rewind asks first: a person answers it in the page dialog, and their answer is `Confirmed` or `Cancelled`. */
export class AskConfirm extends Command.Service<AskConfirm>()('checkpoints-island/AskConfirm', {
  args: { title: Schema.String, body: Schema.String, confirmLabel: Schema.String, danger: Schema.Boolean },
  success: CheckpointsMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const dialogs = yield* PageDialog

      return ({
        title,
        body,
        confirmLabel,
        danger,
      }: {
        readonly title: string
        readonly body: string
        readonly confirmLabel: string
        readonly danger: boolean
      }) =>
        askPerson<typeof CheckpointsMessage.Type>(dialogs, {
          plugin: 'checkpoints',
          title,
          body,
          confirmLabel,
          tone: danger ? 'danger' : 'primary',
          yes: CheckpointsMessage.Confirmed(),
          no: CheckpointsMessage.Cancelled(),
          busy: message => CheckpointsMessage.Failed({ message }),
        })
    }),
  )
}

export class Rewind extends Command.Service<Rewind>()('checkpoints-island/Rewind', {
  args: { checkpointId: Schema.String },
  success: CheckpointsMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ checkpointId }: { readonly checkpointId: string }) =>
        client.invoke(checkpointsRewind, { checkpointId, files: true, conversation: true, confirm: true }).pipe(
          Effect.match({
            onSuccess: result => CheckpointsMessage.Rewound({ result }),
            onFailure: error => CheckpointsMessage.Failed({ message: describeError(error) }),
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
  title: css.class({ fontWeight: 'medium', fontSize: 'md', fontVariantNumeric: 'tabular-nums', overflowWrap: 'anywhere' }),
  facts: css.class({ color: 'fg-muted', fontSize: 'sm', fontVariantNumeric: 'tabular-nums' }),
  actions: css.class({ display: 'flex', flexWrap: 'wrap', gap: 1 }),
  diff: css.class({ display: 'flex', flexDirection: 'column', gap: 0.5 }),
  files: css.class({ margin: 0, padding: 0, listStyle: 'none', fontFamily: 'mono', fontSize: 'xs', lineHeight: 'code' }),
  file: css.class({ display: 'flex', gap: 1.5, overflowWrap: 'anywhere' }),
  change: css.class({ flex: 'none', width: '64px', color: 'fg-muted' }),
  patch: css.class({
    margin: 0,
    padding: 1.5,
    backgroundColor: 'bg-code',
    borderRadius: 'md',
    fontFamily: 'mono',
    fontSize: 'xs',
    lineHeight: 'code',
    maxHeight: '320px',
    overflow: 'auto',
    // The patch scrolls itself: on a phone the panel never pans sideways because a long line is wider than it.
    overscrollBehavior: 'contain',
    whiteSpace: 'pre',
  }),
  diffPending: css.class({ display: 'flex', flexDirection: 'column', gap: 1, paddingBlock: 0.75 }),
  diffPendingBar: css.class({ height: '12px', borderRadius: 'xs', backgroundColor: 'bg-muted', animation: 'pulse 1.6s ease-in-out infinite' }),
  diffPendingBarShort: css.class({ width: '54%' }),
}

const CheckpointsModel = Schema.Struct({
  threadId: Schema.String,
  checkpoints: Schema.Array(Checkpoint),
  /** The checkpoint whose diff the panel shows, or is reading; `''` when none. */
  diffOf: Schema.String,
  diff: Schema.NullOr(CheckpointDiffResult),
  /** Whether the selected checkpoint's diff is still being read: the row keeps its shape with a skeleton until it lands. */
  diffLoading: Schema.Boolean,
  /** The checkpoint whose rewind waits for its confirmation; `null` when none does. */
  pending: Schema.NullOr(Schema.String),
  notice: Schema.String,
  /** The hint of the refusal a panel opened without its `threadId` param draws, `''` while it has one. */
  refusal: Schema.String,
  error: Schema.String,
  received: Schema.Boolean,
  busy: Schema.Boolean,
})

type CheckpointsModel = typeof CheckpointsModel.Type
type CheckpointRow = typeof Checkpoint.Type

const CheckpointsDef = Html.component({ name: 'Checkpoints', model: CheckpointsModel, message: CheckpointsMessage, events: IslandEvents })

/** `2026-11-26 18:02` in UTC: one checkpoint's moment, the same in every reader's browser. */
const moment = (at: number): string => new Date(at).toISOString().slice(0, 16).replace('T', ' ')

/** What a checkpoint covers, in one line: a JJ revision, the repositories' commits, or the files its blobs hold. */
const covers = (checkpoint: CheckpointRow): string => {
  if (checkpoint.kind === 'jj') return checkpoint.jjChangeId === null ? 'JJ metadata' : `JJ ${checkpoint.jjChangeId.slice(0, 12)}`
  if (checkpoint.kind === 'repos') return `${checkpoint.repos.length} repositor${checkpoint.repos.length === 1 ? 'y' : 'ies'}`
  return `${checkpoint.fileCount} file(s), ${checkpoint.byteCount} B${checkpoint.truncated ? ', truncated' : ''}`
}

const rewindNotice = (result: RewindResult): string => {
  const parts: Array<string> = []
  if (result.files !== null) {
    parts.push(
      `Files restored in ${result.files.workspacePath}: ${result.files.restored} restored, ${result.files.removed} removed${result.files.conflicted ? ' (conflicted: resolve them in the workspace)' : ''}.`,
    )
  }
  if (result.conversation !== null) parts.push(`Thread forked at seq ${result.conversation.messageSeq}: continue in thread ${result.conversation.threadId}.`)
  return parts.join(' ')
}

/** `checkpoints.diff`: the files it would restore, the patch since the checkpoint, and the messages posted after it. */
const diffView = CheckpointsDef.fragment((h, model: CheckpointsModel) => {
  const diff = model.diff
  if (diff === null) return h.div.class(styles.diff)
  return h.div
    .attr('data-checkpoint-diff', diff.checkpointId)
    .class(styles.diff)
    .children(
      diff.files.length === 0
        ? h.p.class(panelClasses.note).children('No file changed since this checkpoint.')
        : h.ul
            .class(styles.files)
            .children(
              ...diff.files.map(file =>
                h.li.key(file.path).class(styles.file).children(h.span.class(styles.change).children(file.change), h.span.children(file.path)),
              ),
            ),
      // The patch itself, so a turn is reviewable here instead of reconstructed from filenames in the workspace. Its cut
      // is its own fact: the file list can be complete while the patch stops at a boundary.
      diff.patch === '' ? [] : h.pre.attr('data-checkpoint-patch', '').class(styles.patch).children(diff.patch),
      diff.patchTruncated
        ? h.p
            .attr('data-checkpoint-patch-truncated', '')
            .class(panelClasses.note)
            .children('The patch stops at a file boundary: open the workspace for the rest.')
        : [],
      diff.truncated ? h.p.class(panelClasses.note).children('More files changed than one page shows: rewind, or read the workspace itself.') : [],
      h.p
        .class(panelClasses.note)
        .children(
          `${diff.conversation.newMessages}${diff.conversation.truncated ? '+' : ''} message(s) after seq ${diff.messageSeq}${diff.conversation.latestSeq === null ? '' : ` (latest ${diff.conversation.latestSeq})`}.`,
        ),
    )
})

/** The selected checkpoint's diff is being read: the row keeps its shape instead of collapsing, then fills in. */
const pendingDiffView = CheckpointsDef.fragment((h, checkpointId: string) =>
  h.div
    .attr('data-checkpoint-diff-loading', checkpointId)
    .attr('role', 'status')
    .class(styles.diff)
    .children(
      h.span.class(srOnly).children('Reading the changes…'),
      h.div
        .attr('aria-hidden', 'true')
        .class(styles.diffPending)
        .children(h.div.class(styles.diffPendingBar), h.div.class(styles.diffPendingBar).class(styles.diffPendingBarShort)),
    ),
)

/** One checkpoint: its moment, its seq, what it covers, and the two actions it offers. */
const rowView = CheckpointsDef.fragment((h, model: CheckpointsModel, checkpoint: CheckpointRow) =>
  h.li
    .key(checkpoint.id)
    .class(styles.row)
    .attr('data-checkpoint', checkpoint.id)
    .children(
      h.div
        .class(styles.head)
        .children(
          h.span.class(styles.title).children(checkpoint.label ?? `seq ${checkpoint.messageSeq}`),
          h.span.class(styles.facts).children(`${moment(checkpoint.createdAt)} · ${covers(checkpoint)}`),
        ),
      h.div.class(styles.actions).children(
        Button(h, { props: { type: 'button' }, onPress: CheckpointsMessage.ClickedDiff({ checkpointId: checkpoint.id }) })
          .attr('data-checkpoint-action', 'diff')
          .class(buttonClasses.secondarySm)
          .children('Changes'),
        Button(h, { props: { type: 'button', disabled: model.busy }, onPress: CheckpointsMessage.ClickedRewind({ checkpointId: checkpoint.id }) })
          .attr('data-checkpoint-action', 'rewind')
          .class(buttonClasses.danger)
          .children('Rewind to here'),
      ),
      model.diffOf === checkpoint.id ? (model.diffLoading ? pendingDiffView(h, checkpoint.id) : diffView(h, model)) : [],
    ),
)

export const CheckpointsNoDeps = CheckpointsDef.make({
  init: $ =>
    $.set({
      received: false,
      threadId: '',
      checkpoints: [],
      diffOf: '',
      diff: null,
      diffLoading: false,
      pending: null,
      notice: '',
      refusal: '',
      error: '',
      busy: false,
    }).run(LoadCheckpoints.make()),
  update: {
    Loaded: ($, { threadId, checkpoints }) => $.evolve({ received: true, threadId, checkpoints, busy: false, error: '' }),
    // The answer settles the request this island made, never a row it has since left: A finishing after B was clicked
    // keeps B selected, so its patch cannot draw under the wrong checkpoint.
    LoadedDiff: ($, { checkpointId, diff }) => (checkpointId === $.model.diffOf ? $.evolve({ diff, diffLoading: false }) : $.evolve({})),
    DiffFailed: ($, { checkpointId, message }) => (checkpointId === $.model.diffOf ? $.evolve({ diffLoading: false, error: message }) : $.evolve({})),
    ClickedDiff: ($, { checkpointId }) => $.evolve({ diffOf: checkpointId, diff: null, diffLoading: true }).run(LoadDiff.make({ checkpointId })),
    ClickedRewind: ($, { checkpointId }) =>
      $.evolve({ pending: checkpointId, notice: '' }).run(
        AskConfirm.make({
          title: 'Rewind to this checkpoint?',
          body: 'The files are restored and the thread continues in a fork; messages after this checkpoint stay in this thread.',
          confirmLabel: 'Rewind',
          danger: true,
        }),
      ),
    Cancelled: $ => $.evolve({ pending: null }),
    Confirmed: $ => {
      const pending = $.model.pending
      if (pending === null) return $.evolve({})
      return $.evolve({ pending: null, busy: true, error: '' }).run(Rewind.make({ checkpointId: pending }))
    },
    Rewound: ($, { result }) => {
      const reload = $.evolve({ busy: false, notice: rewindNotice(result), error: '' }).run(LoadCheckpoints.make())
      // The fork is a new thread: opening its panel is the island's one navigation, and the person continues in it.
      return result.conversation === null
        ? reload
        : reload.emit(IslandEvents.OpenPanel({ kind: threadKind, params: { threadId: result.conversation.threadId } }))
    },
    Refused: ($, { hint }) => $.evolve({ received: true, threadId: '', checkpoints: [], refusal: hint, busy: false, error: '' }),
    Failed: ($, { message }) => $.evolve({ busy: false, pending: null, error: message }),
  },
  view: (h, model) => {
    const key = { 'data-checkpoints-panel': '' }
    if (model.received && model.threadId === '' && model.error === '')
      return h.section
        .attrs(key)
        .attr('data-panel-page', '')
        .class(panelClasses.pageLane)
        .children(
          h.p
            .attrs({ 'data-checkpoints-empty': '' })
            .class(panelClasses.note)
            .children(model.refusal === '' ? 'Open a thread to see its checkpoints: one is recorded at the start of every agent turn.' : model.refusal),
        )
    return h.section
      .attrs(key)
      .attr('aria-busy', String(model.busy))
      .attr('data-panel-page', '')
      .class(panelClasses.pageLane)
      .children(
        PanelParts.header(h, { title: 'Checkpoints', subtitle: 'The state recorded at the start of every agent turn, to restore or compare.' }),
        model.error === ''
          ? h.p.attrs({ 'data-checkpoints-error': '' })
          : h.p.attrs({ 'data-checkpoints-error': '' }).attr('role', 'alert').class(panelClasses.error).children(model.error),
        model.notice === '' ? [] : h.p.attrs({ 'data-checkpoints-notice': '' }).attr('role', 'status').class(panelClasses.note).children(model.notice),
        !model.received
          ? model.error === ''
            ? PanelParts.loading(h, { label: 'Reading checkpoints', marker: 'data-checkpoints-loading' })
            : []
          : model.checkpoints.length === 0
            ? model.error === ''
              ? h.p
                  .attrs({ 'data-checkpoints-empty': '' })
                  .class(panelClasses.note)
                  .children('No checkpoint yet: one is recorded at the start of every agent turn.')
              : []
            : h.ul
                .attrs({ 'data-checkpoint-list': '' })
                .class(panelClasses.list)
                .children(...model.checkpoints.map(checkpoint => rowView(h, model, checkpoint))),
      )
  },
})

/** What the panel tells the shell: the fork a conversation rewind created, opened in its own thread panel. */
export const CheckpointsEvents = IslandEvents

/** Checkpoints on Effect UI: its Commands read and write through the page's connection, provided by the island. */
export const Checkpoints = CheckpointsNoDeps.pipe(
  Component.provide([LoadCheckpoints.layer, LoadDiff.layer, Rewind.layer, AskConfirm.layer.pipe(Layer.provide(PageDialog.layer))], { local: true }),
)

export default { component: Checkpoints, events: CheckpointsEvents } satisfies IslandModule
