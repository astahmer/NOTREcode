import { Schema } from 'effect'

/**
 * One region's `web.regions` entry: the item ids it hides, the ids it draws first in that order, and the items offered
 * hidden (`SlotItem.hiddenByDefault`) that a person added.
 */
export const RegionPrefs = Schema.Struct({
  hidden: Schema.optionalKey(Schema.Array(Schema.String)),
  order: Schema.optionalKey(Schema.Array(Schema.String)),
  shown: Schema.optionalKey(Schema.Array(Schema.String)),
})
export type RegionPrefs = typeof RegionPrefs.Type
