import { Command, Component, Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { KernelClient } from '@notrecode/web-plugin/client'
import { changeEvents } from '@notrecode/web-plugin/change-signals'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { classes, inlineError, phoneTargets } from '@notrecode/web-plugin/design'
import { describeError } from '@notrecode/web-plugin/errors'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { watchOf } from '@notrecode/web-plugin/followed-watch'
import { LiveRead } from '@notrecode/web-plugin/live-read'
import { LiveTrouble } from '@notrecode/web-plugin/live-trouble'
import { stackBanner, stackCard, stackIcons, stackReadable, stackRow, stackText } from '@notrecode/web-plugin/stack-card'
import { staleLine } from '@notrecode/web-plugin/stale-line'
import { StripFold } from '@notrecode/web-plugin/strip-fold'
import { Effect, Schema, Stream } from 'effect'
import { triggersDisable, triggersEnable, triggersRunNow, triggersList, triggersWatch, wakeMe } from '../contracts.ts'

/**
 * The thread's automations, the triggers plugin's slot item of `thread.composer.dock` (DSH's thread automations), under
 * the goal (200) and above the queue: every trigger armed for this thread (`triggers.list`, enabled only), reminders and
 * recurring prompts alike. Each row says what will happen (its own prompt, or the trigger's title) and when it next
 * fires (`nextText`, falling back to the source's own description), with how often it fired, Run now (`triggers.runNow`)
 * and Cancel (`triggers.disable`). + Remind arms another wake-up (`wake.me` on a timer: 30 minutes, 2 hours, tomorrow)
 * and reads the list again, as does one armed, fired or cancelled anywhere else (`triggers.watch`) and a connection that
 * is back; the palette's `page.triggers.remind` and `notre wake` arm the same. Nothing armed draws nothing. Folded (owner 2026-12-17: the rows took too much of the stack) it is one line: how many, and the one that
 * fires next; a press unfolds every row with its actions.
 *
 * Archiving a thread turns its automations off. They stay listed here: while the thread is archived the line says so,
 * and once it is restored each has Turn on (`triggers.enable`) and Dismiss, with one button for all of them on the line. Every
 * Turn on is the banners' grey button, and what ends a line (+, Cancel, Dismiss) is a quiet icon in one column.
 * None comes back by itself, because a timer that passed meanwhile would fire at once.
 */

const Reminder = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  nextAt: Schema.NullOr(Schema.Number),
  nextText: Schema.NullOr(Schema.String),
  summary: Schema.String,
  fires: Schema.Number,
})

const reminderOf = (trigger: {
  readonly id: string
  readonly title: string
  readonly nextAt: number | null
  readonly nextText: string | null
  readonly summary: string
  readonly fires: number
}): typeof Reminder.Type => ({
  id: trigger.id,
  title: trigger.title,
  nextAt: trigger.nextAt,
  nextText: trigger.nextText,
  summary: trigger.summary,
  fires: trigger.fires,
})

/** Whether the thread is archived, through `threads.get`: the threads plugin stays an optional peer. */
const ThreadArchived = Schema.Struct({ archivedAt: Schema.NullOr(Schema.Number) })

const After = Schema.Literals(['30m', '2h', '1d'])

const Off = {
  /** What archiving the thread turned off. */
  off: Schema.Array(Reminder),
  /** Still archived: nothing can be turned on yet. */
  archived: Schema.Boolean,
}

export const ThreadRemindersMessage = UiSchema.TaggedEnum({
  /** The slot's thread and the tab that draws the item, read from the island's params once it mounts. */
  Started: { threadId: Schema.String, panel: Schema.String },
  Loaded: { reminders: Schema.Array(Reminder), ...Off },
  /** The person's own action (Run now, Cancel, + Remind) is done: the list is read at once. */
  Acted: {},
  /** Run now, Cancel or + Remind was refused. */
  Failed: { message: Schema.String },
  /** The list's reads have failed for a while, or answer again. */
  TroubleChanged: { state: Schema.Literals(['none', 'waits', 'reads']) },
  AskedAgain: {},
  /** The line's Retry was passed on; the read that follows brings the list. */
  Asked: {},
  Cancelled: { id: Schema.String },
  RanNow: { id: Schema.String },
  /** Turn on, for one automation archiving turned off, or for all of them. */
  TurnedOn: { ids: Schema.Array(Schema.String) },
  ToggledRemind: {},
  ToggledOpen: {},
  PickedRemind: { after: After },
})
type ThreadRemindersMessage = typeof ThreadRemindersMessage.Type

const Model = Schema.Struct({
  threadId: Schema.String,
  /** The tab that draws the item: two tabs on one thread fold apart. */
  panel: Schema.String,
  reminders: Schema.Array(Reminder),
  ...Off,
  error: Schema.String,
  trouble: Schema.Literals(['none', 'waits', 'reads']),
  /** How often the person's own action asked for a read at once. */
  asked: Schema.Int,
  picking: Schema.Boolean,
  open: Schema.Boolean,
  /** Turned on here since the line was last folded: no Run now yet, because it would stand where Turn on was just pressed. */
  turned: Schema.Array(Schema.String),
})

/** The automations in the order they fire, those with no upcoming fire last: the folded line's next one leads. */
const bySoonest = (reminders: ReadonlyArray<typeof Reminder.Type>) =>
  reminders.toSorted((left, right) => (left.nextAt ?? Number.MAX_SAFE_INTEGER) - (right.nextAt ?? Number.MAX_SAFE_INTEGER))

/** What the opened line lists. While some are off or just turned on, all share one order by name, so Turn on moves no row. */
const listed = (on: ReadonlyArray<typeof Reminder.Type>, off: ReadonlyArray<typeof Reminder.Type>, settled: boolean) =>
  off.length === 0 && settled
    ? bySoonest(on).map(reminder => ({ reminder, on: true }))
    : [...on.map(reminder => ({ reminder, on: true })), ...off.map(reminder => ({ reminder, on: false }))].toSorted(
        (left, right) => left.reminder.title.localeCompare(right.reminder.title) || left.reminder.id.localeCompare(right.reminder.id),
      )

/** The automation that fires soonest; one with no upcoming fire only when none has one. */
const nextOf = (reminders: ReadonlyArray<typeof Reminder.Type>) =>
  reminders.reduce<typeof Reminder.Type | undefined>((soonest, reminder) => {
    if (soonest === undefined) return reminder
    if (reminder.nextAt === null) return soonest
    return soonest.nextAt === null || reminder.nextAt < soonest.nextAt ? reminder : soonest
  }, undefined)

/** What is on and what archiving turned off, without the wakes that fired. */
const listInput = (threadId: string) => ({ threadId, spentLimit: 0 })

/** One armed, changed, fired or disabled for the thread, here or anywhere else, or the connection is back after a drop. */
const reminderChanges = (threadId: string) => changeEvents({ watch: [watchOf(triggersWatch, { input: listInput(threadId), retried: true })] })

const troubleOf = (threadId: string) => LiveTrouble.of(`automations ${threadId}`)

const readReminders = (threadId: string) =>
  KernelClient.use(client =>
    Effect.gen(function* () {
      const found = yield* client.invoke(triggersList, listInput(threadId))
      const off = found.filter(trigger => trigger.offBy === 'archive').map(reminderOf)
      // Only a thread with something to offer costs the second read.
      const archived =
        off.length > 0 &&
        (yield* client.invokeById('threads.get', { thread: threadId }, { readOnly: true }).pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(ThreadArchived)),
          Effect.map(thread => thread.archivedAt !== null),
          Effect.orElseSucceed(() => false),
        ))

      return ThreadRemindersMessage.Loaded({ reminders: found.filter(trigger => trigger.enabled).map(reminderOf), off, archived })
    }),
  )

/** What is armed for the thread, read again as it changes. A credential that cannot reach the triggers sees none. */
const remindersRead = (threadId: string) =>
  Stream.unwrap(
    Effect.gen(function* () {
      const trouble = yield* troubleOf(threadId)

      return LiveRead.follow({
        opensWithWord: true,
        changes: reminderChanges(threadId),
        read: readReminders(threadId),
        trouble,
      })
    }),
  )

const troubles = (threadId: string) =>
  Stream.unwrap(Effect.map(troubleOf(threadId), trouble => trouble.state)).pipe(Stream.map(state => ThreadRemindersMessage.TroubleChanged({ state })))

/** The line's Retry: the list is read now, not after the pause. */
export class ReadRemindersAgain extends Command.Service<ReadRemindersAgain>()('thread-reminders/ReadAgain', {
  args: { threadId: Schema.String },
  success: ThreadRemindersMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ threadId }) =>
        troubleOf(threadId).pipe(
          Effect.flatMap(trouble => trouble.retry),
          Effect.as(ThreadRemindersMessage.Asked()),
          Effect.provideService(KernelClient, client),
        )
    }),
  )
}

/** The thread this slot item sits under: the shell passes it as the island's `threadId` param. */
export class StartThreadReminders extends Command.Service<StartThreadReminders>()('thread-reminders/Start', {
  args: {},
  success: ThreadRemindersMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const params = yield* IslandParams

      return () => Effect.succeed(ThreadRemindersMessage.Started({ threadId: params.threadId ?? '', panel: params['panel'] ?? '' }))
    }),
  )
}

export class CancelReminder extends Command.Service<CancelReminder>()('thread-reminders/Cancel', {
  args: { id: Schema.String, now: Schema.optionalKey(Schema.Boolean) },
  success: ThreadRemindersMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      // `now`: Run now fires it once (its own checks apply) and keeps it armed; otherwise Cancel disarms it.
      return ({ id, now }) =>
        (now === true
          ? Effect.asVoid(client.invoke(triggersRunNow, { id, summary: 'run now from the thread' }))
          : Effect.asVoid(client.invoke(triggersDisable, { id }))
        ).pipe(
          Effect.as(ThreadRemindersMessage.Acted()),
          Effect.catch(error => Effect.succeed(ThreadRemindersMessage.Failed({ message: `Could not disable it: ${describeError(error)}` }))),
        )
    }),
  )
}

/** Turns on what archiving the thread turned off. */
export class TurnRemindersOn extends Command.Service<TurnRemindersOn>()('thread-reminders/TurnOn', {
  args: { ids: Schema.Array(Schema.String) },
  success: ThreadRemindersMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ ids }) =>
        Effect.forEach(ids, id => client.invoke(triggersEnable, { id }), { discard: true }).pipe(
          Effect.as(ThreadRemindersMessage.Acted()),
          Effect.catch(error => Effect.succeed(ThreadRemindersMessage.Failed({ message: `Could not turn it on: ${describeError(error)}` }))),
        )
    }),
  )
}

/** Arms a wake-up for the thread (`wake.me` on a timer). */
export class SetReminder extends Command.Service<SetReminder>()('thread-reminders/Set', {
  args: { threadId: Schema.String, after: After },
  success: ThreadRemindersMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ threadId, after }) =>
        client.invoke(wakeMe, { threadId, on: 'timer', target: after }).pipe(
          Effect.as(ThreadRemindersMessage.Acted()),
          Effect.catch(error => Effect.succeed(ThreadRemindersMessage.Failed({ message: `The reminder was not set: ${describeError(error)}` }))),
        )
    }),
  )
}

const styles = {
  /** A row's inset is 4 px wider than the line's: without this its last icon ends left of the line's. */
  rows: css.class({ marginInlineEnd: '-4px' }),
  /** What ends a line: its button, then its icon, the same distance apart on the line and in the rows. */
  ends: css.class({ display: 'flex', flex: 'none', alignItems: 'center', alignSelf: 'center', gap: 0.5 }),
  picks: css.class({ display: 'flex', flexWrap: 'wrap', gap: 0.5, paddingInline: 1.5 }),
  /** What is off and when it ran: side by side, and on a phone under each other, so two buttons do not cut the name away. */
  offered: css.class({
    display: 'grid',
    flex: 1,
    minWidth: 0,
    gridTemplateColumns: 'minmax(0, 1fr) auto',
    alignItems: 'center',
    columnGap: 1,
    phone: { gridTemplateColumns: 'minmax(0, 1fr)', paddingBlock: 0.5 },
  }),
  /** What is off reads quieter than what is on: a grey name and a faded clock. */
  offTitle: css.class({ minWidth: 0, flex: 1, color: 'fg-muted' }),
  offIcon: css.class({ display: 'inline-flex', flex: 'none', opacity: 0.5 }),
}

const picks = [
  ['30m', 'In 30 minutes'],
  ['2h', 'In 2 hours'],
  ['1d', 'Tomorrow'],
] as const

const Def = Html.component({ name: 'ThreadReminders', model: Model, message: ThreadRemindersMessage, events: IslandEvents })

export const ThreadRemindersNoDeps = Def.make({
  init: $ =>
    $.set({
      threadId: '',
      panel: '',
      reminders: [],
      off: [],
      archived: false,
      error: '',
      trouble: 'none',
      asked: 0,
      picking: false,
      open: false,
      turned: [],
    }).run(StartThreadReminders.make()),
  update: {
    Started: ($, { threadId, panel }) =>
      threadId === '' ? $.evolve({ threadId }) : $.evolve({ threadId, panel, open: StripFold.mount('automations', [{ panel, thread: threadId }]) }),
    Loaded: ($, { reminders, off, archived }) => $.evolve({ reminders, off, archived }),
    Acted: $ => $.evolve({ asked: $.model.asked + 1, error: '' }),
    Failed: ($, { message }) => $.evolve({ error: message }),
    TroubleChanged: ($, { state }) => $.evolve({ trouble: state }),
    AskedAgain: $ => ($.model.trouble === 'waits' ? $.run(ReadRemindersAgain.make({ threadId: $.model.threadId })) : $),
    Asked: $ => $,
    Cancelled: ($, { id }) => $.run(CancelReminder.make({ id })),
    RanNow: ($, { id }) => $.run(CancelReminder.make({ id, now: true })),
    TurnedOn: ($, { ids }) => $.evolve({ turned: [...$.model.turned, ...ids] }).run(TurnRemindersOn.make({ ids })),
    ToggledRemind: $ => $.evolve({ picking: !$.model.picking }),
    ToggledOpen: $ => {
      StripFold.press('automations', [{ panel: $.model.panel, thread: $.model.threadId }], !$.model.open)
      return $.evolve({ open: !$.model.open, turned: [] })
    },
    PickedRemind: ($, { after }) =>
      $.model.threadId === '' ? $.evolve({ picking: false }) : $.evolve({ picking: false }).run(SetReminder.make({ threadId: $.model.threadId, after })),
  },
  subscriptions: ({ model }) => [
    model.threadId === '' ? false : Subscription.make('triggers', [model.threadId, model.asked], ([threadId]) => remindersRead(threadId)),
    model.threadId === '' ? false : Subscription.make('trouble', model.threadId, troubles),
  ],
  view: (h, model) => {
    if (model.reminders.length === 0 && model.off.length === 0 && model.error === '') return h.div.attr('data-part', 'reminders').attr('hidden', '')
    const button = (options: {
      readonly label: string
      readonly message: ThreadRemindersMessage
      readonly attrs: Readonly<Record<string, string>>
      /** The grey button; without it, a quiet word. */
      readonly main?: true
    }) =>
      h.button
        .attr('type', 'button')
        .class(options.main === true ? stackBanner.button : classes(stackBanner.action, phoneTargets))
        .attrs(options.attrs)
        .on('click', options.message)
        .children(options.label)
    /** The icon that ends a line; its name is its tip and what a screen reader says. */
    const icon = (options: {
      readonly mask: 'plus' | 'close'
      readonly name: string
      readonly label: string
      readonly message: ThreadRemindersMessage
      readonly attrs: Readonly<Record<string, string>>
    }) =>
      h.button
        .attr('type', 'button')
        .class(buttonClasses.iconSm)
        .attrs({ ...options.attrs, 'aria-label': options.label, 'data-tip': options.name })
        .on('click', options.message)
        .children(h.span.class(iconMasks[options.mask]).attr('aria-hidden', 'true'))
    const reminderRow = (reminder: typeof Reminder.Type) =>
      h.div
        .key(reminder.id)
        .class(stackBanner.row)
        .attr('data-reminder', reminder.id)
        .children(
          h.span.class(iconMasks.clock).attr('aria-hidden', 'true'),
          h.span.class(classes(stackBanner.title, stackText)).attrs(stackReadable(reminder.title)).children(reminder.title),
          h.span
            .class(stackBanner.meta)
            .attr('data-reminder-when', reminder.id)
            .children(reminder.nextText ?? reminder.summary),
          reminder.fires !== 0 && h.span.class(stackBanner.meta).children(`ran ${reminder.fires}×`),
          h.div.class(styles.ends).children(
            !model.turned.includes(reminder.id) &&
              button({
                label: 'Run now',
                message: ThreadRemindersMessage.RanNow({ id: reminder.id }),
                attrs: { 'data-reminder-action': 'run', 'aria-label': `Run now: ${reminder.title}` },
              }),
            icon({
              mask: 'close',
              name: 'Disable',
              label: `Disable: ${reminder.title}`,
              message: ThreadRemindersMessage.Cancelled({ id: reminder.id }),
              attrs: { 'data-reminder-action': 'cancel' },
            }),
          ),
        )
    const offRow = (reminder: typeof Reminder.Type) =>
      h.div
        .key(reminder.id)
        .class(stackBanner.row)
        .attr('data-reminder-off', reminder.id)
        .children(
          h.span.class(styles.offIcon).children(h.span.class(iconMasks.clock).attr('aria-hidden', 'true')),
          h.span
            .class(styles.offered)
            .children(
              h.span.class(classes(styles.offTitle, stackText)).attrs(stackReadable(reminder.title)).children(reminder.title),
              h.span.class(stackBanner.meta).children(`disabled · ${reminder.summary}`),
            ),
          !model.archived &&
            h.div.class(styles.ends).children(
              button({
                label: 'Enable',
                main: true,
                message: ThreadRemindersMessage.TurnedOn({ ids: [reminder.id] }),
                attrs: { 'data-reminder-action': 'on', 'aria-label': `Enable: ${reminder.title}` },
              }),
              icon({
                mask: 'close',
                name: 'Dismiss',
                label: `Dismiss: ${reminder.title}`,
                message: ThreadRemindersMessage.Cancelled({ id: reminder.id }),
                attrs: { 'data-reminder-action': 'dismiss' },
              }),
            ),
        )
    const next = nextOf(model.reminders)
    const count = `${model.off.length} disabled`
    const counted = model.off.length === 0 ? String(model.reminders.length) : `${model.reminders.length} enabled · ${count}`
    return h.div
      .class(classes(stackCard, stackBanner.card))
      .attr('data-part', 'reminders')
      .attr('aria-label', 'Triggers')
      .children(
        h.div
          .class(stackRow.line)
          .attr('data-row-fold', '')
          .children(
            h.button
              .attr('type', 'button')
              .class(classes(stackBanner.fold, phoneTargets))
              .attr('data-reminders-action', 'toggle')
              .attr('aria-expanded', model.open ? 'true' : 'false')
              .on('click', ThreadRemindersMessage.ToggledOpen())
              .children(
                h.span
                  .class(stackRow.toggle)
                  .attr('data-part', 'reminders-fold')
                  .children(
                    h.span.class(stackIcons.chevron).attr('data-part', 'reminders-chevron').attr('data-banner-chevron', '').attr('aria-hidden', 'true'),
                  ),
                h.span.class(stackRow.word).attr('data-banner-title', '').children('Triggers'),
                model.reminders.length !== 0 && h.span.class(stackBanner.count).attr('data-part', 'reminders-count').children(counted),
                !model.open &&
                  next !== undefined &&
                  h.span.class(classes(stackBanner.title, stackText)).attr('data-part', 'reminders-next').children(next.title),
                !model.open && next !== undefined && h.span.class(stackBanner.meta).children(next.nextText === null ? next.summary : `next ${next.nextText}`),
                !model.open &&
                  model.off.length !== 0 &&
                  model.reminders.length === 0 &&
                  h.span
                    .class(classes(stackBanner.title, stackText))
                    .attr('data-part', 'reminders-off')
                    .children(`${count} ${model.archived ? 'while archived' : 'since archived'}`),
              ),
            (model.open || (model.off.length > 0 && !model.archived)) &&
              h.div.class(styles.ends).children(
                // Open, a single one has its own Turn on right below.
                model.off.length > (model.open ? 1 : 0) &&
                  !model.archived &&
                  button({
                    label: model.off.length === 1 ? 'Enable' : 'Enable all',
                    main: true,
                    message: ThreadRemindersMessage.TurnedOn({ ids: model.off.map(reminder => reminder.id) }),
                    attrs: { 'data-reminders-action': 'all-on', 'aria-label': `Enable what archiving this thread disabled: ${model.off.length}` },
                  }),
                model.open &&
                  icon({
                    mask: 'plus',
                    name: 'Remind',
                    label: 'Remind',
                    message: ThreadRemindersMessage.ToggledRemind(),
                    attrs: { 'data-reminders-action': 'remind', 'aria-expanded': model.picking ? 'true' : 'false' },
                  }),
              ),
          ),
        model.open &&
          model.picking &&
          h.div
            .class(styles.picks)
            .children(
              ...picks.map(([after, label]) =>
                button({ label, message: ThreadRemindersMessage.PickedRemind({ after }), attrs: { 'data-remind-after': after } }),
              ),
            ),
        model.open &&
          h.div
            .class(classes(stackBanner.rows, styles.rows))
            .children(...listed(model.reminders, model.off, model.turned.length === 0).map(row => (row.on ? reminderRow(row.reminder) : offRow(row.reminder)))),
        model.trouble !== 'none' &&
          h.div.class(stackBanner.row).children(staleLine(h, { what: 'Triggers', state: model.trouble, onRetry: ThreadRemindersMessage.AskedAgain() })),
        model.error !== '' && h.p.class(inlineError).attr('role', 'alert').children(model.error),
      )
  },
})

export const ThreadReminders = ThreadRemindersNoDeps.pipe(
  Component.provide([StartThreadReminders.layer, CancelReminder.layer, TurnRemindersOn.layer, SetReminder.layer, ReadRemindersAgain.layer], { local: true }),
)

export default { component: ThreadReminders, events: IslandEvents } satisfies IslandModule
