import { Command, Component, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { BandFolds } from '@notrecode/web-plugin/band-folds'
import { isNotExposed, KernelClient } from '@notrecode/web-plugin/client'
import { classes, inlineError, phoneTargets } from '@notrecode/web-plugin/design'
import { describeError } from '@notrecode/web-plugin/errors'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { stackBanner, stackCard, stackIcons, stackReadable, stackRow, stackText } from '@notrecode/web-plugin/stack-card'
import { Effect, Schema } from 'effect'
import { triggersDisable, triggersFire, triggersList, wakeMe } from '../contracts.ts'

/**
 * The thread's automations, the triggers plugin's slot item of `thread.composer.dock` (DSH's thread automations), under
 * the goal (200) and above the queue: every trigger armed for this thread (`triggers.list`, enabled only), reminders and
 * recurring prompts alike. Each row says what will happen (its own prompt, or the trigger's title) and when it next
 * fires (`nextText`, falling back to the source's own description), with how often it fired, Run now (`triggers.fire`)
 * and Cancel (`triggers.disable`). + Remind arms another wake-up (`wake.me` on a timer: 30 minutes, 2 hours, tomorrow)
 * and reads the list again; the palette's `page.triggers.remind` and `notre wake` arm the same. Nothing armed draws
 * nothing. Folded (owner 2026-12-17: the rows took too much of the stack) it is one line: how many, and the one that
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
  /** The slot's thread, read from the island's params once it mounts. */
  Started: { threadId: Schema.String, panel: Schema.String, open: Schema.Boolean },
  Loaded: { reminders: Schema.Array(Reminder) },
  Failed: { message: Schema.String },
  Cancelled: { id: Schema.String },
  RanNow: { id: Schema.String },
  ToggledRemind: {},
  ToggledOpen: {},
  PickedRemind: { after: After },
})
type ThreadRemindersMessage = typeof ThreadRemindersMessage.Type

const Model = Schema.Struct({
  threadId: Schema.String,
  /** The tab this row sits in: its fold is kept per panel and thread, so two panels of one thread fold apart. */
  panel: Schema.String,
  reminders: Schema.Array(Reminder),
  error: Schema.String,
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

const list = (client: KernelClient['Service'], threadId: string) =>
  client.invoke(triggersList, { threadId, enabled: true }).pipe(
    Effect.map(found => ThreadRemindersMessage.Loaded({ reminders: found.map(reminderOf) })),
    Effect.catch(error =>
      Effect.succeed(
        isNotExposed(error)
          ? ThreadRemindersMessage.Loaded({ reminders: [] })
          : ThreadRemindersMessage.Failed({ message: `Could not read the automations: ${describeError(error)}` }),
      ),
    ),
  )

/** The thread this slot item sits under: the shell passes it as the island's `threadId` param. */
export class StartThreadReminders extends Command.Service<StartThreadReminders>()('thread-reminders/Start', {
  args: {},
  success: ThreadRemindersMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const params = yield* IslandParams
      const threadId = params.threadId ?? ''
      const panel = params['panel'] ?? ''

      return () =>
        Effect.succeed(ThreadRemindersMessage.Started({ threadId, panel, open: BandFolds.kept({ panel, thread: threadId, band: 'automations' }) ?? false }))
    }),
  )
}

export class LoadReminders extends Command.Service<LoadReminders>()('thread-reminders/Load', {
  args: { threadId: Schema.String },
  success: ThreadRemindersMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ threadId }) => list(client, threadId)
    }),
  )
}

export class CancelReminder extends Command.Service<CancelReminder>()('thread-reminders/Cancel', {
  args: { threadId: Schema.String, id: Schema.String, now: Schema.optionalKey(Schema.Boolean) },
  success: ThreadRemindersMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      // `now`: Run now fires it once (its own checks apply) and keeps it armed; otherwise Cancel disarms it.
      return ({ threadId, id, now }) =>
        (now === true
          ? Effect.asVoid(client.invoke(triggersFire, { id, summary: 'run now from the thread' }))
          : Effect.asVoid(client.invoke(triggersDisable, { id }))
        ).pipe(
          Effect.andThen(list(client, threadId)),
          Effect.catch(error => Effect.succeed(ThreadRemindersMessage.Failed({ message: `Could not cancel it: ${describeError(error)}` }))),
        )
    }),
  )
}

/** Arms a wake-up for the thread (`wake.me` on a timer), then reads the list again so the new one shows. */
export class SetReminder extends Command.Service<SetReminder>()('thread-reminders/Set', {
  args: { threadId: Schema.String, after: After },
  success: ThreadRemindersMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ threadId, after }) =>
        client.invoke(wakeMe, { threadId, on: 'timer', target: after }).pipe(
          Effect.andThen(list(client, threadId)),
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
  init: $ => $.set({ threadId: '', panel: '', reminders: [], error: '', picking: false, open: false }).run(StartThreadReminders.make()),
  update: {
    Started: ($, { threadId, panel, open }) => {
      const started = $.evolve({ threadId, panel, open })
      return threadId === '' ? started : started.run(LoadReminders.make({ threadId }))
    },
    Loaded: ($, { reminders }) => $.evolve({ reminders, error: '' }),
    Failed: ($, { message }) => $.evolve({ error: message }),
    Cancelled: ($, { id }) => $.run(CancelReminder.make({ threadId: $.model.threadId, id })),
    RanNow: ($, { id }) => $.run(CancelReminder.make({ threadId: $.model.threadId, id, now: true })),
    ToggledRemind: $ => $.evolve({ picking: !$.model.picking }),
    // The person's fold is kept, not just drawn: the row is mounted again after every turn (owner 2026-12-22).
    ToggledOpen: $ => {
      const open = !$.model.open
      BandFolds.keep({ panel: $.model.panel, thread: $.model.threadId, band: 'automations' }, open)
      return $.evolve({ open })
    },
    PickedRemind: ($, { after }) =>
      $.model.threadId === '' ? $.evolve({ picking: false }) : $.evolve({ picking: false }).run(SetReminder.make({ threadId: $.model.threadId, after })),
  },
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
        h.div.class(classes(stackRow.line, phoneTargets)).children(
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
                  h.span
                    .class(classes(stackIcons.chevron, stackBanner.chevron))
                    .attr('data-part', 'reminders-chevron')
                    .attr('data-banner-chevron', '')
                    .attr('aria-hidden', 'true'),
                ),
              h.span.class(stackRow.word).attr('data-banner-title', '').children('Automations'),
              h.span.class(stackBanner.count).attr('data-part', 'reminders-count').children(String(model.reminders.length)),
              !model.open && next !== undefined && h.span.class(classes(stackBanner.title, stackText)).attr('data-part', 'reminders-next').children(next.title),
              !model.open && next !== undefined && h.span.class(stackBanner.meta).children(next.nextText ?? next.summary),
            ),
          button({
            label: '+ Remind',
            message: ThreadRemindersMessage.ToggledRemind(),
            attrs: { 'data-reminders-action': 'remind', 'aria-expanded': model.picking ? 'true' : 'false' },
          }),
        ),
        model.picking &&
          h.div
            .class(styles.picks)
            .children(
              ...picks.map(([after, label]) =>
                button({ label, message: ThreadRemindersMessage.PickedRemind({ after }), attrs: { 'data-remind-after': after } }),
              ),
            ),
        model.open && h.div.class(stackBanner.rows).children(...bySoonest(model.reminders).map(reminderRow)),
        model.error !== '' && h.p.class(inlineError).attr('role', 'alert').children(model.error),
      )
  },
})

export const ThreadReminders = ThreadRemindersNoDeps.pipe(
  Component.provide([StartThreadReminders.layer, LoadReminders.layer, CancelReminder.layer, SetReminder.layer], { local: true }),
)

export default { component: ThreadReminders, events: IslandEvents } satisfies IslandModule
