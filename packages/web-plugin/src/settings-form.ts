import type { Component } from '@effect/ui'
import type { Html } from '@effect/ui/html'
import { Schema } from 'effect'
import type { KernelClient } from './client.ts'
import { HintActions } from './hint-actions.ts'
import { pagePart } from './page-part.ts'
import { pageSettingsForm } from './page-sources.ts'

/**
 * Settings' one settings renderer (golden rule 15), for any view that shows a plugin's settings: the Settings section,
 * Settings › Plugins and the plugin dock panel's Settings tab draw the same rows, labels, descriptions and controls,
 * applied as they change. The shell names the component once at boot (`pageSettingsForm`, `page-sources.ts`), so a
 * plugin's view draws it without importing the shell.
 */

/** What a settings form is handed: the plugin it shows (`''`: every plugin), the search and the Modified filter. */
export const SettingsFormProps = Schema.Struct({
  plugin: Schema.String,
  query: Schema.String,
  modifiedOnly: Schema.Boolean,
  /** Setting keys the section above the form draws itself (`SettingsSection.draws`); a search never omits. */
  omit: Schema.optionalKey(Schema.Array(Schema.String)),
  /** Only these setting keys, in this order (Settings › Code's rows); absent draws the plugin's own settings. */
  keys: Schema.optionalKey(Schema.Array(Schema.String)),
})
export type SettingsFormProps = typeof SettingsFormProps.Type

export type SettingsFormComponent = Component.Mountable<SettingsFormProps, unknown, KernelClient, never>

const PluginSettingsChild = pagePart('PluginSettings', () => pageSettingsForm.load(), { saysFailure: true })

/**
 * One plugin's settings, as the Settings section draws them; `key` keeps two panels' forms apart. Its on/off switch is
 * left out: the view around the form draws the plugin's own.
 */
export const pluginSettings = <Msg>(h: Html.H<Msg>, options: { readonly plugin: string; readonly key: string; readonly keys?: ReadonlyArray<string> }) =>
  h.div
    .key(options.key)
    .attr('data-plugin-settings', options.plugin)
    .children(
      PluginSettingsChild(h, {
        key: options.key,
        props: {
          plugin: options.plugin,
          query: '',
          modifiedOnly: false,
          omit: [`${options.plugin}.enabled`],
          ...(options.keys === undefined ? {} : { keys: options.keys }),
        },
        fallback: result => (result._tag === 'Failure' ? h.span.attr('role', 'status').children('Settings could not load. ', HintActions.retry(h)) : h.span),
      }),
    )
