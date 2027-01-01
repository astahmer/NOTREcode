import { Schema } from 'effect'

/**
 * The headings Settings lists its sections under, in the order it draws them, and the area a plugin declares in its
 * manifest: one taxonomy, so the Plugins page groups plugins by the same words the settings list uses.
 */
export const SettingsCategory = Schema.Literals(['general', 'people', 'models', 'data', 'advanced', 'plugins'])
export type SettingsCategory = typeof SettingsCategory.Type

export const settingsCategoryTitles = {
  general: 'General',
  people: 'People & sharing',
  models: 'Agents & models',
  data: 'Data',
  advanced: 'Advanced',
  plugins: 'Plugins',
} satisfies Record<SettingsCategory, string>

/** One entry of a custom Settings list: a section by its id (`general`, `plugin:<id>`, `config:<plugin>`), under another label or icon when given. */
const SettingsNavSection = Schema.Struct({
  section: Schema.String.check(Schema.isNonEmpty()),
  label: Schema.optionalKey(Schema.String.check(Schema.isNonEmpty())),
  /** An `iconMasks` name that replaces the section's own glyph (`keyboard`, `palette`…). */
  icon: Schema.optionalKey(Schema.String.check(Schema.isNonEmpty())),
})

/**
 * Settings' list arranged by hand (`web.settingsNav`): headings in order, each naming its sections. A heading titled `''`
 * draws no title. The heading marked `rest` gathers every section the others leave out; with none, they follow under
 * `Plugins`. Empty: the built-in headings.
 */
export const SettingsNav = Schema.Array(
  Schema.Struct({
    title: Schema.String,
    sections: Schema.Array(SettingsNavSection),
    rest: Schema.optionalKey(Schema.Boolean),
  }),
)
export type SettingsNav = typeof SettingsNav.Type
