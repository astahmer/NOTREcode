import { Command, Component, Subscription, UiSchema } from '@effect/ui'
import { Html, HtmlCommand } from '@effect/ui/html'
import { Button } from '@effect/ui-kit'
import { css } from '@notrecode/design/css'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { changeSignals } from '@notrecode/web-plugin/change-signals'
import { KernelClient } from '@notrecode/web-plugin/client'
import { classes, inlineError, truncate } from '@notrecode/web-plugin/design'
import { describeError } from '@notrecode/web-plugin/errors'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { Link } from '@notrecode/web-plugin/link'
import { LiveRead } from '@notrecode/web-plugin/live-read'
import { pagePart } from '@notrecode/web-plugin/page-part'
import { ShareIntent } from '@notrecode/web-plugin/share-intent'
import { registryVersions, slotItems } from '@notrecode/web-plugin/slot-items'
import { statusDot } from '@notrecode/web-plugin/status-dot'
import { viewer } from '@notrecode/web-plugin/viewer'
import { Effect, Option, Schema, Stream } from 'effect'
import { workstreamLink, workstreamStart, workstreamUnlink } from '../contracts.ts'

/**
 * The Threads block of a task's sheet (Linear's linked issues and GitHub's Development box, for threads): every thread
 * linked to the task on one row, with who started it, whether it runs and who is in it now. A press opens it, the Share
 * icon (Share this thread…) opens it with its Share sheet, Remove takes it off the task and leaves an Undo in its place.
 * Below, Start a thread makes one on this task and opens it with the task's text as an unsent message; Link a thread
 * picks one that exists.
 *
 * Linking changes no one's access. What the rows add to the board's own titles is read by operation id, each on its own:
 * with members, participants, presence or runs off, that part is missing and the block still lists, starts and links.
 */

const ThreadPicker = pagePart('WorkThreadPicker', () => import('@notrecode/web-plugin/thread-picker').then(module => module.ThreadPicker))

const Linked = Schema.Struct({ id: Schema.String, title: Schema.String })
type Linked = typeof Linked.Type

const Props = Schema.Struct({
  /** The task's id and project, as `workstream.link` takes them. */
  id: Schema.String,
  root: Schema.String,
  /** The task's own words: the unsent message a started thread opens with. */
  text: Schema.String,
  threads: Schema.Array(Linked),
  /** Whether Start a thread is what the sheet offers first. */
  lead: Schema.Boolean,
})

const WorkThreadsEvents = UiSchema.TaggedEnum({
  Opened: { threadId: Schema.String, intent: Schema.Literals(['current', 'newTab', 'split']) },
  /** A thread was made on the task: open it with `text` in its message box, unsent. */
  Started: { threadId: Schema.String, text: Schema.String },
  /** The task's links changed: read the board again. */
  Changed: {},
})

const RunMark = Schema.Literals(['running', 'waiting'])

const WorkThreadsMessage = UiSchema.TaggedEnum({
  FactsRead: { owners: Schema.Record(Schema.String, Schema.String), shareable: Schema.Array(Schema.String) },
  RunsRead: { runs: Schema.Record(Schema.String, RunMark) },
  RegistryChanged: { version: Schema.Number },
  Pressed: { threadId: Schema.String, intent: Schema.Literals(['current', 'newTab', 'split']) },
  PressedShare: { threadId: Schema.String },
  ShareAsked: { threadId: Schema.String },
  PressedStart: {},
  Started: { threadId: Schema.String, title: Schema.String },
  PressedLink: {},
  ClosedPicker: {},
  Chosen: { threadId: Schema.String, title: Schema.String },
  Linked: { threadId: Schema.String, title: Schema.String },
  PressedUnlink: { threadId: Schema.String, title: Schema.String },
  Unlinked: {},
  UnlinkFailed: { threadId: Schema.String, message: Schema.String },
  PressedUndo: { threadId: Schema.String, title: Schema.String },
  Failed: { message: Schema.String },
  ShowedAll: {},
  Focused: {},
})

const Model = Schema.Struct({
  /** Every thread this sheet has shown, in the order it showed them, so a row keeps its place when it is unlinked. */
  seen: Schema.Array(Linked),
  /** Linked here since the board was read. */
  added: Schema.Array(Schema.String),
  /** Unlinked here: the row says so and offers Undo until the sheet closes. */
  removed: Schema.Array(Schema.String),
  owners: Schema.Record(Schema.String, Schema.String),
  shareable: Schema.Array(Schema.String),
  runs: Schema.Record(Schema.String, RunMark),
  registry: Schema.Number,
  picking: Schema.Boolean,
  busy: Schema.Literals(['', 'starting', 'linking']),
  all: Schema.Boolean,
  error: Schema.String,
})

const Def = Html.component({ name: 'WorkThreads', props: Props, model: Model, message: WorkThreadsMessage, events: WorkThreadsEvents })

const Threads = Schema.Struct({ threads: Schema.Array(Schema.Struct({ id: Schema.String, createdBy: Schema.Struct({ id: Schema.String }) })) })
const Profiles = Schema.Struct({ profiles: Schema.Array(Schema.Struct({ participant: Schema.String, name: Schema.String })) })
const Access = Schema.Struct({ mayShare: Schema.optionalKey(Schema.Boolean) })
const Runs = Schema.Array(Schema.Struct({ threadId: Schema.NullOr(Schema.String), state: Schema.String }))

/** Who started each thread, the person's own left out as the thread list leaves them out, and which of them the person may share. A read this server lacks or refuses leaves its part out. */
const readFacts = (ids: string) =>
  Stream.fromEffect(
    KernelClient.use(client => {
      const threads = ids.split(' ')
      const owners = Effect.gen(function* () {
        const read = yield* client.invokeById('threads.many', { threads }, { readOnly: true }).pipe(Effect.flatMap(Schema.decodeUnknownEffect(Threads)))
        const others = read.threads.filter(thread => !Option.contains(viewer.participant, thread.createdBy.id))
        if (others.length === 0) return {}
        const people = [...new Set(others.map(thread => thread.createdBy.id))]
        const { profiles } = yield* client
          .invokeById('participants.resolve', { ids: people }, { readOnly: true })
          .pipe(Effect.flatMap(Schema.decodeUnknownEffect(Profiles)))
        const names = new Map(profiles.map(profile => [profile.participant, profile.name]))

        return Object.fromEntries(
          others.flatMap(thread => {
            const name = names.get(thread.createdBy.id)
            return name === undefined ? [] : [[thread.id, name] as const]
          }),
        )
      }).pipe(Effect.orElseSucceed((): Record<string, string> => ({})))
      const shareable = Effect.forEach(
        threads,
        thread =>
          client.invokeById('threads.access', { thread }, { readOnly: true, maxAge: 10_000 }).pipe(
            Effect.flatMap(Schema.decodeUnknownEffect(Access)),
            Effect.map(access => (access.mayShare === true ? [thread] : [])),
            Effect.orElseSucceed((): ReadonlyArray<string> => []),
          ),
        { concurrency: 4 },
      )

      return Effect.all({ owners, shareable }, { concurrency: 2 })
    }).pipe(Effect.map(read => WorkThreadsMessage.FactsRead({ owners: read.owners, shareable: read.shareable.flat() }))),
  )

/** Which of the threads run a turn or wait for an answer, read again as runs start, park and settle. */
const followRuns = (ids: string) =>
  LiveRead.follow({
    changes: changeSignals({ watch: ['runs.watchLifecycle'] }),
    read: KernelClient.use(client =>
      client.invokeById('runs.list', { threadIds: ids.split(' '), states: ['running', 'parked'], limit: 1000 }, { readOnly: true }).pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(Runs)),
        Effect.map(runs => {
          const marks: Record<string, typeof RunMark.Type> = {}
          for (const run of runs) {
            if (run.threadId === null) continue
            // A thread that waits for an answer says so, whatever else it runs: that is the part a person can act on.
            if (run.state !== 'running') marks[run.threadId] = 'waiting'
            else marks[run.threadId] ??= 'running'
          }
          return WorkThreadsMessage.RunsRead({ runs: marks })
        }),
      ),
    ),
  })

const target = { id: Schema.String, root: Schema.String, threadId: Schema.String, title: Schema.String }

/** Makes one thread on the task (`workstream.start`); no agent starts. */
class StartThread extends Command.Service<StartThread>()('work-threads/StartThread', {
  args: { id: Schema.String, root: Schema.String },
  success: WorkThreadsMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ id, root }) =>
        client.invoke(workstreamStart, { nodes: [id], root }).pipe(
          Effect.match({
            onSuccess: started => WorkThreadsMessage.Started({ threadId: started.threadId, title: started.title }),
            onFailure: error => WorkThreadsMessage.Failed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

class LinkThread extends Command.Service<LinkThread>()('work-threads/LinkThread', { args: target, success: WorkThreadsMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ id, root, threadId, title }) =>
        client.invoke(workstreamLink, { threadId, nodes: [id], root }).pipe(
          Effect.match({
            onSuccess: () => WorkThreadsMessage.Linked({ threadId, title }),
            onFailure: error => WorkThreadsMessage.Failed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

class UnlinkThread extends Command.Service<UnlinkThread>()('work-threads/UnlinkThread', {
  args: { id: Schema.String, threadId: Schema.String },
  success: WorkThreadsMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ id, threadId }) =>
        client.invoke(workstreamUnlink, { threadId, nodes: [id] }).pipe(
          Effect.match({
            onSuccess: () => WorkThreadsMessage.Unlinked(),
            onFailure: error => WorkThreadsMessage.UnlinkFailed({ threadId, message: describeError(error) }),
          }),
        )
    }),
  )
}

class AskShare extends Command.Service<AskShare>()('work-threads/AskShare', { args: { threadId: Schema.String }, success: WorkThreadsMessage }) {
  static readonly layer = this.toLayer(Effect.succeed(({ threadId }) => ShareIntent.ask(threadId).pipe(Effect.as(WorkThreadsMessage.ShareAsked({ threadId })))))
}

/** The rows a sheet draws before its Show more: a task is rarely worked on by more threads. */
const firstRows = 8

const focusRing = { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '-2px' } as const

const styles = {
  block: css.class({ display: 'flex', flexDirection: 'column', gap: 0.75, minWidth: 0 }),
  title: css.class({ display: 'flex', alignItems: 'baseline', gap: 0.75, margin: 0, fontSize: 'sm', fontWeight: 'medium', color: 'fg' }),
  count: css.class({ color: 'fg-subtle', fontSize: 'xs', fontWeight: 'normal', fontVariantNumeric: 'tabular-nums' }),
  list: css.class({ margin: 0, padding: 0, listStyle: 'none', display: 'flex', flexDirection: 'column' }),
  row: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 0.5,
    minHeight: '32px',
    minWidth: 0,
    paddingInline: 1,
    marginInline: -1,
    borderRadius: 'sm',
    _hover: { backgroundColor: 'bg-hover' },
    phone: { minHeight: 'tap' },
  }),
  open: css.class({
    display: 'flex',
    alignItems: 'center',
    flex: '1 1 auto',
    gap: 0.75,
    minWidth: 0,
    minHeight: '32px',
    padding: 0,
    border: 'none',
    background: 'none',
    color: 'fg',
    font: 'inherit',
    fontSize: 'sm',
    textAlign: 'start',
    cursor: 'pointer',
    _focusVisible: focusRing,
    phone: { minHeight: 'tap' },
  }),
  mark: css.class({ display: 'inline-flex', flex: 'none', alignItems: 'center', justifyContent: 'center', width: '14px', color: 'fg-subtle' }),
  /** Title, then who and how it runs under it: a sheet is about 320 px wide, and on one line the name was cut to "own…". */
  words: css.class({ display: 'flex', flexDirection: 'column', flex: '1 1 auto', minWidth: 0, paddingBlock: 0.5 }),
  name: css.class({ minWidth: 0 }),
  meta: css.class({ minWidth: 0, color: 'fg-subtle', fontSize: 'xs' }),
  /**
   * Two squares a thumb may tell apart: the row's own 4 px between them, and 4 more after Share, so Share and Unlink stay
   * 8 px apart where a phone draws both at 44 px. Two presses that close together are otherwise one wrong press. In px
   * because the preset binds no token to these margins, as `unlink`'s own margin is.
   */
  share: css.class({ marginInlineEnd: '4px' }),
  /** The icon, not its square, ends on the line the sheet's badges end on. */
  unlink: css.class({ marginInlineEnd: '-7px', phone: { marginInlineEnd: '-15px' } }),
  gone: css.class({ flex: '1 1 auto', minWidth: 0, color: 'fg-subtle', fontSize: 'sm' }),
  empty: css.class({ margin: 0, fontSize: 'sm', color: 'fg-subtle' }),
  actions: css.class({ display: 'flex', flexWrap: 'wrap', gap: 0.75 }),
  more: css.class({ alignSelf: 'flex-start' }),
}

const runWords = { running: 'Running', waiting: 'Waiting for an answer' } as const

/** The threads to draw: the ones the board names and the ones linked here, each where the sheet first showed it. */
const rowsOf = (threads: ReadonlyArray<Linked>, model: typeof Model.Type): ReadonlyArray<Linked> => {
  const shown = new Set([...threads.map(thread => thread.id), ...model.added, ...model.removed])
  const seen = new Set(model.seen.map(thread => thread.id))
  return [...model.seen.filter(thread => shown.has(thread.id)), ...threads.filter(thread => !seen.has(thread.id))]
}

/** `rows` with `thread`, at its place when it is there already. */
const withThread = (rows: ReadonlyArray<Linked>, thread: Linked) => (rows.some(each => each.id === thread.id) ? rows : [...rows, thread])

const undoRef = (threadId: string) => Html.ref(`WorkThreadUndo-${threadId}`, 'button')
const openRef = (threadId: string) => Html.ref(`WorkThreadOpen-${threadId}`, 'button')
const linkRef = Html.ref('WorkThreadLink', 'button')
const focusUndo = (threadId: string) => HtmlCommand.focus(undoRef(threadId), () => WorkThreadsMessage.Focused())
const focusOpen = (threadId: string) => HtmlCommand.focus(openRef(threadId), () => WorkThreadsMessage.Focused())
const focusLink = () => HtmlCommand.focus(linkRef, () => WorkThreadsMessage.Focused())

const WorkThreadsNoDeps = Def.make({
  init: $ =>
    $.set({
      seen: $.props.threads,
      added: [],
      removed: [],
      owners: {},
      shareable: [],
      runs: {},
      registry: 0,
      picking: false,
      busy: '',
      all: false,
      error: '',
    }),
  subscriptions: $ => {
    const ids = rowsOf($.props.threads, $.model)
      .slice(0, $.model.all ? 100 : firstRows)
      .map(thread => thread.id)
      .join(' ')
    return [
      // The faces are another plugin's slot item: they are drawn once its code is registered.
      Subscription.make('registry', registryVersions.pipe(Stream.map(version => WorkThreadsMessage.RegistryChanged({ version })))),
      ...(ids === '' ? [] : [Subscription.make('facts', ids, readFacts), Subscription.make('runs', ids, followRuns)]),
    ]
  },
  update: {
    FactsRead: ($, { owners, shareable }) => $.evolve({ owners, shareable }),
    RunsRead: ($, { runs }) => $.evolve({ runs }),
    RegistryChanged: ($, { version }) => $.evolve({ registry: version }),
    Pressed: ($, { threadId, intent }) => $.emit(WorkThreadsEvents.Opened({ threadId, intent })),
    PressedShare: ($, { threadId }) => $.run(AskShare.make({ threadId })),
    ShareAsked: ($, { threadId }) => $.emit(WorkThreadsEvents.Opened({ threadId, intent: 'current' })),
    PressedStart: $ => ($.model.busy === '' ? $.evolve({ busy: 'starting', error: '' }).run(StartThread.make({ id: $.props.id, root: $.props.root })) : $),
    Started: ($, { threadId, title }) =>
      $.evolve({ busy: '', added: [...$.model.added, threadId], seen: withThread($.model.seen, { id: threadId, title }) }).emit(
        WorkThreadsEvents.Started({ threadId, text: $.props.text }),
        WorkThreadsEvents.Changed(),
      ),
    PressedLink: $ => $.evolve({ picking: true, error: '' }),
    ClosedPicker: $ => $.evolve({ picking: false }).run(focusLink()),
    Chosen: ($, { threadId, title }) =>
      $.evolve({ picking: false, busy: 'linking' }).run(LinkThread.make({ id: $.props.id, root: $.props.root, threadId, title })),
    Linked: ($, { threadId, title }) =>
      $.evolve({
        busy: '',
        added: [...$.model.added.filter(id => id !== threadId), threadId],
        removed: $.model.removed.filter(id => id !== threadId),
        seen: withThread($.model.seen, { id: threadId, title }),
        // The row just linked is the last one: it never hides behind Show more.
        all: $.model.all || !$.model.seen.slice(0, firstRows).some(thread => thread.id === threadId),
      })
        .run(focusOpen(threadId))
        .emit(WorkThreadsEvents.Changed()),
    PressedUnlink: ($, { threadId, title }) =>
      $.evolve({
        error: '',
        removed: [...$.model.removed, threadId],
        added: $.model.added.filter(id => id !== threadId),
        seen: withThread($.model.seen, { id: threadId, title }),
      }).run(UnlinkThread.make({ id: $.props.id, threadId }), focusUndo(threadId)),
    Unlinked: $ => $.emit(WorkThreadsEvents.Changed()),
    UnlinkFailed: ($, { threadId, message }) =>
      $.evolve({ error: message, removed: $.model.removed.filter(id => id !== threadId), added: [...$.model.added, threadId] }),
    PressedUndo: ($, { threadId, title }) =>
      $.evolve({ busy: 'linking', error: '' }).run(LinkThread.make({ id: $.props.id, root: $.props.root, threadId, title })),
    Failed: ($, { message }) => $.evolve({ busy: '', error: message }),
    ShowedAll: $ => $.evolve({ all: true }),
    Focused: $ => $,
  },
  view: (h, model) => {
    const rows = rowsOf(h.props.threads, model)
    const drawn = model.all ? rows : rows.slice(0, firstRows)
    const linked = rows.filter(thread => !model.removed.includes(thread.id))
    const busy = model.busy !== ''
    const threadRow = (thread: Linked) => {
      const title = thread.title === '' ? 'Untitled thread' : thread.title
      if (model.removed.includes(thread.id))
        return h.li
          .key(thread.id)
          .attr('data-work-linked-removed', thread.id)
          .class(styles.row)
          .children(
            h.span.attr('role', 'status').class(classes(styles.gone, truncate)).children(`Removed ${title}`),
            Button(h, { props: { type: 'button', disabled: busy }, onPress: WorkThreadsMessage.PressedUndo({ threadId: thread.id, title: thread.title }) })
              .ref(undoRef(thread.id))
              .attr('data-work-linked-undo', thread.id)
              .attr('aria-label', `Undo, link ${title} again`)
              .class(buttonClasses.ghostSm)
              .children('Undo'),
          )
      const run = model.runs[thread.id]
      const meta = [model.owners[thread.id], run === undefined ? undefined : runWords[run]].filter(word => word !== undefined).join(' · ')
      return h.li
        .key(thread.id)
        .attr('data-work-linked', thread.id)
        .class(styles.row)
        .children(
          Link.on(h.button.attr('type', 'button').ref(openRef(thread.id)).attr('data-work-linked-open', thread.id).attr('data-tip', title).class(styles.open), {
            as: 'button',
            activate: intent => WorkThreadsMessage.Pressed({ threadId: thread.id, intent }),
          }).children(
            h.span
              .attr('aria-hidden', 'true')
              .class(styles.mark)
              .children(h.span.class(run === undefined ? iconMasks.chat : run === 'running' ? statusDot.live : statusDot.warning)),
            h.span.class(styles.words).children(
              h.span.class(classes(styles.name, truncate)).children(title),
              meta === ''
                ? []
                : h.span
                    .attr('data-work-linked-meta', run ?? 'idle')
                    .class(classes(styles.meta, truncate))
                    .children(meta),
            ),
          ),
          // Presence's own faces, as the thread list draws them: at most three and a count, nothing with presence off.
          ...slotItems(h, {
            slot: 'thread.row.badges',
            only: 'presence.row-avatars',
            params: { threadId: thread.id, inPanel: 'false', selected: 'false' },
            key: `faces:${thread.id}`,
            inline: true,
          }),
          // The same square as the × beside it, wearing the glyph both Share chips in a thread header draw: the words
          // were a second bold thing on every row, and the title takes the width they left.
          model.shareable.includes(thread.id)
            ? h.button
                .key('share')
                .attr('type', 'button')
                .attr('data-work-linked-share', thread.id)
                .attr('aria-label', 'Share this thread…')
                .attr('data-tip', 'Share this thread…')
                .class(classes(buttonClasses.iconSm, styles.share))
                .on('click', WorkThreadsMessage.PressedShare({ threadId: thread.id }))
                .children(h.span.attr('aria-hidden', 'true').class(iconMasks.users))
            : [],
          h.button
            .key('unlink')
            .attr('type', 'button')
            .attr('data-work-linked-unlink', thread.id)
            .attr('aria-label', `Remove ${title}`)
            .attr('data-tip', 'Remove')
            .class(classes(buttonClasses.iconSm, styles.unlink))
            .on('click', WorkThreadsMessage.PressedUnlink({ threadId: thread.id, title: thread.title }))
            .children(h.span.attr('aria-hidden', 'true').class(iconMasks.close)),
        )
    }
    return h.div
      .attr('data-work-threads', String(linked.length))
      .class(styles.block)
      .children(
        h.h3.class(styles.title).children('Threads', linked.length === 0 ? [] : h.span.class(styles.count).children(String(linked.length))),
        rows.length === 0
          ? h.p.attr('data-work-threads-empty', '').class(styles.empty).children('No thread works on this yet')
          : h.ul.class(styles.list).children(...drawn.map(threadRow)),
        drawn.length < rows.length
          ? h.button
              .attr('type', 'button')
              .attr('data-work-threads-more', '')
              .class(classes(buttonClasses.ghostSm, styles.more))
              .on('click', WorkThreadsMessage.ShowedAll())
              .children(`Show ${String(rows.length - drawn.length)} more`)
          : [],
        model.error === '' ? [] : h.p.attr('role', 'alert').class(inlineError).children(model.error),
        h.div.class(styles.actions).children(
          Button(h, { props: { type: 'button', disabled: busy }, onPress: WorkThreadsMessage.PressedStart() })
            .attr('data-work-threads-action', 'start')
            .class(h.props.lead && linked.length === 0 ? buttonClasses.primarySm : buttonClasses.secondarySm)
            .children(model.busy === 'starting' ? 'Starting…' : 'Start a thread'),
          Button(h, { props: { type: 'button', disabled: busy }, onPress: WorkThreadsMessage.PressedLink() })
            .ref(linkRef)
            .attr('data-work-threads-action', 'link')
            .class(buttonClasses.ghostSm)
            .children(model.busy === 'linking' ? 'Linking…' : 'Link a thread…'),
        ),
        model.picking
          ? ThreadPicker(h, {
              key: 'picker',
              props: {
                id: `work-${h.props.id}`,
                title: 'Link a thread',
                note: 'Linking shares nothing. If you invite people later, they can read its earlier messages.',
                empty: 'No other thread to link',
                from: 'threads.list',
                without: linked.map(thread => thread.id),
              },
              onEmit: {
                Chosen: ({ threadId, title }) => WorkThreadsMessage.Chosen({ threadId, title }),
                Closed: () => WorkThreadsMessage.ClosedPicker(),
              },
            })
          : [],
      )
  },
})

export const WorkThreads = WorkThreadsNoDeps.pipe(Component.provide([StartThread.layer, LinkThread.layer, UnlinkThread.layer, AskShare.layer], { local: true }))
