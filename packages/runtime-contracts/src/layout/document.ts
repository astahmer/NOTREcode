import { Schema } from 'effect'
import { documentVersion, Panel, PanelId } from './schema.ts'
import { Layout } from './valid.ts'

export { documentVersion }

/**
 * What is persisted: the layout and each instance's own state (encoded by its kind's State Schema), under a version.
 * `decodeDocument` reads every version ever written and migrates it to the current one, so a stored layout survives
 * an upgrade; a document it cannot read is refused with a reason and the caller falls back to its default.
 */

export const LayoutDocument = Schema.Struct({
  version: Schema.Literal(documentVersion),
  layout: Layout,
  /** Per-instance state, keyed by panel id; a panel without an entry starts from its kind's `init`. */
  states: Schema.Record(PanelId, Schema.Json),
  /** The named layout a device's layout shows (its status-bar chip), so a reload still names it; a preset holds none. */
  preset: Schema.optionalKey(Schema.String).annotate({ description: 'The named layout this layout shows, as `notre docklayout presets list` names it.' }),
})
export type LayoutDocument = typeof LayoutDocument.Type

/**
 * Version 1: a flat tab list (the shape of a single tab strip, such as the dshfiles main-tabs or the first web shell),
 * with no split tree, floating groups or states. It migrates to one group holding those tabs.
 */
export const LayoutDocumentV1 = Schema.Struct({
  version: Schema.Literal(1),
  tabs: Schema.Array(Panel),
  active: Schema.NullOr(PanelId),
})
export type LayoutDocumentV1 = typeof LayoutDocumentV1.Type

export class LayoutDocumentInvalid extends Schema.TaggedError<LayoutDocumentInvalid>()('LayoutDocumentInvalid', {
  message: Schema.String,
  hint: Schema.String,
}) {}
