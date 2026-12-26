import { Schema } from 'effect'

/** Where the tasks show (`plugins.builtin.starters.config.screens`). Apart from the contracts, which the plugin's entry does not load. */
export const StarterScreens = Schema.Literals(['phone', 'everywhere'])
export type StarterScreens = typeof StarterScreens.Type
