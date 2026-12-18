import { DeviceId } from '@notrecode/docklayout/contracts'
import { LayoutDocument } from '@notrecode/docklayout/tree'
import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'

/**
 * The views plugin's contracts (plans/work/views-and-projects.md): a view is a live dock layout plus a name, a colour,
 * its projects and whether its layout shows project scope; the workspace is every view of the installation and which
 * one shows. Views are stored per installation; the shell keeps reading its layout through `docklayout.get`/`set`, which
 * the plugin maps onto the active view, so docklayout learns nothing about views.
 *
 * Who may call them: every operation is served to a full interactive client (`ui`), never to a guest or a bare
 * `@default` token, like the docklayout operations it sits above.
 */

/** A view's own id, minted by `views.create`: letters, digits, `.`, `_` and `-`. */
export const ViewId = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9._-]{1,64}$/u)).annotate({
  description: 'A view id, as `notre views list` prints it.',
})
export type ViewId = typeof ViewId.Type

/** The name the view bar shows. */
const ViewName = Schema.Trimmed.check(Schema.isNonEmpty(), Schema.isMaxLength(40)).annotate({ description: 'The name the view bar shows.' })

/** The view's colour, as `#rrggbb`: its tab, its stripe and its phone stripe are drawn in it. */
export const ViewColor = Schema.String.check(Schema.isPattern(/^#[0-9A-Fa-f]{6}$/u)).annotate({
  description: 'The view colour as `#rrggbb` (its tab, the stripe under the view bar and the phone stripe).',
})
export type ViewColor = typeof ViewColor.Type

/** A project, by its absolute path, as `projects.list` names it. */
const ProjectPath = Schema.Trimmed.check(Schema.isNonEmpty()).annotate({ description: 'A project folder, as `notre projects list` prints it.' })

export const View = Schema.Struct({
  id: ViewId,
  name: ViewName,
  color: ViewColor,
  /** The projects whose bubbles the view shows, in the bubble column's order. */
  projects: Schema.Array(ProjectPath),
  /**
   * The view's dock layout: its open tabs are the panels in it. `null` until one is arranged: the shell shows its default
   * arrangement, as `docklayout.get` answers `document: null` for a device that saved none.
   */
  layout: Schema.NullOr(LayoutDocument),
  /** Whether the view's layout shows the project scope columns (VP4). */
  projectScope: Schema.Boolean,
})
export type View = typeof View.Type

const duplicateId = (views: ReadonlyArray<View>) => {
  const seen = new Set<string>()
  return views.find(view => (seen.has(view.id) ? true : (seen.add(view.id), false)))?.id
}

/**
 * Every view of the installation. With views off, `list` holds one implicit view (today's single layout) and the others
 * wait in `parked`, unchanged, until views are turned on again (VP6).
 */
export const Workspace = Schema.Struct({
  enabled: Schema.Boolean.annotate({ description: 'Whether views are on: the view bar shows and each view keeps its own layout.' }),
  active: ViewId.annotate({ description: 'The view the screen shows.' }),
  list: Schema.Array(View).check(Schema.isMinLength(1)),
  parked: Schema.Array(View).annotate({ description: 'Views set aside while views are off; they come back when views are turned on.' }),
}).check(
  Schema.makeFilter(workspace =>
    workspace.list.some(view => view.id === workspace.active) ? undefined : `the active view ${workspace.active} is not one of the listed views`,
  ),
  Schema.makeFilter(workspace => {
    const duplicate = duplicateId([...workspace.list, ...workspace.parked])
    return duplicate === undefined ? undefined : `the view id ${duplicate} is used twice`
  }),
)
export type Workspace = typeof Workspace.Type

/** The whole screen a workspace preset describes (VP5): views on or off, the views and which one shows. */
export const WorkspaceArrangement = Schema.Struct({
  enabled: Schema.Boolean.annotate({ description: 'Whether applying the preset turns views on or off.' }),
  active: ViewId,
  views: Schema.Array(View).check(Schema.isMinLength(1)),
}).check(
  Schema.makeFilter(arrangement =>
    arrangement.views.some(view => view.id === arrangement.active) ? undefined : `the active view ${arrangement.active} is not one of the preset's views`,
  ),
  Schema.makeFilter(arrangement => {
    const duplicate = duplicateId(arrangement.views)
    return duplicate === undefined ? undefined : `the view id ${duplicate} is used twice`
  }),
)
export type WorkspaceArrangement = typeof WorkspaceArrangement.Type

const WorkspacePresetName = Schema.Trimmed.check(Schema.isNonEmpty(), Schema.isMaxLength(80))

/** A workspace preset as a file: what `views.presets.export` writes and `views.presets.import` reads. */
export const WorkspacePresetFile = Schema.Struct({
  format: Schema.Literal('notrecode.views.preset'),
  version: Schema.Literal(1),
  name: WorkspacePresetName,
  workspace: WorkspaceArrangement,
})
export type WorkspacePresetFile = typeof WorkspacePresetFile.Type

/**
 * The preset `views.presets.apply` keeps the screen it replaced in: applying it undoes the last apply (and applying it
 * again redoes it). The angle brackets keep it apart from a name a person types.
 */
export class WorkspacePresets {
  static readonly previous = '<previous>'
}

const WorkspacePresetSummary = Schema.Struct({
  name: WorkspacePresetName,
  enabled: Schema.Boolean,
  views: Schema.Int,
  updatedAt: Schema.Int,
})

/** `confirm: true` carries out a destructive call; without it the call answers a preview and changes nothing. */
const Confirm = Schema.optionalKey(Schema.Literal(true)).annotate({
  description: 'Pass `true` to carry it out; without it the call only previews what it would remove.',
})

export class ViewsStorageFailure extends Schema.TaggedError<ViewsStorageFailure>()('ViewsStorageFailure', {
  message: Schema.String,
  hint: Schema.String,
}) {}

export class ViewMissing extends Schema.TaggedError<ViewMissing>()('ViewMissing', {
  message: Schema.String,
  hint: Schema.String,
}) {}

/** A call the workspace cannot take as asked (removing its last view), with what to do instead. */
export class ViewRefused extends Schema.TaggedError<ViewRefused>()('ViewRefused', {
  message: Schema.String,
  hint: Schema.String,
}) {}

export class WorkspacePresetMissing extends Schema.TaggedError<WorkspacePresetMissing>()('WorkspacePresetMissing', {
  message: Schema.String,
  hint: Schema.String,
}) {}

export const viewsList = defineOperation({
  id: 'views.list',
  kind: 'query',
  exposure: ['ui'],
  description:
    'Every view of this installation (name, colour, projects, layout, project scope), which one shows, whether views are on, and the views parked while they are off. Read-only.',
  input: Schema.Struct({}),
  output: Workspace,
  error: ViewsStorageFailure,
})

export const viewsCreate = defineOperation({
  id: 'views.create',
  kind: 'mutation',
  exposure: ['ui'],
  description: 'Add a view: a name, a colour, its projects and a layout (omitted: a copy of the active view’s layout). Runs only when the user asked.',
  input: Schema.Struct({
    name: ViewName,
    color: Schema.optionalKey(ViewColor).annotate({ description: 'Omitted: the next colour no view uses yet.' }),
    projects: Schema.optionalKey(Schema.Array(ProjectPath)),
    layout: Schema.optionalKey(LayoutDocument).annotate({ description: 'Omitted: a copy of the active view’s layout.' }),
    projectScope: Schema.optionalKey(Schema.Boolean),
    activate: Schema.optionalKey(Schema.Boolean).annotate({ description: '`true`: show the new view at once. Default false.' }),
  }),
  output: View,
  error: Schema.Union([ViewsStorageFailure, ViewRefused]),
})

export const viewsUpdate = defineOperation({
  id: 'views.update',
  kind: 'mutation',
  exposure: ['ui'],
  idempotent: true,
  description:
    'Rename a view, change its colour, its projects or whether its layout shows project scope; the fields left out keep their value. Its layout changes through `docklayout.set` while it shows. Runs only when the user asked.',
  input: Schema.Struct({
    id: ViewId,
    name: Schema.optionalKey(ViewName),
    color: Schema.optionalKey(ViewColor),
    projects: Schema.optionalKey(Schema.Array(ProjectPath)),
    projectScope: Schema.optionalKey(Schema.Boolean),
  }),
  output: View,
  error: Schema.Union([ViewsStorageFailure, ViewMissing]),
})

export const viewsSwitch = defineOperation({
  id: 'views.switch',
  kind: 'mutation',
  exposure: ['ui'],
  idempotent: true,
  description: 'Show another view: the screen swaps to its layout, tabs and projects; the view left keeps its own. Runs only when the user asked.',
  input: Schema.Struct({ id: ViewId }),
  output: Workspace,
  error: Schema.Union([ViewsStorageFailure, ViewMissing]),
})

export const viewsMove = defineOperation({
  id: 'views.move',
  kind: 'mutation',
  exposure: ['ui'],
  idempotent: true,
  description:
    'Move a view to another place in the view bar, as dragging its tab does: `to` is its new position from 0, and a number past either end puts it first or last. Only the order changes; the view shown stays. Runs only when the user asked.',
  input: Schema.Struct({
    id: ViewId,
    to: Schema.Int.annotate({ description: 'Its new position in the view bar, from 0 (first); past the end puts it last.' }),
  }),
  output: Workspace,
  error: Schema.Union([ViewsStorageFailure, ViewMissing]),
})

export const viewsRemove = defineOperation({
  id: 'views.remove',
  kind: 'mutation',
  exposure: ['ui'],
  description:
    'Delete a view with its layout. Runs only when the user asked; without `confirm: true` it only previews the view it would delete (`removed: false`) and changes nothing. The last view cannot be removed.',
  input: Schema.Struct({ id: ViewId, confirm: Confirm }),
  output: Schema.Struct({ view: View, removed: Schema.Boolean }),
  error: Schema.Union([ViewsStorageFailure, ViewMissing, ViewRefused]),
})

export const viewsEnable = defineOperation({
  id: 'views.enable',
  kind: 'mutation',
  exposure: ['ui'],
  idempotent: true,
  description: 'Turn views on: the view bar shows and the views parked when they were turned off come back unchanged. Runs only when the user asked.',
  input: Schema.Struct({}),
  output: Workspace,
  error: ViewsStorageFailure,
})

export const viewsDisable = defineOperation({
  id: 'views.disable',
  kind: 'mutation',
  exposure: ['ui'],
  idempotent: true,
  description:
    'Turn views off: the active view’s layout becomes the single layout and the other views are parked, not deleted; `views.enable` brings them back. Runs only when the user asked.',
  input: Schema.Struct({}),
  output: Workspace,
  error: ViewsStorageFailure,
})

/**
 * Whether views show on one device (VP3): `installation` follows the installation's switch (`views.enable` /
 * `views.disable`), `off` keeps that device on its own single layout while the others follow the views.
 */
const DeviceViews = Schema.Literals(['installation', 'off']).annotate({
  description: '`installation`: the device follows `views.enable`/`views.disable`; `off`: it keeps its own single layout and shows no view bar.',
})

/**
 * What `views.watch` answers: the workspace, whether views show on the device it was asked for, and a revision that
 * moves whenever a views change replaces the layout a device reads (a switch, a preset applied, views turned on or off,
 * the view shown removed, a device's switch). A page that sees the revision move shows the layout the server now
 * answers, whether or not the active view's id changed; saving a layout (`docklayout.set`) does not move it.
 */
const WorkspaceWatch = Schema.Struct({
  workspace: Workspace,
  shown: Schema.Boolean.annotate({ description: 'Whether views show on the device asked for: the installation’s switch, unless that device turned them off.' }),
  revision: Schema.Int.annotate({ description: 'Moves when a views change replaces the layout a device reads.' }),
})

/**
 * Every change to the workspace, as it stands after it: the current one first, then one per change (a view switched,
 * created, renamed, removed, views turned on or off, a preset applied, a device's switch), whichever channel made it.
 * The view bar follows it, so a switch made from the CLI or the palette moves the page's layout too. Read-only.
 */
export const viewsWatch = defineOperation({
  id: 'views.watch',
  kind: 'subscription',
  exposure: ['ui'],
  description:
    'The workspace now (which views exist, which one shows, whether views are on, for `device` when given), then again after every change made from any channel. Read-only.',
  input: Schema.Struct({
    device: Schema.optionalKey(DeviceId).annotate({
      description: 'The device whose switch `shown` answers (`docklayout.get`’s device); omitted, the installation’s.',
    }),
  }),
  output: WorkspaceWatch,
  error: ViewsStorageFailure,
})

const DeviceSwitch = Schema.Struct({
  device: DeviceId,
  views: DeviceViews,
  shown: Schema.Boolean.annotate({ description: 'Whether views show on that device now.' }),
})

export const viewsDevicesList = defineOperation({
  id: 'views.devices.list',
  kind: 'query',
  exposure: ['ui'],
  description: 'The devices that turned views off for themselves while the installation’s switch decides for every other one. Read-only.',
  input: Schema.Struct({}),
  output: Schema.Struct({ enabled: Schema.Boolean, devices: Schema.Array(DeviceSwitch) }),
  error: ViewsStorageFailure,
})

export const viewsDevicesSet = defineOperation({
  id: 'views.devices.set',
  kind: 'mutation',
  exposure: ['ui'],
  idempotent: true,
  description:
    'Turn views off on one device (`views: off`: it keeps its own single layout and shows no view bar, the other devices keep the views), or let it follow the installation again (`views: installation`). Runs only when the user asked.',
  input: Schema.Struct({
    device: DeviceId.annotate({ description: 'The device, as `docklayout.get` names it (a browser profile mints one).' }),
    views: DeviceViews,
  }),
  output: DeviceSwitch,
  error: ViewsStorageFailure,
})

/** A file `views.presets.import` cannot read as a workspace preset: what is wrong with it and where a good one comes from. */
export class WorkspacePresetInvalid extends Schema.TaggedError<WorkspacePresetInvalid>()('WorkspacePresetInvalid', {
  message: Schema.String,
  hint: Schema.String,
}) {}

export const viewsPresetsList = defineOperation({
  id: 'views.presets.list',
  kind: 'query',
  exposure: ['ui'],
  description: 'The saved workspace presets (whole screens: views on or off, each view and its layout), newest first. Read-only.',
  input: Schema.Struct({}),
  output: Schema.Struct({ presets: Schema.Array(WorkspacePresetSummary) }),
  error: ViewsStorageFailure,
})

export const viewsPresetsGet = defineOperation({
  id: 'views.presets.get',
  kind: 'query',
  exposure: ['ui'],
  description: 'One saved workspace preset by name, with every view it holds. Read-only.',
  input: Schema.Struct({ name: WorkspacePresetName }),
  output: Schema.Struct({ name: WorkspacePresetName, workspace: WorkspaceArrangement, updatedAt: Schema.Int }),
  error: Schema.Union([ViewsStorageFailure, WorkspacePresetMissing]),
})

export const viewsPresetsSave = defineOperation({
  id: 'views.presets.save',
  kind: 'mutation',
  exposure: ['ui'],
  idempotent: true,
  description:
    'Save a workspace preset under a name, replacing one of the same name: the given arrangement, or the current screen (views on or off, the listed views, the active one). Runs only when the user asked.',
  input: Schema.Struct({
    name: WorkspacePresetName,
    workspace: Schema.optionalKey(WorkspaceArrangement).annotate({ description: 'The screen to save; omitted, the current one.' }),
  }),
  output: WorkspacePresetSummary,
  error: ViewsStorageFailure,
})

export const viewsPresetsApply = defineOperation({
  id: 'views.presets.apply',
  kind: 'mutation',
  exposure: ['ui'],
  description:
    'Switch the whole screen to a saved workspace preset: its views replace the listed ones, and a preset saved with views off turns views off as `views.disable` does (its active view’s layout is the single one, its other views parked). The screen it replaces is kept as the preset `<previous>`: applying `<previous>` undoes the switch. Runs only when the user asked.',
  input: Schema.Struct({ name: WorkspacePresetName.annotate({ description: 'The preset to apply, as `notre views presets list` prints it.' }) }),
  output: Workspace,
  error: Schema.Union([ViewsStorageFailure, WorkspacePresetMissing]),
})

export const viewsPresetsRemove = defineOperation({
  id: 'views.presets.remove',
  kind: 'mutation',
  exposure: ['ui'],
  description:
    'Delete a saved workspace preset. Runs only when the user asked; without `confirm: true` it only previews the preset it would delete (`removed: false`) and changes nothing.',
  input: Schema.Struct({ name: WorkspacePresetName, confirm: Confirm }),
  output: Schema.Struct({ preset: WorkspacePresetSummary, removed: Schema.Boolean }),
  error: Schema.Union([ViewsStorageFailure, WorkspacePresetMissing]),
})

export const viewsPresetsExport = defineOperation({
  id: 'views.presets.export',
  kind: 'query',
  exposure: ['ui'],
  description: 'A saved workspace preset as a file another installation imports with `views.presets.import`. Read-only.',
  input: Schema.Struct({ name: WorkspacePresetName }),
  output: Schema.Struct({ file: WorkspacePresetFile }),
  error: Schema.Union([ViewsStorageFailure, WorkspacePresetMissing]),
})

export const viewsPresetsImport = defineOperation({
  id: 'views.presets.import',
  kind: 'mutation',
  exposure: ['ui'],
  idempotent: true,
  description:
    'Save a workspace preset from a file `views.presets.export` wrote, under its own name or `name`, replacing one of the same name; it is not applied. Runs only when the user asked.',
  input: Schema.Struct({
    // Read as JSON and decoded once by the plugin, so a wrong file fails with what is wrong and where a good one comes from.
    file: Schema.Json.annotate({ description: 'The file `notre views presets export` wrote (`format: notrecode.views.preset`).' }),
    name: Schema.optionalKey(WorkspacePresetName).annotate({ description: 'Save it under this name instead of the file’s.' }),
  }),
  output: WorkspacePresetSummary,
  error: Schema.Union([ViewsStorageFailure, WorkspacePresetInvalid]),
})

export const viewsOperations = [
  viewsList,
  viewsWatch,
  viewsCreate,
  viewsUpdate,
  viewsSwitch,
  viewsMove,
  viewsRemove,
  viewsEnable,
  viewsDisable,
  viewsDevicesList,
  viewsDevicesSet,
  viewsPresetsList,
  viewsPresetsGet,
  viewsPresetsSave,
  viewsPresetsApply,
  viewsPresetsRemove,
  viewsPresetsExport,
  viewsPresetsImport,
] as const
