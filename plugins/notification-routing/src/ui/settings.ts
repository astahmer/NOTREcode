import { Command, Component, UiSchema, type View } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule } from '@notrecode/web-plugin'
import { KernelClient } from '@notrecode/web-plugin/client'
import { classes, inlineError, settingsNote, settingsPanel } from '@notrecode/web-plugin/design'
import { describeError } from '@notrecode/web-plugin/errors'
import { SelectField } from '@notrecode/web-plugin/select-field'
import { switchControl } from '@notrecode/web-plugin/switch'
import { inAppChannel } from '@notrecode/runtime-contracts/notifications'
import { Effect, Schema } from 'effect'
import {
  NotificationSubjectRef,
  notificationsPreferences,
  notificationsSendTest,
  notificationsSetPreference,
  notificationsSetQuietHours,
  notificationsUnmute,
  PreferencesView,
  QuietHours,
} from '../contracts.ts'
import { SettingsText } from '../settings-text.ts'

/**
 * Settings › Notification rules: when this person may be interrupted and by what. Quiet hours read like macOS Focus's
 * schedule and Slack's notification schedule (a switch, the weekdays as one-letter toggles, a from–to pair, the zone, and
 * whether time-sensitive notifications break through); the kinds × channels grid reads like Linear's and GitHub's
 * notification settings (one row per kind, one checkbox per channel). Every control is one write through the routing
 * operations, which answer the whole view back, so the section draws what the router decided and holds no rule of its own.
 */

/** What the section reads once: the person's view, and the zones this browser can name (its own first). */
export const NotificationRulesMessage = UiSchema.TaggedEnum({
  Loaded: { view: PreferencesView, zones: Schema.Array(Schema.String), browserZone: Schema.String },
  /** A write's answer: the router's whole view after it. */
  Saved: { view: PreferencesView },
  Failed: { message: Schema.String },
  QuietToggled: {},
  DayToggled: { day: Schema.String },
  StartChanged: { value: Schema.String },
  EndChanged: { value: Schema.String },
  ZonePicked: { value: Schema.String },
  BreakthroughToggled: {},
  AdviceToggled: {},
  CellToggled: { kind: Schema.String, channel: Schema.String },
  /** A settings surface's test notification: one kind row, or `*` for every kind. */
  TestAsked: { kind: Schema.String },
  TestSent: { notice: Schema.String },
  SubjectUnmuted: { subject: NotificationSubjectRef },
  /** The empty grid's way to an interruption channel: the notification-os setting that turns desktop popups on. */
  OpenedChannels: {},
  /** The scope picker: `''` for the account, or one device's id; every control below then writes that scope. */
  ScopePicked: { value: Schema.String },
})
export type NotificationRulesMessage = typeof NotificationRulesMessage.Type

type Client = KernelClient['Service']

/** A write refused or unreachable, in the operation's own words and hint. */
const failedTo = (what: string) => (error: unknown) => Effect.succeed(NotificationRulesMessage.Failed({ message: `${what} (${describeError(error)}).` }))

/** The zones this browser names, its own first; a browser without the list still offers its own zone. */
const pageZones = Effect.sync(() => {
  const browserZone = Intl.DateTimeFormat().resolvedOptions().timeZone
  const listed = typeof Intl.supportedValuesOf === 'function' ? Intl.supportedValuesOf('timeZone') : []
  return { browserZone, zones: [browserZone, ...listed.filter(zone => zone !== browserZone)] }
})

export class LoadNotificationRules extends Command.Service<LoadNotificationRules>()('notification-rules/Load', {
  args: {},
  success: NotificationRulesMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () =>
        Effect.gen(function* () {
          const view = yield* client.invoke(notificationsPreferences, {})
          const zones = yield* pageZones

          return NotificationRulesMessage.Loaded({ view, ...zones })
        }).pipe(Effect.catch(failedTo('Your notification settings could not be read; reload Settings to retry')))
    }),
  )
}

/**
 * `notifications.setQuietHours` for the account, or for one device when `device` is set: the whole window, or `null` to
 * turn that scope's quiet hours off (a device then follows the account's window again).
 */
export class SetQuietHours extends Command.Service<SetQuietHours>()('notification-rules/SetQuietHours', {
  args: { quiet: Schema.NullOr(QuietHours), device: Schema.optionalKey(Schema.String) },
  success: NotificationRulesMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client: Client = yield* KernelClient

      return input =>
        client.invoke(notificationsSetQuietHours, input).pipe(
          Effect.map(view => NotificationRulesMessage.Saved({ view })),
          Effect.catch(failedTo('Quiet hours were not saved')),
        )
    }),
  )
}

/** `notifications.setPreference` for one kind on one channel, account-wide or for one device when `device` is set. */
export class SetChannelRule extends Command.Service<SetChannelRule>()('notification-rules/SetChannelRule', {
  args: { kind: Schema.String, channel: Schema.String, decision: Schema.Literals(['enabled', 'muted']), device: Schema.optionalKey(Schema.String) },
  success: NotificationRulesMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client: Client = yield* KernelClient

      return input =>
        client.invoke(notificationsSetPreference, input).pipe(
          Effect.map(view => NotificationRulesMessage.Saved({ view })),
          Effect.catch(failedTo('The notification rule was not saved')),
        )
    }),
  )
}

/** `notifications.sendTest`: a labelled test notification to the channels one kind's row has checked (every kind with none). */
export class SendTestNotification extends Command.Service<SendTestNotification>()('notification-rules/SendTest', {
  args: { kind: Schema.String },
  success: NotificationRulesMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client: Client = yield* KernelClient

      return ({ kind }: { readonly kind: string }) =>
        client.invoke(notificationsSendTest, kind === '*' ? {} : { kind }).pipe(
          Effect.map(sent => NotificationRulesMessage.TestSent({ notice: SettingsText.sentNotice(sent) })),
          Effect.catch(failedTo('The test notification was not sent')),
        )
    }),
  )
}

/** `notifications.unmute` for one item a person muted from its own menu (a thread, a run). */
export class UnmuteSubject extends Command.Service<UnmuteSubject>()('notification-rules/UnmuteSubject', {
  args: { subject: NotificationSubjectRef },
  success: NotificationRulesMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client: Client = yield* KernelClient

      return ({ subject }) =>
        client.invoke(notificationsUnmute, { subject }).pipe(
          Effect.map(view => NotificationRulesMessage.Saved({ view })),
          Effect.catch(failedTo('The item was not unmuted')),
        )
    }),
  )
}

const Model = Schema.Struct({
  loaded: Schema.Boolean,
  /** A read answered: until then a refusal shows alone, never controls drawn over a view nobody read. */
  read: Schema.Boolean,
  error: Schema.String,
  /** The last test notification's outcome, under the grid. */
  notice: Schema.String,
  view: PreferencesView,
  zones: Schema.Array(Schema.String),
  browserZone: Schema.String,
  /** The device the controls write, or `null` for the account. */
  device: Schema.NullOr(Schema.String),
})
type Model = typeof Model.Type

const emptyView: PreferencesView = { rules: [], quietWindows: [], channels: [], kinds: [], effective: [], urgencyAdvice: 'off' }

/** The account's own window. */
const accountQuiet = (view: PreferencesView): QuietHours | undefined => view.quietWindows.find(window => window.device === null)?.quiet

/** The window the picked scope owns: the account's, or the device's own (a device without one follows the account's). */
const scopeQuiet = (model: Model): QuietHours | undefined => model.view.quietWindows.find(window => window.device === model.device)?.quiet

/** A device the view no longer lists (its subscription went away) falls back to the account scope. */
const scopeOf = (view: PreferencesView, device: string | null): string | null =>
  device !== null && (view.devices ?? []).some(entry => entry.id === device) ? device : null

const cellOf = (view: PreferencesView, kind: string, channel: string, device: string | null = null) =>
  device === null
    ? view.effective.find(cell => cell.kind === kind && cell.channel === channel)
    : view.deviceEffective?.find(cell => cell.device === device && cell.kind === kind && cell.channel === channel)

/** The write's device field: absent for the account, so an account write reads as it always did. */
const scoped = (model: Model) => (model.device === null ? {} : { device: model.device })

/** A device's own window is one picked from the account's when there is one, so turning it on starts where the person is. */
const startingQuiet = (model: Model): QuietHours =>
  (model.device === null ? undefined : accountQuiet(model.view)) ?? SettingsText.defaultQuiet(model.browserZone)

const styles = {
  section: css.class({ display: 'flex', flexDirection: 'column', gap: 3 }),
  block: css.class({ display: 'flex', flexDirection: 'column' }),
  heading: css.class({ margin: 0, marginBottom: 1, fontSize: 'sm', fontWeight: 'medium' }),
  // Linear's and VS Code's settings row: the name and its one line on the left, the control on the right, on one line.
  row: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 2,
    minHeight: '44px',
    paddingBlock: 1,
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: 'border',
    // A row too wide for a phone puts its control under its name instead of clipping it.
    phone: { flexWrap: 'wrap' },
  }),
  rowText: css.class({ flex: '1 1 auto', minWidth: 0, display: 'flex', flexDirection: 'column', gap: 0.25 }),
  label: css.class({ fontSize: 'sm', fontWeight: 'medium' }),
  control: css.class({ flex: 'none', maxWidth: '100%', display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: 1 }),
  // macOS Focus's schedule days: seven one-letter toggles, pressed in the accent's quiet fill.
  days: css.class({ display: 'flex', gap: 0.5 }),
  day: css.class({
    width: '32px',
    height: '32px',
    padding: 0,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'sm',
    backgroundColor: 'bg',
    color: 'fg-muted',
    font: 'inherit',
    fontSize: 'xs',
    fontWeight: 'medium',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover' },
    '&[aria-pressed="true"]': { backgroundColor: 'bg-active', borderColor: 'border-strong', color: 'fg' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '1px' },
    phone: { width: '44px', height: '44px' },
  }),
  time: css.class({
    boxSizing: 'border-box',
    height: '32px',
    paddingInline: 1,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'sm',
    backgroundColor: 'bg',
    color: 'fg',
    font: 'inherit',
    fontSize: 'sm',
    fontVariantNumeric: 'tabular-nums',
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '-1px' },
    phone: { height: '44px' },
  }),
  dash: css.class({ color: 'fg-muted', fontSize: 'sm' }),
  table: css.class({ width: '100%', borderCollapse: 'collapse', fontSize: 'sm' }),
  headCell: css.class({
    paddingBlock: 1,
    paddingInline: 1,
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: 'border',
    color: 'fg-muted',
    fontSize: 'xs',
    fontWeight: 'medium',
    textAlign: 'center',
    whiteSpace: 'nowrap',
  }),
  headKind: css.class({ textAlign: 'left', paddingLeft: 0, width: '100%' }),
  kindCell: css.class({
    paddingBlock: 1,
    textAlign: 'left',
    paddingRight: 1,
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: 'border',
    overflowWrap: 'anywhere',
  }),
  kindAll: css.class({ fontWeight: 'medium' }),
  kindOne: css.class({ fontWeight: 'normal' }),
  boxCell: css.class({ borderBottomWidth: '1px', borderBottomStyle: 'solid', borderBottomColor: 'border', textAlign: 'center' }),
  // The checkbox keeps its 20 px; the label around it is the 44 px target.
  boxTarget: css.class({ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', minWidth: '44px', minHeight: '44px', cursor: 'pointer' }),
  box: css.class({ width: '16px', height: '16px', margin: 0, cursor: 'pointer', _disabled: { cursor: 'default' } }),
  list: css.class({ display: 'flex', flexDirection: 'column', margin: 0, padding: 0, listStyle: 'none' }),
  link: css.class({
    flex: 'none',
    minHeight: '32px',
    paddingInline: 1,
    border: 'none',
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'accent-ink',
    font: 'inherit',
    fontSize: 'xs',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus' },
    phone: { minHeight: '44px' },
  }),
  mono: css.class({ fontFamily: 'mono', fontSize: 'xs', overflowWrap: 'anywhere' }),
}

/** The window as it is now, with one field changed: the write always carries the whole window. */
const withQuiet = (model: Model, patch: Partial<QuietHours>): QuietHours | undefined => {
  const quiet = scopeQuiet(model)
  return quiet === undefined ? undefined : { ...quiet, ...patch }
}

/** One write of the picked scope's window. */
const writeQuiet = (model: Model, quiet: QuietHours | null) => SetQuietHours.make({ quiet, ...scoped(model) })

const Definition = Html.component({ name: 'NotificationRules', model: Model, message: NotificationRulesMessage, events: IslandEvents })

export const NotificationRulesNoDeps = Definition.make({
  init: $ =>
    $.set({ loaded: false, read: false, error: '', notice: '', view: emptyView, zones: [], browserZone: 'UTC', device: null }).run(
      LoadNotificationRules.make(),
    ),
  update: {
    Loaded: ($, { view, zones, browserZone }) =>
      $.evolve({ loaded: true, read: true, error: '', view, zones: [...zones], browserZone, device: scopeOf(view, $.model.device) }),
    Saved: ($, { view }) => $.evolve({ error: '', view, device: scopeOf(view, $.model.device) }),
    Failed: ($, { message }) => $.evolve({ loaded: true, error: message }),
    QuietToggled: $ => $.run(writeQuiet($.model, scopeQuiet($.model) === undefined ? startingQuiet($.model) : null)),
    DayToggled: ($, { day }) => {
      const quiet = scopeQuiet($.model)
      if (quiet === undefined) return $
      const days = SettingsText.week
        .filter(entry => (entry.day === day ? !quiet.days.includes(entry.day) : quiet.days.includes(entry.day)))
        .map(entry => entry.day)
      return $.run(writeQuiet($.model, { ...quiet, days }))
    },
    StartChanged: ($, { value }) => {
      const quiet = withQuiet($.model, { start: value })
      return quiet === undefined ? $ : $.run(writeQuiet($.model, quiet))
    },
    EndChanged: ($, { value }) => {
      const quiet = withQuiet($.model, { end: value })
      return quiet === undefined ? $ : $.run(writeQuiet($.model, quiet))
    },
    ZonePicked: ($, { value }) => {
      const quiet = withQuiet($.model, { zone: value })
      return quiet === undefined ? $ : $.run(writeQuiet($.model, quiet))
    },
    BreakthroughToggled: $ => {
      const quiet = scopeQuiet($.model)
      return quiet === undefined ? $ : $.run(writeQuiet($.model, { ...quiet, breakthrough: quiet.breakthrough === false }))
    },
    AdviceToggled: $ => {
      const quiet = scopeQuiet($.model)
      return quiet === undefined ? $ : $.run(writeQuiet($.model, { ...quiet, breakthroughByAdvice: quiet.breakthroughByAdvice !== true }))
    },
    CellToggled: ($, { kind, channel }) =>
      $.run(
        SetChannelRule.make({
          kind,
          channel,
          decision: cellOf($.model.view, kind, channel, $.model.device)?.decision === 'enabled' ? 'muted' : 'enabled',
          ...scoped($.model),
        }),
      ),
    ScopePicked: ($, { value }) => $.evolve({ device: scopeOf($.model.view, value === '' ? null : value), notice: '' }),
    TestAsked: ($, { kind }) => $.evolve({ notice: '', error: '' }).run(SendTestNotification.make({ kind })),
    TestSent: ($, { notice }) => $.evolve({ notice, error: '' }),
    SubjectUnmuted: ($, { subject }) => $.run(UnmuteSubject.make({ subject })),
    OpenedChannels: $ => $.emit(IslandEvents.RunCommand({ command: 'settings.section', input: { section: 'general', query: 'notification-os' } })),
  },
  view: (h, model) => {
    const quiet = scopeQuiet(model)
    const devices = model.view.devices ?? []
    const device = model.device
    // A device row narrows push only: desktop popups and mail belong to the account, so a device draws its push column.
    const deviceChannels = [...new Set((model.view.deviceEffective ?? []).filter(cell => cell.device === device).map(cell => cell.channel))]
    const interruptions = device === null ? model.view.channels.filter(channel => channel !== inAppChannel) : deviceChannels
    const followed = device === null || quiet !== undefined ? undefined : accountQuiet(model.view)
    const quietNote = followed === undefined ? SettingsText.quietSummary(quiet) : `Uses the account’s quiet hours: ${SettingsText.quietSummary(followed)}`
    const rows = [{ id: '*', title: 'All notifications' }, ...model.view.kinds]
    const mutedItems = model.view.rules.filter(rule => rule.subject !== null && rule.device === null && rule.decision === 'muted')
    const zoneOptions = [...new Set([...(quiet === undefined ? [] : [quiet.zone]), ...model.zones])].map(zone => ({ value: zone, label: zone }))

    const row = (
      input: { readonly label: string; readonly labelFor?: string; readonly note?: string; readonly attr: string },
      ...control: View.Children<NotificationRulesMessage>
    ) =>
      h.div
        .class(styles.row)
        .attr('data-notification-rule', input.attr)
        .children(
          h.div
            .class(styles.rowText)
            .children(
              input.labelFor === undefined
                ? h.span.class(styles.label).children(input.label)
                : h.label.class(styles.label).attr('for', input.labelFor).children(input.label),
              input.note === undefined ? [] : h.span.class(settingsNote).attr('data-quiet-summary', '').children(input.note),
            ),
          h.div.class(styles.control).children(...control),
        )

    const quietRows =
      quiet === undefined
        ? []
        : [
            row(
              { label: 'Days', attr: 'days' },
              h.div
                .class(styles.days)
                .attr('role', 'group')
                .attr('aria-label', 'Quiet days')
                .children(
                  ...SettingsText.week.map(entry =>
                    h.button
                      .attr('type', 'button')
                      .class(styles.day)
                      .attr('data-quiet-day', entry.day)
                      .attr('aria-label', entry.name)
                      .attr('aria-pressed', String(quiet.days.includes(entry.day)))
                      .on('click', () => NotificationRulesMessage.DayToggled({ day: entry.day }))
                      .children(entry.letter),
                  ),
                ),
            ),
            row(
              { label: 'From', labelFor: 'quiet-start', attr: 'hours' },
              h.input
                .attr('type', 'time')
                .attr('id', 'quiet-start')
                .attr('aria-label', 'Quiet from')
                .class(styles.time)
                .value(quiet.start)
                .on('change', ({ value }) => NotificationRulesMessage.StartChanged({ value })),
              h.span.class(styles.dash).attr('aria-hidden', 'true').children('to'),
              h.input
                .attr('type', 'time')
                .attr('id', 'quiet-end')
                .attr('aria-label', 'Quiet until')
                .class(styles.time)
                .value(quiet.end)
                .on('change', ({ value }) => NotificationRulesMessage.EndChanged({ value })),
            ),
            row(
              { label: 'Time zone', labelFor: 'quiet-zone', attr: 'zone' },
              SelectField(h, {
                key: 'quiet-zone',
                props: { id: 'quiet-zone', label: 'Time zone', value: quiet.zone, wide: true, options: zoneOptions },
                onEmit: event => NotificationRulesMessage.ZonePicked({ value: event.value }),
              }),
            ),
            row(
              { label: 'Blocking notifications break through', attr: 'breakthrough' },
              switchControl(h, {
                id: 'quiet-breakthrough',
                label: 'Blocking notifications break through',
                checked: quiet.breakthrough !== false,
                onToggle: NotificationRulesMessage.BreakthroughToggled(),
                showLabel: false,
              }),
            ),
            ...(model.view.urgencyAdvice === 'decide'
              ? [
                  row(
                    { label: 'Urgent notifications break through', attr: 'advice' },
                    switchControl(h, {
                      id: 'quiet-advice',
                      label: 'Urgent notifications break through',
                      checked: quiet.breakthroughByAdvice === true,
                      onToggle: NotificationRulesMessage.AdviceToggled(),
                      showLabel: false,
                    }),
                  ),
                ]
              : []),
          ]

    // The desktop popup is the notification-os plugin, off by default (M62): with it off, the account's rules say how to
    // turn it on instead of leaving a missing column to explain itself. A device's rules draw push only, so they don't.
    const desktopOff =
      device !== null || model.view.channels.includes('desktop')
        ? []
        : h.div
            .class(styles.row)
            .attr('data-notification-desktop', 'off')
            .children(
              // One paragraph inside the column: the column lays its children out as lines, and the command reads inline.
              h.div
                .class(styles.rowText)
                .children(
                  h.p
                    .class(settingsNote)
                    .children(
                      'Desktop notifications are off: they come from the OS notifications plugin, which stays off until the owner turns it on in Settings › General, or runs ',
                      h.span.class(styles.mono).children('notre plugins enable notification-os'),
                      ' on the machine that runs the server.',
                    ),
                ),
              h.button
                .attr('type', 'button')
                .class(styles.link)
                .attr('data-notification-open-channels', '')
                .on('click', () => NotificationRulesMessage.OpenedChannels())
                .children('Desktop notifications'),
            )

    const grid =
      interruptions.length === 0
        ? h.div
            .class(styles.row)
            .attr('data-notification-channels', 'none')
            .children(h.p.class(classes(settingsNote, styles.rowText)).children('Notifications arrive in the inbox only.'))
        : h.table
            .class(styles.table)
            .attr('data-notification-grid', '')
            .attr('aria-labelledby', 'notification-grid-title')
            .children(
              h.thead.children(
                h.tr.children(
                  h.th.attr('scope', 'col').class(classes(styles.headCell, styles.headKind)).children('Notification'),
                  ...interruptions.map(channel =>
                    h.th.attr('scope', 'col').class(styles.headCell).attr('data-channel', channel).children(SettingsText.channelLabel(channel)),
                  ),
                ),
              ),
              h.tbody.children(
                ...rows.map(kind =>
                  h.tr
                    .key(kind.id)
                    .attr('data-notification-kind', kind.id)
                    .children(
                      h.th
                        .attr('scope', 'row')
                        .class(classes(styles.kindCell, kind.id === '*' ? styles.kindAll : styles.kindOne))
                        .attr('data-tip', kind.id === '*' ? undefined : kind.id)
                        .children(
                          kind.title,
                          h.button
                            .attr('type', 'button')
                            .attr('data-send-test', kind.id)
                            .attr('aria-label', kind.id === '*' ? 'Send a test notification for every kind' : `Send a test notification for ${kind.title}`)
                            .class(styles.link)
                            .on('click', () => NotificationRulesMessage.TestAsked({ kind: kind.id }))
                            .children('Send test'),
                        ),
                      ...interruptions.map(channel => {
                        const cell = cellOf(model.view, kind.id, channel, device)
                        const unavailable = cell?.decision === 'unavailable'
                        return h.td.class(styles.boxCell).children(
                          h.label.class(styles.boxTarget).children(
                            h.input
                              .attr('type', 'checkbox')
                              .class(styles.box)
                              .attr('data-cell', `${kind.id}/${channel}`)
                              .attr('aria-label', `${kind.title}: ${SettingsText.channelLabel(channel)}`)
                              .checked(cell?.decision === 'enabled')
                              .disabled(unavailable)
                              .on('change', () => NotificationRulesMessage.CellToggled({ kind: kind.id, channel })),
                          ),
                        )
                      }),
                    ),
                ),
              ),
            )

    return h.section
      .attr('data-notification-rules', model.loaded ? 'ready' : 'loading')
      .attr('aria-label', 'Notification rules')
      .class(classes(settingsPanel, styles.section))
      .children(
        model.error === '' ? [] : h.p.attr('role', 'alert').class(classes(settingsNote, inlineError)).children(model.error),
        model.loaded ? [] : h.p.class(settingsNote).attr('data-notification-rules-reading', '').children('Reading your notification settings…'),
        !model.read || devices.length === 0
          ? []
          : h.div.class(styles.block).children(
              row(
                { label: 'Rules for', labelFor: 'notification-scope', attr: 'scope' },
                h.div.attr('data-notification-scope', '').children(
                  SelectField(h, {
                    key: 'notification-scope',
                    props: {
                      id: 'notification-scope',
                      label: 'Rules for',
                      value: device ?? '',
                      wide: true,
                      options: [
                        { value: '', label: 'Every device' },
                        ...devices.map(entry => ({ value: entry.id, label: entry.label ?? `Device ${entry.id.slice(0, 8)}` })),
                      ],
                    },
                    onEmit: event => NotificationRulesMessage.ScopePicked({ value: event.value }),
                  }),
                ),
              ),
              device === null
                ? []
                : h.p
                    .class(settingsNote)
                    .attr('data-device-note', '')
                    .children('A device can only be quieter than the account: what the account turns off stays off here.'),
            ),
        !model.read
          ? []
          : h.div.class(styles.block).children(
              h.h3.class(styles.heading).children('Schedule'),
              row(
                { label: 'Quiet hours', note: quietNote, attr: 'quiet' },
                switchControl(h, {
                  id: 'quiet-hours',
                  label: 'Quiet hours',
                  checked: quiet !== undefined,
                  onToggle: NotificationRulesMessage.QuietToggled(),
                  disabled: !model.loaded,
                  showLabel: false,
                }),
              ),
              ...quietRows,
            ),
        !model.read
          ? []
          : h.div
              .class(styles.block)
              .children(h.h3.class(styles.heading).attr('id', 'notification-grid-title').children('Where notifications reach you'), grid, desktopOff),
        model.notice === '' ? [] : h.p.attr('role', 'status').attr('data-notification-test', '').class(settingsNote).children(model.notice),
        mutedItems.length === 0
          ? []
          : h.div.class(styles.block).children(
              h.h3.class(styles.heading).attr('id', 'notification-muted-title').children('Muted'),
              h.ul
                .class(styles.list)
                .attr('aria-labelledby', 'notification-muted-title')
                .children(
                  ...mutedItems.map(rule => {
                    const subject = rule.subject ?? { kind: '', id: '' }
                    return h.li
                      .key(`${subject.kind}/${subject.id}`)
                      .class(styles.row)
                      .attr('data-muted-subject', `${subject.kind}/${subject.id}`)
                      .children(
                        h.span.class(styles.rowText).children(h.span.class(styles.mono).children(`${subject.kind} ${subject.id}`)),
                        h.button
                          .attr('type', 'button')
                          .class(styles.link)
                          .attr('aria-label', `Unmute ${subject.kind} ${subject.id}`)
                          .on('click', () => NotificationRulesMessage.SubjectUnmuted({ subject }))
                          .children('Unmute'),
                      )
                  }),
                ),
            ),
      )
  },
})

/** The section on Effect UI: the read and every write go through the page's own connection. */
export const NotificationRules = NotificationRulesNoDeps.pipe(
  Component.provide([LoadNotificationRules.layer, SetQuietHours.layer, SetChannelRule.layer, UnmuteSubject.layer, SendTestNotification.layer]),
)

export default { component: NotificationRules, events: IslandEvents } satisfies IslandModule
