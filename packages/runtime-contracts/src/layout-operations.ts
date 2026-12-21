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

const StoredLayout = Schema.Struct({ document: Schema.NullOr(LayoutDocument), updatedAt: Schema.NullOr(Schema.Int) })

export const layoutGet = defineOperation({
  id: 'docklayout.get',
  kind: 'query',
  exposure: ['ui', 'guest'],
  description:
    "This device's saved panel layout (split tree, tabs, floating groups, each panel's state), migrated to the current version; `document: null` when the device has none yet and the client shows its default. Read-only.",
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
  description:
    "Save this device's panel layout. The document is validated: an invalid tree is refused and the stored layout is kept. Runs only when the user asked (the web shell saves after the user rearranges panels).",
  input: Schema.Struct({ device: DeviceId, document: LayoutDocument }),
  output: Schema.Struct({ updatedAt: Schema.Int }),
  error: Schema.Union([LayoutStorageFailure, LayoutDocumentInvalid]),
})

export const layoutReset = defineOperation({
  id: 'docklayout.reset',
  kind: 'mutation',
  description:
    "Forget this device's saved layout so the client shows the default arrangement. Runs only when the user asked; `confirm: true` is required. Saved presets are kept, so a preset restores an arrangement afterwards.",
  input: Schema.Struct({ device: DeviceId, confirm: Schema.Literal(true) }),
  output: Schema.Struct({ removed: Schema.Boolean }),
  error: LayoutStorageFailure,
})

export const PresetSummary = Schema.Struct({ name: PresetName, panels: Schema.Int, shape: PresetShape, updatedAt: Schema.Int })

export const layoutPresetsList = defineOperation({
  id: 'docklayout.presets.list',
  kind: 'query',
  exposure: ['ui'],
  description: 'The named panel layout presets the user saved (shared by every device), newest first, with their panel counts. Read-only.',
  input: Schema.Struct({}),
  output: Schema.Struct({ presets: Schema.Array(PresetSummary) }),
  error: LayoutStorageFailure,
})

export const layoutPresetsGet = defineOperation({
  id: 'docklayout.presets.get',
  kind: 'query',
  exposure: ['ui'],
  description: 'One saved panel layout preset by name, migrated to the current version. Read-only.',
  input: Schema.Struct({ name: PresetName }),
  output: Schema.Struct({ name: PresetName, document: LayoutDocument, updatedAt: Schema.Int }),
  error: Schema.Union([LayoutStorageFailure, LayoutPresetMissing]),
})

export const layoutPresetsSave = defineOperation({
  id: 'docklayout.presets.save',
  kind: 'mutation',
  exposure: ['ui'],
  description:
    'Save a panel layout under a name, replacing a preset of the same name. With no `document`, saves the arrangement `device` last saved, or the one any device saved last (the layout the person arranged most recently). Runs only when the user asked.',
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
    "Switch a device to a saved panel layout preset: the preset becomes `device`'s layout, or the layout of the device that saved last when none is named; a page open on that device shows it when it next loads (the page's own Layouts menu and palette rows switch at once). Runs only when the user asked.",
  input: Schema.Struct({
    name: PresetName.annotate({ description: 'The preset to switch to, as `notre docklayout presets list` prints it.' }),
    device: Schema.optionalKey(DeviceId).annotate({ description: 'The device to switch; omitted, the device that saved its layout last.' }),
  }),
  output: Schema.Struct({ device: DeviceId, updatedAt: Schema.Int }),
  error: Schema.Union([LayoutStorageFailure, LayoutPresetMissing, LayoutDocumentMissing]),
})

export const layoutPresetsRemove = defineOperation({
  id: 'docklayout.presets.remove',
  kind: 'mutation',
  description: 'Delete a saved panel layout preset. Runs only when the user asked; irreversible, so `confirm: true` is required.',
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
