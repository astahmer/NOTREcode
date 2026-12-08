import { defaultExposure } from './config.ts'

/**
 * The operations a UI or CLI client needs. Internal (`runs.drive`, `runs.body`), boot-only (`runs.recover`) and
 * plugin-to-plugin (`usage.record`) operations stay local; add them to `server.expose` to serve them anyway.
 */
export const clientOperations: ReadonlyArray<string> = [
  'runtime.info',
  'operations.explain',
  'operations.list',
  // JSON Schema contracts with fingerprints: what a client or plugin in another language checks compatibility against.
  'operations.contracts',
  'trust.status',
  // Settings a client reads: the effective value and where it came from, what differs from the defaults, search, schema.
  // Safe here: a credential setting holds a `secret:ALIAS` reference, never a secret value, and the config service only
  // asks whether an alias resolves.
  'config.get',
  'config.diff',
  'config.search',
  'config.schema',
  // Settings › History: the remembered changes, values and references only like the reads above.
  'config.history',
  // Effective settings for a thread (references and variable names only, never a secret value).
  'config.resolve',
  'installation.doctor',
  // The floors `mao doctor` holds this host's tools to: one package.json read, nothing spawned.
  'toolchain.requirements',
  // Each tool's and package manager's `--version`, and the argv that would raise a tool below its floor: reads only.
  'toolchain.plan',
  'threads.create',
  'threads.get',
  'threads.list',
  'threads.watch',
  'threads.rename',
  // A plain chat's folder, set once it needs one: the same caller-owned write as renaming it.
  'threads.setProject',
  // A side chat about a thread: the panel and the timeline's "Ask in a side chat" read the thread's own side thread,
  // post a question into it and copy one answer back as a note. All three are the caller's own threads.
  'threads.side.open',
  'threads.side.ask',
  'threads.side.promote',
  'threads.archive',
  'threads.unarchive',
  // The folders threads run in and the folder picker: a remote caller stays inside the known projects (threads plugin).
  'projects.list',
  'projects.browse',
  'projects.add',
  'projects.remove',
  'messages.send',
  'messages.list',
  'messages.watch',
  // The model a thread runs on and its changes: a read of the messages above, for the header, the status line and the CLI.
  'threads.model',
  // A thread's replay markers (turns, tool spans, edits, model switches, approvals): a read of the messages above, as
  // the caller, for the thread's Replay mode.
  'threads.replay',
  'presence.list',
  'presence.watch',
  'presence.leave',
  // The header chip follows a thread's watchers between heartbeats: the same read as presence.list, as a subscription.
  'presence.changed',
  // Where the caller is and whether it shares it: its own preference only, never another participant's.
  'presence.visibility',
  'presence.setVisibility',
  // Following someone: where it is, only in threads the caller can read. Not a guest's: a guest has one thread.
  'presence.whereabouts',
  // Participant profiles: a client names every author, watcher and device it already lists, and edits only its own
  // name, color and avatar. Editing another identity and listing every profile stay @admin.
  'participants.get',
  'participants.resolve',
  'participants.set',
  'participants.nickname',
  'participants.avatar',
  // Attachment thumbnails and the artifact list: metadata, read handles and bytes on request.
  'artifacts.get',
  'artifacts.list',
  // The Media view: every picture, card and file of a thread or of all, read through `messages.list` as the caller.
  'artifacts.media',
  // The composer stores each attachment in its own request before `messages.send` references it (one 20 MiB frame each).
  'artifacts.put',
  'runs.start',
  'runs.resume',
  'runs.retry',
  // A waiting run's "Retry now": the event its wait reason names, delivered to that run only.
  'runs.signal',
  'runs.pause',
  'runs.cancel',
  'runs.approve',
  'runs.reject',
  'runs.get',
  'runs.list',
  'runs.watch',
  'runs.kinds',
  // The run inspector: timeline and child tree, skipping a failed activity, undoing a run (confirm required).
  'runs.timeline',
  'runs.children',
  'runs.skip',
  'runs.compensate',
  // Run records and deterministic replay (read-only).
  'runs.record',
  'runs.diffRecords',
  'runs.replay',
  // A "what if" branch of a run and deleting settled runs (confirm required).
  'runs.fork',
  'runs.prune',
  'runs.storage',
  // What runs elsewhere: names, counts and cached titles only — the places a caller's own installation already names,
  // so a client reads them without the network and without @admin.
  'runs.elsewhere',
  'plugins.history',
  'plugins.outcomes',
  // The plugin manager's reads: what the Plugins page and the first-run screen show.
  'plugins.list',
  // The marketplace Discover and the first-run card draw: pitches, features and on/off, no config or secret.
  'plugins.catalog',
  // What the first run's Recommended plugins step offers: names and pitches of plugins that are off or not installed.
  'plugins.recommended',
  'plugins.info',
  'plugins.anatomy',
  'plugins.impact',
  'plugins.asset',
  'packs.list',
  'packs.preview',
  'packs.export',
  'onboarding.status',
  // The first-run checklist's reads, and skipping a step (only the user's own setup state).
  'onboarding.skip',
  // Resumable setup: where the person left it, the same kind of own setup state as a skipped step.
  'onboarding.place',
  // Setup's first task, Explain this repo: a thread, a message and a turn, the calls the composer makes itself.
  'onboarding.explainRepo',
  // An empty thread's three starter tasks: the project's README title, its scripts, its TODO lines and the paths those
  // name, all inside the project a caller already reads threads of. Never a file's contents.
  'starters.list',
  'accounts.detect',
  'models.recommend',
  'models.limits',
  'plugins.isolation',
  'sessions.sources',
  // Skills the Plugins page shows with each pack.
  'skills.list',
  'skills.get',
  'usage.report',
  // Observe › Usage › Requests: the model-call log (models, projects, thread ids, timing), the same rows usage.report totals.
  'usage.requests',
  // Observe › Usage › Overview: every chart of one window in one read.
  'usage.dashboard',
  // Observe › Usage › Tools: calls, failures and p50/p95 per operation from the stored spans: ids and counts, never a payload.
  'analytics.operations',
  'decisions.recent',
  // The run inspector (tracing plugin) and background failures (health). `traces.list` and `traces.get` are @admin:
  // a stored span carries tool inputs, paths and payloads, so it is not a default client read (rule 11).
  'runs.inspect',
  'health.list',
  'health.dismiss',
  // The Activity panel and `mao activity`: one merged read. Each kind is re-checked against the caller's grant
  // (`activityKindReads`, rule 11), so a @default token never reaches `server.history` through it.
  'activity.list',
  // Settings › Budgets and the thread header's indicator; writes refuse a caller that is not a person.
  'budgets.list',
  'budgets.get',
  'budgets.status',
  'budgets.set',
  'budgets.remove',
  'budgets.override',
  'budgets.resume',
  // Per caller: a participant only ever lists, watches or marks its own rows.
  'inbox.list',
  'inbox.watch',
  'inbox.counts',
  'inbox.markRead',
  'inbox.markAllRead',
  'inbox.get',
  'inbox.act',
  'inbox.markSeen',
  'inbox.markUnread',
  'inbox.archive',
  'inbox.unarchive',
  'inbox.snooze',
  // Wake-ups for a thread: the web header's "Wake me when…" menu lists, creates and cancels them.
  'wake.me',
  'triggers.list',
  'triggers.history',
  'triggers.enable',
  'triggers.disable',
  // The dock's goal row: read and follow the thread's goal, pause or resume it (resume refuses non-persons), edit its
  // objective (`goals.update` refuses non-persons) and stop it (`goals.block`: a person's block is at once, resumable).
  'goals.get',
  'goals.list',
  'goals.watch',
  'goals.pause',
  'goals.resume',
  'goals.update',
  'goals.block',
  // Annotations: the caller's own draft quotes on a thread (the timeline's Annotate, the Files panel's line comments, the
  // composer's chip and list) and the passage a quote shows. Each acts only on the caller's drafts; the next message they send carries them.
  'annotations.list',
  'annotations.watch',
  'annotations.add',
  'annotations.update',
  'annotations.remove',
  'annotations.reveal',
  // The Files panel's Send: the caller's own drafts as one message to a thread they pick (or a new one).
  'annotations.send',
  // People's comments on a thread's messages (multiplayer M7): the Comment button and its discussions. Comments never
  // reach an agent's context; the members guard decides read and comment on each thread.
  'comments.list',
  'comments.watch',
  'comments.add',
  'comments.resolve',
  // Review gates and approval envelopes: the review card decides, comments and reads; decisions are human-only by guard.
  'reviews.list',
  'reviews.get',
  'reviews.accept',
  'reviews.requestChanges',
  'reviews.reject',
  'reviews.comment',
  // The Review panel's Viewed checkbox: the caller's own reading progress on a thread's change set.
  'reviews.markViewed',
  'envelopes.create',
  'envelopes.get',
  'envelopes.list',
  'envelopes.revoke',
  // The board: reads, moves, comments, claims and starting an item; removal and tracker internals stay local.
  'backlog.list',
  'backlog.get',
  'backlog.watch',
  'backlog.create',
  'backlog.update',
  'backlog.move',
  'backlog.reorder',
  'backlog.capture',
  'backlog.triage',
  'backlog.comment',
  'backlog.claim',
  'backlog.release',
  'backlog.start',
  'backlog.reconcile',
  'backlog.sync',
  'backlog.sources',
  // Agent messages and task collaboration: the panels read them; a person sends, publishes, claims, contributes, verifies.
  'agents.send',
  'agents.read',
  'agents.mail',
  'agents.mail.watch',
  'tasks.publish',
  'tasks.list',
  'tasks.get',
  'tasks.claim',
  'tasks.contribute',
  'tasks.verify',
  'tasks.receipts',
  // Public discovery (discovery built-in, off by default): signed opt-in entries and peer search; peers call discovery.peerSearch.
  'discovery.publish',
  'discovery.list',
  'discovery.search',
  'discovery.revoke',
  // Shared drafts (drafts built-in, off by default): the thread composer and the features that own a draft (annotations,
  // members, spaces) open, follow and edit one; removal and compaction stay with the caller that asked.
  'drafts.list',
  'drafts.get',
  'drafts.watch',
  'drafts.create',
  'drafts.update',
  // The thread's shared composer draft and its carets: opening it creates it once, and a cursor is bus-only, never stored.
  'drafts.open',
  'drafts.cursor',
  // One send per revision of that shared composer (multiplayer M9): the page claims the revision it sends.
  'drafts.claim',
  // Whiteboards (whiteboard built-in, off by default): the panel lists, opens, draws and autosaves boards; moving one to
  // Recently deleted stays @admin.
  'whiteboard.list',
  'whiteboard.read',
  'whiteboard.create',
  'whiteboard.update',
  'whiteboard.draw',
  'whiteboard.export',
  'whiteboard.restore',
  // The UI kit (ui-kit built-in, off by default): the panel reads the component kit and the design tokens.
  'kit.catalog',
  // Spaces (spaces built-in, opt-in): the tree and its pages, edited live by people and agents. Deleting a space or a
  // page removes its draft and its media, so those two stay @admin; `spaces.scopeOf` is the members guard seam and is in
  // no group at all. A guest reaches none of them: a space is not part of a guest's invitation (v1).
  'spaces.create',
  'spaces.list',
  'spaces.get',
  'spaces.page.create',
  'spaces.page.read',
  'spaces.page.write',
  'spaces.page.append',
  'spaces.page.patch',
  'spaces.page.history',
  'spaces.page.restore',
  'spaces.page.move',
  'spaces.page.rename',
  // Media lives as an artifact held by the page (released when the page or the space goes), the search is a read, and a
  // pin or a link is an ordinary write on the space's scope. `spaces.watch` feeds the web panel the same tree the reads
  // return.
  'spaces.media.put',
  'spaces.search',
  'spaces.pin',
  'spaces.unpin',
  'spaces.pins',
  'spaces.link',
  'spaces.watch',
  // A paired phone sees itself and can revoke itself; listing or revoking other devices stays @admin.
  'devices.self',
  // Processes this installation runs: what is running. Its output is @admin (see below).
  'processes.list',
  'processes.count',
  // Whether the preview panel may frame an address: one headers-only request from the server, answering a verdict.
  'processes.probe',
  // Which resources peers shared with this participant.
  'capabilities.list',
  // The shared threads this installation already cached: resource id, title, owner and fetch time, read from the local
  // cache so a status or a picker names them with the owner unreachable. Titles the caller already holds a grant for;
  // messages still come from `messages.list`, which asks the owner.
  'federation.remoteThreads.cached',
  // Membership (members built-in): reads for members, writes refused in the plugin unless the caller's role allows them.
  'orgs.list',
  'orgs.get',
  'orgs.projects.add',
  'orgs.projects.remove',
  'orgs.roles.list',
  'orgs.roles.set',
  'orgs.roles.remove',
  'members.list',
  'members.me',
  'members.add',
  'members.update',
  'members.remove',
  'members.invite',
  'members.invitations',
  'members.uninvite',
  'members.accept',
  'members.candidates',
  // Asking to join: a person files their own request, checks it, and cancels it — the plugin answers only their own rows
  // to a non-admin. Answering a request is a decision on someone else's access, so `members.decide` stays @admin with
  // `pairing.decide`, and only an owner or admin of the organization may run it there.
  'members.request',
  'members.requests',
  'members.withdraw',
  // Reading how an organization lets people in is a member's read; changing it lets everyone in, which is @admin.
  'orgs.joinPolicy.get',
  // Hiring an agent is an admin's member write (the plugin refuses a non-admin and routes an admin's hire to an owner
  // under `approval`); reading the hiring policy is a member's read.
  'orgs.hiring.get',
  'members.hire',
  'threads.access',
  'threads.share',
  'threads.unshare',
  // Who must approve another person's agent changes: the same decision as sharing, refused in the plugin without manage.
  'threads.approvals.set',
  // A time-boxed ask for rights on one thread, answered by whoever may share it: the same decision as threads.share.
  'threads.request',
  'threads.requests',
  'threads.decide',
  // A thread workspace's own state: what exists, and what a thread's workspace holds. Creating, integrating or removing
  // one writes a repository, so those stay @admin.
  'workspaces.list',
  'workspaces.status',
  'workspaces.changes',
  // The landing board: every workspace with what landing it needs, read from the same records and repositories.
  'workspaces.landing',
  // The new-thread start bar: what a folder can start from (its bookmarks or branches) and the pick remembered for it, a
  // preference like adding a project. Starting a thread in a new workspace writes the repository, so it is @admin.
  'workspaces.startOptions',
  'workspaces.startDefault',
  // What a forge would publish from that workspace (origin, branch, clean) and the repository's pull requests: reads the
  // operations make with the installation's own token, never a token value. Opening one writes the remote repository,
  // the same decision as integrating, so it is @admin.
  'workspaces.forgeInspection',
  'thread.pullRequest.list',
  // Paired clients discover eligible targets and send or manage their own drops; the plugin enforces row and thread access.
  'drop.targets',
  'drop.send',
  'drop.list',
  'drop.watch',
  'drop.open',
  'drop.decline',
  'drop.revoke',
  'drop.keys.register',
  'drop.keys.get',
]

/**
 * Operations that change which code runs: installing, enabling, configuring or reverting plugins. A plugin runs
 * with the installation's authority, so a client token gets these only when `server.expose` lists `@admin`.
 */
export const adminOperations: ReadonlyArray<string> = [
  // Pairing reads the current browser tab and can dispatch actions. None of these belong to a default or guest token.
  'webmcp.tab',
  'webmcp.pairings',
  'page.tools',
  'page.call',
  // A terminal pairing reads a person’s screen and drives their composer: never a default, @ui or guest credential.
  'tui.pair',
  'tui.tools',
  'tui.call',
  'plugins.revert',
  // Forgetting the versions that were rejected rewrites the plugin history the next boot reads.
  'plugins.forget',
  'plugins.install',
  'plugins.create',
  // A backup holds the whole installation; a restore replaces it.
  'installation.backup',
  'installation.restorePreview',
  'installation.restore',
  'plugins.update',
  'plugins.sync',
  'plugins.remove',
  'plugins.enable',
  'plugins.disable',
  'plugins.configure',
  // Answering the Recommended plugins step turns plugins on and installs them.
  'plugins.applyRecommended',
  'packs.install',
  'packs.remove',
  'packs.update',
  // First-run actions that change what runs: adopting CLI logins, network for isolated plugins, trusting the project,
  // settings (approvals, the default model) and reading other tools' session archives.
  'accounts.adopt',
  // Importing another harness's accounts (DSH) reads that harness's store and attaches CLI homes on this machine.
  'accounts.importFrom',
  // Local executable paths and opt-in public registry requests belong to the installation owner.
  'harness.versions',
  // Fetching the maocode checkout's remote and fast-forwarding the checkout the server runs from (Update maocode): the
  // owner's decision, like replacing a CLI; the update itself still needs `confirm: true`.
  'installation.fetchUpdates',
  'installation.update',
  // Raising git, jj, node or pnpm through this machine's package manager changes the tools every turn runs: owner only,
  // off until `doctor.toolchainUpgrade` is set, and a person at the installation besides.
  'toolchain.upgrade',
  // Previewing and then replacing a CLI on this machine rewrites an executable every turn runs: owner only, and the
  // update itself still needs `confirm: true` plus the planId the person approved.
  'harness.updatePlan',
  'harness.update',
  // Planning and running an update in one call, which is what a notification's Update action and a panel's per-row
  // button ask for: the same executable write, so the same owner-only group, never a paired device's shortcut.
  'harness.updateNow',
  // Maintenance consent: who may ask this machine to update its CLIs, which machines this installation may ask, and what
  // each batch did. Issuing a grant hands another machine authority over this one's executables, so it stays with the
  // owner; receipts name machine ids and versions of every machine's CLIs, so they read as level with the grant.
  'harness.grants',
  'harness.grant',
  'harness.grantRevoke',
  'harness.peers',
  'harness.peerEnroll',
  'harness.peerRemove',
  'harness.receipts',
  // Previewing and running a fleet plan asks those machines to update themselves under their own grants: the same
  // owner-only decision as the local update, one plan for many machines.
  'harness.fleetPlan',
  'harness.fleetUpdate',
  // Verifying a downloaded release reads a file the caller names and runs `gh attestation verify`: owner only, like
  // anything else that decides whether bytes may be executed here.
  'releases.verify',
  // Settings › Accounts' writes: adding one creates a profile directory on this machine, and signing in prints the
  // provider's command. An interactive login stays local (`accounts.login` refuses it to a transport caller).
  'accounts.add',
  'accounts.login',
  // The account cards' Enable toggle: an owner's choice of which subscriptions this installation spends.
  'accounts.enable',
  'accounts.disable',
  // A chip's "Use this account for this thread": which subscription a thread spends is the owner's choice too.
  'accounts.useForThread',
  // The AI accounts panel's writes: renaming, ordering, an account's model curation and lifting a quota hold decide what
  // this installation's subscriptions offer and spend, so they stay with the owner like enable and disable.
  'accounts.update',
  'accounts.move',
  'accounts.modelSettings.update',
  'accounts.clearRefusal',
  // Reconciling the accounts an active profile declares creates or adopts accounts: an owner write like add.
  'accounts.declare',
  'plugins.allowNetwork',
  'trust.grant',
  'config.set',
  // Settings › Profile's "Use": choosing the installation's active profile writes a config value, like `config.set`.
  'profiles.use',
  // Writing settings, importing a whole configuration, and the writes that touch a repository or a running process.
  'config.unset',
  'config.undo',
  'config.revert',
  'config.import',
  // Exporting the whole configuration hands out every setting, secret references and share strings included: it is the
  // same decision as importing one. Signing a capability lets a peer act as this installation on a resource, and accepting
  // one lets it act here; neither was in a group, so a server that serves `@default` refused them while a local run worked.
  'config.export',
  'capabilities.grant',
  'capabilities.accept',
  'workspaces.create',
  'workspaces.startThread',
  // Cloning a repository writes a new folder on the server and adds it as a project (the picker's Clone a repository…);
  // where a clone stands is read with it.
  'projects.clone',
  'projects.cloneProgress',
  // Describing the workspace's change is the write that makes its work landable: the same repository write as the two
  // below, and the operation `mao workspaces snapshot` runs. It was in no group at all, so a served owner's palette row
  // for it was refused while its CLI knew it.
  'workspaces.snapshot',
  'workspaces.integrate',
  'workspaces.landAll',
  'workspaces.autoLand',
  'workspaces.remove',
  // A workspace recipe carries the environment it exports (names and values) and the untracked files it copies out of the
  // project: reading it hands a credential the project's own variables, so it is an owner read like the create it
  // describes, never a @default or @ui one. `workspaces.list` and `workspaces.status` stay @default rows.
  'workspaces.recipe',
  // The Version control panel's toolbar: a fetch moves remote bookmarks, a push publishes to everyone with access to the
  // remote, an undo rewinds the repository's last operation. Repository writes like integrating, so owner only.
  'vcs.fetch',
  'vcs.push',
  'vcs.undo',
  // The panel's right-click menu and its drops rewrite the history: owner only, like integrating.
  'vcs.describe',
  'vcs.edit',
  'vcs.new',
  'vcs.duplicate',
  'vcs.revert',
  'vcs.rebase',
  'vcs.bookmark.set',
  'vcs.tag.set',
  'vcs.abandon',
  // Opens the server's file manager: only the installation's own user, and only when the page asks for it.
  'artifacts.reveal',
  'fs.reveal',
  // The Files panel's Save writes the thread's workspace as the person: the same machine access as a terminal.
  'fs.write',
  // Opening a pull request publishes the workspace branch on the forge: a write on a remote repository, and one
  // everyone with repository access sees, so it stays with the owner like integrating.
  'thread.pullRequest.open',
  'checkpoints.rewind',
  // Provisioning starts a machine that bills by the hour with the owner's provider credentials, and releasing it destroys
  // that machine and everything on it. Forking copies a ready machine into up to 16 more billed ones. All are money and
  // machine time: owner only, like the local process controls below.
  'compute.provision',
  'compute.release',
  'compute.fork',
  'processes.start',
  'processes.stop',
  // Restarting a processes built-in process is the same decision as starting or stopping it.
  'processes.restart',
  // Process output can contain secrets (env dumps, tokens a command printed), and the permission panel says what every
  // plugin may do; both are @admin, not a default client read. Following the log reads the same output.
  'processes.logs',
  'processes.follow',
  // Stopping every process and the supervisor they run under is the widest form of the stop above: one call ends all the
  // work this installation was doing, so it is the owner's.
  'processes.shutdown',
  // Typing into a process's terminal is running commands in it; its size only redraws it. Both are the owner's, like start.
  'processes.input',
  'processes.resize',
  // A terminal panel's shell is the whole machine: the plugin refuses anyone but the owner, and only an owner's page asks.
  'terminal.open',
  'terminal.list',
  'terminal.input',
  'terminal.resize',
  'terminal.follow',
  'terminal.close',
  'plugins.permissions',
  // Running the project's declared checks executes its commands in the thread's workspace: the same decision as
  // starting a process, above. The Results card's "Run again" is the owner's action.
  'checks.run',
  // Running a command on a machine, local or not: `fleet.run` starts `/bin/sh -c` in a caller-chosen workspace, and
  // `tests.run` spawns the project's test command the same way. Both are the decision `checks.run` is, so owner only.
  'fleet.run',
  'tests.run',
  // Enrolling a worker mints the token that machine joins with, and every workspace snapshot it is then handed: issuing
  // an identity is the same owner decision as `devices.pair`, below.
  'fleet.enroll',
  // The Fleet panel's name, weight, pause and note: they decide where every run is placed, an owner decision like
  // enrolling. Forgetting a host revokes the tokens it would rejoin with.
  'fleet.hostSet',
  'fleet.hostForget',
  // A stored trace holds the spans of a run: tool inputs, paths and payloads. Rule 11 keeps traces and run inspection
  // on @admin, and the Traces page asks as the owner.
  'traces.list',
  'traces.get',
  // The event bus carries every plugin's payloads across threads (parked landings, trigger fires, MCP notifications): the
  // owner's view, not a thread client's. `events.publish` stays in no group.
  'events.recent',
  'events.watch',
  // A note is memory this installation keeps; importing a document creates a thread.
  'memory.note',
  // Settings › Memory, Skills and Instructions read and change local content: the notes this installation keeps, the
  // skill folders another harness keeps on this machine, the instruction files that apply to a directory (paths in all
  // three), and `skills.remove` deletes. Memory never deletes from the panel: it archives and unarchives, and its Review
  // tab applies or dismisses proposed changes (`memory.apply` refuses anyone but a person). Rule 11 keeps those reads on
  // @admin; the panels run as the owner. `skills.list`/`skills.get` stay a @default read: they name the skills the
  // installed pack ships.
  'memory.list',
  'memory.search',
  'memory.archive',
  'memory.unarchive',
  'memory.proposals',
  'memory.clean',
  'memory.apply',
  'memory.dismiss',
  'skills.importable',
  'skills.import',
  'skills.remove',
  'instructions.resolve',
  'instructions.list',
  // Settings › Past sessions searches, reads and imports the sessions other harnesses keep on this machine: their text
  // and their raw file paths, so the same @admin read as Memory and Instructions. Importing one writes a thread.
  'sessions.search',
  'sessions.show',
  'sessions.import',
  // The DSH live view reads DSH's own sessions (titles, folders, transcripts through `dsh:` threads): the same @admin read.
  'sessions.dshList',
  'sessions.dshGet',
  'sessions.dshWatch',
  'threads.import',
  // An archived row's Purge deletes the thread, its messages, search entries and lineage links with no undo: a write
  // nothing restores, so @admin like the other removals, never the @default archive/unarchive pair.
  'threads.purge',
  // An MCP server is code this installation loads (like a pack install); removing a trigger ends work it would start.
  // Refreshing one reconnects it, which respawns a stdio server: the same decision as adding it. Removing one (Settings ›
  // MCP servers) unregisters its tools from the agent's registry.
  'mcp.servers.add',
  'mcp.servers.refresh',
  'mcp.servers.remove',
  // Switching a server off or on (its configuration kept) is the same owner decision as adding or removing it.
  'mcp.servers.disable',
  'mcp.servers.enable',
  // The Edit form reads one server's stored configuration: its command, URL, headers and env, credentials shown as
  // `secret:` references. The owner's setup like adding it, so never a guest read beside `mcp.servers.list`.
  'mcp.servers.config',
  // Signing in to a remote server stores its tokens as this installation's secrets: an owner decision like adding it.
  'mcp.servers.login',
  'mcp.servers.loginComplete',
  'mcp.servers.logout',
  // Settings › Improve: running a review may spend on the review model, applying writes a patch into the working copy,
  // dismissing resolves a proposal. Owner decisions on the installation's own behavior.
  'improve.review',
  'improve.apply',
  'improve.dismiss',
  'triggers.remove',
  // Creating, changing or test-firing a trigger starts work with the installation's authority, and queueing or cancelling a landing writes the repository: owner decisions like triggers.remove and workspaces.integrate.
  'triggers.create',
  'triggers.update',
  'triggers.fire',
  'integrations.enqueue',
  'integrations.cancel',
  // Putting a parked entry back in line and reordering the line decide what lands next: owner decisions like a cancel.
  'integrations.retry',
  'integrations.move',
  'sessions.enable',
  'sessions.importRecent',
  // It fetches over the network and writes installation-wide rows every client would then read: @admin only.
  'models.catalog.refresh',
  // Who may reach this installation: pairing a device grants access, confirming its match code admits it, listing
  // reveals every device, revoking ends access. `devices.self` stays @default: a paired device sees itself.
  'devices.pair',
  'devices.list',
  'devices.confirm',
  'devices.revoke',
  'relay.status',
  // Pairing this installation into another one makes it that installation's device and hands its operations a paired
  // peer's reach: the same decision as `devices.pair`, seen from the side joining rather than the side admitting.
  'relay.pair',
  // Minting a browser login, listing and revoking browser sessions, and the servers this installation signs into: @admin.
  'web.login',
  'web.sessions',
  'web.revoke',
  'web.servers',
  'web.open',
  // Calling a paired server with the token kept for it, and starting a thread there: the same reach as `web.open`.
  'web.serverInvoke',
  'web.serverStart',
  // Pairing another machine (the Runs on menu's Add a machine…): a health read, then a code redeemed into a stored token.
  'servers.check',
  'servers.add',
  // The machines it offers (a tailnet's peer names and addresses): the same reach as pairing them.
  'servers.suggest',
  // The sign-in request family: listing asks who wants in (addresses and clients), approving signs a browser in as the
  // caller, denying refuses one. Never a client read (rule 11); `web.requestAccess`/`web.requestStatus` are pre-auth and
  // in no group at all.
  'web.accessRequests',
  'web.approveAccess',
  'web.denyAccess',
  // The same family through the pairing protocol: an offer mints a device grant, the requests/decide pair is the owner
  // admitting a helper, and `pairing.accept` — like `relay.pair` — decides that this machine joins a link, so it is the
  // owner's too: a `@tools` token must not join this installation to someone else's.
  'pairing.offer',
  'pairing.requests',
  'pairing.decide',
  'pairing.accept',
  // Who is connected, from which address and host, and which threads they touch: @admin (rule 11).
  'server.clients',
  'server.activity',
  'server.history',
  // Ending a connection or revoking the paired device behind it: owner decisions like devices.revoke.
  'clients.disconnect',
  'clients.revoke',
  // Naming the caller's own session: @admin with the reads that show the name.
  'clients.rename',
  // It writes an installation credential and its config entry: an owner decision, @admin like minting a browser login.
  'server.ownerToken',
  // Portal audit names other viewers' connections and refusals: @admin, like every read of other people's sessions.
  'portals.audit',
  // A public URL puts this server on the internet: starting and stopping it is the owner's decision, and the status
  // names who started it. Guests arriving through it never reach these.
  'tunnel.status',
  'tunnel.start',
  'tunnel.stop',
  // Creating an organization turns membership on for everyone; removing one deletes its memberships.
  'orgs.create',
  'orgs.remove',
  // Answering a join request gives someone access to the organization's threads, and opening the door for everyone
  // (`open`) gives it to whoever asks: the same decision as creating the organization, so @admin, like `pairing.decide`.
  'members.decide',
  'orgs.joinPolicy.set',
  // Turning hiring approval on or off decides who may add agents without an owner: an owner decision, @admin.
  'orgs.hiring.set',
  // It stops processes and deletes workspace folders: only an admin token may run it.
  'leftovers.remove',
  // Reads that name what a client token must not learn: every secret alias, the variable behind it and where it is
  // used (secrets.list), and stale workspace roots with the changes they hold (leftovers.list). Storing a pasted key,
  // deleting one and the backends report (every store, its state and where it keeps values, so the paths) are the same
  // decision: @admin, never a client or UI token. `secrets.lookup` and `secrets.backend.*` stay in no group: they carry
  // values to the runtime's own chain.
  'secrets.list',
  'secrets.set',
  'secrets.remove',
  'secrets.backends',
  // Secret sharing: which machine may read which key, approving and revoking that, the audit of every read, and running
  // a program with a shared key are the owner's decisions. `secrets.share.*` is in no group: only the federation
  // allowlist reaches it.
  'secrets.grants.list',
  'secrets.grants.propose',
  'secrets.grants.approve',
  'secrets.grants.revoke',
  'secrets.audit',
  'secrets.machines',
  'secrets.run',
  'leftovers.list',
  // Deleting a space or a page removes every body under it (owned drafts) and the media they hold. An owner decision,
  // like every destructive family; the page and space reads and edits stay @default.
  'spaces.remove',
  'spaces.page.remove',
  // A whiteboard moved to Recently deleted (its scene is kept; `whiteboard.restore` is @default).
  'whiteboard.remove',
  // Participant profiles: `setFor` edits another identity's name, color or avatar, and `list` names every participant
  // this installation stores, including what peers announced (rule 11). `announce` is in no group: only the
  // federation allowlist reaches it.
  'participants.setFor',
  'participants.list',
  // Who joined an invitation, from where and with what client: other people's addresses, so @admin (rule 11). Creating,
  // listing and revoking invitations is the thread header's job and stays in `uiOperations`.
  'invites.audit',
  // The installation's drop audit reveals other participants' activity; only an owner token may read it.
  'drop.audit',
  // Team space (rule 11): a roster names every teammate's installation key and url, and the threads they see; a commit
  // link maps a public commit to a thread. Everything a person runs at the CLI, none of it for a paired device.
  // `team.peer.*` is deliberately absent: only the federation allowlist reaches it.
  // Chat bridge (`chatBridge.*`, `mao chat-bridge`): a mirror posts a thread's messages to a chat channel other people read, and its status names the
  // configured server and channel. Owner decisions, like the team roster.
  'chatBridge.bind',
  'chatBridge.bindings',
  'chatBridge.unbind',
  'chatBridge.status',
  'chatBridge.route',
  'chatBridge.move',
  'chatBridge.pause',
  'chatBridge.resume',
  'chatBridge.thread',
  'chatBridge.catchUp',
  'chatBridge.takeover',
  // Restarting the installation's `mao serve` on the installed build (it interrupts nothing, but it is the owner's call).
  'serve.restart',
  // Which channels the bot listens in, and what the bot can see in its servers: channel and server names of other people's spaces.
  'chatBridge.channels.list',
  'chatBridge.channels.available',
  'chatBridge.channels.add',
  'chatBridge.channels.remove',
  'chatBridge.channels.set',
  // Links posted in a links channel and their verdicts: what the owner braindumped, with reasons.
  'chatBridge.links.list',
  'chatBridge.links.verdict',
  'team.create',
  'team.list',
  'team.invite',
  'team.join',
  'team.link',
  'team.leave',
  'team.remove',
  'team.promote',
  'team.demote',
  'team.visibility',
  // Which repositories the roster tracks, and whether whoever asks may join (`joinPolicy: open`): a paired phone must
  // not re-key a team or open its door, so they are owner decisions like `team.remove`.
  'team.repos',
  'team.policy',
  'team.feed',
  // The two halves `team.feed` is made of, named: polling a team asks `team.sync` (network, writes) and then reads
  // `team.recent` (this installation's own database, no network) as often as it likes.
  'team.sync',
  'team.recent',
  'team.comment',
  'team.comments',
  'team.resolve',
]

export const adminExposure = '@admin'

/**
 * What a full interactive client (the web app, the TUI) needs beyond `@default`: running and steering agent turns,
 * following their events, choosing an agent or model, searching threads and listing the exposed tools.
 */
export const uiOperations: ReadonlyArray<string> = [
  // The Fleet panel lists the machines and their state (a read).
  'fleet.hosts',
  // Add a machine lists the tailnet's computers that could join (a read).
  'fleet.candidates',
  'agent.run',
  'agent.steer',
  'agent.interrupt',
  'agent.events',
  // The thread header's context meter and the composer's plan mode.
  'agent.context',
  'agent.mode',
  // The composer's "Queue for <agent>": the thread's agent by name, for a reader who may not list the agents.
  'agents.ofThread',
  'agent.plan.approve',
  // The Subagents panel lists a thread's children; the composer stack's subagent rows read what each still does (reads).
  'agent.children',
  'delegation.activity',
  // The reader's place in a thread: the "Since you left" line reads it, the open thread moves it forward.
  'threads.seen',
  'threads.see',
  // The thread list's row facts, one read per page.
  'threads.facts',
  // The row menu's Pin, Done and Snooze: the caller's own marks.
  'threads.mark',
  // The thread list's preset and section counts.
  'threads.counts',
  // The thread's message queue: the dock lists it, the composer queues, a row moves, sends now or is removed.
  'agent.queue.list',
  'agent.queue.add',
  'agent.queue.remove',
  'agent.queue.move',
  'agent.queue.send',
  // Settings › Accounts reads the stored accounts and asks a CLI for its sign-in state. Adding one, signing one in and
  // adopting a detected login touch the user's subscriptions and profile directories: those stay with `@admin`.
  'accounts.list',
  // The status bar's per-account working count.
  'accounts.working',
  // The status bar's "In use by this thread".
  'accounts.thread',
  'accounts.status',
  'accounts.quota',
  // The status bar re-reads stale quotas when it mounts, opens and each minute: only readings past the TTL run a CLI.
  'accounts.refresh',
  // One enabled account's own model catalogue, read by that account's CLI in its profile: a Settings › Accounts read.
  'accounts.models',
  // The AI accounts panel's reads: one account's models with its own settings, the accounts routing skips and how they
  // recover, and the built-in providers listed under the accounts.
  'accounts.modelSettings',
  'accounts.recovery',
  'models.providers',
  // Settings › Profile: the profiles in effect here and one profile's detail (the theme and layout the page applies).
  // Switching is `profiles.use`, an installation write that stays @admin.
  'profiles.list',
  'profiles.get',
  'agents.list',
  'models.list',
  // The Agents panel's "Likely next": what an agent's routes try now and which accounts they skip (account state only).
  'models.routes',
  // What this installation is: a full client names it, a `@default`-only token does not.
  'installation.info',
  // The status bar's `Update · N` and the Update maocode panel: how far the checkout is behind, as last fetched (a read).
  'installation.updates',
  // Which maocode this is (Settings › General's About): the version and the commit a bug report names.
  'installation.version',
  'tools.list',
  'tools.search',
  // What one channel lists as tools now (the WebMCP page registers its panel actions from it): a read of the same list.
  'tools.surface',
  'threads.search',
  // The thread header's branch tree, the branch compare view and its handoff action.
  'threads.tree',
  'threads.diff',
  'threads.fork',
  'threads.handoff',
  'handoff.list',
  // The Workspaces and Checkpoints panels (`effect-ui/islands.ts`): a thread workspace's patch, and one thread's rewind
  // points with what changed since one. The rows themselves are @default (`workspaces.list`, `workspaces.status`); these
  // read the tree and the conversation's past, like `threads.diff`, so a full client gets them and a `@default` token does
  // not. Creating, integrating or removing a workspace and rewinding stay @admin (they write a repository).
  'workspaces.get',
  'workspaces.diff',
  // The Version control panel: a repository's revision graph and one revision's description and files, the same tree
  // `workspaces.diff` reads. Fetching, pushing and undoing write the repository (or its remote), so they are @admin.
  'vcs.log',
  'vcs.show',
  'vcs.diff',
  // The graph's picker offers the server's own project (`--project`): the folder `vcs.log` already reads without a root.
  'workspace.root',
  'checkpoints.list',
  'checkpoints.diff',
  // The Review panel: a thread's whole change set against its base, with the line comments on it (a read of the same
  // tree `workspaces.diff` returns, so a full client gets it and a `@default` token does not).
  'reviews.threadDiff',
  // Where the internet reaches this server: every copied link (Share, a thread's address) is built on it.
  'web.publicOrigin',
  // Invitations (invites built-in): the thread header's Invite sheet creates, lists and revokes them, and an invitee
  // redeems an installation link. A guest never reaches any of them (see `guestOperations`).
  'invites.create',
  'invites.list',
  'invites.revoke',
  // D43: copy a kept link again, and reset it (which ends the old link's sessions): the same managers' header action.
  'invites.link',
  'invites.reset',
  'invites.accept',
  // Secret import writes the installation's secret store; a paired @default client or a guest cannot call it.
  'drop.accept',
  // Portals (portals built-in, off by default): the thread header's Portals panel lists a thread's portals, opens one in
  // a browser through the gateway, and mints the link another installation attaches with. Opening, closing and extending
  // need the thread's `manage` right, which the plugin itself checks; `portals.connect` and the audit are not here.
  'portals.open',
  'portals.list',
  'portals.close',
  'portals.extend',
  'portals.ticket',
  'portals.link',
  // Layout: this device's panel arrangement, named presets, and the UI plugins contribute (panel kinds, slot items, their files).
  'docklayout.get',
  'docklayout.set',
  'docklayout.presets.list',
  'docklayout.presets.get',
  'docklayout.presets.save',
  'ui.contributions',
  'ui.statusItems',
  'ui.contextCards',
  'ui.module',
  // Inspect (off by default): why a region item is there, the mode it reads, and hiding one item through web.regions.
  'ui.provenance',
  'inspect.mode',
  'inspect.hide',
  // The thread composer's `@` completion: the workspace paths a mention offers, ranked. Not a tool (`fs.glob` is the
  // agent's read, and this one skips the ledger and the pattern), and nothing it returns is outside the workspace root.
  'fs.mentions',
  // The timeline's image preview and gallery: an image a message names, read in the thread's workspace or a read root
  // (`workspace.readRoots`, the home folder by default, never its hidden top folders or a .env file).
  'fs.readImage',
  // The Files panel's tree and viewer: one folder of the thread's workspace, and one whole text file (or a read root's).
  'fs.list',
  'fs.readText',
  // Its live refresh: one file or folder of the thread's workspace it shows, followed while it is open.
  'fs.watch',
  // WebMCP: whether this page's origin registers tools (plugins/webmcp).
  'webmcp.page',
  // The thread header: the plan chip reads the thread's plan (`todos.get`; writing one stays an agent tool), the preset
  // picker lists, resolves and sets a thread's preset, and the turn footer reads each turn's summary and tool timings.
  'todos.get',
  'agentPresets.list',
  'agentPresets.resolve',
  'agentPresets.set',
  'turns.summary',
  'turns.timing',
  // The catch-up row (plugins/catch-up, off by default): what happened in a thread since the caller's place (a read).
  'catchUp.recap',
  // The timeline cards: a project check's receipt, and the agent's question plus the person's answer.
  'checks.get',
  // The owner's reads of the same families: a trigger, the source catalog, the landing queue and a thread's check receipts.
  'triggers.get',
  'triggers.sources',
  'integrations.list',
  'integrations.watch',
  'checks.list',
  'checks.runs',
  'questions.get',
  'questions.answer',
  // Settings › Notifications: this browser's own push subscription (no endpoint or key ever leaves the server).
  'push.publicKey',
  'push.list',
  'push.subscribe',
  'push.unsubscribe',
  // A live view follows the settings this process writes (the theme and the Settings page follow their own writes).
  'config.changes',
  // Settings › Session: this browser's own session, extended by the person sitting in front of it (`web.extend` names
  // the id, and the page only knows its own). Past the server's ceiling the call still asks a person, and minting,
  // listing and revoking sessions stay `@admin`.
  'web.extend',
  // Settings › MCP servers and Settings › Improve: the configured servers with their state, and the open proposals.
  // Adding, refreshing, reviewing, applying and dismissing stay @admin.
  'mcp.servers.list',
  'improve.proposals',
  // The thread header's Holds part: why a thread is kept out of auto-archive, with the way to release each hold.
  'threads.archiveHolds',
  // The thread's meter line: turns, steps, tokens, cache hit and cost in one read, and its Token usage popover's split.
  'usage.thread',
  // The meter line's Thread statistics popover: model time, tool time, time to first token, output speed.
  'usage.threadTiming',
  // The thread header's model list: every account, model and effort the thread ran on, with its span and turns.
  'usage.threadRoutes',
  // The Agent toolkit panel: the tools, skills, MCP servers, memory and instruction files a thread's agent can use. It
  // names instruction file paths and memory counts, so a full client reads it and a `@default` token does not.
  'toolkit.describe',
]

export const uiExposure = '@ui'

/**
 * What a guest invited into one thread may call, and the most its credential can ever reach whatever the server
 * exposes: the transport refuses anything outside this list with the unexposed refusal. It is a subset of `@default` and
 * `@ui` by design, so a guest is never the only route to an operation and never reaches `@admin`, configuration, the
 * invite family or credentials. Adding a read here is a permission change: name the caller, and add it to
 * `guest-exposure.test.ts` in its own commit.
 */
export const guestOperations: ReadonlyArray<string> = [
  'runtime.info',
  'operations.contracts',
  // The one thread it was invited to, with its members and its message history. `threads.create` is deliberately absent:
  // a guest acts on the thread its invitation names, never on a new one.
  'threads.get',
  'threads.list',
  'threads.watch',
  'threads.access',
  'messages.list',
  'messages.watch',
  'messages.send',
  // Who is in the thread, including the guest itself and the profile it may edit.
  'presence.list',
  'presence.watch',
  'presence.leave',
  // The live watching chip (owner round 40): who joins, leaves or moves in the invited thread, as it happens.
  'presence.changed',
  'presence.visibility',
  'presence.setVisibility',
  'participants.get',
  'participants.resolve',
  'participants.set',
  'participants.avatar',
  'artifacts.get',
  // The runs on that thread: reading one, following it, and the human review the invitation's rights allow.
  'runs.get',
  'runs.list',
  'runs.watch',
  'runs.timeline',
  'runs.approve',
  'runs.reject',
  // Starting and steering an agent turn (lead decision: a member guest may start one; approvals stay the owner's).
  'agent.events',
  'agent.run',
  'agent.steer',
  'agent.interrupt',
  'agent.context',
  // Who the seat queues for: the thread's agent by name and glyph, never its prompt or tools (multiplayer M10).
  'agents.ofThread',
  // The thread's message queue (multiplayer M9): a member's Enter queues while anyone's turn runs; the members guard
  // decides each call on the invitation's grant (read to list, queue to change, steer to send now).
  'agent.queue.list',
  'agent.queue.add',
  'agent.queue.remove',
  'agent.queue.move',
  'agent.queue.send',
  // A thread's portals: the panel lists them, and a ticket opens one in the guest's browser through the gateway (the
  // portal's own read check decides). Opening, closing, extending, auditing and link minting stay with a full client.
  'portals.list',
  'portals.ticket',
  // Co-editing the thread's composer draft (invite-collab §2.8). Listing, creating or removing drafts stays with a full
  // client: a guest only ever opens and follows this thread's shared one.
  'drafts.open',
  'drafts.get',
  'drafts.watch',
  'drafts.update',
  'drafts.cursor',
  'drafts.claim',
  // People's comments on that thread (multiplayer M7): a viewer reads them, a commenter or member also writes; the members
  // guard decides each call on the invitation's grant.
  'comments.list',
  'comments.watch',
  'comments.add',
  'comments.resolve',
  // An invited participant can send within the invited thread, read its own drops and manage its own public key.
  'drop.send',
  'drop.list',
  'drop.watch',
  'drop.open',
  'drop.keys.register',
  'drop.keys.get',
  // The page itself: the thread view's contributions, its plugin modules and the layout it renders.
  'ui.contributions',
  'ui.module',
  'docklayout.get',
]

export const guestExposure = '@guest'

/**
 * Every operation `tools.list` offers in the current generation (agent tool, MCP tool, `mao` command), so a palette can
 * run each one. Resolved per generation by the server, not here; operations in `adminOperations` still need `@admin`.
 */
export const toolsExposure = '@tools'

const groups = new Map<string, ReadonlyArray<string>>([
  [defaultExposure, clientOperations],
  [adminExposure, adminOperations],
  [uiExposure, uiOperations],
  // A guest credential carries this set as its ceiling: the server's exposure and the credential's ceiling both have to
  // name an operation, which is why a widened `server.expose` never widens a guest.
  [guestExposure, guestOperations],
  // `@tools` has no static ids: what it stands for depends on the kernel generation. The server profile resolves it
  // through `tools.ids` (`server.ts`); a paired device asking for it gets the same resolution through the relay plugin
  // (`plugins/relay/src/plugin.ts`). Expanding it to nothing here is the answer for every other caller.
  [toolsExposure, []],
])

/** `server.expose` with its groups expanded, in list order, deduplicated. Entry points that bind the transport use this. */
export const exposureOf = (expose: ReadonlyArray<string>) => [...new Set(expose.flatMap(id => groups.get(id) ?? [id]))]
