import { PageCommands } from '@notrecode/runtime-contracts/page-commands'
import type { UiContribution } from '@notrecode/runtime-contracts/ui'
import { Schema } from 'effect'
import { ViewerGotoCommandInput, ViewerOpenCommandInput, ViewerPullRequestCommandInput, viewerPageCommandIds } from './contracts.ts'

/**
 * The viewer's UI as data: the `viewer` panel kind, the page's opener (an invisible overlay that opens a panel when
 * `viewer.open` asks for one), the page commands every channel runs, and "Open in viewer" wherever code is named: a
 * thread's row and header menus, a changed file's menu, a revision of the history, a pull request row, the palette, and
 * a file link pinned to the revision an answer was written against.
 */

/**
 * One source per panel: a second link or command naming the same `source` focuses the open panel and moves it to the
 * new place (`retargets`), another source opens another panel. `source` is the compact text of `source-param.ts`.
 */
const viewerPanel = {
  _tag: 'PanelKind',
  plugin: 'code-viewer',
  id: 'viewer',
  title: 'Code viewer',
  description: "A thread's changes, a revision, range, pull request or file as code, with go to definition.",
  icon: 'code',
  category: 'code',
  multiple: true,
  params: ['source', 'path', 'side', 'line'],
  needs: ['source'],
  instanceKey: 'source',
  retargets: true,
  pageColumn: false,
  keywords: 'code viewer diff pull request revision range definition references outline',
  // The viewer’s file and revision bar is the top.
  header: 'own',
  source: { _tag: 'Island', module: '@notrecode/code-viewer/ui/viewer' },
} satisfies UiContribution

/** Opens a viewer panel when `viewer.open` finds none to reuse; it draws nothing. */
const viewerOpener = {
  _tag: 'SlotItem',
  plugin: 'code-viewer',
  slot: 'shell.overlays',
  id: 'code-viewer.opener',
  title: 'Code viewer opener',
  rank: 900,
  requires: ['viewer.watch'],
  source: { _tag: 'Island', module: '@notrecode/code-viewer/ui/opener' },
} satisfies UiContribution

/**
 * The page event the open commands send (`PageEvent`): the page's own opener shows the source in this page, never in
 * another page or device the server routes to (`viewer.open` is for agents and the CLI, which have no page).
 */
export const viewerOpenEvent = 'notre:code-viewer.open'

/** `page.codeviewer.open` and `page.codeviewer.goto`: what the palette, WebMCP, replay and the menus below run. */
const viewerPageCommands = [
  {
    _tag: 'PageCommand',
    plugin: 'code-viewer',
    id: viewerPageCommandIds.open,
    title: 'Open in viewer',
    description:
      "Shows a source in the code viewer of this page: a thread's changes, a revision, a range, a pull request or a file at a revision, at a file, side and line when given. Focuses the viewer already showing it or opens one. Runs only when the person asked.",
    input: PageCommands.input(ViewerOpenCommandInput),
    authority: 'any',
    run: {
      _tag: 'PageEvent',
      event: viewerOpenEvent,
      input: {
        source: '{input.source}',
        sourceText: '{input.sourceText}',
        path: '{input.path}',
        side: '{input.side}',
        line: '{input.line}',
        col: '{input.col}',
      },
    },
  },
  {
    _tag: 'PageCommand',
    plugin: 'code-viewer',
    id: viewerPageCommandIds.changeSet,
    title: "Open this thread's changes in viewer",
    description: "Shows the focused thread's changes in the code viewer of this page, as GitHub's Files changed. Runs only when the person asked.",
    input: PageCommands.input(Schema.Struct({})),
    authority: 'any',
    needsThread: true,
    run: { _tag: 'PageEvent', event: viewerOpenEvent, input: { source: { _tag: 'ChangeSet', thread: '{threadId}' } } },
    palette: [{ label: "Open this thread's changes in viewer", keywords: 'code viewer diff changes files changed review', input: {}, icon: 'code' }],
  },
  {
    _tag: 'PageCommand',
    plugin: 'code-viewer',
    id: viewerPageCommandIds.pullRequest,
    title: 'Open a pull request in viewer',
    description:
      "Shows a pull request of the focused thread's repository in the code viewer of this page, by number; the palette lists the thread's pull requests. Runs only when the person asked.",
    input: PageCommands.input(ViewerPullRequestCommandInput),
    authority: 'any',
    needsThread: true,
    run: { _tag: 'PageEvent', event: viewerOpenEvent, input: { source: { _tag: 'PullRequest', thread: '{threadId}', number: '{input.number}' } } },
    rows: {
      operation: 'thread.pullRequest.list',
      input: { thread: '{threadId}', state: 'all' },
      list: 'pullRequests',
      keywords: 'code viewer pull request pr review diff',
      label: ['Open pull request #{number} in viewer: {title}', 'Open pull request #{number} in viewer'],
      runWith: { number: '{number}' },
    },
  },
  {
    _tag: 'PageCommand',
    plugin: 'code-viewer',
    id: viewerPageCommandIds.goto,
    title: 'Go to a place in the viewer',
    description:
      'Moves the open viewer panel (or `panel`) to a file, side and line of the source it shows (`viewer.goto`); Back returns. Runs only when the person asked.',
    input: PageCommands.input(ViewerGotoCommandInput),
    authority: 'any',
    run: {
      _tag: 'Operation',
      operation: 'viewer.goto',
      input: { panel: '{input.panel}', path: '{input.path}', side: '{input.side}', line: '{input.line}', col: '{input.col}' },
    },
  },
] satisfies ReadonlyArray<UiContribution>

/** A thread's change set in the viewer, from its row's menu (GitHub's "Files changed"). */
const openChangeSetEntry = {
  _tag: 'MenuItem',
  plugin: 'code-viewer',
  id: 'open-change-set',
  menu: 'thread.row',
  title: 'Open changes in viewer',
  icon: 'code',
  group: 'open',
  command: viewerPageCommandIds.open,
  input: { source: { _tag: 'ChangeSet', thread: '{threadId}' } },
} satisfies UiContribution

/** A changed or produced file of a thread, at its place in the thread's changes. */
const openFileEntry = {
  _tag: 'MenuItem',
  plugin: 'code-viewer',
  id: 'open-file',
  menu: 'file',
  title: 'Open in viewer',
  icon: 'file',
  group: 'open',
  command: viewerPageCommandIds.open,
  input: { source: { _tag: 'ChangeSet', thread: '{threadId}' }, path: '{path}' },
} satisfies UiContribution

/** The change a thread made to a file, at its place in the thread's change set; asked only by a surface that lists changes. */
export const changePathOpener = {
  _tag: 'PathOpener',
  plugin: 'code-viewer',
  id: 'change',
  title: 'Open the change',
  command: viewerPageCommandIds.open,
  input: { source: { _tag: 'ChangeSet', thread: '{threadId}' }, path: '{path}' },
  needs: ['path', 'threadId'],
  change: true,
} satisfies UiContribution

/** The focused thread's change set, from the thread header's ⋯ (the `tab` menu; left out on a tab that is not a thread). */
export const openThreadChangeSetEntry = {
  ...openChangeSetEntry,
  id: 'open-thread-change-set',
  menu: 'tab',
} satisfies UiContribution

/** A revision of a repository's history (the VCS history panel's row menu and its details). */
export const openRevisionEntry = {
  _tag: 'MenuItem',
  plugin: 'code-viewer',
  id: 'open-revision',
  menu: 'revision',
  title: 'Open in viewer',
  icon: 'code',
  group: 'open',
  command: viewerPageCommandIds.open,
  input: { source: { _tag: 'Revision', root: '{root}', revision: '{revision}' } },
} satisfies UiContribution

/** Everything from the trunk up to that revision as one range (GitHub's compare view); left out where the history names no trunk. */
export const openRangeEntry = {
  _tag: 'MenuItem',
  plugin: 'code-viewer',
  id: 'open-range',
  menu: 'revision',
  title: 'Open all branch changes in viewer',
  icon: 'code',
  group: 'open',
  rank: 1,
  command: viewerPageCommandIds.open,
  input: { source: { _tag: 'Range', root: '{root}', from: '{trunk}', to: '{revision}' } },
} satisfies UiContribution

/**
 * A pull request row (the thread's pull request panel and header chip). The number is a menu fact, so text: the entry
 * names the source by its short form, which reads it as a number.
 */
export const openPullRequestEntry = {
  _tag: 'MenuItem',
  plugin: 'code-viewer',
  id: 'open-pull-request',
  menu: 'pull-request',
  title: 'Open in viewer',
  icon: 'code',
  group: 'open',
  command: viewerPageCommandIds.open,
  input: { sourceText: 'pr:{number};thread={threadId}' },
} satisfies UiContribution

/**
 * A file link pinned to the revision an answer was written against opens that file at that revision in the viewer, above
 * Files (priority 1), which keeps live links: pinned code reads as the revision it was, with navigation.
 */
export const viewerPathOpener = {
  _tag: 'PathOpener',
  plugin: 'code-viewer',
  id: 'viewer',
  title: 'Open in viewer',
  command: viewerPageCommandIds.open,
  input: { source: { _tag: 'File', thread: '{threadId}', revision: '{revision}', path: '{path}' }, path: '{path}', line: '{line}' },
  needs: ['revision'],
  priority: 2,
} satisfies UiContribution

export const viewerUi = [
  viewerPanel,
  viewerOpener,
  ...viewerPageCommands,
  openChangeSetEntry,
  openThreadChangeSetEntry,
  openFileEntry,
  changePathOpener,
  openRevisionEntry,
  openRangeEntry,
  openPullRequestEntry,
  viewerPathOpener,
] satisfies ReadonlyArray<UiContribution>
