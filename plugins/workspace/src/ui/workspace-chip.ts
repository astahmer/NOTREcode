import { threadChanged } from '@notrecode/threads/latest-messages'
import { Command, Component, Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { askPerson } from '@notrecode/web-plugin/ask-person'
import { PageDialog } from '@notrecode/web-plugin/dialog'
import { headerChip } from '@notrecode/web-plugin/header-chip'
import { KernelClient } from '@notrecode/web-plugin/client'
import { describeError } from '@notrecode/web-plugin/errors'
import { classes, idText } from '@notrecode/web-plugin/design'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { Effect, Layer, Queue, Schema, Stream } from 'effect'
import { workspacesIntegrate, workspacesStatus } from '../contracts.ts'

/**
 * A thread's Land, drawn by one component (owner rounds 38 and 44): the header's "↑ 2 to land", only while there are
 * revisions to land and the context column's Changes card is not on screen, which runs `workspaces.integrate` behind its
 * own confirmation — the same write, dialog and words the Workspaces panel uses (one concern, one system). Where the
 * thread works is the column's Where and Changes cards' to say; a thread with no workspace of its own shows nothing.
 *
 * The same component, drawn as `TurnLand`, ends the newest finished turn (VISION 5.18, dshfiles' turn-end land offer):
 * what is left to land and the same Land, one press from the answer just read. One state, one set of commands, one
 * question for both, so there is one landing path.
 */

const RevisionStats = Schema.Struct({ files: Schema.Int, additions: Schema.Int, deletions: Schema.Int })

const Where = Schema.Struct({
  name: Schema.String,
  base: Schema.String,
  ahead: Schema.Number,
  vcs: Schema.String,
  /** The revisions above the base with changes, newest first: what the Land confirmation lists. */
  revisions: Schema.Array(Schema.Struct({ changeId: Schema.String, description: Schema.String, stats: Schema.optionalKey(RevisionStats) })),
})
type Where = typeof Where.Type

export const Message = UiSchema.TaggedEnum({
  Refreshed: {},
  Loaded: { thread: Schema.String, where: Schema.NullOr(Where) },
  /** A press on Land: the person confirms first. */
  ClickedLand: {},
  Cancelled: {},
  Confirmed: {},
  /** What `workspaces.integrate` answered: the base it moved, the conflicts it left, why it did neither. */
  Landed: {
    base: Schema.String,
    revisions: Schema.Array(Schema.String),
    conflicts: Schema.Array(Schema.String),
    baseAdvanced: Schema.Boolean,
    upToDate: Schema.Boolean,
    note: Schema.NullOr(Schema.String),
  },
  Failed: { message: Schema.String },
  /** The turn's offer opened or closed its list of the revisions it would land. */
  ToggledList: {},
  /** A revision's change id pressed: its diff opens in the Review panel. */
  OpenedRevision: { revision: Schema.String },
})

/**
 * The page's word between the header's Land and the turn's: whichever lands, the other reads again. Both draw from this
 * one module, so it lives once per page (the plugin manager's `UpdateSignal`).
 */
const landedListeners = new Set<(thread: string) => void>()
const announceLanded = (thread: string) =>
  Effect.sync(() => {
    for (const listener of landedListeners) listener(thread)
  })
const landedThreads: Stream.Stream<string> = Stream.callback<string>(queue =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const listener = (thread: string) => {
        Queue.offerUnsafe(queue, thread)
      }
      landedListeners.add(listener)
      return listener
    }),
    listener => Effect.sync(() => landedListeners.delete(listener)),
  ),
)

/** The thread's workspace, or `null` when it has none (`workspaces.status` refuses a thread without one). */
export class Load extends Command.Service<Load>()('workspace-chip/Load', { args: {}, success: Message, mode: 'switch' }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      const threadId = (yield* IslandParams).threadId ?? ''

      return () =>
        threadId === ''
          ? Effect.succeed(Message.Loaded({ thread: '', where: null }))
          : client.invoke(workspacesStatus, { thread: threadId }).pipe(
              Effect.map(status => {
                const ahead = status.revisions.filter(revision => !revision.empty)
                return Message.Loaded({
                  thread: threadId,
                  where: {
                    name: status.workspace.name,
                    base: status.workspace.base,
                    ahead: ahead.length,
                    vcs: status.workspace.vcs,
                    revisions: ahead.map(revision => ({
                      changeId: revision.changeId,
                      description: revision.description,
                      ...(revision.stats === undefined ? {} : { stats: revision.stats }),
                    })),
                  },
                })
              }),
              Effect.orElseSucceed(() => Message.Loaded({ thread: threadId, where: null })),
            )
    }),
  )
}

/** Land asks first: a person answers in the page dialog, the way the Workspaces panel's Integrate does. */
export class AskConfirm extends Command.Service<AskConfirm>()('workspace-chip/AskConfirm', {
  args: { title: Schema.String, body: Schema.String, confirmLabel: Schema.String },
  success: Message,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const dialogs = yield* PageDialog

      return ({ title, body, confirmLabel }: { readonly title: string; readonly body: string; readonly confirmLabel: string }) =>
        askPerson<typeof Message.Type>(dialogs, {
          plugin: 'workspace',
          title,
          body,
          confirmLabel,
          tone: 'primary',
          yes: Message.Confirmed(),
          no: Message.Cancelled(),
          busy: message => Message.Failed({ message }),
        })
    }),
  )
}

/** `workspaces.integrate`: rebases the workspace's revisions onto its base, then moves it; the chip reads again after. */
export class Land extends Command.Service<Land>()('workspace-chip/Land', { args: { thread: Schema.String }, success: Message }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ thread }: { readonly thread: string }) =>
        client.invoke(workspacesIntegrate, { thread }).pipe(
          Effect.tap(() => announceLanded(thread)),
          Effect.match({
            onSuccess: integrated =>
              Message.Landed({
                base: integrated.base,
                revisions: integrated.revisions.map(revision => revision.changeId),
                conflicts: integrated.conflicts.map(revision => revision.changeId),
                baseAdvanced: integrated.baseAdvanced,
                upToDate: integrated.upToDate,
                note: integrated.note,
              }),
            onFailure: error => Message.Failed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

/** Land's mark: an arrow going up into a line (DSH's "to land" arrow). */
const landIcon = css.class({
  maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M12 19V5'/%3E%3Cpath d='m5 12 7-7 7 7'/%3E%3C/svg%3E")`,
})

const styles = {
  /** The chip and its Land button: one quiet pair at the bar's end. */
  group: css.class({ display: 'inline-flex', alignItems: 'center', gap: 0.5 }),
  /** dshfiles' turn-end offer: a quiet bordered card after the answer, its summary line and the Land on one row. */
  offer: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 1,
    marginBlock: 1,
    paddingBlock: 1,
    paddingInline: 1.5,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    backgroundColor: 'bg-raised',
    color: 'fg-muted',
    fontSize: 'sm',
  }),
  offerRow: css.class({ display: 'flex', alignItems: 'center', gap: 1, minWidth: 0 }),
  summary: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    gap: 0.5,
    flex: '1',
    minWidth: 0,
    padding: 0,
    borderWidth: 0,
    backgroundColor: 'transparent',
    color: 'fg-muted',
    font: 'inherit',
    textAlign: 'left',
    cursor: 'pointer',
    _hover: { color: 'fg' },
    phone: { minHeight: '44px' },
    touch: { minHeight: '44px' },
  }),
  revisions: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 0.5,
    margin: 0,
    paddingInlineStart: '24px',
    listStyle: 'none',
    maxHeight: '224px',
    overflowY: 'auto',
  }),
  revision: css.class({ display: 'flex', alignItems: 'baseline', gap: 1, minWidth: 0, fontSize: 'xs' }),
  changeId: css.class({
    flex: 'none',
    padding: 0,
    borderWidth: 0,
    backgroundColor: 'transparent',
    color: 'fg-subtle',
    font: 'inherit',
    cursor: 'pointer',
    _hover: { color: 'fg', textDecorationLine: 'underline' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '1px' },
  }),
  title: css.class({ minWidth: 0, flex: '1', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: 'fg' }),
  stats: css.class({ flex: 'none', color: 'fg-muted', fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' }),
  error: css.class({ color: 'danger', fontSize: 'xs' }),
  landed: css.class({ display: 'inline-flex', alignItems: 'center', gap: 0.5, color: 'fg-subtle', fontSize: 'xs' }),
}

const Model = Schema.Struct({
  thread: Schema.String,
  where: Schema.NullOr(Where),
  loaded: Schema.Boolean,
  /** A Land confirmation is open: nothing moves until the person answers. */
  pending: Schema.Boolean,
  /** `workspaces.integrate` is running: the button says so and is not pressed again. */
  busy: Schema.Boolean,
  notice: Schema.String,
  error: Schema.String,
  /** The turn's offer shows the revisions it would land. */
  listed: Schema.Boolean,
})

const Def = Html.component({ name: 'WorkspaceChip', model: Model, message: Message, events: IslandEvents })

/** The first line of a revision description: the confirmation lists what will land, not its body. */
const firstLine = (description: string) => description.split('\n')[0]?.trim() ?? ''

/**
 * What the Land confirmation says: the revisions about to move (up to five, then "and N more"), then the two facts a
 * person decides on — it is rebased onto the base, and nothing is pushed.
 */
const landBody = (where: Where): string => {
  const listed = where.revisions.slice(0, 5).map(revision => firstLine(revision.description) || '(no description)')
  const more = where.revisions.length - listed.length
  return [
    ...listed,
    ...(more > 0 ? [`…and ${more} more`] : []),
    '',
    `From this thread's own workspace (${where.vcs}). Rebases onto ${where.base}, then moves it. Nothing is pushed.`,
  ].join('\n')
}

/** What one Land says when it is done: a conflict outranks the clean outcome, and names the next step. */
/** The Land question: the same for the header and the turn, so both ask in one voice. */
const askLand = (where: Where) =>
  AskConfirm.make({
    title: `Land ${where.ahead} revision${where.ahead === 1 ? '' : 's'} into ${where.base}?`,
    body: landBody(where),
    confirmLabel: 'Land',
  })

const landNotice = (landed: { readonly base: string; readonly revisions: ReadonlyArray<string>; readonly upToDate: boolean; readonly baseAdvanced: boolean }) =>
  landed.upToDate ? 'Nothing to land' : `Landed ${landed.revisions.length} revision${landed.revisions.length === 1 ? '' : 's'} into ${landed.base}`

const landError = (landed: { readonly base: string; readonly conflicts: ReadonlyArray<string> }) =>
  landed.conflicts.length === 0
    ? ''
    : `${landed.conflicts.length} conflicted revision${landed.conflicts.length === 1 ? '' : 's'} against ${landed.base}: resolve them, then Land again.`

/** What the header and the turn share: the reads, the Land question, the write and what it answered. */
const behavior = {
  init: $ => $.set({ thread: '', where: null, loaded: false, pending: false, busy: false, notice: '', error: '', listed: false }).run(Load.make()),
  // Lead decision (2026-12-03): re-read when an answer lands in the thread (a turn wrote it), never on a timer; and when
  // the other Land on the page landed this thread.
  subscriptions: ({ model }) =>
    model.thread === ''
      ? [false]
      : [
          Subscription.make('answers', model.thread, (threadId: string) =>
            threadChanged({ thread: threadId, changes: event => event._tag === 'Delta' && event.message.author.kind !== 'human' }).pipe(
              Stream.map(() => Message.Refreshed()),
              Stream.catchCause(() => Stream.empty),
            ),
          ),
          Subscription.make('landed', model.thread, (threadId: string) =>
            landedThreads.pipe(
              Stream.filter(thread => thread === threadId),
              Stream.map(() => Message.Refreshed()),
            ),
          ),
        ],
  update: {
    Refreshed: $ => $.run(Load.make()),
    Loaded: ($, { thread, where }) => $.evolve({ thread, where, loaded: true }),
    ClickedLand: $ => {
      const where = $.model.where
      if (where === null || where.ahead === 0) return $.evolve({})
      return $.evolve({ pending: true, notice: '', error: '' }).run(askLand(where))
    },
    Cancelled: $ => $.evolve({ pending: false }),
    Confirmed: $ => ($.model.pending ? $.evolve({ pending: false, busy: true, error: '' }).run(Land.make({ thread: $.model.thread })) : $.evolve({})),
    Landed: ($, landed) => $.evolve({ busy: false, error: landError(landed), notice: landNotice(landed) }).run(Load.make()),
    Failed: ($, { message }) => $.evolve({ pending: false, busy: false, error: message }),
    ToggledList: $ => $.evolve({ listed: !$.model.listed }),
    OpenedRevision: ($, { revision }) => $.emit(IslandEvents.OpenPanel({ kind: 'review', params: { threadId: $.model.thread, revision } })),
  },
} satisfies Omit<Parameters<typeof Def.make>[0], 'view'>

/** The header's Land: what landing would bring and the one verb that does it, behind its confirmation. Nothing at 0. */
export const WorkspaceChipNoDeps = Def.make({
  ...behavior,
  view: (h, model) => {
    const where = model.where
    if (where === null || where.ahead === 0) return h.span.attr('data-workspace-chip', where === null ? (model.loaded ? 'none' : 'loading') : 'landed')
    return h.span.class(styles.group).children(
      h.button
        .attr('type', 'button')
        .attr('id', 'workspace-land')
        .attr('data-land', String(where.ahead))
        .attr('aria-label', `Land ${where.ahead} revision${where.ahead === 1 ? '' : 's'} into ${where.base}`)
        .attr('aria-busy', String(model.busy))
        .attr('disabled', model.busy ? '' : undefined)
        .attr(
          'data-tip',
          model.notice === ''
            ? `Land the ${where.ahead} revision${where.ahead === 1 ? '' : 's'} of this thread's own workspace into ${where.base}`
            : model.notice,
        )
        .attr('data-tip-side', 'bottom')
        .class(headerChip.outlined)
        .on('click', Message.ClickedLand())
        .children(h.span.class(headerChip.icon, landIcon).attr('aria-hidden', 'true'), h.span.class(headerChip.strong).children(`${where.ahead} to land`)),
      model.error === '' ? [] : h.span.attr('data-land-error', '').attr('role', 'alert').attr('hidden', '').children(model.error),
    )
  },
})

const plural = (count: number) => `${count} revision${count === 1 ? '' : 's'}`

/**
 * The newest finished turn's offer (dshfiles' `LandPreview`): "2 revisions to land into main ⌄", which opens the
 * revisions in place, and Land, which asks the header's question. Once landed it says so, as dshfiles' integrated
 * marker does; a conflict stays visible under it with its next step.
 */
export const TurnLandNoDeps = Def.make({
  ...behavior,
  view: (h, model) => {
    const where = model.where
    const error = model.error === '' ? [] : h.span.class(styles.error).attr('data-turn-land-error', '').attr('role', 'alert').children(model.error)
    if (where === null || where.ahead === 0)
      return model.notice === '' || where === null
        ? h.span.attr('data-turn-land', model.loaded ? 'none' : 'loading')
        : h.span
            .class(styles.landed)
            .attr('data-turn-land', 'landed')
            .children(h.span.class(headerChip.icon, landIcon).attr('aria-hidden', 'true'), model.notice)
    const label = `Land ${plural(where.ahead)} into ${where.base}`
    return h.div
      .class(styles.offer)
      .attr('data-turn-land', 'offer')
      .children(
        h.div.class(styles.offerRow).children(
          h.span.class(headerChip.icon, landIcon).attr('aria-hidden', 'true'),
          h.button
            .attr('type', 'button')
            .class(styles.summary)
            .attr('data-turn-land-summary', '')
            .attr('aria-expanded', String(model.listed))
            .attr('aria-controls', `turn-land-${model.thread}`)
            .on('click', Message.ToggledList())
            .children(`${plural(where.ahead)} to land into ${where.base}`, h.span.class(headerChip.chevron).attr('aria-hidden', 'true')),
          h.button
            .attr('type', 'button')
            .class(buttonClasses.secondarySm)
            .attr('data-turn-land-button', String(where.ahead))
            .attr('aria-label', label)
            .attr('aria-busy', String(model.busy))
            .attr('disabled', model.busy ? '' : undefined)
            .on('click', Message.ClickedLand())
            .children(model.busy ? 'Landing…' : 'Land'),
        ),
        model.listed
          ? h.ul
              .class(styles.revisions)
              .attr('id', `turn-land-${model.thread}`)
              .attr('aria-label', `Revisions to land into ${where.base}`)
              .children(
                ...where.revisions.map(revision =>
                  h.li
                    .key(revision.changeId)
                    .class(styles.revision)
                    .attr('data-turn-land-revision', revision.changeId)
                    .children(
                      h.button
                        .attr('type', 'button')
                        .class(classes(styles.changeId, idText))
                        .attr('data-turn-land-change', revision.changeId)
                        .attr('aria-label', `Open revision ${revision.changeId.slice(0, 8)} in Review`)
                        .on('click', Message.OpenedRevision({ revision: revision.changeId }))
                        .children(revision.changeId.slice(0, 8)),
                      h.span.class(styles.title).children(firstLine(revision.description) || '(no description)'),
                      ...(revision.stats === undefined
                        ? []
                        : [
                            h.span
                              .class(styles.stats)
                              .attr('data-turn-land-stats', '')
                              .children(
                                `${revision.stats.files} ${revision.stats.files === 1 ? 'file' : 'files'} · +${revision.stats.additions} −${revision.stats.deletions}`,
                              ),
                          ]),
                    ),
                ),
              )
          : [],
        error,
      )
  },
})

const layers = [Load.layer, AskConfirm.layer.pipe(Layer.provide(PageDialog.layer)), Land.layer] as const

/** The header's Land on Effect UI: its reads take this instance's thread (`local`), never a sibling island's. */
export const WorkspaceChip = WorkspaceChipNoDeps.pipe(Component.provide([...layers], { local: true }))

/** The turn's Land on Effect UI, with the header's layers: its own instance, the same reads and write. */
export const TurnLand = TurnLandNoDeps.pipe(Component.provide([...layers], { local: true }))

export default { component: WorkspaceChip, events: IslandEvents } satisfies IslandModule
