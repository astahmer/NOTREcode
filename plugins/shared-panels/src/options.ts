import { PanelLimits } from '@notrecode/runtime-contracts/shared-panels'
import { Schema } from 'effect'

/** The plugin configuration (`plugins.builtin.shared-panels.config`), schema-only so a boot with it off pays nothing. */
export const SharedPanelsOptions = Schema.Struct({
  ceiling: Schema.optionalKey(
    Schema.Struct({
      keys: Schema.optionalKey(PanelLimits.fields.keys),
      valueBytes: Schema.optionalKey(PanelLimits.fields.valueBytes),
      totalBytes: Schema.optionalKey(PanelLimits.fields.totalBytes),
    }),
  ).annotate({
    description:
      'The most one shared panel may keep, whatever the plugin that owns it asks for. Default 5,000 keys, 64,000 bytes a value and 8,000,000 bytes a panel.',
  }),
})
export type SharedPanelsOptions = typeof SharedPanelsOptions.Type
