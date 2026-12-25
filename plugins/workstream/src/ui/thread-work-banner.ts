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
import { stackBanner, stackCard, stackIcons, stackReadable, stackRow, stackText } from '@notrecode/web-plugin/stack-card'
import { threadStarts } from '@notrecode/web-plugin/thread-starts'
import { Effect, Schema, Stream } from 'effect'
import { type BoardRow, workstreamAsksClose, workstreamBoard } from '../contracts.ts'

/**
 * The thread's work in the stack above the composer (owner 2026-12-17, the automations banner's twin): the items and asks
 * this thread works on, from the same `workstream.board` read as the context column's card. Folded it is one line: how
 * many landed of how many, and the first one still open with its stage; a press unfolds every row, and a row opens the
 * Workstreams panel on it. An ask still open beside it carries a Decline: the relay captures each bullet of an owner
 * message, and the owner turns down a wrong capture in one press. A thread with no linked work draws nothing.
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
  Opened: { key: Schema.String },
  Declined: { project: Schema.String, id: Schema.String },
})
const Model = Schema.Struct({ threadId: Schema.String, rows: Schema.Array(Row), error: Schema.String, open: Schema.Boolean })

const finished = new Set(['landed', 'closed'])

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

const every30s = Stream.tick('30 seconds').pipe(
  Stream.drop(1),
  Stream.filter(() => globalThis.document?.visibilityState !== 'hidden'),
  Stream.map(() => ThreadWorkBannerMessage.Refresh()),
)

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
}

const Def = Html.component({ name: 'ThreadWorkBanner', model: Model, message: ThreadWorkBannerMessage, events: IslandEvents })

export const ThreadWorkBannerNoDeps = Def.make({
  init: $ => $.set({ threadId: '', rows: [], error: '', open: false }).run(StartThreadWork.make()),
  subscriptions: ({ model }) => [
    model.threadId === '' ? false : Subscription.make('changes', model.threadId, threadWorkChanges),
    model.rows.some(row => !finished.has(row.stage)) ? Subscription.make('tick', every30s) : false,
  ],
  update: {
    Started: ($, { threadId }) => (threadId === '' ? $.evolve({ threadId }) : $.evolve({ threadId }).run(LoadThreadWork.make({ threadId }))),
    Loaded: ($, { rows }) => $.evolve({ rows, error: '' }),
    Failed: ($, { message }) => $.evolve({ error: message }),
    Refresh: $ => $.run(LoadThreadWork.make({ threadId: $.model.threadId })),
    ToggledOpen: $ => $.evolve({ open: !$.model.open }),
    Opened: ($, { key }) => $.emit(IslandEvents.OpenPanel({ kind: 'workstream.work', params: { thread: $.model.threadId, item: key } })),
    Declined: ($, { project, id }) => $.run(DeclineAsk.make({ threadId: $.model.threadId, project, id })),
  },
  view: (h, model) => {
    if (model.rows.length === 0 && model.error === '') return h.div.attr('data-part', 'thread-work').attr('hidden', '')
    const landed = model.rows.filter(row => finished.has(row.stage)).length
    const next = model.rows.find(row => !finished.has(row.stage))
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
              h.span.class(stackBanner.meta).children(row.stageText),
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
                h.span
                  .class(stackBanner.count)
                  .attr('data-part', 'thread-work-count')
                  .children(`${String(landed)}/${String(model.rows.length)}`),
                !model.open &&
                  next !== undefined &&
                  h.span.class(classes(stackBanner.title, stackText)).attr('data-part', 'thread-work-next').children(next.title),
                !model.open && next !== undefined && h.span.class(stackBanner.meta).children(next.stageText),
              ),
          ),
        model.open && h.div.class(stackBanner.rows).children(...model.rows.map(workRow)),
        model.error !== '' && h.p.class(inlineError).attr('role', 'alert').children(model.error),
      )
  },
})

export const ThreadWorkBanner = ThreadWorkBannerNoDeps.pipe(Component.provide([StartThreadWork.layer, LoadThreadWork.layer, DeclineAsk.layer], { local: true }))

export default { component: ThreadWorkBanner, events: IslandEvents } satisfies IslandModule
