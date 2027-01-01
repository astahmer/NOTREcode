import { PageCommands } from '@notrecode/runtime-contracts/page-commands'
import type { UiContribution } from '@notrecode/runtime-contracts/ui'
import { Schema } from 'effect'

/**
 * The project's run actions as data: the thread header's ▶ menu (t3code's project script buttons, VS Code's Run Task)
 * and the typed page command the palette lists once per script (`Run Dev server`).
 */

/** The ▶ menu: its own island, before the Open button; it draws nothing while the project declares no script. */
export const scriptsMenu = {
  _tag: 'SlotItem',
  plugin: 'project-scripts',
  slot: 'thread.header.actions',
  id: 'project-scripts.menu',
  before: ['host-open.picker'],
  title: 'Run a script',
  // Owner round 38: in the thread's ⋯ on every width, beside Open; the palette runs a script by name.
  placement: 'menu',
  source: { _tag: 'Island', module: '@notrecode/project-scripts/ui/scripts-menu' },
} satisfies UiContribution

/**
 * `page.projectscripts.run { id }`: run one script in the focused thread's workspace. A person decides it (`human`): it
 * starts a process on the machine notrecode runs on. The palette's rows come from `projectScripts.list`, one per script.
 */
export const runScriptCommand = {
  _tag: 'PageCommand',
  plugin: 'project-scripts',
  id: 'page.projectscripts.run',
  title: 'Run a project script',
  description: "Run one of the project's scripts (`projectScripts.run`) in the focused thread's workspace; a script already running is left as it is.",
  input: PageCommands.input(Schema.Struct({ id: Schema.NonEmptyString })),
  authority: 'human',
  run: { _tag: 'Operation', operation: 'projectScripts.run', input: { id: '{input.id}', thread: '{threadId}' } },
  rows: {
    operation: 'projectScripts.list',
    input: {},
    list: 'scripts',
    keywords: 'run script dev test start serve storybook task',
    label: ['Run {name}'],
    runWith: { id: '{id}' },
  },
} satisfies UiContribution

/**
 * `page.projectscripts.project { id, project }`: the same run in a registered project's folder, for the New page's
 * details card before the thread exists. A person decides it (`human`), as with a thread's run.
 */
export const runProjectScriptCommand = {
  _tag: 'PageCommand',
  plugin: 'project-scripts',
  id: 'page.projectscripts.project',
  title: "Run a project script in the project's folder",
  description: "Run one of a project's scripts (`projectScripts.run`) in that registered project's folder, before any thread runs there.",
  input: PageCommands.input(Schema.Struct({ id: Schema.NonEmptyString, project: Schema.NonEmptyString })),
  authority: 'human',
  run: { _tag: 'Operation', operation: 'projectScripts.run', input: { id: '{input.id}', project: '{input.project}' } },
} satisfies UiContribution
