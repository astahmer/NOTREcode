import { Schema } from 'effect'

/**
 * Which sections Settings lists (DSH's All / NOTREcode / Plugins): the page's `settingsIn` URL parameter, shared by the
 * shell's address bar and a plugin's Settings list view.
 */
export const SettingsOrigin = Schema.Literals(['all', 'harness', 'plugins'])
export type SettingsOrigin = typeof SettingsOrigin.Type
