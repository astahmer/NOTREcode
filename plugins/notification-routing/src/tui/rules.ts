import { type ScreenRow, type ScreenSpec, ScreenSpecs } from '@notrecode/cli-plugin/tui'
import { inAppChannel } from '@notrecode/runtime-contracts/notifications'
import { Option, Schema } from 'effect'
import { NotificationSubjectRef, PreferencesView, QuietHours } from '../contracts.ts'
import { SettingsText } from '../settings-text.ts'

/**
 * The Notification rules screen: the web section's settings in the terminal (`/notification-rules`). Tab moves from quiet
 * hours to one section per interruption channel (each kind with whether it reaches you there) to the items muted from
 * their own menu. `q` turns quiet hours on (every day, 22:00–08:00, in this terminal's zone) or off, `b` flips whether
 * blocking notifications break through, `t` flips one kind on one channel, `u` unmutes an item; every key is one write
 * and the screen reloads to the router's answer. Each push device (a phone's installed app, a browser) then gets its own
 * section with the same keys scoped to it: its quiet hours (or the account's it follows) and its push rows, which can
 * only be quieter than the account's.
 */

/** A row's window and scope: `device` absent for the account; `follows` is the account window a device without its own uses. */
const QuietRow = Schema.Struct({
  quiet: Schema.NullOr(QuietHours),
  device: Schema.optionalKey(Schema.String),
  follows: Schema.optionalKey(Schema.NullOr(QuietHours)),
})
const CellRow = Schema.Struct({
  kind: Schema.String,
  channel: Schema.String,
  on: Schema.Boolean,
  unavailable: Schema.Boolean,
  device: Schema.optionalKey(Schema.String),
})
const decodeCell = Schema.decodeUnknownOption(CellRow)
const MutedRow = Schema.Struct({ subject: NotificationSubjectRef })

/** The window a fresh `q` writes: Slack's default schedule in the zone this terminal reports. */
export const quietOn = (zone: string): QuietHours => SettingsText.defaultQuiet(zone)

const terminalZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone

const quietDetail = (quiet: QuietHours) =>
  `${SettingsText.quietSummary(quiet)} · ${quiet.breakthrough === false ? 'nothing breaks through' : 'blocking breaks through'}`

/** The write's device field: absent for the account row, so an account write reads as it always did. */
const scope = (device: string | undefined) => (device === undefined ? {} : { device })

/** A window as a write carries it: a fresh copy, never the decoded row's frozen arrays. */
const copyQuiet = (quiet: QuietHours): QuietHours => ({ ...quiet, days: [...quiet.days] })

const rows = (output: Schema.Json): ReadonlyArray<ScreenRow> => {
  const view = ScreenSpecs.decode(PreferencesView, output)
  const quiet = view.quietWindows.find(window => window.device === null)?.quiet
  const interruptions = view.channels.filter(channel => channel !== inAppChannel)
  const kinds = [{ id: '*', title: 'All notifications' }, ...view.kinds]
  const quietRow: ScreenRow = {
    key: 'quiet',
    label: 'Quiet hours',
    detail: quiet === undefined ? 'off' : quietDetail(quiet),
    section: 'quiet hours',
    data: { quiet: quiet === undefined ? null : { ...quiet, days: [...quiet.days] } },
  }
  const cells: ReadonlyArray<ScreenRow> =
    interruptions.length === 0
      ? [
          {
            key: 'channels-none',
            label: 'Inbox only',
            detail: 'turn on OS notifications (`notre plugins enable notification-os`) in /config, or web push in the web Settings',
            section: 'channels',
            data: {},
          },
        ]
      : interruptions.flatMap(channel =>
          kinds.map(kind => {
            const decision = view.effective.find(cell => cell.kind === kind.id && cell.channel === channel)?.decision ?? 'enabled'
            const on = decision === 'enabled'
            return {
              key: `cell:${kind.id}/${channel}`,
              label: `${on ? '●' : '○'} ${kind.title}`,
              detail: decision === 'unavailable' ? 'not available on this device' : on ? 'on' : 'off',
              section: SettingsText.channelLabel(channel),
              data: { kind: kind.id, channel, on, unavailable: decision === 'unavailable' },
            }
          }),
        )
  const muted = view.rules
    .filter(rule => rule.subject !== null && rule.device === null && rule.decision === 'muted')
    .flatMap(rule =>
      rule.subject === null
        ? []
        : [
            {
              key: `muted:${rule.subject.kind}/${rule.subject.id}`,
              label: `${rule.subject.kind} ${rule.subject.id}`,
              detail: 'muted from its own menu',
              section: 'muted',
              data: { subject: { kind: rule.subject.kind, id: rule.subject.id } },
            },
          ],
    )
  const deviceRows = (view.devices ?? []).flatMap((device): ReadonlyArray<ScreenRow> => {
    const section = device.label ?? `Device ${device.id.slice(0, 8)}`
    const own = view.quietWindows.find(window => window.device === device.id)?.quiet
    const deviceQuiet: ScreenRow = {
      key: `quiet:${device.id}`,
      label: 'Quiet hours',
      detail: own !== undefined ? quietDetail(own) : quiet !== undefined ? `uses the account’s: ${SettingsText.quietSummary(quiet)}` : 'off',
      section,
      data: { quiet: own === undefined ? null : copyQuiet(own), device: device.id, follows: quiet === undefined ? null : copyQuiet(quiet) },
    }
    const pushRows = (view.deviceEffective ?? [])
      .filter(cell => cell.device === device.id)
      .map((cell): ScreenRow => {
        const on = cell.decision === 'enabled'
        const title = kinds.find(kind => kind.id === cell.kind)?.title ?? cell.kind
        return {
          key: `cell:${device.id}/${cell.kind}/${cell.channel}`,
          label: `${on ? '●' : '○'} ${SettingsText.channelLabel(cell.channel)}: ${title}`,
          detail: cell.decision === 'unavailable' ? 'not available on this device' : on ? 'on' : 'off',
          section,
          data: { kind: cell.kind, channel: cell.channel, on, unavailable: cell.decision === 'unavailable', device: device.id },
        }
      })
    return [deviceQuiet, ...pushRows]
  })
  return [quietRow, ...cells, ...deviceRows, ...muted]
}

const isQuietRow = (row: ScreenRow) => row.key === 'quiet' || row.key.startsWith('quiet:')

/** A box a key can flip: a kind on a channel this device can use. */
const isCell = (row: ScreenRow) => Option.match(decodeCell(row.data), { onNone: () => false, onSome: cell => !cell.unavailable })

const rulesScreen: ScreenSpec = {
  id: 'notification-rules',
  title: 'Notification rules',
  slash: 'notification-rules',
  load: { operation: 'notifications.preferences', input: () => ({}) },
  rows,
  actions: [
    {
      key: 'q',
      label: 'Quiet hours on or off',
      operation: 'notifications.setQuietHours',
      input: row => {
        const decoded = ScreenSpecs.decode(QuietRow, row.data)
        // A device's own window starts from the account's it followed, so turning it on changes nothing until edited.
        const starting = decoded.follows == null ? quietOn(terminalZone()) : copyQuiet(decoded.follows)
        return { quiet: decoded.quiet === null ? starting : null, ...scope(decoded.device) }
      },
      appliesTo: isQuietRow,
      confirm: false,
      after: 'reload',
    },
    {
      key: 'b',
      label: 'Blocking breaks through',
      operation: 'notifications.setQuietHours',
      input: row => {
        const decoded = ScreenSpecs.decode(QuietRow, row.data)
        const quiet = decoded.quiet
        if (quiet === null) throw new Error('quiet hours are off: press q to turn them on first')
        return { quiet: { ...copyQuiet(quiet), breakthrough: quiet.breakthrough === false }, ...scope(decoded.device) }
      },
      appliesTo: isQuietRow,
      confirm: false,
      after: 'reload',
    },
    {
      key: 't',
      label: 'On or off for this channel',
      operation: 'notifications.setPreference',
      input: row => {
        const cell = ScreenSpecs.decode(CellRow, row.data)
        return { kind: cell.kind, channel: cell.channel, decision: cell.on ? 'muted' : 'enabled', ...scope(cell.device) }
      },
      appliesTo: isCell,
      confirm: false,
      after: 'reload',
    },
    {
      key: 'u',
      label: 'Unmute',
      operation: 'notifications.unmute',
      input: row => ({ subject: { ...ScreenSpecs.decode(MutedRow, row.data).subject } }),
      appliesTo: row => row.key.startsWith('muted:'),
      confirm: false,
      after: 'reload',
    },
  ],
}

export default rulesScreen
