import { PageCommands } from '@notrecode/runtime-contracts/page-commands'
import type { UiContribution } from '@notrecode/runtime-contracts/ui'
import { Schema } from 'effect'
import { EditorId } from './editors.ts'

/**
 * The thread header's Open split button, as data: a slot item of `thread.header.actions` before the diff stat (so the bar
 * reads Open · +N −M · Own workspace, as Codex and Claude Code desktop order the same actions), and the typed page command
 * the palette lists once per detected editor.
 */

/** The Open split button: its own island, loaded when the header first draws it. Before the thread's diff stat. */
export const openInEditorPicker = {
  _tag: 'SlotItem',
  plugin: 'host-open',
  slot: 'thread.header.actions',
  id: 'host-open.picker',
  before: ['reviews.diff-stat'],
  title: 'Open in editor',
  // Owner round 38: a launcher, reached now and then (and from the palette by name): in the thread's ⋯, the editor choice with it.
  placement: 'menu',
  source: { _tag: 'Island', module: '@notrecode/host-open/ui/picker' },
} satisfies UiContribution

/**
 * `page.hostopen.open { editor }`: open the focused thread's workspace in one editor. A person decides it (`human`): a
 * window opens on the machine notrecode runs on, and `machine.open` refuses every caller that is not this machine's own user.
 * The palette's rows come from `machine.editors`, one per editor this machine actually has.
 */
export const openInEditorCommand = {
  _tag: 'PageCommand',
  plugin: 'host-open',
  id: 'page.hostopen.open',
  title: 'Open in editor',
  description:
    "Open the focused thread's workspace folder in an editor installed on the machine notrecode runs on (`machine.open`), optionally on a file and line. Only on that machine; runs only when the person asked.",
  input: PageCommands.input(
    Schema.Struct({
      editor: Schema.optionalKey(EditorId),
      path: Schema.optionalKey(Schema.NonEmptyString),
      line: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
    }),
  ),
  authority: 'human',
  run: { _tag: 'Operation', operation: 'machine.open', input: { thread: '{threadId}', editor: '{input.editor}', path: '{input.path}', line: '{input.line}' } },
  rows: {
    operation: 'machine.editors',
    input: {},
    list: 'editors',
    keywords: 'open editor ide code cursor zed jetbrains idea sublime',
    label: ['Open in {label}'],
    runWith: { editor: '{id}' },
  },
} satisfies UiContribution

/**
 * `page.hostopen.path { thread, path, line? }`: open one file of a thread's workspace in the preferred editor, as a file
 * an answer links to and a changed file's menu ask. The thread is named, not read from the focus, since the link may sit
 * in a tab that is not the focused one.
 */
export const openPathCommand = {
  _tag: 'PageCommand',
  plugin: 'host-open',
  id: 'page.hostopen.path',
  title: 'Open file in editor',
  description:
    "Open one file of a thread's workspace in the preferred editor on the machine notrecode runs on (`machine.open`), on a line when given. Only on that machine; runs only when the person asked.",
  input: PageCommands.input(
    Schema.Struct({
      thread: Schema.NonEmptyString,
      path: Schema.NonEmptyString,
      line: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
    }),
  ),
  authority: 'human',
  run: { _tag: 'Operation', operation: 'machine.open', input: { thread: '{input.thread}', path: '{input.path}', line: '{input.line}' } },
} satisfies UiContribution

/**
 * `page.hostopen.project { project, editor? }`: open a registered project's folder in an editor, as the New page's
 * details card does before a thread exists. Same guard as the thread's: `machine.open` checks the project is registered
 * and refuses every caller that is not this machine's own user.
 */
export const openProjectCommand = {
  _tag: 'PageCommand',
  plugin: 'host-open',
  id: 'page.hostopen.project',
  title: 'Open project in editor',
  description:
    "Open a registered project's folder in an editor installed on the machine notrecode runs on (`machine.open`). Only on that machine; runs only when the person asked.",
  input: PageCommands.input(Schema.Struct({ project: Schema.NonEmptyString, editor: Schema.optionalKey(EditorId) })),
  authority: 'human',
  run: { _tag: 'Operation', operation: 'machine.open', input: { project: '{input.project}', editor: '{input.editor}' } },
} satisfies UiContribution

/** Links pressed in the installed app open in the default browser (`ui/links.ts`); it draws nothing. */
export const linksInDefaultBrowser = {
  _tag: 'SlotItem',
  plugin: 'host-open',
  slot: 'shell.overlays',
  id: 'host-open.links',
  title: 'Links in the default browser',
  rank: 900,
  requires: ['machine.openUrl'],
  source: { _tag: 'Island', module: '@notrecode/host-open/ui/links' },
} satisfies UiContribution

/** Every file an answer links to opens in the editor (any extension, priority 0: a file viewer would claim it above). */
export const openPathOpener = {
  _tag: 'PathOpener',
  plugin: 'host-open',
  id: 'editor',
  title: 'Open in editor',
  command: 'page.hostopen.path',
  input: { thread: '{threadId}', path: '{path}', line: '{line}' },
} satisfies UiContribution

/** Open in editor on a changed file's menu (VS Code's Open File on a change). */
export const openFileMenuItem = {
  _tag: 'MenuItem',
  plugin: 'host-open',
  id: 'editor',
  menu: 'file',
  title: 'Open in editor',
  icon: 'file',
  group: 'open',
  command: 'page.hostopen.path',
  input: { thread: '{threadId}', path: '{path}' },
} satisfies UiContribution

/**
 * The context column's first card (owner round 39, t3code's machine row and Open in editor): the thread's folder with its
 * copy and Open in editor on its own row (Linear's property row: owner 2026-12-17 found the button alone under the rows),
 * then the machine it runs on. It never needs the person.
 */
export const whereCard = {
  _tag: 'ContextCard',
  plugin: 'host-open',
  id: 'where',
  title: 'Where',
  icon: 'folder',
  rank: 900,
  query: { operation: 'machine.where', input: { thread: '{threadId}' } },
  has: { field: 'folder' },
  summary: ['{machine} · {name}', '{name}'],
  facts: [
    // A person's name for the folder, its full path on hover and in the row's copy: never a truncated `thread-9037b303-…`.
    { label: 'Folder', value: ['{name}'], tip: ['{folder}'], copy: ['{folder}'], icon: 'folder' },
    { label: 'Machine', value: ['{machine}'], icon: 'monitor' },
  ],
  strip: false,
  actions: [{ id: 'open', title: 'Open in editor', command: 'page.hostopen.open', input: {}, when: { field: 'editor' }, beside: 'Folder' }],
} satisfies UiContribution

/** Copy path: the focused thread's folder, as `machine.where` names it, onto the page's clipboard (the Where row's copy button). */
export const copyFolderCommand = {
  _tag: 'PageCommand',
  plugin: 'host-open',
  id: 'page.hostopen.copyfolder',
  title: "Copy the thread's folder path",
  description: "Puts the focused thread's folder (`machine.where` folder: its own workspace, else its project) on the page's clipboard.",
  input: { type: 'object', properties: {}, additionalProperties: false },
  authority: 'human',
  readOnly: true,
  needsThread: true,
  run: { _tag: 'Copy', operation: 'machine.where', input: { thread: '{threadId}' }, field: 'folder' },
  palette: [{ label: "Copy the thread's folder path", icon: 'copy', keywords: 'path folder workspace folder copy', input: {} }],
} satisfies UiContribution
