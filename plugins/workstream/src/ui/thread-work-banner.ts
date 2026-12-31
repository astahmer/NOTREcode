import { Command, Component, Subscription, UiSchema } from '@effect/ui'
import { agentEvents, isAgentProgress } from '@notrecode/agent-loop/contracts'
import { InlineMarkdown } from '@notrecode/web-plugin/markdown'
import { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { changeEvents } from '@notrecode/web-plugin/change-signals'
import { isNotExposed, KernelClient } from '@notrecode/web-plugin/client'
import { classes, inlineError, phoneTargets } from '@notrecode/web-plugin/design'
import { describeError } from '@notrecode/web-plugin/errors'
import { groupHeading, groupHeadingToggle } from '@notrecode/web-plugin/group-heading'
import { stackBanner, stackCard, stackIcons, stackReadable, stackRow, stackText } from '@notrecode/web-plugin/stack-card'
import { StripFold } from '@notrecode/web-plugin/strip-fold'
import { threadStarts } from '@notrecode/web-plugin/thread-starts'
import { PageVisibility } from '@notrecode/web-plugin/visibility'
import { Effect, Schema, Stream } from 'effect'
import { type BoardRow, workstreamAsksClose, workstreamBoard } from '../contracts.ts'

/**
 * The thread's work in the stack above the composer (owner 2026-12-17, the triggers banner's twin): the items and asks
 * this thread works on, from the same `workstream.board` read as the context column's card. Folded it is one line: how
 * many rows stand in each stage, in words (`124 in progress · 104 built · 21 landed`), and the first one still open;
 * a press unfolds the stages, each over its own rows (`group-heading.ts`), In progress open and the others folded as
 * `StripFold` remembers them, and a row opens the Workstreams panel on it. An ask still open beside it carries a
 * Decline: the relay captures each bullet of an owner message, and the owner turns down a wrong capture in one press.
 * A thread with no linked work draws nothing.
 *
 * It reads again within 5 s of a tool call or the end of a turn of the thread, and every 30 s while a row is
 * still open: a landing happens outside the thread and announces nothing here.
 */

const Row = Schema.Struct({
  key: Schema.String,
  project: Schema.String,
  id: Schema.String,
  title: Schema.String,
  stage: Schema.String,
  stageText: Schema.String,
  /** An ask captured from a relayed owner message that nobody confirmed yet: the owner declines a wrong one here. */
  proposed: Schema.Boolean,
})

export const ThreadWorkBannerMessage = UiSchema.TaggedEnum({
  Started: { threadId: Schema.String },
  Loaded: { rows: Schema.Array(Row) },
  Failed: { message: Schema.String },
  Refresh: {},
  ToggledOpen: {},
  ToggledGroup: { stage: Schema.String },
  ShowedMore: { stage: Schema.String },
  Opened: { key: Schema.String },
  Declined: { project: Schema.String, id: Schema.String },
})
const Model = Schema.Struct({
  threadId: Schema.String,
  rows: Schema.Array(Row),
  error: Schema.String,
  open: Schema.Boolean,
  /** Each stage's group: open or folded, as the person left it on this thread (In progress starts open). */
  groups: Schema.Record(Schema.String, Schema.Boolean),
  /** The groups a person asked for more rows of. */
  more: Schema.Array(Schema.String),
})

const finished = new Set(['landed', 'closed'])

/** The stages in the order the line groups them: what runs first, what is finished last. */
const stageOrder = ['in-progress', 'queued', 'built', 'landed', 'closed'] as const
type Stage = (typeof stageOrder)[number]
const stageWords = { 'in-progress': 'In progress', queued: 'Queued', built: 'Built', landed: 'Landed', closed: 'Closed' } as const satisfies Record<
  Stage,
  string
>
/** A stage's word, and a stage the board names but this line does not know stands as its own name. */
const wordOf = (stage: string) => {
  if (!Object.hasOwn(stageWords, stage)) return stage
  // SAFETY: `Object.hasOwn` above proves the name is one of `stageWords`' keys, so the lookup cannot miss.
  return stageWords[stage as Stage]
}
/** The one group that starts open: what runs is what the person looks for. */
const startsOpen = 'in-progress'
/** A group draws its first rows, then says how many are left (the Workstreams panel's own cap). */
const groupCap = 12

const placesOf = (threadId: string) => [{ panel: '', thread: threadId }]

/** Each group's fold when the line mounts: the person's press on this thread, else In progress open and the rest folded. */
const groupsOf = (threadId: string) =>
  Object.fromEntries(stageOrder.map(stage => [stage, StripFold.mountGroup('workstream', placesOf(threadId), stage, stage === startsOpen)]))

export class StartThreadWork extends Command.Service<StartThreadWork>()('thread-work-banner/Start', {
  args: {},
  success: ThreadWorkBannerMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const threadId = (yield* IslandParams).threadId ?? ''

      return () => Effect.succeed(ThreadWorkBannerMessage.Started({ threadId }))
    }),
  )
}

const rowOf = (row: BoardRow): typeof Row.Type => ({
  key: row.key,
  project: row.project,
  id: row.id,
  title: row.title,
  stage: row.stage,
  stageText: row.stageText,
  proposed: row.kind === 'ask' && row.state === 'open',
})

/** The thread's rows, without the changelog: it is most of the board's answer and the banner draws none of it. */
export const loadThreadWork = (client: KernelClient['Service'], threadId: string) =>
  client.invoke(workstreamBoard, { threadId, changelog: false }).pipe(
    Effect.map(board => ThreadWorkBannerMessage.Loaded({ rows: board.rows.map(rowOf) })),
    Effect.catch(error =>
      Effect.succeed(
        isNotExposed(error)
          ? ThreadWorkBannerMessage.Loaded({ rows: [] })
          : ThreadWorkBannerMessage.Failed({ message: `Could not read the thread's work: ${describeError(error)}` }),
      ),
    ),
  )

export class LoadThreadWork extends Command.Service<LoadThreadWork>()('thread-work-banner/Load', {
  args: { threadId: Schema.String },
  success: ThreadWorkBannerMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ threadId }) => loadThreadWork(client, threadId)
    }),
  )
}

/**
 * A tool call that ended (a link, a capture, a commit) or a turn that finished: one read for every five seconds of them.
 * A read runs jj on the server, so a busy thread must not ask for one per call; the first event of a group starts its
 * five seconds, so a thread that never pauses is still read. It follows the thread's events as its page does, on one
 * request: asked in its own way, the server sent each event of a turn twice.
 */
export const threadWorkChanges = (threadId: string) =>
  changeEvents({
    watch: [
      client =>
        Stream.unwrap(Effect.map(threadStarts.reading(threadId), options => client.stream(agentEvents, { threadId }, options))).pipe(
          Stream.filter(isAgentProgress),
          Stream.filter(delivery => delivery.event._tag === 'ToolFinished' || delivery.event._tag === 'TurnFinished'),
        ),
    ],
  }).pipe(
    Stream.groupedWithin(Number.MAX_SAFE_INTEGER, '5 seconds'),
    Stream.map(() => ThreadWorkBannerMessage.Refresh()),
  )

const every30s = PageVisibility.rereads('30 seconds').pipe(Stream.map(() => ThreadWorkBannerMessage.Refresh()))

/** The owner's one-click decline of an ask captured by mistake, then the thread's rows again. */
export class DeclineAsk extends Command.Service<DeclineAsk>()('thread-work-banner/Decline', {
  args: { threadId: Schema.String, project: Schema.String, id: Schema.String },
  success: ThreadWorkBannerMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ threadId, project, id }) =>
        client.invoke(workstreamAsksClose, { root: project, id, state: 'declined', words: 'Not an ask', by: 'owner', apply: true }).pipe(
          Effect.andThen(loadThreadWork(client, threadId)),
          Effect.catch(error => Effect.succeed(ThreadWorkBannerMessage.Failed({ message: `The ask was not declined: ${describeError(error)}` }))),
        )
    }),
  )
}

const styles = {
  row: css.class({
    display: 'flex',
    alignItems: 'center',
    paddingInline: 1.5,
    // In the thread's open list every row starts on one edge, past the columns of the fold and the mark.
    '[data-part="thread-status"][data-open]:not(:has([data-dock-approval])) &': { paddingInlineStart: '40px' },
  }),
  open: css.class({
    display: 'flex',
    flex: 1,
    alignItems: 'center',
    gap: 1,
    minWidth: 0,
    minHeight: '32px',
    padding: 0,
    border: 0,
    backgroundColor: 'transparent',
    color: 'fg-muted',
    font: 'inherit',
    fontSize: 'sm',
    textAlign: 'start',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover', color: 'fg' },
  }),
  /** A phone keeps the count's first two parts; the rest would push the line's next title off it. */
  laterCount: css.class({ phone: { display: 'none' } }),
  /** A group's way past its cap: one quiet line under its rows. */
  more: css.class({
    alignSelf: 'flex-start',
    minHeight: '28px',
    marginInlineStart: '12px',
    paddingInline: 1,
    border: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg-subtle',
    font: 'inherit',
    fontSize: 'xs',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover', color: 'fg' },
    phone: { minHeight: 'tap' },
  }),
}

const Def = Html.component({ name: 'ThreadWorkBanner', model: Model, message: ThreadWorkBannerMessage, events: IslandEvents })

export const ThreadWorkBannerNoDeps = Def.make({
  init: $ => $.set({ threadId: '', rows: [], error: '', open: false, groups: {}, more: [] }).run(StartThreadWork.make()),
  subscriptions: ({ model }) => [
    model.threadId === '' ? false : Subscription.make('changes', model.threadId, threadWorkChanges),
    model.rows.some(row => !finished.has(row.stage)) ? Subscription.make('tick', every30s) : false,
  ],
  update: {
    Started: ($, { threadId }) =>
      threadId === '' ? $.evolve({ threadId }) : $.evolve({ threadId, groups: groupsOf(threadId) }).run(LoadThreadWork.make({ threadId })),
    Loaded: ($, { rows }) => $.evolve({ rows, error: '' }),
    Failed: ($, { message }) => $.evolve({ error: message }),
    Refresh: $ => $.run(LoadThreadWork.make({ threadId: $.model.threadId })),
    ToggledOpen: $ => $.evolve({ open: !$.model.open }),
    ToggledGroup: ($, { stage }) => {
      const open = !($.model.groups[stage] ?? stage === startsOpen)
      StripFold.pressGroup('workstream', placesOf($.model.threadId), stage, open)
      return $.evolve({ groups: { ...$.model.groups, [stage]: open } })
    },
    ShowedMore: ($, { stage }) => ($.model.more.includes(stage) ? $ : $.evolve({ more: [...$.model.more, stage] })),
    Opened: ($, { key }) => $.emit(IslandEvents.OpenPanel({ kind: 'workstream.work', params: { thread: $.model.threadId, item: key } })),
    Declined: ($, { project, id }) => $.run(DeclineAsk.make({ threadId: $.model.threadId, project, id })),
  },
  view: (h, model) => {
    if (model.rows.length === 0 && model.error === '') return h.div.attr('data-part', 'thread-work').attr('hidden', '')
    // Only the stages this thread stands in, in the order the board reads them.
    const stages = stageOrder.filter(stage => model.rows.some(row => row.stage === stage))
    const next = model.rows.find(row => !finished.has(row.stage))
    /** What a row still says under its heading: a queue place, a stopped landing, what the person owes it. */
    const detailOf = (row: typeof Row.Type) => {
      const prefix = `${wordOf(row.stage)} · `
      return row.stageText.startsWith(prefix) ? row.stageText.slice(prefix.length) : ''
    }
    const inStage = (stage: string) => model.rows.filter(row => row.stage === stage)
    const workRow = (row: typeof Row.Type) =>
      h.div
        .key(row.key)
        .class(styles.row)
        .children(
          h.button
            .attr('type', 'button')
            .class(classes(styles.open, phoneTargets))
            .attr('data-thread-work-row', row.key)
            .on('click', ThreadWorkBannerMessage.Opened({ key: row.key }))
            .children(
              h.span
                .class(classes(stackBanner.title, stackText))
                .attrs(stackReadable(row.title))
                .children(...InlineMarkdown(h, row.title)),
              detailOf(row) !== '' && h.span.class(stackBanner.meta).children(detailOf(row)),
            ),
          row.proposed &&
            h.button
              .attr('type', 'button')
              .class(classes(stackBanner.action, phoneTargets))
              .attr('data-thread-work-decline', row.key)
              .attr('aria-label', `Decline: ${row.title}`)
              .on('click', ThreadWorkBannerMessage.Declined({ project: row.project, id: row.id }))
              .children('Decline'),
        )
    const group = (stage: string) => {
      const rows = inStage(stage)
      const open = model.groups[stage] ?? stage === startsOpen
      const shown = model.more.includes(stage) || rows.length <= groupCap ? rows : rows.slice(0, groupCap)
      return h.div
        .key(stage)
        .attr('data-part', 'thread-work-group')
        .attr('data-stage', stage)
        .children(
          h.h4.class(groupHeading.head).children(
            groupHeadingToggle(h, {
              listId: 'thread-work',
              group: stage,
              label: wordOf(stage),
              count: rows.length,
              open,
              onToggle: ThreadWorkBannerMessage.ToggledGroup({ stage }),
            }),
          ),
          open && h.div.attr('data-part', 'thread-work-group-rows').children(...shown.map(workRow)),
          open &&
            rows.length > shown.length &&
            h.button
              .attr('type', 'button')
              .attr('data-thread-work-more', stage)
              .class(classes(styles.more, phoneTargets))
              .on('click', ThreadWorkBannerMessage.ShowedMore({ stage }))
              .children(`Show ${String(rows.length - shown.length)} more`),
        )
    }
    return h.div
      .class(classes(stackCard, stackBanner.card))
      .attr('data-part', 'thread-work')
      .attr('aria-label', 'Workstream')
      .children(
        h.div
          .class(classes(stackRow.line, phoneTargets))
          .attr('data-row-fold', '')
          .children(
            h.button
              .attr('type', 'button')
              .class(stackBanner.fold)
              .attr('data-thread-work-action', 'toggle')
              .attr('aria-expanded', model.open ? 'true' : 'false')
              .on('click', ThreadWorkBannerMessage.ToggledOpen())
              .children(
                h.span
                  .class(classes(stackIcons.chevron, stackBanner.chevron))
                  .attr('data-part', 'work-chevron')
                  .attr('data-banner-chevron', '')
                  .attr('aria-hidden', 'true'),
                h.span.class(stackRow.word).attr('data-banner-title', '').children('Workstream'),
                // The line's own count, in words: the stage's rows, in the order a board reads them. A phone keeps the
                // first two parts, which are what runs and what comes next.
                h.span
                  .class(stackBanner.count)
                  .attr('data-part', 'thread-work-count')
                  .children(
                    ...stages.map((stage, index) =>
                      h.span
                        .key(stage)
                        .class(index < 2 ? '' : styles.laterCount)
                        .children(`${index === 0 ? '' : ' · '}${String(inStage(stage).length)} ${wordOf(stage).toLowerCase()}`),
                    ),
                  ),
                !model.open &&
                  next !== undefined &&
                  h.span.class(classes(stackBanner.title, stackText)).attr('data-part', 'thread-work-next').children(next.title),
                !model.open && next !== undefined && detailOf(next) !== '' && h.span.class(stackBanner.meta).children(detailOf(next)),
              ),
          ),
        model.open && h.div.class(stackBanner.rows).children(...stages.map(group)),
        model.error !== '' && h.p.class(inlineError).attr('role', 'alert').children(model.error),
      )
  },
})

export const ThreadWorkBanner = ThreadWorkBannerNoDeps.pipe(Component.provide([StartThreadWork.layer, LoadThreadWork.layer, DeclineAsk.layer], { local: true }))

export default { component: ThreadWorkBanner, events: IslandEvents } satisfies IslandModule
