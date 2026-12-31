import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'
import { LayoutDocument, LayoutDocumentInvalid } from './layout/document.ts'
import { PresetShape } from './layout/schema.ts'

/**
 * The layout's kernel operations: where a device's layout and the named presets are stored, and the UI plugins
 * contribute. Every client (web, TUI, palette, an agent, `notre`) reads and writes layouts through these, never through
 * browser storage, so a layout is portable and inspectable like any other setting.
 */

/** A device's own id (the web shell mints one per browser profile); layouts are per device, presets per user. */
export const DeviceId = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9._-]{1,128}$/))

export const PresetName = Schema.Trimmed.check(Schema.isNonEmpty(), Schema.isMaxLength(80))

export class LayoutStorageFailure extends Schema.TaggedError<LayoutStorageFailure>()('LayoutStorageFailure', {
  message: Schema.String,
  hint: Schema.String,
}) {}

export class LayoutPresetMissing extends Schema.TaggedError<LayoutPresetMissing>()('LayoutPresetMissing', {
  message: Schema.String,
  hint: Schema.String,
}) {}

export class LayoutDocumentMissing extends Schema.TaggedError<LayoutDocumentMissing>()('LayoutDocumentMissing', {
  message: Schema.String,
  hint: Schema.String,
}) {}

/** Counts every write of one device's layout: a save made on an older one is not applied (`docklayout.set` `base`). */
export const LayoutRevision = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

/** The id a page gives one save, so the load after a reload tells whether the save it sent as the tab closed arrived. */
export const LayoutSaveId = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{1,64}$/))

const StoredLayout = Schema.Struct({
  document: Schema.NullOr(LayoutDocument),
  updatedAt: Schema.NullOr(Schema.Int),
  revision: LayoutRevision.annotate({ description: 'How many times this device’s layout was written; 0 when it has none.' }),
  saveId: Schema.NullOr(LayoutSaveId).annotate({ description: 'The id of the save that wrote it, `null` when the write named none.' }),
})

export const layoutGet = defineOperation({
  id: 'docklayout.get',
  kind: 'query',
  exposure: ['ui', 'guest'],
  description:
    "This device's saved layout (split tree, tabs, floating groups, each panel's state), migrated to the current version; `document: null` when the device has none yet and the client shows its default. Read-only.",
  input: Schema.Struct({ device: DeviceId }),
  output: StoredLayout,
  error: LayoutStorageFailure,
})

export const layoutSet = defineOperation({
  id: 'docklayout.set',
  kind: 'mutation',
  exposure: ['ui'],
  // The whole document each time: a save a dropped connection cut is sent again once it is back, not a "not saved" notice.
  idempotent: true,
  // The page saves by itself while a thread opens: unnamed, this write made every answer the page had just read old.
  invalidates: ['docklayout.*'],
  description:
    "Save this device's layout. The document is validated: an invalid tree is refused and the stored layout is kept. With `base`, the save is applied only while the stored layout is still at that revision (`applied: false` otherwise, and the stored one stands). Runs only when the person asked (the web shell saves after the person rearranges panels).",
  input: Schema.Struct({
    device: DeviceId,
    document: LayoutDocument,
    saveId: Schema.optionalKey(LayoutSaveId).annotate({ description: 'An id for this save, which `docklayout.get` answers back once it is stored.' }),
    base: Schema.optionalKey(LayoutRevision).annotate({
      description: 'The revision this layout was made on, as `docklayout.get` answered it; omitted, the save replaces whatever is stored.',
    }),
  }),
  output: Schema.Struct({
    updatedAt: Schema.Int,
    revision: LayoutRevision,
    applied: Schema.Boolean.annotate({ description: '`false` when the stored layout had moved past `base`: it was kept, and `revision` is its own.' }),
  }),
  error: Schema.Union([LayoutStorageFailure, LayoutDocumentInvalid]),
})

export const layoutReset = defineOperation({
  id: 'docklayout.reset',
  kind: 'mutation',
  description:
    "Remove this device's saved layout so the client shows the default layout. Runs only when the person asked; `confirm: true` is required. Saved layouts are kept, so a saved layout restores one afterwards.",
  input: Schema.Struct({ device: DeviceId, confirm: Schema.Literal(true) }),
  output: Schema.Struct({ removed: Schema.Boolean }),
  error: LayoutStorageFailure,
})

export const PresetSummary = Schema.Struct({ name: PresetName, panels: Schema.Int, shape: PresetShape, updatedAt: Schema.Int })

export const layoutPresetsList = defineOperation({
  id: 'docklayout.presets.list',
  kind: 'query',
  exposure: ['ui'],
  description: 'The named layouts the person saved (shared by every device), newest first, with their panel counts. Read-only.',
  input: Schema.Struct({}),
  output: Schema.Struct({ presets: Schema.Array(PresetSummary) }),
  error: LayoutStorageFailure,
})

export const layoutPresetsGet = defineOperation({
  id: 'docklayout.presets.get',
  kind: 'query',
  exposure: ['ui'],
  description: 'One saved layout by name, migrated to the current version. Read-only.',
  input: Schema.Struct({ name: PresetName }),
  output: Schema.Struct({ name: PresetName, document: LayoutDocument, updatedAt: Schema.Int }),
  error: Schema.Union([LayoutStorageFailure, LayoutPresetMissing]),
})

export const layoutPresetsSave = defineOperation({
  id: 'docklayout.presets.save',
  kind: 'mutation',
  exposure: ['ui'],
  description:
    'Save a layout under a name, replacing a saved layout of the same name. With no `document`, saves the layout `device` last saved, or the one any device saved last (the layout the person arranged most recently). Runs only when the person asked.',
  input: Schema.Struct({
    name: PresetName,
    document: Schema.optionalKey(LayoutDocument).annotate({ description: 'The layout to save; omitted, a device’s saved layout is used.' }),
    device: Schema.optionalKey(DeviceId).annotate({
      description: 'Whose saved layout to use when `document` is omitted; omitted, the device that saved last.',
    }),
  }),
  output: PresetSummary,
  error: Schema.Union([LayoutStorageFailure, LayoutDocumentInvalid, LayoutDocumentMissing]),
})

export const layoutPresetsApply = defineOperation({
  id: 'docklayout.presets.apply',
  kind: 'mutation',
  description:
    "Switch a device to a saved layout: the saved layout becomes `device`'s layout, or the layout of the device that saved last when none is named; a page open on that device shows it when it next loads (the page's own Layouts menu and palette rows switch at once). Runs only when the person asked.",
  input: Schema.Struct({
    name: PresetName.annotate({ description: 'The layout to switch to, as `notre docklayout presets list` prints it.' }),
    device: Schema.optionalKey(DeviceId).annotate({ description: 'The device to switch; omitted, the device that saved its layout last.' }),
  }),
  output: Schema.Struct({ device: DeviceId, updatedAt: Schema.Int }),
  error: Schema.Union([LayoutStorageFailure, LayoutPresetMissing, LayoutDocumentMissing]),
})

export const layoutPresetsRemove = defineOperation({
  id: 'docklayout.presets.remove',
  kind: 'mutation',
  description: 'Delete a saved layout. Runs only when the person asked; irreversible, so `confirm: true` is required.',
  input: Schema.Struct({ name: PresetName, confirm: Schema.Literal(true) }),
  output: Schema.Struct({ removed: Schema.Boolean }),
  error: LayoutStorageFailure,
})

export const layoutOperations = [
  layoutGet,
  layoutSet,
  layoutReset,
  layoutPresetsList,
  layoutPresetsGet,
  layoutPresetsSave,
  layoutPresetsApply,
  layoutPresetsRemove,
] as const
