import { Command, Component } from '@effect/ui'
import { deviceStore } from '@notrecode/web-plugin/device-store'
import { Effect, Schema } from 'effect'
import { RunningShows } from './running-group.ts'

/**
 * How the thread list draws its rows: one line per row or a second line with what the run does or asks, the maker's
 * logo and name of the model, every parent's subagents drawn under it, who started a row, who is on it now and Here now
 * under the list (People: a shared installation's faces, which some people would rather not see), its project's mark or
 * name, and a phone's row of one-tap filters over the list.
 */
export const DisplayOption = Schema.Literals([
  'dense',
  'modelLogos',
  'modelNames',
  'expandSubagents',
  'runningSubagentsOnly',
  'creators',
  'presence',
  'hereNow',
  'projectIcon',
  'projectName',
  'filterRow',
  'largeIcon',
  'quietHead',
  'stateLine',
])
export type DisplayOption = typeof DisplayOption.Type

/** Every switch of the Display menu, as the list draws it. */
export type ListDisplay = { readonly [K in DisplayOption]: boolean } & { readonly runningShows: RunningShows }

/** Today's list: the defaults before the installation or the person says otherwise. */
const displayDefaults: ListDisplay = {
  dense: true,
  modelLogos: true,
  modelNames: false,
  expandSubagents: true,
  runningSubagentsOnly: true,
  runningShows: 'subagents',
  creators: true,
  presence: true,
  hereNow: true,
  projectIcon: true,
  projectName: false,
  filterRow: true,
  largeIcon: false,
  quietHead: false,
  stateLine: false,
}

/**
 * What the installation's `threads.listDisplay` or this device chose, field by field: a field is present only once it
 * was set, so a field left out keeps the default beneath it.
 */
export const DisplayChoice = Schema.Struct({
  dense: Schema.optionalKey(Schema.Boolean),
  modelLogos: Schema.optionalKey(Schema.Boolean),
  modelNames: Schema.optionalKey(Schema.Boolean),
  expandSubagents: Schema.optionalKey(Schema.Boolean),
  runningSubagentsOnly: Schema.optionalKey(Schema.Boolean),
  runningShows: Schema.optionalKey(RunningShows),
  creators: Schema.optionalKey(Schema.Boolean),
  presence: Schema.optionalKey(Schema.Boolean),
  hereNow: Schema.optionalKey(Schema.Boolean),
  projectIcon: Schema.optionalKey(Schema.Boolean),
  projectName: Schema.optionalKey(Schema.Boolean),
  filterRow: Schema.optionalKey(Schema.Boolean),
  largeIcon: Schema.optionalKey(Schema.Boolean),
  quietHead: Schema.optionalKey(Schema.Boolean),
  stateLine: Schema.optionalKey(Schema.Boolean),
})
export type DisplayChoice = typeof DisplayChoice.Type

/** What `threads.listDisplay` holds: a device's switches, and `'phone'` for a large icon or a state line on phones only. */
export const InstallationDisplay = Schema.Struct({
  ...DisplayChoice.fields,
  largeIcon: Schema.optionalKey(Schema.Union([Schema.Boolean, Schema.Literal('phone')])),
  stateLine: Schema.optionalKey(Schema.Union([Schema.Boolean, Schema.Literal('phone')])),
})
export type InstallationDisplay = typeof InstallationDisplay.Type

/** One switch: what this device chose, else the installation's default (`phone`: this screen is one), else today's list. */
export const resolveListDisplay = (installation: InstallationDisplay, chosen: DisplayChoice, phone: boolean): ListDisplay => ({
  dense: chosen.dense ?? installation.dense ?? displayDefaults.dense,
  // A phone's row keeps one badge, its state: the maker's logo waits for whoever asks for it.
  modelLogos: chosen.modelLogos ?? installation.modelLogos ?? (!phone && displayDefaults.modelLogos),
  modelNames: chosen.modelNames ?? installation.modelNames ?? displayDefaults.modelNames,
  expandSubagents: chosen.expandSubagents ?? installation.expandSubagents ?? displayDefaults.expandSubagents,
  runningSubagentsOnly: chosen.runningSubagentsOnly ?? installation.runningSubagentsOnly ?? displayDefaults.runningSubagentsOnly,
  runningShows: chosen.runningShows ?? installation.runningShows ?? displayDefaults.runningShows,
  creators: chosen.creators ?? installation.creators ?? displayDefaults.creators,
  presence: chosen.presence ?? installation.presence ?? displayDefaults.presence,
  hereNow: chosen.hereNow ?? installation.hereNow ?? displayDefaults.hereNow,
  projectIcon: chosen.projectIcon ?? installation.projectIcon ?? displayDefaults.projectIcon,
  projectName: chosen.projectName ?? installation.projectName ?? displayDefaults.projectName,
  filterRow: chosen.filterRow ?? installation.filterRow ?? displayDefaults.filterRow,
  largeIcon: chosen.largeIcon ?? (installation.largeIcon === 'phone' ? phone : installation.largeIcon) ?? displayDefaults.largeIcon,
  quietHead: chosen.quietHead ?? installation.quietHead ?? displayDefaults.quietHead,
  // A phone's row says its state in words under the title: the glyph alone was a dot to decode (owner 2026-12-30).
  stateLine: chosen.stateLine ?? (installation.stateLine === 'phone' ? phone : installation.stateLine) ?? (phone || displayDefaults.stateLine),
})

/**
 * Only what this device chose, never a default: the store tells "never chosen" from "chosen", so a default set by the
 * installation reaches every switch nobody touched. Kept like the list's folds (`list-folds.ts`), never the URL: a
 * shared link carries what is listed, not how dense the reader likes it.
 */
const store = deviceStore('notrecode.thread-list.display', DisplayChoice, {})

export const readDisplayChoice = (): DisplayChoice => store.read()

export const RememberListDisplay = Command.make('RememberThreadListDisplay', { args: { display: DisplayChoice } }, ({ display }) =>
  Effect.sync(() => store.write(display)).pipe(Effect.as(Component.noop)),
)
