import { PageCommands } from '@notrecode/runtime-contracts/page-commands'
import type { UiContribution } from '@notrecode/runtime-contracts/ui'
import { Schema } from 'effect'
import { ViewColor, ViewId, WorkspacePresets } from './contracts.ts'

/**
 * What the views plugin adds to the page, as data. The view bar fills the shell's top region (`shell.view-bar`), which
 * draws nothing while no plugin fills it, so the shell with views off (or this plugin off) is today's. Every action the
 * bar offers is one of these page commands too, so the palette, WebMCP and a replay reach each of them (golden rule 12).
 */

/** The view bar (B4): the views as tabs, the active one filled with its colour over a stripe of it, and a `+`. */
const viewBar = {
  _tag: 'SlotItem',
  plugin: 'views',
  slot: 'shell.view-bar',
  id: 'views.bar',
  title: 'Views',
  source: { _tag: 'Island', module: '@notrecode/views/ui/view-bar' },
  requires: ['views.watch'],
} satisfies UiContribution

const keywords = 'view views space workspace'

const pageCommands = [
  {
    _tag: 'PageCommand',
    plugin: 'views',
    id: 'page.views.switch',
    title: 'Switch view',
    description:
      'Show another view: the page swaps to its layout, tabs and projects, and the view left keeps its own (`views.list` names them). Run only when the user asked.',
    input: PageCommands.input(Schema.Struct({ id: ViewId })),
    authority: 'any',
    run: { _tag: 'Operation', layout: 'reload', operation: 'views.switch', input: { id: '{input.id}' } },
    // "view" in the palette reads the views and offers one row each: `View: Work`.
    rows: { operation: 'views.list', input: {}, list: 'list', keywords, label: ['View: {name}'], runWith: { id: '{id}' } },
  },
  {
    _tag: 'PageCommand',
    plugin: 'views',
    id: 'page.views.create',
    title: 'New view',
    description: 'Add a view with this name (and colour), showing a copy of the current layout, and show it. Run only when the user asked.',
    input: PageCommands.input(Schema.Struct({ name: Schema.NonEmptyString, color: Schema.optionalKey(ViewColor) })),
    authority: 'human',
    run: { _tag: 'Operation', layout: 'reload', operation: 'views.create', input: { name: '{input.name}', color: '{input.color}', activate: true } },
    palette: [{ label: 'New view', icon: 'plus', keywords: `new add create ${keywords}`, input: { name: 'New view' }, onQuery: true }],
  },
  {
    _tag: 'PageCommand',
    plugin: 'views',
    id: 'page.views.rename',
    title: 'Rename a view',
    description: 'Give the view `id` a new name. Run only when the user asked.',
    input: PageCommands.input(Schema.Struct({ id: ViewId, name: Schema.NonEmptyString })),
    authority: 'human',
    run: { _tag: 'Operation', operation: 'views.update', input: { id: '{input.id}', name: '{input.name}' } },
  },
  {
    _tag: 'PageCommand',
    plugin: 'views',
    id: 'page.views.color',
    title: 'Change a view’s colour',
    description: 'Paint the view `id` in another colour (`#rrggbb`): its tab, the stripe under the bar. Run only when the user asked.',
    input: PageCommands.input(Schema.Struct({ id: ViewId, color: ViewColor })),
    authority: 'human',
    run: { _tag: 'Operation', operation: 'views.update', input: { id: '{input.id}', color: '{input.color}' } },
  },
  {
    _tag: 'PageCommand',
    plugin: 'views',
    id: 'page.views.move',
    title: 'Move a view',
    description:
      'Move the view `id` to position `to` in the view bar (0 is first; past the end, last), as dragging its tab does. Only the order changes. Run only when the user asked.',
    input: PageCommands.input(Schema.Struct({ id: ViewId, to: Schema.Int })),
    authority: 'human',
    run: { _tag: 'Operation', operation: 'views.move', input: { id: '{input.id}', to: '{input.to}' } },
  },
  {
    _tag: 'PageCommand',
    plugin: 'views',
    id: 'page.views.projects',
    title: 'Reorder a view’s projects',
    description:
      'Set the projects of the view `id`, in the order the project bubbles show them (dragging a bubble while the view names its projects runs it). Run only when the user asked.',
    input: PageCommands.input(Schema.Struct({ id: ViewId, projects: Schema.Array(Schema.NonEmptyString) })),
    authority: 'human',
    run: { _tag: 'Operation', operation: 'views.update', input: { id: '{input.id}', projects: '{input.projects}' } },
  },
  {
    _tag: 'PageCommand',
    plugin: 'views',
    id: 'page.views.remove',
    title: 'Delete a view',
    description: 'Delete the view `id` with its layout (the last view stays). Destructive: run only when the user asked.',
    input: PageCommands.input(Schema.Struct({ id: ViewId })),
    authority: 'human',
    destructive: true,
    run: { _tag: 'Operation', layout: 'reload', operation: 'views.remove', input: { id: '{input.id}', confirm: true } },
  },
  {
    _tag: 'PageCommand',
    plugin: 'views',
    id: 'page.views.enable',
    title: 'Turn views on',
    description: 'Show the view bar and bring back the views set aside when views were turned off, unchanged. Run only when the user asked.',
    input: PageCommands.input(Schema.Struct({})),
    authority: 'human',
    run: { _tag: 'Operation', layout: 'reload', operation: 'views.enable', input: {} },
    palette: [{ label: 'Turn views on', icon: 'layers', keywords: `turn on enable show ${keywords}`, input: {}, onQuery: true }],
  },
  {
    _tag: 'PageCommand',
    plugin: 'views',
    id: 'page.views.disable',
    title: 'Turn views off',
    description:
      'Hide the view bar: the view shown keeps its layout as the single one, and the other views are set aside, not deleted (Turn views on brings them back). Run only when the user asked.',
    input: PageCommands.input(Schema.Struct({})),
    authority: 'human',
    run: { _tag: 'Operation', layout: 'reload', operation: 'views.disable', input: {} },
    palette: [{ label: 'Turn views off', icon: 'layers', keywords: `turn off disable hide ${keywords}`, input: {}, onQuery: true }],
  },
  {
    _tag: 'PageCommand',
    plugin: 'views',
    id: 'page.views.presets.apply',
    title: 'Apply a workspace preset',
    description:
      'Switch the whole screen to a saved workspace preset (`views.presets.list` names them): its views, their layouts and whether views are on. The screen it replaces is kept as the preset `<previous>`, so applying `<previous>` undoes it. Run only when the user asked.',
    input: PageCommands.input(Schema.Struct({ name: Schema.NonEmptyString })),
    authority: 'human',
    run: { _tag: 'Operation', layout: 'reload', operation: 'views.presets.apply', input: { name: '{input.name}' } },
    palette: [
      {
        label: 'Undo workspace preset',
        icon: 'layers',
        keywords: `undo previous preset ${keywords}`,
        input: { name: WorkspacePresets.previous },
        onQuery: true,
      },
    ],
    // "preset" in the palette reads the saved presets and offers one row each: `Workspace preset: Focus`.
    rows: {
      operation: 'views.presets.list',
      input: {},
      list: 'presets',
      keywords: `preset apply ${keywords}`,
      label: ['Workspace preset: {name}'],
      runWith: { name: '{name}' },
    },
  },
] as const satisfies ReadonlyArray<UiContribution>

export const viewsUi: ReadonlyArray<UiContribution> = [viewBar, ...pageCommands]
