import { PageCommands } from '@notrecode/runtime-contracts/page-commands'
import type { UiContribution } from '@notrecode/runtime-contracts/ui'
import { Schema } from 'effect'

/**
 * The project bubbles at the rail's top, above its launchers (`shell.rail-projects`, views-and-projects V2): All and one bubble per known
 * project; the phone's drawer draws the same item as a row (VP11). It reads `projects.list`, so it draws only while the threads
 * plugin serves it; nothing drawn, the page writes no scoped project and every view keeps its own picker.
 */
export const projectBubbles = {
  _tag: 'SlotItem',
  plugin: 'bubblify',
  slot: 'shell.rail-projects',
  id: 'bubblify.bubbles',
  title: 'Projects',
  requires: ['projects.list'],
  source: { _tag: 'Island', module: '@notrecode/bubblify/ui/bubbles' },
} satisfies UiContribution

/**
 * The project's apps (VP8): the views that follow the project on its tint, the second 60 px column beside the rail
 * (`shell.rail-project-apps`), on a desktop only: a phone draws no second column (VP20). It draws only while the
 * page scopes a project.
 */
export const projectApps = {
  _tag: 'SlotItem',
  plugin: 'bubblify',
  slot: 'shell.rail-project-apps',
  id: 'bubblify.apps',
  title: 'Project apps',
  requires: ['projects.list'],
  source: { _tag: 'Island', module: '@notrecode/bubblify/ui/apps' },
} satisfies UiContribution

/** The phone's project chip over the shown panel (`shell.phone-lead`, VP11, VP12): the scoped project, or All. */
export const projectChip = {
  _tag: 'SlotItem',
  plugin: 'bubblify',
  slot: 'shell.phone-lead',
  id: 'bubblify.chip',
  title: 'Project',
  rank: 200,
  requires: ['projects.list'],
  source: { _tag: 'Island', module: '@notrecode/bubblify/ui/chip' },
} satisfies UiContribution

/**
 * Moves a project in the rail's order (`projects.move`), as dragging its bubble does while the layout names no projects
 * for its bubbles; a layout that names them keeps their order itself (the shell's `page.layout.projects`, VP18). Alt with
 * an arrow on a focused bubble runs it too.
 */
export const moveProject = {
  _tag: 'PageCommand',
  plugin: 'bubblify',
  id: 'page.bubblify.move',
  title: 'Move a project',
  description:
    "Move the project `path` in the rail's order, before the project `before` names, or last when `before` is left out, as dragging its bubble does. Only the order changes. Run only when the user asked.",
  input: PageCommands.input(Schema.Struct({ path: Schema.NonEmptyString, before: Schema.optionalKey(Schema.NonEmptyString) })),
  authority: 'human',
  run: { _tag: 'Operation', operation: 'projects.move', input: { path: '{input.path}', before: '{input.before}' } },
} satisfies UiContribution

/**
 * Sets a project's picture, the one its bubble draws instead of the initials (`projects.setImage`), or clears it with
 * `image: null`: a bubble's Change image… (a file the page reads into a `data:` URL) and Remove image run it.
 */
export const setProjectImage = {
  _tag: 'PageCommand',
  plugin: 'bubblify',
  id: 'page.bubblify.image',
  title: "Set a project's image",
  description:
    'Set the picture the bubble of the project `path` draws instead of its initials (`image`, a base64 data URL of a PNG, JPEG, WebP or SVG of at most 256 KB), or clear it with `image: null`. Run only when the user asked.',
  input: PageCommands.input(Schema.Struct({ path: Schema.NonEmptyString, image: Schema.NullOr(Schema.NonEmptyString) })),
  authority: 'human',
  run: { _tag: 'Operation', operation: 'projects.setImage', input: { path: '{input.path}', image: '{input.image}' } },
} satisfies UiContribution
