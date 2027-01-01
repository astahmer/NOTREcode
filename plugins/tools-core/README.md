# @notrecode/tools-core

File and shell tools as kernel operations, plus the default approval policy. Agents see these operations as tools
(the agent loop turns operation contracts into model tools); the CLI, the web UI and peers call the same operations.

## Operations (`@notrecode/tools-core/contracts`)

| Operation               | Kind     | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| ----------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `workspace.root`        | query    | The calling thread's workspace root. Default: the installation's `Workspace` service; a workspace plugin (per-thread JJ workspaces) replaces it with a normal-strength `impl`.                                                                                                                                                                                                                                                                         |
| `workspace.fileAt`      | query    | Internal: a workspace file as a commit held it, for `fs.readImage` with `revision`. Default: refuses, there is no history here; the workspace plugin answers from git or jj.                                                                                                                                                                                                                                                                           |
| `fs.read`               | query    | Numbered lines (`N: text`); `offset` (1-based, negative = from the end) and `limit`; shortens long lines, caps the window by bytes and says how to continue; refuses binary, directories and files over 10 MiB. Records a read receipt for the thread.                                                                                                                                                                                                 |
| `fs.write`              | mutation | Creates or replaces a file, creating parents. Replacing needs a receipt that is still current.                                                                                                                                                                                                                                                                                                                                                         |
| `fs.edit`               | mutation | Ordered literal `{ old, new, replaceAll? }` edits, one write. Unique match or `replaceAll`; without an exact match, whitespace runs are widened (reindented/rewrapped blocks). A missing or ambiguous anchor writes nothing and names candidate lines. Needs a current receipt.                                                                                                                                                                        |
| `fs.applyPatch`         | mutation | Codex `apply_patch` format: add, update (`@@` context, ` `/`-`/`+` lines, `*** End of File`), move, delete. The whole patch is checked before the first write. Deletes need `allowDelete: true`.                                                                                                                                                                                                                                                       |
| `fs.glob`               | query    | Root-relative glob (`**/*.ts`; no `/` = file name at any depth), .gitignore-aware, sorted, capped.                                                                                                                                                                                                                                                                                                                                                     |
| `fs.grep`               | query    | JavaScript regex per line, one `include` glob, `ignoreCase`; skips ignored, binary and >1 MiB files. A pattern with a repeat or a group is searched in a child process, stopped after 20 s (`grepMs`).                                                                                                                                                                                                                                                 |
| `shell.run`             | mutation | Shell command with `cwd` inside the root, secret-free environment, timeout (default 2 min, max 10 min) that kills the process group, tail-kept output (30 kB per stream, dropped bytes counted). `background: true` returns a job id once the process runs. In an agent's turn a command still running after 30 s (`detachAfterMs`, 0 off) becomes a job by itself, and the end of a job an agent started is queued on its thread (`agent.queue.add`). |
| `shell.output`          | query    | A background job's status (`running`/`exited`/`timedOut`/`killed`), exit code and output tail; `wait: true` waits for its end.                                                                                                                                                                                                                                                                                                                         |
| `shell.endThreadJobs`   | mutation | Ends the running background jobs of one thread, or only the one `jobId` names, and names them. Exposed as a tool and as the `/clean` composer command; Force stop and Stop on one background command call it too.                                                                                                                                                                                                                                      |
| `shell.kill`            | mutation | Stops a background job and its process group; returns the final output.                                                                                                                                                                                                                                                                                                                                                                                |
| `shell.threadJobs`      | query    | The background jobs of one thread, running and ended since the server started, and the running ones no thread started. Internal: `agent.backgroundCommands` and `delegation.threadBackgroundJobs` read it.                                                                                                                                                                                                                                             |
| `approvals.getMode`     | query    | Effective mode for a thread/project (or the calling scope) and where it came from: `ask`, `auto-edit`, `auto-review`, `full-access` (`full-auto` is its older name).                                                                                                                                                                                                                                                                                   |
| `approvals.setMode`     | mutation | Sets or clears a thread/project mode. Humans only.                                                                                                                                                                                                                                                                                                                                                                                                     |
| `approvals.listPresets` | query    | Lists the named permission presets (`approvals.presets`) as data with both Codex axes (`sandboxMode`, `approvalPolicy`), the NOTREcode mode each maps to, and which preset is active. Read-only.                                                                                                                                                                                                                                                       |
| `approvals.setPreset`   | mutation | Switches a thread or project to a named permission preset, setting the approval mode it maps to. Humans only. Runs only when the person asked.                                                                                                                                                                                                                                                                                                           |
| `approvals.cycleMode`   | mutation | Moves the mode (or the contributed `plan` step) one entry along `approvals.cycle` for a thread or project and returns the mode now in effect. Humans only.                                                                                                                                                                                                                                                                                             |
| `approvals.retryDenied` | mutation | Allows exactly one retry of a recent auto-review denial, by id or the newest of the calling thread. Runs only when the person asked.                                                                                                                                                                                                                                                                                                                     |
| `approvals.cycleSteps`  | query    | The steps plugins contribute to the approval cycle as data (agent-plan contributes `plan`).                                                                                                                                                                                                                                                                                                                                                            |

Every error is a `Schema.TaggedError` with a `hint` that says what to do next (`PathOutsideWorkspace`, `FileNotFound`,
`NotAFile`, `BinaryFile`, `FileTooLarge`, `FileNotRead`, `FileExists`, `EditFailed` with `lines`/`candidates`,
`PatchFailed`, `InvalidPattern`, `FsFailure`, `ShellFailure`, `JobNotFound`, `ApprovalModeChangeDenied`,
`ApprovalPresetNotFound`).

## Permission presets

Presets are data in `approvals.presets` (installation setting, editable by a person or a pack): each names an `id`, a
`label`, a `description`, the two Codex axes (`sandboxMode` and `approvalPolicy`) and the NOTREcode `mode` it applies.
`approvals.listPresets` and `approvals.setPreset` are exposed on every channel; the TUI `/approvals` screen lists them
and applies the picked one to the open thread. The default list is Codex's three:

| Preset      | `sandboxMode`        | `approvalPolicy` | NOTREcode mode | Effect in NOTREcode                                                        |
| ----------- | -------------------- | ---------------- | -------------- | -------------------------------------------------------------------------- |
| Read Only   | `read-only`          | `untrusted`      | `ask`          | Every edit and command asks; reads run unasked.                            |
| Auto        | `workspace-write`    | `on-request`     | `auto-edit`    | Workspace file edits run; commands and edits of `.notrecode` settings ask. |
| Full Access | `danger-full-access` | `never`          | `full-access`  | Nothing asks: tools, processes and MCP writes run unasked.                 |

Switching a preset only sets the approval mode; the two Codex axes are recorded on the preset and shown by
`approvals.listPresets`, not enforced by a preset switch. Gaps against Codex's sandboxing:

- Codex's per-command OS sandbox (Seatbelt on macOS, Landlock/bubblewrap on Linux, Windows sandbox) is not selected by a
  preset here. `tools-core`'s `tools.sandbox` already enforces bubblewrap/Seatbelt on `shell.run` when its own `mode` is
  `enforce`, and `compute-microvm` offers VM/container isolation for whole machines; `compute-local` is a plain worker
  process on the machine. Mapping: `read-only` and `workspace-write` correspond to `compute-microvm` isolation (without a
  per-command read-only/workspace-write filesystem policy inside the VM), `danger-full-access` to `compute-local` (no
  isolation). No Windows sandbox exists.
- `policies` deny rules and `approved-command`/`guards` stay separate policy layers, independent of the selected preset.

## Plugins, services, layers (`@notrecode/tools-core`)

- `toolsCorePlugin(options?)`: the tools. Setup needs `FileSystem`, `Path`, `ChildProcessSpawner` (all in
  `NodeServices.layer`), `Workspace` and `ShellJobs`. Options: `limits` (partial `ToolLimits`, see `defaultLimits`),
  `shell.environment` (base environment; defaults to the host's), `shell.shell` (`true` = `/bin/sh`, or a shell path),
  `sandbox` (`SandboxOptions` from `@notrecode/tools-core/sandbox-settings`; `mode: 'off'` by default),
  `fileChanged` (see below; off by default).
- `sandboxContributions` (through `toolsCorePlugin({ sandbox })`): one `prepare` on `shell.run` that rewrites the command
  into that platform's sandbox invocation — bubblewrap on Linux, `/usr/bin/sandbox-exec -p <Seatbelt profile>` on macOS
  (`sandbox-darwin.ts`) — and one `finalize` that reports what the sandbox did: the `allowWrite` hint for a write it
  refused, `killed: memory cap <n> MB` with the setting that raises it for a command the `memoryCgroupMb` cgroup
  stopped, and a refusal (naming the `memoryMb` fallback) when the `systemd-run --user` scope that cap needs could not
  reach a manager. Off unless `mode` is `enforce`; with no mechanism — and on Windows, which has none yet — it refuses
  each call (naming the install command, or `mode: off`) instead of running unsandboxed. A mechanism that cannot keep a
  configured option refuses too: the caps and `tools.sandbox.bwrap` need `prlimit` / a cgroup / bubblewrap, so macOS
  names the cap to drop rather than running it uncapped. On Linux a system-call filter (`sandbox-socket-filter.ts`) also
  closes local sockets, network granted or not, because Docker, a bus or the Nix daemon would write outside the workspace
  for the command; a machine that cannot load it, or where it was never run (arm64), refuses. Contract, follow-ups and measurements:
  [plans/work/os-sandbox.md](../../plans/work/os-sandbox.md).
- `approvalsPlugin(options?)`: admit guards on the mutating tools. Options: `defaultMode` (`ask`), `projects` / `threads`
  (configured modes), `exempt` participant kinds (`['human']`), `edits` / `commands` (operation ids each mode covers;
  add other plugins' tools here), `riskAdvice` (`off`: see below), `autoReview` (`{ enabled: false }`), `cycle`
  (default `['ask', 'auto-edit', 'auto-review', 'plan']`) and `cycleFullAccess` (`'started-with'`).
- `riskAdvice`, a second opinion on `decide.ask` (the judge is reached by operation id, so no judge package is a
  dependency): `off` (default) parks exactly as the mode decided; `decide` asks whether the described call is low risk
  and appends the answer to the reason a person reads (`advisor: looks routine`, or `advisor: risky, <why>`); `gate` also
  asks about every call the mode would let run — `auto-edit` edits, `full-access` commands and edits — and parks the ones
  it finds risky, with the advisor's reason. A gate only ever adds a park: `pass`, an abstain, a missing judge or the
  20-second timeout let the call run as the mode said, and a human caller is never judged. Every ask is one judge call,
  and `decide.ask`'s own budget guard applies, so `gate` costs one judge call per guarded call and stays off until
  someone asks for it.
- `Workspace` service, `Workspace.layer(root)`: the installation's default root.
- `ShellJobs` service, `ShellJobs.layer`: the background job table and the scope jobs run in.

```ts
import * as NodeServices from '@effect/platform-node/NodeServices'
import { withInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { approvalsPlugin, ShellJobs, toolsCorePlugin, Workspace } from '@notrecode/tools-core'
import { fsRead, shellRun } from '@notrecode/tools-core/contracts'
import { Effect, Layer } from 'effect'

const program = Effect.gen(function* () {
  const kernel = yield* makeKernel([toolsCorePlugin(), approvalsPlugin({ projects: { web: 'auto-edit' } })])
  const file = yield* kernel.invoke(fsRead, { path: 'README.md', limit: 20 })
  // An agent in project "web" may edit files, but this asks: ApprovalRequired.
  yield* kernel.invoke(shellRun, { command: 'pnpm test' }).pipe(withInvocation(agentInvocation))
})

program.pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, Workspace.layer(process.cwd()), ShellJobs.layer)))
```

## Design decisions

1. **Adopt Effect, port the hard parts.** Paths, files, globbing and processes are Effect platform services
   (`FileSystem`, `Path`, `Glob`, `effect/process`); no `node:*` import. The edit engine is ported from dshfiles
   `apply-patch` (exact, then whitespace-widened anchors; candidate lines on failure; CRLF kept). The patch format is
   reimplemented from Codex `apply_patch` (`seek` tries exact, then trailing-whitespace-, then whitespace-insensitive
   context), with one deliberate difference: context lines keep the file's own text, so tolerated whitespace drift is
   never written back.
2. **The workspace root is an operation.** Tools call `workspace.root` through the kernel instead of reading a service,
   so a JJ workspace plugin gives each thread its own root by contributing one `impl`, without touching this package.
   Paths are refused when they leave the root lexically (`..`, foreign absolute paths) or through a symbolic link,
   including a dangling one (checked on the nearest existing ancestor's real path). A root that does not exist (a thread
   workspace deleted by hand) fails every tool with an `FsFailure` naming the recovery (`workspaces.remove` with
   `force`, then `workspaces.create`); the tools never fall back to another folder.
3. **Read receipts per thread.** `fs.read` records the file's mtime and size for the calling thread (or participant
   outside a thread). `fs.write` / `fs.edit` on an existing file need a receipt that still matches, else `FileNotRead`
   (`never-read` / `changed-since-read`). A receipt is per process: a second process on the same workspace is blind until
   it reads (`test/fs.test.ts`, plans/17 R5), which is deliberate — no blind write is merged from another process. Writes refresh the receipt. `fs.applyPatch` needs none: its context lines
   prove what it changes.
4. **Shell output keeps the tail** (errors and summaries come last) and counts dropped bytes. The environment drops
   names that look like credentials (`TOKEN`, `SECRET`, `PASSW`, `API_KEY`, `AUTH`, `SESSION`, …) except
   `SSH_AUTH_SOCK`. A timeout or kill closes the process scope, which signals the whole process group and waits.
5. **Background jobs outlive reloads.** The job table and its scope come from `ShellJobs.layer` at the entry point, not
   from plugin setup, so a hot reload of tools-core keeps running jobs; the runtime scope kills what remains at exit.
   A server that stops or dies loses them. Each job of an agent's thread is written down while it runs, with the process
   that owns it, and the next server on that project tells the thread once which command was lost, whether it may still
   run and what to do next (`src/lost-jobs.ts`). The record and the message hold the program's name only, never its
   arguments or variables, which can hold a secret. It never starts one again. Only a server that stays up does this; a
   one-shot `notre` command wakes no thread.
6. **Approval is a separate, replaceable plugin.** One `contributeEach` admit guard per covered operation; the mode
   resolves thread → project → default per call from `CurrentInvocation`. Humans are exempt by default (they are the
   approver); only a human may change a mode, so an agent cannot grant itself `full-access`. Modes: `ask`, `auto-edit`
   (file edits run), `auto-review` (each call `ask` would park goes to `decide.ask` first: a pass runs it, a fail records
   the denial in the thread as an `approvals.denial` data part and refuses it; `approvals.retryDenied` allows one retry of
   a recent denial), `full-access` (nothing asks; `full-auto` is its older name). `approvals.autoReview.enabled` turns
   auto-review on (off by default); `approvals.cycle` is the ordered list Shift+Tab in the REPL and the web composer's `/permissions`
   cycle through, with `plan` contributed as data by `agent-plan` and `full-access` following `approvals.cycleFullAccess`
   (`started-with` default, `always`, `never`). A person changes a thread's mode from the chip
   in its composer (`src/ui/approval-mode-chip.ts`) or the Approval mode panel. Commands (`shell.run`, `shell.kill`,
   `processes.start/stop/restart`) and every operation that declares `asksAs` run unasked only in `full-access`; so does a
   tool that changes something and declares nothing, unless [`src/unasked.ts`](src/unasked.ts) names it with its reason.
   The installation sets it with
   `notre config set approvals.mode full-access`; the MCP plugin's caller-writes guard and code mode's inner calls follow
   the same mode. A trigger that holds a command asks the same when it is armed ([plugins/triggers](../triggers/README.md#design)).
   A thread can also be set to **only read**, beside its mode: `notre config set approvals.onlyReads true --thread <id>`.
   Every change is then refused before it runs, in every mode and despite remembered approvals, and nobody is asked;
   queries run. `shell.run` runs in the sandbox of item 7 even with `mode: off`, with no network and no writes but to the
   thread's temporary folder, whatever the sandbox setting grants; without a sandbox on this machine it is refused.
   The threads below it (subagents and side chats, at any depth) are held too, read from the threads above at each call as
   the mode is. Nothing is copied: switching it off gives each one back what it had itself, and one a person set to only
   read stays so. `false` on a subagent does not free it while a thread above only reads; on a fork, a copy, it does. The
   refusal names the thread that decides, while `notre config get approvals.onlyReads --thread <subagent>` shows only the
   subagent's own value. A command already running finishes.
   Only a person changes the setting. If the setting cannot be read, on the thread or on one above it, changes are refused.
   A thread in plan mode is held the same way; it can still ask the person and write its todos.
   `shell.readingProgram` gives an external CLI the same shell.
7. **The OS sandbox is a contribution, not a fork of the spawn.** `sandboxContributions` rewrites `shell.run`'s input in
   the `prepare` phase (`band: 'policy'`) into that platform's mechanism, so `shell.ts` is untouched and a third-party
   sandbox replaces it with its own contribution. Nothing is built while `mode` is `off`; a missing mechanism refuses
   the call rather than spawning it (no silent unsandboxed run); the caps are `prlimit` limits inside the sandbox, and
   none is set by default. `memoryCgroupMb` is the one cap a limit cannot express: `RLIMIT_AS` bounds the address space
   a command reserves, not the memory it touches, so the whole invocation runs inside one `systemd-run --user --scope`
   scope with `MemoryMax=<n>M`, `MemorySwapMax=0` and `OOMPolicy=continue` — the last because the default stop policy
   also SIGTERMs the rest of the scope and the call then reads `Terminated` (143) instead of the `Killed` (137) the cap
   is reported from. It needs a reachable user manager, so without one the call refuses and names the `memoryMb`
   fallback, and a command the cap stopped reports `killed: memory cap <n> MB` with the setting that raises it (the cap
   is the only SIGKILL source the sandbox adds, so a `kill -9` a command sends itself is reported the same way).
   macOS has no mount to bind and no `prlimit`, so it runs `sandbox-exec -p <profile> /bin/sh -c <command>`: the profile
   allows everything, then denies `file-write*` and re-allows the workspace, each `allowWrite` path and the devices a
   shell needs (`/dev/null`, the standard streams, `/dev/dtracehelper`), and denies `network*` unless it is granted —
   that one rule is `@notrecode/host`'s `denyNetworkProfile`, imported rather than retyped. A later rule overrides an
   earlier one, which is what makes the re-allow work. The paths go in as real paths, because Seatbelt matches what the
   kernel resolved (`/var` is a symlink to `/private/var`). Three promises differ there, and the refusal says so instead
   of pretending: reads are unrestricted, `/tmp` stays the host's (there is no private one), and a cap or a `bwrap` path
   cannot be honored, so the call is refused and the hint names the option to drop.
8. **A file changed outside the agent's edits reaches the next step.** With
   `toolsCorePlugin({ fileChanged: { enabled: true } })`, the read ledger's receipts are also remembered with the time of
   the read, and one `finalize` on `agent.context.inject` (selected by id: the loop owns the contract, so this package
   stays below it) adds one `file-changed` entry per file this thread read that is no longer the version it read. A file
   the thread wrote itself is not a change — `fs.write`, `fs.edit` and `fs.applyPatch` record the version they leave —
   and the reminder names the path relative to the workspace and the two times, never the contents, at most ten paths
   plus a count (`maxEntries`). Off by default: no contribution is built, no `stat` runs. There is no watcher and no
   timer; the work happens when the loop asks for that step's context, so a step over a large read set costs one `stat`
   per read file. Receipts are per thread and per process, like the ledger's.

## Design: the Files panel

After GitHub's code view and VS Code: a 260 px tree beside the file, hidden with one button, and one pane at a time with
Back on a narrow pane (GitHub mobile). Go to file sits in the tree's bar with VS Code's keys and syntax (⌘P, `path:42`,
`:42`); breadcrumbs reveal the folder. The find box is the panel's own (⌘F), since the browser's would search every
panel of the dock. Changes against the thread's base (`reviews.threadDiff`) show inline in the same viewer, as Zed
expands hunks: one renderer, the whole file in view, `+N −M` toggles it in the URL. Editing lays a text box over the
highlighted lines (GitHub's editor), reading stays the default. Rendered documents default to Preview with Source one
click away; the changed-files list is a tree or a list with compacted folder chains, a whole row toggles a folder, a quick
diff peek opens inline under the change, and icons go filename → extension → generic. No status bar, file tabs or find
toggles. Not built: indent on Tab, virtualisation past 5 000 lines, opening a deleted file, Compare on a save conflict.

## Design: opening any file on the machine

The Files panel also opens paths outside the workspace instead of a second file view: Go to file (⌘P) takes `/…` or
`~/…`, and Browse… lists home, the mounted volumes and recent folders (VS Code's Open, Zed's, DSH's and Finder's).
`fs.open` and `fs.browseRoots` are owner-only reads, never agent tools, and keep the resolver's guard: a hidden folder at
the top of home or of a volume (all but `.tmp`, where agents keep pictures) and any `.env*` file stay closed even to the
owner, and so does a credential inside `.tmp` (`src/secret-files.ts`: keys, tokens, a test home's password and databases). A guest or a paired device never reads the `.tmp` of another workspace, only the picture a message names. Files
outside the workspace are read-only. A link in a thread opens the file it names, wherever it is: a path outside the workspace goes through `fs.open`
with its line, and the link wins over a file a closed panel left in the address. A path that cannot open is named with the
reason and one button, Browse its folder; the panel never shows another file in its place. A panel opened on a file tells
the layout when it moves to another (`PanelMoved`), so a second link to the first file opens that file. Left out: an OS picker (a page cannot open one on the server's machine), indexing the whole machine, writes
outside the workspace.

## Design: a named page in a browser tab

A path an answer names that ends in `.html` or `.htm` is a link to `/?file=<path>&thread=<id>` in a new browser tab, with
Copy link beside it (GitHub Pages previews, Claude's published artifacts). Other files keep opening in Files on a plain
press; a modified press opens the same address. The tab reads the file with `fs.readText` or `fs.readImage`, so only from
the folders the thread's reads reach, on the real path. Anything else is one line, the whole path with Copy path, and the
step that helps: Try again, Download for a file with no preview, or the `tools.readRoots` setting for a file outside the
folders, which `fs.download` refuses as well. To the owner that last line names where the file really is and the folder to
add, each with a copy button (`PathOutsideWorkspace.real`); a paired device or a guest reads only the path in the message.
The page is untrusted: it is drawn in the frame document `/ui/frame/page`, whose own policy gives it an opaque origin,
inline scripts and no network, so it reaches no session, no operation and not the window around it. A `srcdoc` frame
would inherit the app's policy, which refuses inline scripts. The pictures (PNG, JPEG, WebP, GIF, SVG) and style files in
the page's folder and below are read through the same checks as the page and written into its text before the frame gets
it, so the frame still has no network (`FilesBeside`). Anything else the page asks for stays refused and is counted in one
line at the top ("3 pictures could not be loaded"), which opens a list of their paths, each with the reason. Limits: at most 200 files; scripts, fonts, style imports and pictures
a script adds later are not loaded, and that last kind is not counted; pop-ups are blocked, and the tab shows the file
as it is on disk now.
`apps/web/test/file-tab.system.test.ts` proves it on the served build.

## Design: downloading a file

A file an answer names, or the one open in Files, downloads through the browser's own download (VS Code's explorer
Download…, GitHub's Download raw file): an archive, installer, document or media link in the thread downloads on
click (a path opener above Files and the code viewer; `unversioned`, so a build output version control ignores downloads
from an answer pinned to a revision too, as it is on disk now), the file bar and a binary file's notice carry a Download button, and a path chip lists
Download. `fs.download` resolves the path by the file tools' read rules, or `fs.open`'s owner-only ones outside the
workspace, refuses folders (ask for an archive) and `.env*` files, and answers a link that holds 32 random bytes for five
minutes, kept in memory only. The browser fetches it from `GET /plugins/tools-core/download/<name>?ticket=…`
(`contributeHttpStream`, `plugin-link`), which streams `fs.downloadBytes` in chunks, so size is no limit and the bytes
never cross the page's connection; an expired ticket answers 410. Left out: zipping a folder on the fly, a download
history, links that outlive a restart or another browser.

## Tests

`pnpm exec vitest run plugins/tools-core/test`

Seatbelt requires macOS. On Linux the cgroup test needs bubblewrap and a systemd user manager.
On hosts without a user manager set `NOTRECODE_TEST_NO_USER_MANAGER=1`. If network namespaces are blocked,
set `NOTRECODE_TEST_NETWORK_SANDBOX=refused`.

## Open

1. A mode a person sets is kept: a thread's as its own `approvals.mode` setting, a project's in the installation's
   database (`project_approval_modes`), so neither a reload nor a restart forgets it. Without storage (a bare kernel) a
   project's mode lasts as long as the plugin.
2. `.gitignore` support is the common subset (no `**` edge cases beyond `Glob`, no `.git/info/exclude`, no global
   excludes); `node_modules`, `.git`, `.jj`, `.hg`, `.svn` are always skipped.
3. `fs.glob` sorts by path, not by modification time.
4. `shell.output` returns the whole kept tail each time, not output since the last read; any thread can read or kill
   any job id. Job records are never evicted.
5. The host environment is read once from `globalThis.process.env` (Effect has no service that lists variables); on a
   runtime without it the shell gets an empty environment unless `shell.environment` is passed.
6. `fs.read` reads the whole file to window it (bounded by the 10 MiB limit); streaming windows are not implemented.
7. Approval asks surface as the kernel's `ApprovalRequired`; resuming after a human approves is the runs plugin's job.
8. `fileChanged` is a plugin option only: the `tools` entry's config schema (`src/builtin.ts`) does not
   expose it yet, so nothing a user types turns it on. The wiring is one `Schema.Boolean` there and one argument here.
