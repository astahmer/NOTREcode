import { Schema } from 'effect'

/** The plugin configuration (`plugins.builtin.bubblify.config`): none yet. Each layout says whether scope is on (VP4). */
export const BubblifyOptions = Schema.Struct({})
export type BubblifyOptions = typeof BubblifyOptions.Type
