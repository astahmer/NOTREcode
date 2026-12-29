import { Command, Component } from '@effect/ui'
import { Effect } from 'effect'
import { DiffSettings, tryToKeepDiffSettings } from './diff-settings-storage.ts'

export class KeepDiffSettings extends Command.Service<KeepDiffSettings>()('pr-cockpit/KeepDiffSettings', {
  args: { settings: DiffSettings },
  success: Component.Noop,
  mode: 'queue',
}) {
  static readonly layer = this.toLayer(({ settings }) => Effect.as(tryToKeepDiffSettings(settings), Component.noop))
}
