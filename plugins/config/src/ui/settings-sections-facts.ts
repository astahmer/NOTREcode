import { SettingsCategory } from '@notrecode/runtime-contracts/settings-category'
import { Schema } from 'effect'
import { makePanelChannels } from '@notrecode/web-plugin/panel-channel'
import { SettingsOrigin } from '@notrecode/web-plugin/settings-origin'

/**
 * What Settings' section list draws, as the shell publishes it on every draw (`settings-sections-part.ts`): the shell
 * keeps the filter, the focused row and the phone's push, because its commands (`settings.open`) and the address bar act
 * on them, and it draws the shown section's panel itself; the island (`settings-sections-component.ts`) draws the list.
 */
export const SettingsSectionsFacts = Schema.Struct({
  groups: Schema.Array(
    Schema.Struct({
      title: Schema.String,
      /** The heading's category: its rows' icons take the category's tone (DSH's settings column). */
      category: SettingsCategory,
      sections: Schema.Array(
        Schema.Struct({
          value: Schema.String,
          label: Schema.String,
          icon: Schema.String,
          index: Schema.Number,
          /** The panel kind the row opens elsewhere (`''`: it shows its section here). */
          opens: Schema.String,
          /** The plugin whose settings the row covers (`''`: none): a Plugins row's glyph wears that plugin's tone. */
          plugin: Schema.String,
        }),
      ),
    }),
  ),
  /** The left rail's folders, and every view on it: what a ⋯ menu keeps, moves to a folder or takes out of one. */
  folders: Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String })),
  rail: Schema.Array(Schema.Struct({ kind: Schema.String, section: Schema.String, panel: Schema.String, folder: Schema.String })),
  /** How many sections each origin lists under the search: the All / notrecode / Plugins counts. */
  counts: Schema.Struct({ all: Schema.Number, harness: Schema.Number, plugins: Schema.Number }),
  origin: SettingsOrigin,
  query: Schema.String,
  modified: Schema.Boolean,
  /** The roving tab stop and the Enter target. */
  focused: Schema.String,
  /** The section whose panel is shown; `''` while the search results are. */
  selected: Schema.String,
  activeLabel: Schema.String,
  phone: Schema.Boolean,
  /** What Settings draws around a section (`web.settingsChrome`): under `crumb` the list carries the one search and a phone shows it as an icon rail. */
  chrome: Schema.Literals(['full', 'crumb']),
  /** A phone pushed past the list into the shown section's panel. */
  pushed: Schema.Boolean,
  /**
   * The messages this draw sends the list's own update, as "message + tag" pairs (the Command shape, which is the only
   * form a Section's `run` takes from data): a plugin contributes its views after the first paint, so which section showed
   * and which plugin its `Open …` row offers (`SectionAsked`) cannot travel as data without running while it draws. The
   * island (`settings-sections-component.ts`) turns each pair back into its Command.
   */
  asked: Schema.Array(Schema.Tuple([Schema.Unknown, Schema.String])),
})
export type SettingsSectionsFacts = typeof SettingsSectionsFacts.Type

const emptyFacts: SettingsSectionsFacts = {
  groups: [],
  folders: [],
  rail: [],
  counts: { all: 0, harness: 0, plugins: 0 },
  origin: 'all',
  query: '',
  modified: false,
  focused: '',
  selected: '',
  activeLabel: '',
  phone: false,
  chrome: 'full',
  pushed: false,
  asked: [],
}

const sameFacts = (left: SettingsSectionsFacts, right: SettingsSectionsFacts): boolean => JSON.stringify(left) === JSON.stringify(right)

/** One list per page: the dialog and the Settings tab draw the same Bundle's state. */
export const settingsSectionsFacts = makePanelChannels({ empty: emptyFacts, same: sameFacts }).of('settings')
