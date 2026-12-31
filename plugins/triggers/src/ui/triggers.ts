import { Command, Component, Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { Button } from '@effect/ui-kit'
import {
  Fire,
  listedSpentTriggers,
  ListedTrigger,
  Trigger,
  triggersDisable,
  triggersEnable,
  triggersGet,
  triggersHistory,
  triggersList,
  wakeThreadOf,
} from '../contracts.ts'
import { Clock, Effect, Layer, Option, Schema, Stream } from 'effect'
import { askPerson } from '@notrecode/web-plugin/ask-person'
import { PageDialog } from '@notrecode/web-plugin/dialog'
import { classes, inlineError, phoneTargets, settingsNote } from '@notrecode/web-plugin/design'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { describeError } from '@notrecode/web-plugin/errors'
import { KernelClient } from '@notrecode/web-plugin/client'
import { PanelParts, panelClasses, panelIcons } from '@notrecode/web-plugin/panel'
import { PanelUrl } from '@notrecode/web-plugin/url-state'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { TextKit } from '@notrecode/runtime-contracts/text'

/**
 * The Triggers panel: every trigger this installation has, its history, and a confirmed switch, whether `notre wake`, a
 * project trigger file or another thread created it. Laid out as an agenda (owner round, design council 2026-12-18):
 * `Live` lists what will still fire, clock sources by their next fire, then the event waits, then the switched-off ones;
 * `Spent` folds the one-shots that already fired under the thread they woke, so a hundred spent timers never bury the
 * three that matter. It lists (`triggers.list`), reads one
 * trigger's fires (`triggers.history`) and switches one (`triggers.enable` / `triggers.disable`); firing, creating and
 * removing stay on the CLI and the agent until they have a surface of their own. An Effect UI island
 * (`effect-ui/island.ts`) opened as the Triggers panel; the trigger whose history is open is the URL's `trigger`
 * (`url-state.ts`), so a reload or a link opens the same one.
 */

/** The fires one trigger's history shows: enough to see a nightly run's week, short enough for a phone. */
const historySize = 20

/** The Triggers panel's own URL state (`p.triggers.*`): the trigger whose history a link opens, the tab and the search. */
export const triggersUrl = PanelUrl.make({
  plugin: 'triggers',
  fields: { trigger: Schema.String, view: Schema.String, q: Schema.String },
  defaults: { trigger: '', view: 'live', q: '' },
})

const triggerViews = ['live', 'spent'] as const
type TriggerView = (typeof triggerViews)[number]
const viewOf = (value: string): TriggerView => triggerViews.find(view => view === value) ?? 'live'

export const TriggersMessage = UiSchema.TaggedEnum({
  /** `now`: when the list was read, what every `in 17m` and `2h ago` of a row counts from. `focus`: the trigger the panel was
   * opened on (a trigger chip's `triggerId` param), whose history it opens once. `failed`: why the list could not be read,
   * when only the focused trigger was. */
  Loaded: {
    triggers: Schema.Array(ListedTrigger),
    now: Schema.Number,
    focus: Schema.optionalKey(Schema.String),
    failed: Schema.optionalKey(Schema.String),
  },
  /** The titles `threads.get` answered, by thread id; a thread it could not read is left out and shows its short id. */
  ReadThreadTitles: { titles: Schema.Record(Schema.String, Schema.String) },
  LoadedHistory: { id: Schema.String, fires: Schema.Array(Fire) },
  /** A row's switch: the confirmation is asked first, `Confirmed` runs it. */
  ClickedSwitch: { id: Schema.String },
  ClickedHistory: { id: Schema.String },
  ClickedView: { view: Schema.String },
  ClickedGroup: { thread: Schema.String },
  ClickedThread: { threadId: Schema.String },
  TypedQuery: { value: Schema.String },
  Cancelled: {},
  Confirmed: {},
  /** The trigger `triggers.enable` or `triggers.disable` returned, with the new state: one row changes, not the list. */
  Switched: { trigger: Trigger },
  /** The address bar moved (a link, a reload, Back or Forward): the trigger whose history it names, the tab and the search. */
  ReadUrl: { trigger: Schema.String, view: Schema.String, q: Schema.String },
  /** `focus`: the trigger the panel was opened on, still worth reading alone when the list failed. */
  Failed: { message: Schema.String, focus: Schema.optionalKey(Schema.String) },
})

/** `triggers.list` with no thread filter: this section is the installation's. Of the one-shots that are off it holds the newest. */
export class LoadTriggers extends Command.Service<LoadTriggers>()('triggers-island/LoadTriggers', {
  args: {},
  success: TriggersMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      const focus = Option.match(yield* Effect.serviceOption(IslandParams), { onNone: () => '', onSome: params => params['triggerId'] ?? '' })

      return () =>
        Effect.all({ triggers: client.invoke(triggersList, {}), now: Clock.currentTimeMillis }).pipe(
          Effect.match({
            onSuccess: read => TriggersMessage.Loaded(focus === '' ? read : { ...read, focus }),
            onFailure: error => TriggersMessage.Failed(focus === '' ? { message: describeError(error) } : { message: describeError(error), focus }),
          }),
        )
    }),
  )
}

/** `triggers.get`: the trigger a chip opened the panel on, alone, when the whole list could not be read. */
export class LoadTrigger extends Command.Service<LoadTrigger>()('triggers-island/LoadTrigger', {
  args: { id: Schema.String, failed: Schema.String },
  success: TriggersMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ id, failed }: { readonly id: string; readonly failed: string }) =>
        Effect.all({ trigger: client.invoke(triggersGet, { id }), now: Clock.currentTimeMillis }).pipe(
          Effect.match({
            onSuccess: read => TriggersMessage.Loaded({ triggers: [read.trigger], now: read.now, focus: id, failed }),
            onFailure: () => TriggersMessage.Failed({ message: failed }),
          }),
        )
    }),
  )
}

const ThreadTitle = Schema.Struct({ title: Schema.String })

/** The titles of the threads the listed triggers wake, through `threads.get`, so the threads plugin stays an optional peer. */
export class LoadThreadTitles extends Command.Service<LoadThreadTitles>()('triggers-island/LoadThreadTitles', {
  args: { ids: Schema.Array(Schema.String) },
  success: TriggersMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ ids }: { readonly ids: ReadonlyArray<string> }) =>
        Effect.forEach(
          ids,
          id =>
            client.invokeById('threads.get', { thread: id }).pipe(
              Effect.flatMap(Schema.decodeUnknownEffect(ThreadTitle)),
              Effect.map(thread => [[id, thread.title]] as const),
              Effect.orElseSucceed(() => []),
            ),
          { concurrency: 4 },
        ).pipe(Effect.map(pairs => TriggersMessage.ReadThreadTitles({ titles: Object.fromEntries(pairs.flat().filter(([, title]) => title !== '')) })))
    }),
  )
}

/** `triggers.history`: why the open trigger fired, or did not, newest first. */
export class LoadHistory extends Command.Service<LoadHistory>()('triggers-island/LoadHistory', {
  args: { id: Schema.String },
  success: TriggersMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ id }: { readonly id: string }) =>
        client.invoke(triggersHistory, { id, limit: historySize }).pipe(
          Effect.match({
            onSuccess: fires => TriggersMessage.LoadedHistory({ id, fires }),
            onFailure: error => TriggersMessage.Failed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

/**
 * `triggers.enable` or `triggers.disable`, whichever the row asked for: turning a trigger off leaves it and its history
 * in place, so the same switch turns it back on.
 */
/** Switching a trigger asks first: a person answers it in the page dialog, and their answer is `Confirmed` or `Cancelled`. */
export class AskConfirm extends Command.Service<AskConfirm>()('triggers-island/AskConfirm', {
  args: { title: Schema.String, body: Schema.String, confirmLabel: Schema.String, danger: Schema.Boolean },
  success: TriggersMessage,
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
        askPerson<typeof TriggersMessage.Type>(dialogs, {
          plugin: 'triggers',
          title,
          body,
          confirmLabel,
          tone: danger ? 'danger' : 'primary',
          yes: TriggersMessage.Confirmed(),
          no: TriggersMessage.Cancelled(),
          busy: message => TriggersMessage.Failed({ message }),
        })
    }),
  )
}

export class SetEnabled extends Command.Service<SetEnabled>()('triggers-island/SetEnabled', {
  args: { id: Schema.String, enabled: Schema.Boolean },
  success: TriggersMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ id, enabled }: { readonly id: string; readonly enabled: boolean }) =>
        client.invoke(enabled ? triggersEnable : triggersDisable, { id }).pipe(
          Effect.match({
            onSuccess: trigger => TriggersMessage.Switched({ trigger }),
            onFailure: error => TriggersMessage.Failed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

const styles = {
  /** A row is one disclosure: the whole head is the button, 44 px on a phone, one stop for the keyboard. */
  disclosure: css.class({
    display: 'flex',
    alignItems: 'baseline',
    justifyContent: 'space-between',
    gap: 1.5,
    width: '100%',
    minWidth: '0px',
    padding: 0,
    borderWidth: 0,
    borderStyle: 'none',
    backgroundColor: 'transparent',
    color: 'fg',
    fontFamily: 'sans',
    textAlign: 'left',
    cursor: 'pointer',
    phone: { minHeight: 'tap' },
  }),
  /** A folded thread is one line in a row sized for two: centred, not hung from the top. */
  fold: css.class({ justifyContent: 'center' }),
  when: css.class({ flex: 'none', color: 'fg-muted', fontSize: 'sm', fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' }),
  detail: css.class({ display: 'flex', flexDirection: 'column', gap: 1, minWidth: '0px' }),
  history: css.class({ margin: 0, padding: 0, listStyle: 'none', display: 'flex', flexDirection: 'column', gap: 0.5 }),
  fire: css.class({ display: 'flex', gap: 1, flexWrap: 'wrap', fontSize: 'sm', overflowWrap: 'anywhere' }),
  at: css.class({ color: 'fg-muted', fontSize: 'xs', fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' }),
  outcome: css.class({ color: 'fg-muted', fontSize: 'xs', whiteSpace: 'nowrap' }),
  reason: css.class({ flex: '1 1 200px', minWidth: '0px' }),
  search: css.class({ flex: '1 1 220px', minWidth: '0px' }),
}

const TriggersModel = Schema.Struct({
  triggers: Schema.Array(ListedTrigger),
  /** When the list was read: what the rows' relative times count from. */
  now: Schema.Number,
  threadTitles: Schema.Record(Schema.String, Schema.String),
  view: Schema.Literals(triggerViews),
  query: Schema.String,
  /** The Spent groups (by thread id, `''` for triggers that wake none) a person unfolded. */
  unfolded: Schema.Array(Schema.String),
  /** The trigger whose history is open; `''` when every row is collapsed. */
  open: Schema.String,
  fires: Schema.Array(Fire),
  /** The trigger whose fires were read: `''` until `triggers.history` answers, so a failed read claims nothing. */
  firesFor: Schema.String,
  /** The trigger whose switch waits for its confirmation; `''` when none does. */
  pending: Schema.String,
  notice: Schema.String,
  error: Schema.String,
  /** Why the whole list could not be read while the panel shows only the trigger it was opened on; `''` otherwise. */
  listFailure: Schema.String,
  busy: Schema.Boolean,
  /** The trigger the panel was opened on, once its history was opened: a later reload of the list leaves it closed if closed. */
  focused: Schema.String,
})

type TriggersModel = typeof TriggersModel.Type

const TriggersDef = Html.component({ name: 'Triggers', model: TriggersModel, message: TriggersMessage, events: IslandEvents })

/** `2026-11-26 18:02` in UTC: the same moment in every reader's browser. */
const moment = (at: number): string => new Date(at).toISOString().slice(0, 16).replace('T', ' ')

/** What a fire did, in the words the record uses: `fired`, `deduped`, `rateLimited`, … */
const outcomeText = (outcome: Fire['outcome']): string => (outcome === 'rateLimited' ? 'rate limited' : outcome === 'dryRun' ? 'dry run' : outcome)

/**
 * Where a trigger sits on the agenda. `spent`: a one-shot that fired and switched itself off, history only. `off`: a
 * person or a rule switched it off before it was done. `scheduled`: a clock knows its next fire. `waiting`: it fires on
 * an event, whenever that comes.
 */
type Slot = 'scheduled' | 'waiting' | 'off' | 'spent'

const slotOf = (trigger: ListedTrigger): Slot => {
  if (!trigger.enabled) return trigger.once && trigger.fires > 0 ? 'spent' : 'off'
  return trigger.nextAt === null ? 'waiting' : 'scheduled'
}

const threadOf = (trigger: ListedTrigger): string => wakeThreadOf(trigger.action) ?? ''

/** Who the trigger acts for: the thread it wakes by its title, else what it runs. */
const ownerOf = (model: TriggersModel, trigger: ListedTrigger): string => {
  const thread = threadOf(trigger)
  if (thread !== '') return model.threadTitles[thread] ?? `Thread ${thread.slice(0, 8)}`
  if (trigger.action._tag === 'StartRun') return `Runs ${trigger.action.kind}`
  if (trigger.action._tag === 'Invoke') return `Calls ${trigger.action.operation}`
  if (trigger.action._tag === 'Signal') return `Signals ${trigger.action.event}`
  return trigger.action._tag === 'Steps' ? TextKit.plural({ count: trigger.action.steps.length, one: 'step' }) : trigger.name
}

/** The row's right side: when it fires next, how long it has waited, or when it last fired. */
const whenOf = (model: TriggersModel, trigger: ListedTrigger): string => {
  if (trigger.enabled && trigger.problem !== null) return 'cannot run'
  const slot = slotOf(trigger)
  if (slot === 'scheduled') return trigger.nextText ?? ''
  if (slot === 'waiting') return `waiting ${TextKit.age({ now: model.now, at: trigger.createdAt, style: 'row' })}`
  if (trigger.offBy === 'archive') return 'disabled since archived'
  if (trigger.lastFiredAt === null) return 'off'
  return `ran ${TextKit.age({ now: model.now, at: trigger.lastFiredAt, style: 'detail' })}`
}

const matches = (model: TriggersModel, trigger: ListedTrigger): boolean => {
  const query = model.query.trim().toLowerCase()
  if (query === '') return true
  return [trigger.title, trigger.name, trigger.summary, ownerOf(model, trigger)].some(text => text.toLowerCase().includes(query))
}

const byNext = (left: ListedTrigger, right: ListedTrigger) => (left.nextAt ?? 0) - (right.nextAt ?? 0)
const byNewest = (left: ListedTrigger, right: ListedTrigger) => right.createdAt - left.createdAt
const byLastFire = (left: ListedTrigger, right: ListedTrigger) => (right.lastFiredAt ?? 0) - (left.lastFiredAt ?? 0)

interface SpentGroup {
  readonly thread: string
  readonly triggers: ReadonlyArray<ListedTrigger>
}

/** Spent one-shots by the thread they woke, the thread that fired most recently first. */
const spentGroups = (triggers: ReadonlyArray<ListedTrigger>): ReadonlyArray<SpentGroup> => {
  const groups = new Map<string, Array<ListedTrigger>>()
  for (const trigger of [...triggers].sort(byLastFire)) {
    const thread = threadOf(trigger)
    groups.set(thread, [...(groups.get(thread) ?? []), trigger])
  }
  return [...groups].map(([thread, rows]) => ({ thread, triggers: rows }))
}

/** One row: what it does and when, who it acts for and its source; opened, its thread, its switch and its history. */
const triggerRow = TriggersDef.fragment((h, model: TriggersModel, trigger: ListedTrigger, options: { readonly owner: boolean }) => {
  const expanded = model.open === trigger.id
  const thread = threadOf(trigger)
  const meta = [
    options.owner ? ownerOf(model, trigger) : '',
    trigger.summary,
    trigger.once ? '' : TextKit.plural({ count: trigger.fires, one: 'run' }),
    trigger.problem === null ? '' : `Cannot run: ${trigger.problem}`,
  ].filter(part => part !== '')

  return h.li
    .key(trigger.id)
    .attr('data-trigger', trigger.id)
    .attr('data-trigger-enabled', trigger.enabled ? 'on' : 'off')
    .attr('data-trigger-slot', slotOf(trigger))
    .class(classes(panelClasses.row, panelClasses.rowStack))
    .children(
      Button(h, { props: { type: 'button' }, onPress: TriggersMessage.ClickedHistory({ id: expanded ? '' : trigger.id }) })
        .attr('data-trigger-history', trigger.id)
        .attr('aria-expanded', String(expanded))
        .class(styles.disclosure)
        .children(
          h.span
            .class(panelClasses.rowMain)
            .children(
              h.span.attr('data-trigger-title', trigger.id).class(panelClasses.rowTitle).children(trigger.title),
              h.span.attr('data-trigger-summary', trigger.id).class(panelClasses.rowMeta).children(meta.join(' · ')),
            ),
          h.span.attr('data-trigger-when', trigger.id).class(styles.when).children(whenOf(model, trigger)),
        ),
      expanded
        ? h.div
            .attr('data-history', trigger.id)
            .class(styles.detail)
            .children(
              h.div.class(panelClasses.rowActions).children(
                thread === ''
                  ? []
                  : Button(h, { props: { type: 'button' }, onPress: TriggersMessage.ClickedThread({ threadId: thread }) })
                      .attr('data-trigger-thread', thread)
                      .class(buttonClasses.secondarySm)
                      .children('Open thread'),
                Button(h, { props: { type: 'button', disabled: model.busy }, onPress: TriggersMessage.ClickedSwitch({ id: trigger.id }) })
                  .attr('data-trigger-toggle', trigger.id)
                  .attr('aria-label', `${trigger.enabled ? 'Disable' : 'Enable'} ${trigger.name}`)
                  .class(buttonClasses.secondarySm)
                  .children(trigger.enabled ? 'Disable' : 'Enable'),
              ),
              model.pending === trigger.id || model.firesFor !== trigger.id
                ? []
                : model.fires.length === 0
                  ? h.p.attr('data-fire-empty', '').class(panelClasses.note).children('Nothing has run yet.')
                  : h.ul
                      .attr('data-fire-list', '')
                      .class(styles.history)
                      .children(
                        ...model.fires.map(f =>
                          h.li
                            .key(f.id)
                            .attr('data-fire', f.id)
                            .attr('data-fire-outcome', f.outcome)
                            .class(styles.fire)
                            .children(
                              h.span.class(styles.at).children(moment(f.at)),
                              h.span.class(styles.outcome).children(outcomeText(f.outcome)),
                              h.span.attr('data-fire-reason', f.id).class(styles.reason).children(f.reason),
                            ),
                        ),
                      ),
            )
        : [],
    )
})

/** One agenda group: its heading with how many, then its rows. Empty groups are not drawn. */
const liveGroup = TriggersDef.fragment((h, model: TriggersModel, slot: Slot, title: string, rows: ReadonlyArray<ListedTrigger>) =>
  rows.length === 0
    ? []
    : h.section
        .key(slot)
        .attr('data-trigger-group', slot)
        .attr('aria-label', title)
        .class(panelClasses.section)
        .children(
          h.div
            .class(panelClasses.sectionHead)
            .children(h.h2.class(panelClasses.sectionTitle).children(title, ' ', h.span.class(panelClasses.count).children(String(rows.length)))),
          h.ul.class(panelClasses.list).children(...rows.map(trigger => triggerRow(h, model, trigger, { owner: true }))),
        ),
)

/** One Spent fold: the thread, how many fired for it and when the last did; unfolded, its rows. */
const spentFold = TriggersDef.fragment((h, model: TriggersModel, group: SpentGroup) => {
  const unfolded = model.unfolded.includes(group.thread) || group.triggers.some(trigger => trigger.id === model.open) || model.query.trim() !== ''
  const first = group.triggers[0]
  const label = first === undefined ? '' : ownerOf(model, first)
  return h.li
    .key(group.thread === '' ? '(none)' : group.thread)
    .attr('data-spent-group', group.thread)
    .class(classes(panelClasses.row, panelClasses.rowStack, styles.fold))
    .children(
      Button(h, { props: { type: 'button' }, onPress: TriggersMessage.ClickedGroup({ thread: group.thread }) })
        .attr('data-spent-fold', group.thread)
        .attr('aria-expanded', String(unfolded))
        .class(styles.disclosure)
        .children(
          h.span.class(panelClasses.rowMain).children(h.span.class(panelClasses.rowTitle).children(`${label} · ${group.triggers.length}`)),
          h.span
            .class(styles.when)
            .children(first?.lastFiredAt == null ? '' : `last ${TextKit.age({ now: model.now, at: first.lastFiredAt, style: 'detail' })}`),
        ),
      unfolded ? h.ul.class(panelClasses.list).children(...group.triggers.map(trigger => triggerRow(h, model, trigger, { owner: false }))) : [],
    )
})

const open = (model: TriggersModel, id: string): TriggersModel =>
  id === '' ? { ...model, open: '', fires: [], firesFor: '' } : { ...model, open: id, fires: [], firesFor: '', busy: true }

/** The tab a trigger lives on: a link to a spent trigger's history opens the Spent tab on it. */
const viewFor = (model: TriggersModel): TriggerView => {
  const trigger = model.triggers.find(row => row.id === model.open)
  if (trigger === undefined) return model.view
  return slotOf(trigger) === 'spent' ? 'spent' : 'live'
}

export const TriggersNoDeps = TriggersDef.make({
  // A link names the trigger whose history is open, the tab and the search: the panel opens them and reads the list.
  init: $ =>
    $.set({
      triggers: [],
      now: 0,
      threadTitles: {},
      view: 'live',
      query: '',
      unfolded: [],
      open: '',
      fires: [],
      firesFor: '',
      pending: '',
      notice: '',
      error: '',
      listFailure: '',
      busy: true,
      focused: '',
    }).run(
      triggersUrl.load(values => TriggersMessage.ReadUrl(values)),
      LoadTriggers.make({}),
    ),
  update: {
    Loaded: ($, { triggers, now, focus, failed }) => {
      const loaded = { ...$.model, triggers, now, busy: false, error: '', listFailure: failed ?? '' }
      const missing = [...new Set(triggers.map(threadOf))].filter(id => id !== '' && $.model.threadTitles[id] === undefined)
      const titles = missing.length === 0 ? [] : [LoadThreadTitles.make({ ids: missing })]
      if (focus === undefined || focus === $.model.focused) return $.evolve({ ...loaded, view: viewFor(loaded) }).run(...titles)
      const focused = { ...open(loaded, focus), focused: focus }
      return $.evolve({ ...focused, view: viewFor(focused) }).run(...titles, triggersUrl.save({ trigger: focus }), LoadHistory.make({ id: focus }))
    },
    ReadThreadTitles: ($, { titles }) => $.evolve({ threadTitles: { ...$.model.threadTitles, ...titles } }),
    LoadedHistory: ($, { id, fires }) => $.evolve({ fires, firesFor: id, busy: false, error: '' }),
    // One confirmation at a time: choosing another row's switch asks about that row instead, and the same row's switch
    // again withdraws the question.
    ClickedSwitch: ($, { id }) => {
      const trigger = $.model.triggers.find(row => row.id === id)
      if (trigger === undefined) return $.evolve({})
      return $.evolve({ pending: id, notice: '' }).run(
        AskConfirm.make(
          trigger.enabled
            ? {
                title: `Disable ${trigger.name}?`,
                body: 'It stops firing; it and its history stay, and you can enable it again.',
                confirmLabel: 'Disable',
                danger: false,
              }
            : { title: `Enable ${trigger.name}?`, body: 'It runs on its source again from now on.', confirmLabel: 'Enable', danger: false },
        ),
      )
    },
    ClickedHistory: ($, { id }) => {
      // The row that is open closes it, whether the command names it or names nothing: one row's history at a time.
      const closing = id === '' || $.model.open === id
      return closing
        ? $.evolve(open($.model, '')).run(triggersUrl.save({ trigger: '' }))
        : $.evolve(open($.model, id)).run(triggersUrl.save({ trigger: id }), LoadHistory.make({ id }))
    },
    ClickedView: ($, { view }) => $.evolve({ ...open($.model, ''), view: viewOf(view) }).run(triggersUrl.save({ view: viewOf(view), trigger: '' }, 'push')),
    ClickedGroup: ($, { thread }) =>
      $.evolve({
        unfolded: $.model.unfolded.includes(thread) ? $.model.unfolded.filter(group => group !== thread) : [...$.model.unfolded, thread],
      }),
    ClickedThread: ($, { threadId }) => $.emit(IslandEvents.OpenPanel({ kind: 'thread', params: { threadId } })),
    TypedQuery: ($, { value }) => $.evolve({ query: value }).run(triggersUrl.save({ q: value.trim() === '' ? '' : value })),
    Cancelled: $ => $.evolve({ pending: '' }),
    Confirmed: $ => {
      const trigger = $.model.triggers.find(row => row.id === $.model.pending)
      if (trigger === undefined) return $.evolve({ pending: '' })
      return $.evolve({ pending: '', busy: true, error: '' }).run(SetEnabled.make({ id: trigger.id, enabled: !trigger.enabled }))
    },
    // The row takes the new state at once; the list is read again for the next fire the switch moved.
    Switched: ($, { trigger }) =>
      $.evolve({
        busy: false,
        triggers: $.model.triggers.map(row =>
          row.id === trigger.id ? { ...row, ...trigger, nextAt: trigger.enabled ? row.nextAt : null, nextText: trigger.enabled ? row.nextText : null } : row,
        ),
        notice: `${trigger.enabled ? 'Enabled' : 'Disabled'} ${trigger.name}.${trigger.enabled ? '' : ' It keeps its history.'}`,
        error: '',
      }).run(LoadTriggers.make({})),
    ReadUrl: ($, { trigger, view, q }) =>
      $.evolve({ ...open($.model, trigger), busy: trigger === '' ? $.model.busy : true, view: viewOf(view), query: q }).run(
        ...(trigger === '' ? [] : [LoadHistory.make({ id: trigger })]),
      ),
    Failed: ($, { message, focus }) => {
      if (focus === undefined || focus === $.model.focused) return $.evolve({ busy: false, pending: '', error: message })
      return $.evolve({ pending: '', error: message }).run(LoadTrigger.make({ id: focus, failed: message }))
    },
  },
  subscriptions: () => [
    // The open history, the tab and the search are what a link carries, so Back and Forward are those choices again.
    Subscription.make('triggersUrl', triggersUrl.changes.pipe(Stream.map(values => TriggersMessage.ReadUrl(values)))),
  ],
  view: (h, model) => {
    const shown = model.triggers.filter(trigger => matches(model, trigger))
    const inSlot = (slot: Slot) => shown.filter(trigger => slotOf(trigger) === slot)
    const scheduled = [...inSlot('scheduled')].sort(byNext)
    const waiting = [...inSlot('waiting')].sort(byNewest)
    const off = [...inSlot('off')].sort(byNewest)
    const spent = inSlot('spent')
    const liveCount = model.triggers.filter(trigger => slotOf(trigger) !== 'spent').length
    const spentCount = model.triggers.length - liveCount
    // The list holds only the newest one-shots that are off: at its limit there may be older ones, so no count claims to be all.
    const more = model.triggers.filter(trigger => trigger.once && !trigger.enabled).length >= listedSpentTriggers
    const searching = model.query.trim() !== ''

    return h.section
      .attr('id', 'triggers-panel')
      .attr('data-panel-page', '')
      .attr('aria-label', 'Triggers')
      .attr('aria-busy', String(model.busy))
      .class(classes(panelClasses.pageLane, phoneTargets))
      .children(
        PanelParts.header(h, { title: 'Triggers', count: model.triggers.length === 0 || more ? undefined : model.triggers.length }),
        model.error === '' && model.listFailure === ''
          ? h.p.attr('id', 'triggers-error')
          : h.p
              .attr('id', 'triggers-error')
              .attr('role', 'alert')
              .class(inlineError)
              .children(model.error === '' ? `Only this trigger could be read: ${model.listFailure}` : model.error),
        model.notice === '' ? [] : h.p.attr('id', 'triggers-notice').attr('role', 'status').class(settingsNote).children(model.notice),
        model.triggers.length === 0
          ? // A failed read knows nothing about the list: the alert says why, and no empty state claims there is none.
            model.error !== '' || model.busy
            ? []
            : h.p
                .attr('id', 'triggers-empty')
                .class(settingsNote)
                .children('No trigger yet. Ask the agent to wake this thread on a timer, or add a project trigger file.')
          : [
              h.div.class(panelClasses.toolbar).children(
                PanelParts.segmented(h, {
                  label: 'Triggers to show',
                  value: model.view,
                  marker: 'data-trigger-view',
                  options: [
                    { value: 'live', label: `Live ${liveCount}` },
                    { value: 'spent', label: `Spent ${spentCount}${more ? '+' : ''}` },
                  ],
                  onPick: view => TriggersMessage.ClickedView({ view }),
                }),
                h.input
                  .attr('id', 'triggers-search')
                  .attr('type', 'search')
                  .attr('aria-label', 'Search triggers')
                  .attr('placeholder', 'Search triggers')
                  .class(classes(panelClasses.search, styles.search))
                  .value(model.query)
                  .on('input', ({ value }) => TriggersMessage.TypedQuery({ value })),
              ),
              model.view === 'live'
                ? scheduled.length + waiting.length + off.length === 0
                  ? PanelParts.empty(h, {
                      icon: searching ? panelIcons.search : panelIcons.clock,
                      title: searching ? 'No live trigger matches' : 'Nothing scheduled or waiting',
                      marker: 'data-triggers-empty-live',
                    })
                  : h.div
                      .attr('id', 'triggers-list')
                      .class(panelClasses.section)
                      .children(
                        liveGroup(h, model, 'scheduled', 'Scheduled', scheduled),
                        liveGroup(h, model, 'waiting', 'Waiting', waiting),
                        liveGroup(h, model, 'off', 'Off', off),
                      )
                : spent.length === 0
                  ? PanelParts.empty(h, {
                      icon: searching ? panelIcons.search : panelIcons.check,
                      title: searching ? 'No spent trigger matches' : 'Nothing has run and finished yet',
                      marker: 'data-triggers-empty-spent',
                    })
                  : h.ul
                      .attr('id', 'triggers-list')
                      .class(panelClasses.list)
                      .children(...spentGroups(spent).map(group => spentFold(h, model, group))),
            ],
      )
  },
})

/** What the section tells the shell: the one upward event an island has (`effect-ui/island.ts`). */
export const TriggersEvents = IslandEvents

/** Triggers on Effect UI: its Commands read and switch through the page's connection. */
export const Triggers = TriggersNoDeps.pipe(
  Component.provide(
    [
      LoadTriggers.layer,
      LoadTrigger.layer,
      LoadThreadTitles.layer,
      LoadHistory.layer,
      SetEnabled.layer,
      AskConfirm.layer.pipe(Layer.provide(PageDialog.layer)),
    ],
    {
      local: true,
    },
  ),
)

export default { component: Triggers, events: TriggersEvents } satisfies IslandModule
