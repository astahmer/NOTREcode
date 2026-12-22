/**
 * The `Open …` row a settings section ends with (r85 forms, item 5): a view the section's plugin contributes, read from
 * the panel kinds the layout registered, never from a list written here. A plugin's settings page names the views that
 * plugin brings, so the page is not a dead end next to what it configures.
 */
export interface SettingsPanelLink {
  /** The kind `page.panel.open` opens. */
  readonly kind: string
  /** The row's words, which start `Open `. */
  readonly label: string
  /** The params the view opens on: `{}` for a view that opens alone. */
  readonly params: Readonly<Record<string, string>>
}

export interface PanelKindForLink {
  readonly id: string
  readonly title: string
  readonly plugin?: string | undefined
  readonly params?: ReadonlyArray<string> | undefined
  /** A tab strip's `+` launcher, which is no view of its own. */
  readonly newTab?: boolean | undefined
}

/**
 * The row a shown settings section ends with, or undefined when its plugin declares no view a person could open there:
 * the plugin's first view that opens alone (in `ui.contributions` order, which is when the plugin registered it). A view
 * opened on values is left out, because a settings section names none to bind it to: a link the layout would refuse to
 * open is not drawn. `plugin` is the section's (`SettingsGroups.shownPlugin`).
 */
export const settingsPanelLink = (options: {
  readonly plugin: string
  readonly kinds: ReadonlyArray<PanelKindForLink>
  /** A plugin's name, for a view whose own title says nothing (`Plugin`, a plugin's page). */
  readonly pluginTitle: (plugin: string) => string | undefined
}): SettingsPanelLink | undefined => {
  if (options.plugin === '') return undefined
  const own = options.kinds.filter(kind => kind.plugin === options.plugin)
  // `params` is how many values a view is opened on (`{ threadId }`, `{ plugin }`), so a view that names none opens alone.
  // A view that needs a value (`needs`) never does, whatever its params: the layout refuses it without one.
  const kind = own.find(candidate => candidate.newTab !== true && candidate.title !== '' && (candidate.params ?? []).length === 0)
  if (kind === undefined) return undefined
  // The plugin's own name where the view's title is generic: a plugin's page reads by the plugin it shows.
  const name = kind.title === 'Plugin' ? (options.pluginTitle(options.plugin) ?? kind.title) : kind.title
  return { kind: kind.id, label: `Open ${name}`, params: {} }
}
