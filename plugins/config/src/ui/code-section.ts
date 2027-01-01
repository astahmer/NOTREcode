import { UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { IslandEvents, type IslandModule } from '@notrecode/web-plugin'
import { pluginSettings } from '@notrecode/web-plugin/settings-form'
import { Schema } from 'effect'
import { codeSettingKeys } from '../ui-metadata.ts'

/**
 * Settings › Code: the settings a thread that writes code needs, drawn by the one settings renderer (`pluginSettings`, the rows
 * of `plugins/config/src/ui/settings-form.ts`) in the order `codeSettingKeys` lists. Keys no loaded plugin has and keys
 * whose plugin is off are left out there, so the section stays useful with a plugin turned off.
 */
const CodeSettingsDef = Html.component({ name: 'CodeSettings', model: Schema.Null, message: UiSchema.TaggedEnum({}), events: IslandEvents })

export const CodeSettings = CodeSettingsDef.make({
  init: () => null,
  update: {},
  view: h => pluginSettings(h, { plugin: '', key: 'code-settings', keys: codeSettingKeys }),
})

export default { component: CodeSettings, events: IslandEvents } satisfies IslandModule
