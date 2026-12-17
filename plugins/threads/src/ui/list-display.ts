import { Command, Component } from '@effect/ui'
import { deviceStore } from '@notrecode/web-plugin/device-store'
import { Effect, Schema } from 'effect'

/**
 * How the thread list draws its rows on this device (the View menu's Display): one line per row or a second line with
 * what the run does or asks, the model's name beside its maker's logo, and every parent's subagents drawn under it.
 * Device-local presentation, kept like the list's folds (`list-folds.ts`), never the URL: a shared link carries what is
 * listed, not how dense the reader likes it.
 */
const ListDisplay = Schema.Struct({ dense: Schema.Boolean, modelNames: Schema.Boolean, expandSubagents: Schema.Boolean })
export type ListDisplay = typeof ListDisplay.Type

/** One option the View menu flips. */
export const DisplayOption = Schema.Literals(['dense', 'modelNames', 'expandSubagents'])
export type DisplayOption = typeof DisplayOption.Type

const store = deviceStore('notrecode.thread-list.display', ListDisplay, { dense: true, modelNames: false, expandSubagents: true })

export const readListDisplay = (): ListDisplay => store.read()

export const RememberListDisplay = Command.make('RememberThreadListDisplay', { args: { display: ListDisplay } }, ({ display }) =>
  Effect.sync(() => store.write(display)).pipe(Effect.as(Component.noop)),
)
