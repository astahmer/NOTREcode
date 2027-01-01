import { PageCommands } from '@notrecode/runtime-contracts/page-commands'
import type { UiContribution } from '@notrecode/runtime-contracts/ui'
import { Schema } from 'effect'

/**
 * The Pull request panel as data, in the shape `ui.contributions` lists: the palette, the layout and the TUI reach it
 * without loading a view. Typed by the layout's own contract (`satisfies`, a type-only import), so a field the contract
 * gains or renames is a type error here instead of a panel that silently draws nothing.
 *
 * The panel is one thread's view, so its `threadId` arrives as a parameter (`IslandParams`): the shell hands it the
 * focused thread when it opens the panel from a thread, and `PluginUrl` carries the same name in the address bar
 * (`p.pull-request.threadId`), so a link to a thread's pull request survives a reload.
 *
 * `multiple: true`: two Pull request panels are two threads' views, each with its own draft, which is what a second
 * panel of one kind means (writing plugins, rule 7).
 */

/** The thread pull request panel: its own `./ui/pull-request` export, loaded when a panel first draws it. */
export const pullRequestPanel = {
  _tag: 'PanelKind',
  plugin: 'workspace',
  id: 'pull-request',
  title: 'Pull request',
  category: 'code',
  icon: 'pullRequest',
  multiple: true,
  // One thread workspace's pull request: the palette opens it on the focused thread, the launcher leaves it to threads.
  params: ['threadId'],
  source: { _tag: 'Island', module: '@notrecode/workspace/ui/pull-request' },
} satisfies UiContribution

/**
 * A repository's pull requests (`vcs.pullRequest.list`), open or closed: a row opens one on the forge or starts a draft
 * about it. Two panels keep their own list, so one can show the open ones beside the closed ones.
 */
export const pullRequestsPanel = {
  _tag: 'PanelKind',
  plugin: 'workspace',
  id: 'pull-requests',
  title: 'Pull requests',
  category: 'code',
  description: 'The pull requests of the project, open and closed.',
  keywords: 'pr prs github merge review forge',
  icon: 'pullRequest',
  multiple: true,
  // Shows the project the page's project scope chooses.
  project: 'follows',
  source: { _tag: 'Island', module: '@notrecode/workspace/ui/pull-requests' },
} satisfies UiContribution

/** Pull requests in one tap on a phone: a place of its bottom bar, in the short word the page's title explains. */
export const pullRequestsPhonePlace = {
  _tag: 'SlotItem',
  plugin: 'workspace',
  slot: 'shell.phone-bar',
  id: 'pull-requests',
  title: 'PRs',
  icon: 'pullRequest',
  rank: 300,
  // A page the read is refused to (a guest's) has no place for it either.
  requires: ['vcs.pullRequest.list'],
  source: { _tag: 'Command', command: 'page.panel.open', input: { kind: 'pull-requests' } },
} satisfies UiContribution

/**
 * One pull request of a repository, opened from the pull requests tab or a link: its branches, author, description,
 * checks and files, and the sections other plugins add under it (`pull-request.sections`). Its `root` and `number`
 * params are the repository's absolute path and the pull request number, as strings the shell carries.
 */
export const repositoryPullRequestPanel = {
  _tag: 'PanelKind',
  plugin: 'workspace',
  id: 'repository-pull-request',
  title: 'Pull request',
  description: 'One pull request of a repository: its branches, author, description, checks and changed files.',
  keywords: 'pull request pr merge checks files review github gitlab',
  category: 'code',
  icon: 'pullRequest',
  multiple: true,
  params: ['root', 'number'],
  needs: ['root', 'number'],
  source: { _tag: 'Island', module: '@notrecode/workspace/ui/repository-pull-request' },
} satisfies UiContribution

/** The project page's Pull requests tab: the project's repository pull requests, by state. */
export const pullRequestsTab = {
  _tag: 'SlotItem',
  plugin: 'workspace',
  slot: 'project.tabs',
  id: 'workspace.pull-requests',
  title: 'Pull requests',
  after: ['projects.overview', 'threads.project'],
  requires: ['vcs.pullRequest.overview'],
  source: { _tag: 'Island', module: '@notrecode/workspace/ui/repository-pull-requests' },
} satisfies UiContribution

/** The project page's History tab: the repository's VCS graph, with its last fetch age and pull request chips. */
export const historyTab = {
  _tag: 'SlotItem',
  plugin: 'workspace',
  slot: 'project.tabs',
  id: 'workspace.history',
  title: 'History',
  after: ['workspace.pull-requests'],
  requires: ['vcs.log'],
  source: { _tag: 'Island', module: '@notrecode/workspace/ui/vcs-history' },
} satisfies UiContribution

/**
 * The header's Land (owner round 38): "↑ 2 to land" while the thread's workspace has revisions above its base, nothing
 * otherwise. One home per fact (round 44): the context column's Changes card has Land, so the bar keeps this one compact
 * chip only where that card is not on screen (the column folded, a narrow pane, a phone), never more than a click away.
 */
/**
 * The thread header's pull request chip (owner 2026-12-12, GitHub's `#412` beside the breadcrumb): the pull request of the
 * workspace's bookmark. Draws nothing without one.
 */
export const threadPrChip = {
  _tag: 'SlotItem',
  plugin: 'workspace',
  slot: 'thread.header.lead',
  id: 'workspace.thread-pr',
  rank: 64,
  title: 'Pull request',
  requires: ['thread.pullRequest.list', 'workspaces.changes'],
  source: { _tag: 'Island', module: '@notrecode/workspace/ui/thread-pr-chip' },
} satisfies UiContribution

/**
/**
 * The git actions of a thread that works in its project folder (its branch, the changed files and their age, Commit,
 * Push and Create PR, each behind its confirmation), in the words of `workspace.folderActions.labels`. Hidden by
 * default: a pack names it in `web.regions`' `thread.composer.dock` `shown`.
 */
export const folderGit = {
  _tag: 'SlotItem',
  plugin: 'workspace',
  slot: 'thread.composer.dock',
  id: 'workspace.folder-git',
  rank: 910,
  title: 'Folder git',
  hiddenByDefault: true,
  // t3code keeps these actions in the thread's header or its details card: a pack moves the same part there through
  // `web.regions["thread.composer.dock"].destinations`, shown in both slots.
  destinations: [
    { slot: 'thread.header', title: 'thread header' },
    { slot: 'thread.context', title: 'details card' },
  ],
  requires: ['folder.status', 'folder.commit', 'folder.push', 'folder.pullRequest'],
  source: { _tag: 'Island', module: '@notrecode/workspace/ui/folder-git' },
} satisfies UiContribution

/**
 * One notice at the top of a thread for a missing workspace folder (with the two fixes: recreate it, or work in the
 * project folder) and for a repository whose local `main` needs attention after the thread started from the origin tip
 * (one press resets it, or keep local main for this visit), instead of each panel's raw VCS error.
 */
export const missingWorkspaceNotice = {
  _tag: 'SlotItem',
  plugin: 'workspace',
  slot: 'thread.body',
  id: 'workspace.missing',
  title: 'Workspace notice',
  before: ['core:timeline'],
  requires: ['workspaces.status', 'workspaces.create', 'workspaces.remove', 'workspaces.base', 'workspaces.repairBase'],
  source: { _tag: 'Island', module: '@notrecode/workspace/ui/missing-workspace' },
} satisfies UiContribution

export const workspaceChip = {
  _tag: 'SlotItem',
  plugin: 'workspace',
  slot: 'thread.header.actions',
  id: 'workspace.chip',
  title: 'Land',
  placement: 'bar',
  before: ['invites.share'],
  when: [{ param: 'context', not: 'column' }],
  source: { _tag: 'Island', module: '@notrecode/workspace/ui/workspace-chip' },
} satisfies UiContribution

/**
 * VISION 5.18: the newest finished turn offers Land in its footer (dshfiles' turn-end land offer), drawn by the chip's
 * own component with its command and question. `when` keeps it off every older turn before its code loads.
 */
export const turnLand = {
  _tag: 'SlotItem',
  plugin: 'workspace',
  slot: 'timeline.turn.footer',
  id: 'workspace.turn-land',
  title: 'Land from the turn',
  when: [{ param: 'latest', equals: 'true' }],
  // What the turn did reads first, then what it left to land.
  after: ['turn-summary.footer'],
  source: { _tag: 'Island', module: '@notrecode/workspace/ui/turn-land' },
} satisfies UiContribution

/**
 * Land, typed (golden rule 12): `page.workspace.land` queues the focused thread's workspace through
 * `landing.enqueue`, the same write the header's Land and the turn's Land run. `destructive`: the palette asks before
 * running it, since the queue lands the workspace on its base.
 */
export const landCommand = {
  _tag: 'PageCommand',
  plugin: 'workspace',
  id: 'page.workspace.land',
  title: 'Land into the base',
  description:
    "Land the focused thread's workspace: queue it in the landing queue (`landing.enqueue`), which rebases it onto its base, runs the project checks, then lands it. Reports what holds instead of forcing it. Runs only when the person asked.",
  input: PageCommands.input(Schema.Struct({})),
  authority: 'human',
  destructive: true,
  needsThread: true,
  run: { _tag: 'Operation', operation: 'landing.enqueue', input: { source: 'thread', thread: '{threadId}' } },
  palette: [{ label: 'Land this thread into its base', icon: 'merge', keywords: 'land integrate workspace merge ship', input: {} }],
} satisfies UiContribution

/**
 * DSH's revision reference (owner round 5, r5-img1): `jj:<change id>` in a message draws as the revision's chip, whose
 * card shows the graph around it. A slot item of the timeline's `markdown.inline:jj`: the token belongs to this plugin.
 */
export const revisionChip = {
  _tag: 'SlotItem',
  plugin: 'workspace',
  slot: 'markdown.inline:jj',
  id: 'workspace.revision',
  title: 'Revision',
  source: { _tag: 'Island', module: '@notrecode/workspace/ui/revision-chip' },
} satisfies UiContribution

/**
 * The same chip for a revision an answer writes as bare inline code (`a8c03454`, `kxqpmzvw`), DSH's revision-shaped token
 * (dshfiles jujutsu `chat-reference.ts`): jj change ids use the letters k–z, commit ids hex with a digit and a letter, so
 * ordinary words and numbers never ask. The chip reads it with `vcs.show`; one no revision answers stays code.
 */
export const revisionCodeChip = {
  ...revisionChip,
  slot: 'markdown.inline:code',
  id: 'workspace.revision-code',
  when: [
    { param: 'value', matches: '^(?:[k-z]{8,64}|[0-9a-f]{7,64})$' },
    { param: 'value', matches: '[a-fk-z]' },
    { param: 'value', matches: '[0-9k-z]' },
  ],
} satisfies UiContribution

/**
 * The same chip for `commit:8e4eb474` (owner 2026-12-18): a commit id the agent names with its kind, so a hex word in
 * prose never asks. `vcs.show` takes a commit id as it takes a change id.
 */
export const revisionCommitChip = {
  ...revisionChip,
  slot: 'markdown.inline:commit',
  id: 'workspace.revision-commit',
  when: [{ param: 'value', matches: '^[0-9a-f]{7,64}$' }],
} satisfies UiContribution

/**
 * Workspaces, the landing board: every project's thread workspaces, what each needs to land and the project's Land all
 * ready (DSH's Workspaces page). Two panels keep their own filter and folded projects, so it opens more than once.
 */
export const workspacesPanel = {
  _tag: 'PanelKind',
  plugin: 'workspace',
  id: 'workspaces',
  title: 'Workspaces',
  category: 'code',
  description: 'Every project’s thread workspaces: what is ready to land, quiet, blocked or waiting on you.',
  keywords: 'land landing merge ready stale blocked needs you projects jj',
  icon: 'folder',
  multiple: true,
  source: { _tag: 'Island', module: '@notrecode/workspace/ui/workspaces' },
} satisfies UiContribution

/**
 * The VCS graph: a git or jj repository's revision graph, its landmarks and its writes. Named for no one tool (owner
 * round 12): a header badge says which reads the repository. Its repository is the one picked in its picker, else its
 * own thread's (`threadId`), else the focused thread's, followed as focus moves; with none, nothing. `rail: true` gives it a tab in the left
 * rail once per device, like DSH's Jujutsu page; two panels keep their own selection and filter.
 */
export const vcsHistoryPanel = {
  _tag: 'PanelKind',
  plugin: 'workspace',
  id: 'vcs-history',
  title: 'VCS',
  category: 'code',
  description: 'Version control graph: the commits, branches and tags of the project.',
  // The words a person searches by are the tools' and their nouns, not the panel's name (dogfood 2026-12-04 #10).
  keywords: 'graph jj jujutsu git revisions commits changes history log branches bookmarks',
  icon: 'graph',
  multiple: true,
  rail: true,
  threadLauncher: true,
  // Shows the project the page's project scope chooses; its own root picker hides while scope is on.
  project: 'follows',
  // The tab names the panel; its toolbar is the top (owner round 8).
  header: 'own',
  source: { _tag: 'Island', module: '@notrecode/workspace/ui/vcs-history' },
} satisfies UiContribution

/**
 * The context column's Changes card (owner round 39: t3code's branch, Commit and Changes rows; the header decision of
 * round 38 moves the workspace and what it has to land here): the bookmark, the base, the revisions to land and the files
 * changed, with Land and Review. It needs the person while a revision is conflicted: Land refuses until it is resolved.
 */
export const changesCard = {
  _tag: 'ContextCard',
  plugin: 'workspace',
  id: 'changes',
  title: 'Changes',
  icon: 'diff',
  rank: 700,
  query: { operation: 'workspaces.changes', input: { thread: '{threadId}' } },
  has: { field: 'workspace' },
  needs: { field: 'conflicted', reason: ['A revision has conflicts: resolve them before landing'] },
  // Folded, the card still says when its count is old: first, because a phone cuts the end of the line off. The branch comes
  // last for the same reason: a git workspace's own is `thread-<uuid>`, as long as the phone's line.
  summary: [
    '{late.age} · {ahead} to land · {behind} behind',
    '{late.age} · {ahead} to land',
    '{ahead} to land · {behind} behind · {branch}',
    '{ahead} to land · {branch}',
    '{ahead} to land · {behind} behind',
    '{ahead} to land',
  ],
  // A narrow pane's header shows its own "↑ 2 to land" beside the strip; a phone folds that chip into its ⋯, so only a
  // phone's strip says it too (round 44 council: once per screen).
  strip: 'phone',
  // GitHub's merge box says what holds, never a bare count (owner 2026-12-17: "To land 0 into main", "Files 811"): what
  // lands and where while there is some, how far behind it the workspace is, "Up to date with main" once there is neither, and the files only beside work to land.
  facts: [
    { label: 'Branch', value: ['{branch}'], icon: 'branch' },
    {
      label: 'To land',
      value: ['{ahead} into {base} · {behind} behind', '{ahead|plural:revision|revisions} into {base}'],
      icon: 'commit',
      when: { field: 'ahead' },
      open: { command: 'page.panel.open', input: { kind: 'vcs-history', params: { threadId: '{threadId}' } } },
    },
    { label: 'To land', value: ['Nothing · {behind} behind {base}', 'Up to date with {base}'], icon: 'commit', when: { field: 'ahead', equals: 0 } },
    {
      label: 'Files',
      value: ['{files|plural:file|files} changed'],
      icon: 'file',
      when: { field: 'ahead' },
      open: { command: 'page.panel.open', input: { kind: 'review', params: { threadId: '{threadId}' } } },
    },
    // Counts from before the latest edits say so: a file just written would else read as no change.
    {
      label: 'Counts',
      value: ['Up to {late.minutes|plural:minute|minutes} old: jj is busy', 'May miss the latest edits: jj is busy'],
      icon: 'clock',
      when: { field: 'late' },
    },
  ],
  // Review and the graph are plain head buttons: an icon beside a places caret read as an odd button group (owner
  // 2026-12-19), as the Branch map card's head verb.
  actions: [
    { id: 'land', title: 'Land', icon: 'arrowUp', command: 'page.workspace.land', input: {}, when: { field: 'ahead' }, primary: true, head: true },
    {
      id: 'review',
      title: 'Review',
      icon: 'review',
      command: 'page.panel.open',
      input: { kind: 'review', params: { threadId: '{threadId}' } },
      when: { field: 'files' },
      places: false,
      quiet: true,
      head: true,
    },
    {
      id: 'graph',
      title: 'VCS graph',
      icon: 'graph',
      command: 'page.panel.open',
      input: { kind: 'vcs-history', params: { threadId: '{threadId}' } },
      places: false,
      quiet: true,
      head: true,
    },
  ],
} satisfies UiContribution
