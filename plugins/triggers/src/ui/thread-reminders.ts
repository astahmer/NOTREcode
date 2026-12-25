import { Command, Component, Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { KernelClient } from '@notrecode/web-plugin/client'
import { changeEvents } from '@notrecode/web-plugin/change-signals'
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
import { triggersDisable, triggersFire, triggersList, triggersWatch, wakeMe } from '../contracts.ts'

/**
 * The thread's automations, the triggers plugin's slot item of `thread.composer.dock` (DSH's thread automations), under
 * the goal (200) and above the queue: every trigger armed for this thread (`triggers.list`, enabled only), reminders and
 * recurring prompts alike. Each row says what will happen (its own prompt, or the trigger's title) and when it next
 * fires (`nextText`, falling back to the source's own description), with how often it fired, Run now (`triggers.fire`)
 * and Cancel (`triggers.disable`). + Remind arms another wake-up (`wake.me` on a timer: 30 minutes, 2 hours, tomorrow)
 * and reads the list again, as does one armed, fired or cancelled anywhere else (`triggers.watch`) and a connection that
 * is back; the palette's `page.triggers.remind` and `notre wake` arm the same. Nothing armed draws nothing. Folded (owner 2026-12-17: the rows took too much of the stack) it is one line: how many, and the one that
 * fires next; a press unfolds every row with its actions.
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

const After = Schema.Literals(['30m', '2h', '1d'])

export const ThreadRemindersMessage = UiSchema.TaggedEnum({
  /** The slot's thread and the tab that draws the item, read from the island's params once it mounts. */
  Started: { threadId: Schema.String, panel: Schema.String },
  Loaded: { reminders: Schema.Array(Reminder) },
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
  error: Schema.String,
  trouble: Schema.Literals(['none', 'waits', 'reads']),
  /** How often the person's own action asked for a read at once. */
  asked: Schema.Int,
  picking: Schema.Boolean,
  open: Schema.Boolean,
})

/** The automations in the order they fire, those with no upcoming fire last: the folded line's next one leads. */
const bySoonest = (reminders: ReadonlyArray<typeof Reminder.Type>) =>
  reminders.toSorted((left, right) => (left.nextAt ?? Number.MAX_SAFE_INTEGER) - (right.nextAt ?? Number.MAX_SAFE_INTEGER))

/** The automation that fires soonest; one with no upcoming fire only when none has one. */
const nextOf = (reminders: ReadonlyArray<typeof Reminder.Type>) =>
  reminders.reduce<typeof Reminder.Type | undefined>((soonest, reminder) => {
    if (soonest === undefined) return reminder
    if (reminder.nextAt === null) return soonest
    return soonest.nextAt === null || reminder.nextAt < soonest.nextAt ? reminder : soonest
  }, undefined)

/** One armed, changed, fired or disabled for the thread, here or anywhere else, or the connection is back after a drop. */
const reminderChanges = (threadId: string) => changeEvents({ watch: [watchOf(triggersWatch, { input: { threadId, enabled: true }, retried: true })] })

const troubleOf = (threadId: string) => LiveTrouble.of(`automations ${threadId}`)

/** What is armed for the thread, read again as it changes. A credential that cannot reach the triggers sees none. */
const remindersRead = (threadId: string) =>
  Stream.unwrap(
    Effect.gen(function* () {
      const trouble = yield* troubleOf(threadId)

      return LiveRead.follow({
        opensWithWord: true,
        changes: reminderChanges(threadId),
        read: KernelClient.use(client => client.invoke(triggersList, { threadId, enabled: true })).pipe(
          Effect.map(found => ThreadRemindersMessage.Loaded({ reminders: found.map(reminderOf) })),
        ),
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
          ? Effect.asVoid(client.invoke(triggersFire, { id, summary: 'run now from the thread' }))
          : Effect.asVoid(client.invoke(triggersDisable, { id }))
        ).pipe(
          Effect.as(ThreadRemindersMessage.Acted()),
          Effect.catch(error => Effect.succeed(ThreadRemindersMessage.Failed({ message: `Could not cancel it: ${describeError(error)}` }))),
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
  picks: css.class({ display: 'flex', flexWrap: 'wrap', gap: 0.5, paddingInline: 1.5 }),
}

const picks = [
  ['30m', 'In 30 minutes'],
  ['2h', 'In 2 hours'],
  ['1d', 'Tomorrow'],
] as const

const Def = Html.component({ name: 'ThreadReminders', model: Model, message: ThreadRemindersMessage, events: IslandEvents })

export const ThreadRemindersNoDeps = Def.make({
  init: $ =>
    $.set({ threadId: '', panel: '', reminders: [], error: '', trouble: 'none', asked: 0, picking: false, open: false }).run(StartThreadReminders.make()),
  update: {
    Started: ($, { threadId, panel }) =>
      threadId === '' ? $.evolve({ threadId }) : $.evolve({ threadId, panel, open: StripFold.mount('automations', [{ panel, thread: threadId }]) }),
    Loaded: ($, { reminders }) => $.evolve({ reminders }),
    Acted: $ => $.evolve({ asked: $.model.asked + 1, error: '' }),
    Failed: ($, { message }) => $.evolve({ error: message }),
    TroubleChanged: ($, { state }) => $.evolve({ trouble: state }),
    AskedAgain: $ => ($.model.trouble === 'waits' ? $.run(ReadRemindersAgain.make({ threadId: $.model.threadId })) : $),
    Asked: $ => $,
    Cancelled: ($, { id }) => $.run(CancelReminder.make({ id })),
    RanNow: ($, { id }) => $.run(CancelReminder.make({ id, now: true })),
    ToggledRemind: $ => $.evolve({ picking: !$.model.picking }),
    ToggledOpen: $ => {
      StripFold.press('automations', [{ panel: $.model.panel, thread: $.model.threadId }], !$.model.open)
      return $.evolve({ open: !$.model.open })
    },
    PickedRemind: ($, { after }) =>
      $.model.threadId === '' ? $.evolve({ picking: false }) : $.evolve({ picking: false }).run(SetReminder.make({ threadId: $.model.threadId, after })),
  },
  subscriptions: ({ model }) => [
    model.threadId === '' ? false : Subscription.make('triggers', [model.threadId, model.asked], ([threadId]) => remindersRead(threadId)),
    model.threadId === '' ? false : Subscription.make('trouble', model.threadId, troubles),
  ],
  view: (h, model) => {
    if (model.reminders.length === 0 && model.error === '') return h.div.attr('data-part', 'reminders').attr('hidden', '')
    const button = (options: { readonly label: string; readonly message: ThreadRemindersMessage; readonly attrs: Readonly<Record<string, string>> }) =>
      h.button.attr('type', 'button').class(classes(stackBanner.action, phoneTargets)).attrs(options.attrs).on('click', options.message).children(options.label)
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
          reminder.fires !== 0 && h.span.class(stackBanner.meta).children(`fired ${reminder.fires}×`),
          button({
            label: 'Run now',
            message: ThreadRemindersMessage.RanNow({ id: reminder.id }),
            attrs: { 'data-reminder-action': 'run', 'aria-label': `Run now: ${reminder.title}` },
          }),
          button({
            label: 'Cancel',
            message: ThreadRemindersMessage.Cancelled({ id: reminder.id }),
            attrs: { 'data-reminder-action': 'cancel', 'aria-label': `Cancel: ${reminder.title}` },
          }),
        )
    const next = nextOf(model.reminders)
    return h.div
      .class(classes(stackCard, stackBanner.card))
      .attr('data-part', 'reminders')
      .attr('aria-label', 'Automations')
      .children(
        h.div
          .class(classes(stackRow.line, phoneTargets))
          .attr('data-row-fold', '')
          .children(
            h.button
              .attr('type', 'button')
              .class(stackBanner.fold)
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
                h.span.class(stackRow.word).attr('data-banner-title', '').children('Automations'),
                h.span.class(stackBanner.count).attr('data-part', 'reminders-count').children(String(model.reminders.length)),
                !model.open &&
                  next !== undefined &&
                  h.span.class(classes(stackBanner.title, stackText)).attr('data-part', 'reminders-next').children(next.title),
                !model.open && next !== undefined && h.span.class(stackBanner.meta).children(next.nextText === null ? next.summary : `next ${next.nextText}`),
              ),
            model.open &&
              button({
                label: '+ Remind',
                message: ThreadRemindersMessage.ToggledRemind(),
                attrs: { 'data-reminders-action': 'remind', 'aria-expanded': model.picking ? 'true' : 'false' },
              }),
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
        model.open && h.div.class(stackBanner.rows).children(...bySoonest(model.reminders).map(reminderRow)),
        model.trouble !== 'none' &&
          h.div.class(stackBanner.row).children(staleLine(h, { what: 'Automations', state: model.trouble, onRetry: ThreadRemindersMessage.AskedAgain() })),
        model.error !== '' && h.p.class(inlineError).attr('role', 'alert').children(model.error),
      )
  },
})

export const ThreadReminders = ThreadRemindersNoDeps.pipe(
  Component.provide([StartThreadReminders.layer, CancelReminder.layer, SetReminder.layer, ReadRemindersAgain.layer], { local: true }),
)

export default { component: ThreadReminders, events: IslandEvents } satisfies IslandModule
