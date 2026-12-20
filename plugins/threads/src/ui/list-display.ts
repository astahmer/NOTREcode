import { Command, Component } from '@effect/ui'
import { deviceStore } from '@notrecode/web-plugin/device-store'
import { Effect, Schema } from 'effect'

/**
 * How the thread list draws its rows on this device (the View menu's Display): one line per row or a second line with
 * what the run does or asks, the maker's logo of the model (on unless turned off), the model's name beside it, every parent's subagents drawn under it, who started a row, who is on it now and Here now
 * under the list (People: a shared installation's faces, which some people would rather not see), and its project's mark
 * or name.
 * Device-local presentation, kept like the list's folds (`list-folds.ts`), never the URL: a shared link carries what is
 * listed, not how dense the reader likes it.
 */
const ListDisplay = Schema.Struct({
  dense: Schema.Boolean,
  /** Optional so a display kept before the option existed still reads: absent means on. */
  modelLogos: Schema.optionalKey(Schema.Boolean),
  modelNames: Schema.Boolean,
  expandSubagents: Schema.Boolean,
  /** Under a parent opened because it runs, only its running subagents; absent (kept before the option existed) means on. */
  runningSubagentsOnly: Schema.optionalKey(Schema.Boolean),
  /** Who started a row beside its title (`mcp:claude-code`, a teammate); absent (kept before the option existed) means on. */
  creators: Schema.optionalKey(Schema.Boolean),
  /** Who is on a row now (`presence.row-avatars`, their faces and who types); absent (kept before the option existed) means on. */
  presence: Schema.optionalKey(Schema.Boolean),
  /** Here now under the list (`presence.here-now`); absent (kept before the option existed) means on. */
  hereNow: Schema.optionalKey(Schema.Boolean),
  /** The project's mark between a row's state and its title; absent (kept before the option existed) means off. */
  projectIcon: Schema.optionalKey(Schema.Boolean),
  /** A line under a row with its project's mark and name; absent (kept before the option existed) means off. */
  projectName: Schema.optionalKey(Schema.Boolean),
})
export type ListDisplay = typeof ListDisplay.Type

/** One option the View menu flips. */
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
])
export type DisplayOption = typeof DisplayOption.Type

const store = deviceStore('notrecode.thread-list.display', ListDisplay, {
  dense: true,
  modelLogos: true,
  modelNames: false,
  expandSubagents: true,
  runningSubagentsOnly: true,
  creators: true,
  presence: true,
  hereNow: true,
  projectIcon: false,
  projectName: false,
})

export const readListDisplay = (): Required<ListDisplay> => {
  const display = store.read()
  return {
    ...display,
    modelLogos: display.modelLogos ?? true,
    runningSubagentsOnly: display.runningSubagentsOnly ?? true,
    creators: display.creators ?? true,
    presence: display.presence ?? true,
    hereNow: display.hereNow ?? true,
    projectIcon: display.projectIcon ?? false,
    projectName: display.projectName ?? false,
  }
}

export const RememberListDisplay = Command.make('RememberThreadListDisplay', { args: { display: ListDisplay } }, ({ display }) =>
  Effect.sync(() => store.write(display)).pipe(Effect.as(Component.noop)),
)
