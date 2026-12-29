import { threadChanged } from '@notrecode/threads/latest-messages'
import { Command, Component, Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { headerChip } from '@notrecode/web-plugin/header-chip'
import { KernelClient } from '@notrecode/web-plugin/client'
import { classes, idText } from '@notrecode/web-plugin/design'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { Effect, Schema, Stream } from 'effect'
import { workspacesStatus } from '../contracts.ts'

/**
 * A thread's Land, drawn by one component (owner rounds 38 and 44): the header's "↑ 2 to land", only while there are
 * revisions to land and the context column's Changes card is not on screen, which queues the thread through
 * `landing.enqueue` behind one confirmation — the one landing path. Where the thread works is the column's Where and
 * Changes cards' to say; a thread with no workspace of its own shows nothing.
 *
 * The same component, drawn as `TurnLand`, ends the newest finished turn (VISION 5.18, dshfiles' turn-end land offer):
 * what is left to land and the same Land, one press from the answer just read. One state, one question for both.
 *
 * Neither asks its own question (`IslandEvents.RunAsked`): the page does, in its own dialog, and runs the enqueue. The
 * chip is a header slot item, and on a phone the ⋯ menu holds it — a menu that closes as its question opens, taking the
 * wait for the answer and the chip with it (r6 round 4). The page says what the run did, in the plugin's words.
 */

const RevisionStats = Schema.Struct({ files: Schema.Int, additions: Schema.Int, deletions: Schema.Int })

const Where = Schema.Struct({
  name: Schema.String,
  base: Schema.String,
  ahead: Schema.Number,
  /** How many revisions the base gained since the workspace left it. */
  behind: Schema.Number,
  vcs: Schema.String,
  /** The revisions above the base with changes, newest first: what the Land confirmation lists. */
  revisions: Schema.Array(Schema.Struct({ changeId: Schema.String, description: Schema.String, stats: Schema.optionalKey(RevisionStats) })),
})
type Where = typeof Where.Type

export const Message = UiSchema.TaggedEnum({
  Refreshed: {},
  Loaded: { thread: Schema.String, where: Schema.NullOr(Where) },
  /** A press on Land: the page asks, then queues the thread. */
  ClickedLand: {},
  /** The turn's offer opened or closed its list of the revisions it would land. */
  ToggledList: {},
  /** A revision's change id pressed: its diff opens in the Review panel. */
  OpenedRevision: { revision: Schema.String },
  /** The header's "5 behind" pressed: the VCS graph shows what the base gained. */
  OpenedGraph: {},
})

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
                    behind: status.behind ?? 0,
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

/** Land's mark: an arrow going up into a line (DSH's "to land" arrow). */
const landIcon = css.class({
  maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M12 19V5'/%3E%3Cpath d='m5 12 7-7 7 7'/%3E%3C/svg%3E")`,
})

const styles = {
  /** What the base gained comes down: Land's arrow, turned over. */
  behindIcon: css.class({ transform: 'rotate(180deg)' }),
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
}

const Model = Schema.Struct({
  thread: Schema.String,
  where: Schema.NullOr(Where),
  loaded: Schema.Boolean,
  /** The turn's offer shows the revisions it would land. */
  listed: Schema.Boolean,
})

const Def = Html.component({ name: 'WorkspaceChip', model: Model, message: Message, events: IslandEvents })

/** `2 revisions`, `1 revision`: the question and the offer say it the same way. */
const plural = (count: number) => `${count} revision${count === 1 ? '' : 's'}`

/** The first line of a revision description: the confirmation lists what will land, not its body. */
const firstLine = (description: string) => description.split('\n')[0]?.trim() ?? ''

/**
 * What the Land confirmation says: the revisions about to move (up to five, then "and N more"), then what Land does with
 * them — the thread is queued, and the queue rebases, checks and lands it.
 */
const landBody = (where: Where): string => {
  const listed = where.revisions.slice(0, 5).map(revision => firstLine(revision.description) || '(no description)')
  const more = where.revisions.length - listed.length
  return [
    ...listed,
    ...(more > 0 ? [`…and ${more} more`] : []),
    '',
    `From this thread's own workspace (${where.vcs}). Queues it for ${where.base}: rebased, checked, then landed.`,
  ].join('\n')
}

/** What the header and the turn share: the reads, the Land question, the write and what it answered. */
const behavior = {
  init: $ => $.set({ thread: '', where: null, loaded: false, listed: false }).run(Load.make()),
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
        ],
  update: {
    Refreshed: $ => $.run(Load.make()),
    Loaded: ($, { thread, where }) => $.evolve({ thread, where, loaded: true }),
    ClickedLand: $ => {
      const where = $.model.where
      if (where === null || where.ahead === 0) return $.evolve({})
      // The page asks and runs it (`IslandEvents.RunAsked`): this control may be unmounted by the answer — the ⋯ menu
      // that holds it on a phone closes as the question opens — so the page owns the run and says what came of it.
      return $.emit(
        IslandEvents.RunAsked({
          title: `Land ${plural(where.ahead)} into ${where.base}?`,
          body: landBody(where),
          confirm: 'Land',
          operation: 'landing.enqueue',
          input: { source: 'thread', thread: $.model.thread },
        }),
      )
    },
    ToggledList: $ => $.evolve({ listed: !$.model.listed }),
    OpenedGraph: $ => $.emit(IslandEvents.OpenPanel({ kind: 'vcs-history', params: { threadId: $.model.thread } })),
    OpenedRevision: ($, { revision }) => $.emit(IslandEvents.OpenPanel({ kind: 'review', params: { threadId: $.model.thread, revision } })),
  },
} satisfies Omit<Parameters<typeof Def.make>[0], 'view'>

/**
 * The header's Land: what landing would bring and the one verb that does it, behind its confirmation, with how far the
 * workspace is behind its base. Behind with nothing to land, a chip that opens the VCS graph. Nothing at 0.
 */
export const WorkspaceChipNoDeps = Def.make({
  ...behavior,
  view: (h, model) => {
    const where = model.where
    if (where === null) return h.span.attr('data-workspace-chip', model.loaded ? 'none' : 'loading')
    const behindBase = `${plural(where.behind)} behind ${where.base}`
    if (where.ahead === 0)
      return where.behind === 0
        ? h.span.attr('data-workspace-chip', 'landed')
        : h.button
            .attr('type', 'button')
            .attr('id', 'workspace-behind')
            .attr('data-behind', String(where.behind))
            .attr('aria-label', `${behindBase}: open the VCS graph`)
            .attr('data-tip', `This thread's own workspace is ${behindBase}, with nothing to land. Open the VCS graph`)
            .attr('data-tip-side', 'bottom')
            .class(headerChip.outlined)
            .on('click', Message.OpenedGraph())
            .children(h.span.class(classes(headerChip.icon, landIcon, styles.behindIcon)).attr('aria-hidden', 'true'), `${where.behind} behind`)
    return h.span.class(styles.group).children(
      h.button
        .attr('type', 'button')
        .attr('id', 'workspace-land')
        .attr('data-land', String(where.ahead))
        .attr('aria-label', `Land ${plural(where.ahead)} into ${where.base}${where.behind === 0 ? '' : `, ${behindBase}`}`)
        .attr(
          'data-tip',
          `Land the ${plural(where.ahead)} of this thread's own workspace into ${where.base}${where.behind === 0 ? '' : `. It is ${behindBase}: landing rebases it first.`}`,
        )
        .attr('data-tip-side', 'bottom')
        .class(headerChip.outlined)
        .on('click', Message.ClickedLand())
        .children(
          h.span.class(headerChip.icon, landIcon).attr('aria-hidden', 'true'),
          h.span.class(headerChip.strong).children(`${where.ahead} to land`),
          where.behind === 0 ? [] : h.span.children(`· ${where.behind} behind`),
        ),
    )
  },
})

/**
 * The newest finished turn's offer (dshfiles' `LandPreview`): "2 revisions to land into main ⌄", which opens the
 * revisions in place, and Land, which asks the header's question. Once landed it says so, as dshfiles' integrated
 * marker does; a conflict stays visible under it with its next step.
 */
export const TurnLandNoDeps = Def.make({
  ...behavior,
  view: (h, model) => {
    const where = model.where
    if (where === null || where.ahead === 0) return h.span.attr('data-turn-land', model.loaded ? 'none' : 'loading')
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
            .on('click', Message.ClickedLand())
            .children('Land'),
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
      )
  },
})

const layers = [Load.layer] as const

/** The header's Land on Effect UI: its reads take this instance's thread (`local`), never a sibling island's. */
export const WorkspaceChip = WorkspaceChipNoDeps.pipe(Component.provide([...layers], { local: true }))

/** The turn's Land on Effect UI, with the header's layers: its own instance, the same reads and write. */
export const TurnLand = TurnLandNoDeps.pipe(Component.provide([...layers], { local: true }))

export default { component: WorkspaceChip, events: IslandEvents } satisfies IslandModule
