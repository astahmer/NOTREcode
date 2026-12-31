/* oxlint-disable antislop/no-export-bag -- this module is the one command table: help, completion, docs, the alias build and their tests read the entries, the groups and the groups’ letters from it. */
import { contributedGroups } from './contributed-help.gen.ts'
import { contributedEntries } from './contributed-index.ts'

/**
 * The command table: every `notre` command, what it calls and what `--json` prints. Help text, slash commands in the REPL,
 * shell completion (`notre __complete`), `notre guide commands` and the invariant tests all read this one list, so they
 * cannot disagree. Plain data: importing it costs nothing at startup.
 */

/** What a command calls. A command that changes or reads domain state names its operations; anything else is a documented local action. */
type CommandTarget =
  | { readonly kind: 'operations'; readonly operations: ReadonlyArray<string> }
  /** `ops run` / `ops watch`: whichever operation the caller names. */
  | { readonly kind: 'any-operation' }
  | { readonly kind: 'local'; readonly action: string }

/**
 * Live candidates for the first positional argument, resolved by `notre __complete`. `{ list }`: the ids an exposed list
 * operation returns (generated commands).
 */
export type ArgumentCompletion = 'operation' | 'thread' | 'run' | 'agent' | 'shell' | 'chapter' | 'group' | { readonly list: string; readonly rows?: string }

export interface CommandEntry {
  /** Words after `notre`, space-separated (`threads list`). The root command is the empty path. */
  readonly path: string
  readonly summary: string
  readonly target: CommandTarget
  /** What stdout holds with `--json` (shape only; `notre ops describe <id>` has the exact schema). */
  readonly json: string
  readonly complete?: ArgumentCompletion | undefined
  /** Parsed but never listed (help, completion, guide). */
  readonly hidden?: boolean
  /** Long-running or process-owning commands cannot run as a REPL slash command. */
  readonly repl?: false | undefined
  /**
   * Exposed operations this hand-written command stands in for at another path, so no `notre <group> <verb>` is generated
   * for them (`wake` replaces `wake.me`). A hand-written command at the generated path overrides it without this.
   */
  readonly replaces?: ReadonlyArray<string> | undefined
  /** Generated from an exposed operation (`exposed/plan.ts`), never written in this file. */
  readonly generated?: true
  /**
   * A read whose operations the shipped exposure snapshot cannot classify (an internal operation another plugin owns,
   * `tools.ids`): the row itself declares what it does. Every command that changes something leaves this off, and the
   * command budget and the boot-set checks read it instead of guessing.
   */
  readonly readOnly?: true
  /** The plugin owning this static command contribution. */
  /**
   * An interactive surface no plugin owns (`repl`, `tui`): the pre-boot off-plugin lookup and the cached manifest are
   * skipped for it, because nothing it opens with depends on which plugins this installation has on.
   */
  readonly interactive?: true
  /**
   * Its positionals are arguments and no generated verb is ever placed below it (`completions zsh`): the CLI never boots
   * a runtime to refresh the command table for it, which a starting server would hold up.
   */
  readonly verbless?: true
  readonly plugin?: string
  /**
   * How this command reaches another installation, or why it cannot leave this process. A command that calls operations
   * without a field is a known gap, listed in `apps/cli/test/remote-coverage.test.ts`.
   */ readonly remote?:
    | /** `--url`: it calls a server that runs elsewhere for good (`notre fleet enroll`). */
      { readonly via: 'url' }
    /** Takes `--remote` / `--remote-url` like generated commands: this local command can make its calls on the server. */
    | { readonly via: 'remote' }
    /** Stays in this process, for this reason (a boot-time-only action, this machine's own identity, …). */
    | { readonly localOnly: string }
  /**
   * One of the everyday commands `notre --help` lists: declared beside the command, so the CLI holds no list of them. A
   * plugin's command declares it on its own manifest row or exposure instead (`PluginCliCommand.featured`).
   */
  readonly featured?: true
  /**
   * The one-letter shorthand this command also answers to (`notre t l` is `notre threads list`), declared here beside the
   * command and never computed from the tree: `command-aliases.ts` builds the one table these declarations add up to and
   * refuses two commands at one level that claim the same letter. A plugin declares its own on its manifest row
   * (`PluginCliCommand.alias`), and a group in `commandGroupAliases` below.
   */
  readonly alias?: string | undefined
}

const ops = (...operations: ReadonlyArray<string>): CommandTarget => ({ kind: 'operations', operations })
const local = (action: string): CommandTarget => ({ kind: 'local', action })

/** Group nodes have no handler of their own (except `ops`, whose bare form lists the registry). */
interface CommandGroupDescriptions {
  readonly [group: string]: string
}

const coreCommandGroups: CommandGroupDescriptions = {
  models: 'Language models the installed providers offer.',
  server: 'The shared terminal server: one NOTREcode server per home, build and secret set, hosting one runtime per project. It starts on demand.',
  plugins: 'Plugins: list, inspect, install (folder, git, npm), update, sync, remove, enable, disable, configure; hot plugin versions.',
  invites: 'Invitations into a thread: a browser link for one person or anyone, as a viewer or a member; list who joined and revoke access.',
  layout: "The web panel layout: this device's layout, reset to the default, saved layouts.",
  ui: 'The UI plugins contribute: panel kinds and slot items, with their order and where their code loads from.',
  replay: 'Record a session to a .notrereplay and play one back offline, with no kernel, socket or file reached.',
  tools: 'Tools exposed to agents and MCP clients: list, search, describe or call one.',
  artifacts: 'Stored files and images: attachments, tool screenshots; put, get, list, remove and prune them.',
  lkg: 'Last known good build: a pinned, health-gated copy of the CLI that `notre-lkg` runs when the main build is broken.',
  compositions: 'Compositions: how operations compose, as versioned data; history, diff, rollback, proposals a person approves, building blocks.',
  hooks: 'Claude Code / Codex hooks (hooks.json, .claude/settings.json) running as contributions: list, approve, revoke, history.',
}

/** Every group's summary: the core table above, then each group a shipped plugin declares (`notrecode.cliGroups`). */
export const commandGroups: CommandGroupDescriptions = {
  ...coreCommandGroups,
  ...Object.fromEntries(contributedGroups.map(group => [group.path.join(' '), group.summary])),
}

/**
 * The one-letter alias of each group that has one, declared beside the group's summary because that is where the group
 * itself is declared (`threads` → `notre t`). A plugin declares its own group's letter beside that group's summary in its
 * manifest (`notrecode.cliGroups`).
 *
 * The rule the table enforces (`command-aliases.ts`): a letter abbreviates at most one word at its level, and never a
 * word that is a command of its own there. Two groups claiming `t` is a build failure, not a winner.
 */
const coreGroupAliases = {
  plugins: 'p',
  // `op` (two letters, `Command.withAlias` in `cli.ts`) stays the spelling scripts know; `o` is the one the table names.
  ops: 'o',
  models: 'm',
} satisfies Readonly<Record<string, string>>

const groupAliases: ReadonlyArray<readonly [string, string]> = [
  ...Object.entries(coreGroupAliases),
  ...contributedGroups.flatMap(group => (group.alias === undefined ? [] : [[group.path.join(' '), group.alias] as const])),
]

/** The letter a group declares beside its summary, when it declares one: `threads` → `t` (absent: none). */
export const commandGroupAlias = (path: string): string | undefined => groupAliases.find(([group]) => group === path)?.[1]

/**
 * The groups `notre --help` lists among the everyday commands: the hand-written ones named here, and each group a plugin
 * marks `everyday` in its manifest (`notrecode.cliGroups`). Every other group is one entry in the help's GROUPS block.
 */
export const everydayGroups: ReadonlyArray<string> = ['plugins', ...contributedGroups.flatMap(group => (group.everyday === true ? [group.path.join(' ')] : []))]

const turnOperations = [
  'threads.create',
  'threads.get',
  'threads.list',
  'messages.send',
  'agent.run',
  'agent.events',
  'runs.watch',
  'runs.get',
  'runs.approve',
  'runs.reject',
]

const coreCommandTable: ReadonlyArray<CommandEntry> = [
  {
    path: '',
    summary: 'On a terminal: the interactive REPL. With -p/--print: one headless turn (prompt from the argument or stdin). Otherwise: this help.',
    target: ops(...turnOperations, 'runs.cancel', 'usage.report', 'approvals.setMode', 'agent.interrupt'),
    json: '-p --output-format json: {type:"result", subtype, is_error, result, session_id, threadId, runId, state, num_turns, usage, total_cost_usd, duration_ms, structured_output?}; stream-json: JSONL events (`notre guide headless`)',
    repl: false,
    remote: { localOnly: "the REPL and a headless turn drive this machine's own agent loop" },
  },
  {
    path: 'repl',
    featured: true,
    interactive: true,
    summary: 'Open the interactive REPL even when stdin is not a terminal (line mode).',
    target: ops(...turnOperations, 'agent.interrupt', 'context.compact', 'agents.list', 'models.list', 'runtime.info'),
    json: 'not applicable (interactive)',
    repl: false,
    remote: { localOnly: "the REPL is this machine's editor over its own runtime" },
  },
  {
    path: 'status',
    alias: 's',
    featured: true,
    summary:
      "What the runtime booted: mode, home, participant, project, database, plugins, approvals, trust, inbox counts, what runs here, the plugins' status items, and the places elsewhere. `--probe` asks those places what they run now.",
    target: ops('runtime.info', 'inbox.counts'),
    replaces: ['runtime.info'],
    json: 'RuntimeInfo & {inbox: InboxCounts|null, model: string|null, running: RunningHere, elsewhere: ElsewhereReport|null, statusItems: [{id, text, tone}]|null}: {mode, home, project, participant, sqlite, plugins, approvals, trust, bootMillis, server, uptime, inbox, model, running, elsewhere, statusItems}',
    remote: { via: 'remote' },
  },
  {
    path: 'ops',
    summary: 'List the operations the CLI can call (same as `ops list`).',
    target: local('registry listing (contracts only, no runtime boot)'),
    json: '[{id, kind, description}]',
  },
  {
    path: 'ops list',
    alias: 'l',
    summary: 'List operation contracts; filter by kind.',
    target: local('registry listing (contracts only, no runtime boot)'),
    json: '[{id, kind, description}]',
  },
  {
    path: 'ops describe',
    alias: 'd',
    summary: 'One operation: kind, version, description and the JSON Schema of its input, output and error.',
    target: local('registry + Schema.toJsonSchemaDocument'),
    json: '{id, kind, version, description, streaming, resumable, input, output, error}',
    complete: 'operation',
  },
  {
    path: 'ops run',
    alias: 'r',
    summary: 'Invoke a unary operation with JSON input (argument, --input, or `-` for stdin) and print its encoded output.',
    target: { kind: 'any-operation' },
    json: "the operation's encoded output",
    complete: 'operation',
    remote: { via: 'remote' },
  },
  {
    path: 'ops watch',
    alias: 'w',
    summary: 'Follow a streaming operation, one JSON element per line.',
    target: { kind: 'any-operation' },
    json: "JSONL: the operation's encoded elements",
    complete: 'operation',
    repl: false,
    remote: { via: 'remote' },
  },
  {
    path: 'ops explain',
    alias: 'e',
    summary: 'The plan an operation resolves to: winning implementation, shadowed ones, guards and decorators in order, and why.',
    target: ops('operations.explain'),
    json: 'PlanExplanation: {operationId, generation, planHash, direct, steps[], impl{winner, shadowed[]}, skipped[]}',
    complete: 'operation',
    remote: { via: 'remote' },
  },
  {
    path: 'ops exposed',
    alias: 'x',
    summary:
      'The exposed operations `notre` turns into `<group> <verb>` commands, from the cached manifest; --refresh boots the runtime and rewrites it (after editing a plugin in a checkout).',
    target: ops('tools.list'),
    json: '{file, fresh, commands: [{path, operation, destructive, flags}], overridden: [{operation, by}]}',
    remote: { localOnly: 'lists the commands this CLI generates from its own cached manifest' },
  },
  {
    path: 'server run',
    summary: 'The shared NOTREcode server: one per home, build and secret set, started on demand by the first terminal.',
    target: local('shared server (long-running): one runtime per project, started on first attach'),
    json: 'nothing on success: it runs until it is idle, its home is gone, or another server owns its slot',
    hidden: true,
    repl: false,
  },
  {
    path: 'server drive-held',
    summary: 'Drives one held run with the settings of the project it is started in; `notre serve` starts it for a trusted project with settings of its own.',
    target: local('one held run, driven in this process to its next stop'),
    json: 'nothing: what the run did is in its thread',
    hidden: true,
    repl: false,
  },
  {
    path: 'server status',
    summary:
      'The shared server of this home: pid, build, uptime, whether it drains, and every project it hosts with its sessions, connections, driving runs, generation and pending restart.',
    target: local('reads the slot files and asks the shared server for server.info at its own address'),
    json: '{home, servers: [{pid, build, url, startedAt, uptimeMs, draining, reachable, log, projects: [{project, connections, sessions, driving, generation, pendingRestart, loadedAt, changedConfig, lastUsedAt}]}]}',
    repl: false,
  },
  {
    path: 'server stop',
    summary:
      'Drain the shared server of this home: it takes no new session and exits once idle. --now stops the turns it runs, asking first (--yes answers).',
    target: local('drains the running server and, with --now, signals only its own pid: SIGTERM, then SIGKILL ten seconds later'),
    json: 'not applicable (prints each server it drained or stopped)',
    repl: false,
  },
  {
    path: 'server restart',
    summary: 'Drain the shared server of this home, wait for it to exit, then start one from this shell.',
    target: local('drains the running server, waits for its slot to free, and starts a new one'),
    json: 'not applicable (prints the new pid and url)',
    repl: false,
  },
  {
    path: 'server reload',
    summary:
      "Reload one project's runtime from the configuration on disk (default: this project): it waits until that project is idle unless --now, which stops its runs (asks first, --yes answers).",
    target: local('asks the shared server to close and boot one project runtime again'),
    json: 'not applicable (prints the project and the pid that reloaded it)',
    repl: false,
  },
  {
    path: 'server unload',
    summary: 'Close one project runtime the shared server hosts; it boots again on the next attach, and the NOTREcode server keeps running.',
    target: local('asks the shared server to close one project runtime'),
    json: 'not applicable (prints the project and the pid that unloaded it)',
    repl: false,
  },
  {
    path: 'serve',
    featured: true,
    summary:
      'Serve the transport (WebSocket + HTTP) and print its URL and the web sign-in link. With no server.tokens, a loopback or tailnet bind mints the owner token itself; a public bind refuses with the one-line fix. When this home already serves this build, it prints that address and a one-use sign-in link and exits 0; any other build is taken over without stopping a turn (the new server boots, takes the port, the old one finishes its turns), and it prints the version change and a link. --restart takes over this build too (a wedged server), and --open opens the link in your browser. A shell with a lowered priority, such as an agent shell, is refused, because the server would keep it (a machine that lowers every `node` by itself only gets a warning); --allow-low-priority starts it anyway. Ctrl-C (or SIGTERM, or `notre serve stop`) stops it at once, and warm CLI turns stay with their keepers; `notre serve stop --drain` lets runs finish their step first. The process supervisor it started keeps background processes running for the next server, and `notre processes shutdown` stops them and it.',
    target: local('runtime server profile (long-running), or a takeover it waits for'),
    json: '{url, wsUrl} once bound; {url, alreadyRunning: true, link|null} when this home already serves this build; {previousPid, nextPid, url, log, previousVersion, nextVersion} after a takeover',
    replaces: ['serve.restart'],
    repl: false,
  },
  {
    path: 'serve status',
    summary:
      "Show this home's `notre serve` without starting anything: its address, pid, priority when it is lowered, build and whether a terminal, an agent, a service unit or the guard started it. On a Mac also the guard: installed or not, its last check, its last start and why. A pid the record names but the lock does not is reported, never trusted.",
    target: local('reads <home>/servers/served.json and serve.lock'),
    replaces: ['serve.status'],
    json: '{home, guard, _tag: "Stopped"} | {home, guard, _tag: "Serving", pid, niceness, idleClass, url, build, version, unit, startedBy, answers} | {home, guard, _tag: "Unverified", pid, lockPid}; guard is null outside macOS, else {installed, lastCheckAt, stale, broken, lastStart, unanswered, paused, unknown}',
    repl: false,
  },
  {
    path: 'serve stop',
    summary:
      "Stop this home's `notre serve`, as Ctrl-C does: at once, warm CLI turns stay with their keepers. --drain stops starting work and exits once every run finished its current step. Under a service unit it stops through systemctl, so the unit does not start it again until the next boot. The guard on a Mac leaves it stopped, also after a new login, until somebody starts a server. Signals only a pid both the record and the lock name.",
    target: local('signals the serving process of this home, or stops its service unit'),
    json: '{home, stopped: true, pid, drained, unit} | {home, stopped: false, running: false}',
    repl: false,
  },
  {
    path: 'serve install',
    summary:
      'On Linux: install `notre serve` as a systemd user unit that runs this binary on the current host and port. --now enables and starts it, --drain with it takes over from a server that already runs, with its address and options, --remove disables and deletes it and stops the process supervisor, --dir writes the unit beside you instead of into the service folder. Prints whether linger is on and the one command to enable it. On a Mac: install a guard that starts a server again after a crash or a restart of the Mac, the way the last one was started; it never ends a server or starts one you stopped. --remove takes it away.',
    target: local('writes and (with --now) enables a user-level service unit on this machine; on a Mac, writes and loads the guard'),
    json: 'not applicable (prints the unit path, the ExecStart line, linger and what it enabled or removed)',
    repl: false,
  },
  {
    path: 'serve guard',
    summary: 'One check of the guard on a Mac, run by its launchd job when no server answers: starts one after a crash, never after a stop.',
    target: local("reads this home's lock and records, and may start `notre serve`"),
    json: 'not applicable (writes one line when it did something)',
    hidden: true,
    repl: false,
  },
  {
    path: 'plugins revert',
    summary: 'Serve a previous plugin version again.',
    target: ops('plugins.revert'),
    json: 'RevertOutcome',
    remote: { via: 'remote' },
  },
  {
    path: 'plugins forget',
    summary: 'Remove the plugin versions that never served, so a failed load stops failing `notre doctor`.',
    target: ops('plugins.forget'),
    json: '{forgotten, kept}',
    remote: { via: 'remote' },
  },
  {
    path: 'trust',
    summary: 'Trust this project so its .notrecode/ config, plugins and hooks load: shows what would load and asks once (--yes skips).',
    target: ops('trust.status', 'trust.grant'),
    json: 'TrustReport {project, status, source, fingerprint, trustedFingerprint, reaskOnChange, loads, hint}',
    remote: { via: 'remote' },
  },
  {
    path: 'tools',
    summary:
      'The tools this installation exposes, one id per line, a page at a time (`--limit`, `--offset`, `--query`); `notre tools describe <id…>` prints their input and output schemas.',
    target: ops('tools.ids'),
    json: '{tools: [{id}], total, offset, more}',
    readOnly: true,
    replaces: ['tools.list'],
    remote: { via: 'remote' },
  },
  {
    path: 'tools list',
    summary: 'The same page `notre tools` prints: the word people type for it answers the same bytes.',
    target: ops('tools.ids'),
    json: '{tools: [{id}], total, offset, more}',
    readOnly: true,
    remote: { via: 'remote' },
  },
  {
    path: 'tool',
    summary: 'Call an exposed tool: key=value and key:=<json> pairs from its input schema, or one JSON object (- for stdin).',
    target: { kind: 'any-operation' },
    json: "the tool operation's encoded output",
    complete: 'operation',
    remote: { via: 'remote' },
  },
  {
    path: 'guide',
    alias: 'g',
    summary: 'Concepts, one chapter at a time; `guide commands [group] [--json]` lists every command.',
    target: local('static documentation'),
    json: 'guide commands --json: CommandEntry[]',
    complete: 'chapter',
  },
  {
    path: 'completions',
    summary: 'Print a shell completion script (bash, zsh, fish) that asks `notre __complete` for live candidates.',
    target: local('completion script text'),
    json: 'not applicable (script text)',
    complete: 'shell',
    repl: false,
    verbless: true,
  },
  {
    path: 'lkg status',
    summary: 'The current last known good build: version, source revision, gate checks, whether the data is newer, launcher and fallback.',
    replaces: ['lkg.status'],
    target: local('LKG store under $NOTRECODE_HOME/lkg (works without a kernel, so it works when the main build does not)'),
    json: '{root, current: LkgManifest | null, data: {database, migrations, newer} | null, settings, shim: {path, installed}, versions}',
  },
  {
    path: 'lkg list',
    summary: 'Every stored build, newest promotion first; * marks the one `notre-lkg` runs.',
    target: local('LKG store under $NOTRECODE_HOME/lkg (works without a kernel, so it works when the main build does not)'),
    json: '(LkgManifest & {current})[]',
  },
  {
    path: 'lkg promote',
    summary: 'Build the checkout (or take --from <dist>), run the health gate on it, and only if it passes make it the last known good build.',
    target: local('LKG store under $NOTRECODE_HOME/lkg (works without a kernel, so it works when the main build does not)'),
    json: '{promoted, current: LkgManifest, previous, pruned}',
    repl: false,
  },
  {
    path: 'lkg rollback',
    summary: 'Point `notre-lkg` at the build promoted before the current one, or at <id>; refused when the data is newer than it unless --force.',
    target: local('LKG store under $NOTRECODE_HOME/lkg (works without a kernel, so it works when the main build does not)'),
    json: '{current: LkgManifest, previous, changed}',
  },
  {
    path: 'lkg install-shim',
    summary: 'Write the `notre-lkg` launcher into the store and into --dir (default ~/.local/bin); it runs the pinned build without the checkout.',
    target: local('LKG store under $NOTRECODE_HOME/lkg (works without a kernel, so it works when the main build does not)'),
    json: '{written: string[], onPath}',
  },
  {
    path: 'lkg config',
    summary: 'Show or change the LKG settings: --auto-fallback on|off (re-run the LKG when notre crashes before a command), --keep N, --gate-tests a,b.',
    target: local('LKG store under $NOTRECODE_HOME/lkg (works without a kernel, so it works when the main build does not)'),
    json: '{autoFallback, keep, gateTests}',
  },
  {
    path: 'upgrade',
    summary:
      'How this notre was installed (source checkout, npm, Bun binary, nix) and the command that updates it; from a checkout or --from <dist>, preview the migrations the new build applies, refuse a downgrade and promote it through the LKG gate. --check changes nothing; --run prints the update command of this install (npm, pnpm, nix, binary rebuild) and --run --yes runs it.',
    target: local('Install-kind detection, a build of the checkout and the LKG gate (CLI-local: it acts on the running binary, not on installation state)'),
    json: '--check: {installation: {kind, evidence, update, builds}, current, candidate: {version, dist, pending, unknown}|null, downgrade, applied}; --run: {installation, current, command, ran, exitCode, output}; otherwise the `lkg promote` result',
    repl: false,
  },
  {
    path: '__complete',
    summary: 'Completion candidates for the words after `notre`, one per line (used by the completion scripts).',
    target: local('candidate listing from this table, the registry and live ids'),
    json: 'string[]',
    hidden: true,
    repl: false,
  },
]

export const commandTable: ReadonlyArray<CommandEntry> = [...coreCommandTable, ...contributedEntries]

export const visibleCommands = commandTable.filter(entry => entry.hidden !== true)

export const commandEntry = (path: string): CommandEntry | undefined => commandTable.find(entry => entry.path === path)

/** The text effect/cli shows for a command: its summary, then the `--json` shape (BB pattern). */
export const describeCommand = (path: string): string => {
  const entry = commandEntry(path)
  if (entry === undefined) return commandGroups[path] ?? ''
  return `${entry.summary}\n\n--json: ${entry.json}`
}
