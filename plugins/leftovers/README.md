# @notrecode/leftovers

The installation's leftovers as one preview and one removal: orphaned processes, thread workspaces whose thread is archived or
gone, parked runs, expired artifacts and those of archived threads, and anything a starter recorded as owned whose owner is gone. `leftovers.list` shows what
can go, `leftovers.remove` removes only ids that a fresh `leftovers.list` still shows as removable. Each kind removes through
the operation that owns it (`processes.stop`, `workspaces.remove`, `runs.cancel`, `artifacts.remove`); the ownership ledger
is the one place this package ends a process or deletes a folder itself, and only on the proof the record carries.

## What it provides

| Operation               | Kind     | Notes                                                                                                                                                                                                           |
| ----------------------- | -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `leftovers.list`        | query    | The preview, over the configured kinds, and one report per kind: `ok`, `unavailable` (no owner loaded) or `failed` (with why), plus the reasons, counters, size and holder of each item and the read's `asOf`   |
| `leftovers.known`       | query    | The last look at one thread's clean-up and when it was; never searches. Internal: the Clean-up card reads it                                                                                                    |
| `leftovers.lastCleanup` | query    | When the automatic clean-up last finished and what it did; `last` is null when none has. Starts none                                                                                                            |
| `leftovers.inspect`     | query    | One row's detail: the held commits, the ignored files, the bookmark land would use                                                                                                                              |
| `leftovers.preview`     | query    | The receipt of `land`, `abandon`, `rescue` or `remove`: items, counts, bytes, the token a write takes back                                                                                                      |
| `leftovers.land`        | mutation | Person-only: integrates the work onto a durable ref through each owner's `leftovers.landWork` seam                                                                                                              |
| `leftovers.abandon`     | mutation | Person-only: drops the held commits through each owner's `leftovers.abandonWork` (reversible with `vcs.undo`)                                                                                                   |
| `leftovers.rescue`      | mutation | Person-only: copies the ignored files into a new folder in `<home>/leftovers/rescued`, which clean-up never touches                                                                                             |
| `leftovers.remove`      | mutation | `confirm: true` and the receipt's `expectedToken`; only the ids the receipt said would act are touched, and a person must have asked                                                                            |
| `leftovers.scan`        | query    | Internal seam: owners contribute an impl matched on the kind                                                                                                                                                    |
| `leftovers.reap`        | mutation | Internal seam: owners remove only the ids a fresh scan lists as removable                                                                                                                                       |
| `leftovers.own`         | mutation | Internal seam: a starter records what it leaves running, under the thread, run, test or person that owns it, with the proof removal needs                                                                       |
| `leftovers.declare`     | mutation | Agent entry to the ledger: records what the calling thread created (a bookmark, a remote branch, a trigger, a `.tmp` folder, a server); the owner is always that thread, and a call outside a thread is refused |
| `leftovers.undeclare`   | mutation | Agent entry: withdraws one of the calling thread's own declarations, for a thing it cleaned up itself or a step it no longer wants; another thread's row is refused                                             |
| `leftovers.disown`      | mutation | Internal seam: the owner stopped what it started, so the record goes                                                                                                                                            |
| `leftovers.ownerGone`   | query    | Internal seam: whether the owner recorded for a leftover is gone (an archived or purged thread, a dead test or CLI pid); an unanswered key is unknown                                                           |

The default kinds are `process`, `workspace`, `unlanded-thread`, `jj-workspace`, `git-lock`, `run`, `artifact`, `node-compile`, `cli-commands`, `keeper-spool`, `keeper-log`, `claude-transcript`, `serve-log`, `owned`, `trigger`, `pull-request-ref` and `worker-run`. Each is contributed by the plugin
that owns it, only when that plugin is loaded; a kind with no owner shows `unavailable` and hides no other kind. Every item
names the `owner` it was started for (thread, participant, test run, pid, since) and `ownerGone`, judged in one place by
`leftovers.ownerGone`: an owner nobody can judge is a doubt, so the item is listed without claiming it is an orphan.

## Kinds

| Kind                | Owner            | What it lists                                                                                                                                                                          | Removal goes through                                                               |
| ------------------- | ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| `process`           | `processes`      | A process the supervisor recorded `orphaned`: alive, its output no longer captured                                                                                                     | `processes.stop`                                                                   |
| `workspace`         | `workspace`      | A recorded thread workspace whose thread is archived, or whose thread record is gone (purged)                                                                                          | `workspaces.remove` (without `force`)                                              |
| `unlanded-thread`   | `workspace`      | A live thread that settled (`threads.settleAfterHours`, never a pinned one) and that auto-archive keeps because its workspace holds unlanded revisions; `olderThanDays` does not apply | never removed: `leftovers.land` or `leftovers.abandon`, then the sweep archives it |
| `jj-workspace`      | `workspace`      | A JJ workspace no thread record owns (`agent-<name>`), gone or older than the threshold                                                                                                | `jj workspace forget`, then its folder                                             |
| `git-lock`          | `workspace`      | A repository's `packed-refs.lock` older than two minutes; listed with a blocker while a process holds it                                                                               | delete the lock file                                                               |
| `run`               | `runs`           | A run parked in `waitingApproval`, `waiting` or `paused` longer than the threshold                                                                                                     | `runs.cancel`                                                                      |
| `node-compile`      | `disk`           | A stamped cache with all recorded readers gone                                                                                                                                         | Recheck while holding the build lock                                               |
| `cli-commands`      | `disk`           | A manifest whose project path matches its key and whose parent still exists, with the project confirmed gone                                                                           | Recheck under the manifest writer lock                                             |
| `keeper-spool`      | `agent-runtimes` | Closed, acknowledged output of completed turns                                                                                                                                         | Verify settlement and file identity again                                          |
| `keeper-log`        | `agent-runtimes` | An old keeper exit diagnostic                                                                                                                                                          | Remove the matching file                                                           |
| `claude-transcript` | `agent-runtimes` | An unpinned session of an idle local managed profile                                                                                                                                   | Compress or expire as specified on the receipt                                     |
| `serve-log`         | `runtime`        | An old server log                                                                                                                                                                      | Request rotation at the next managed restart and retain the old output             |
| `artifact`          | `artifacts`      | An unpinned artifact no holder keeps, past its `expiresAt` or of a thread archived longer than the threshold                                                                           | `artifacts.remove`                                                                 |
| `trigger`           | `triggers`       | In a list narrowed to one thread: each wake or trigger of that thread that is still on, declared or not                                                                                | `triggers.disable`                                                                 |
| `pull-request-ref`  | `workspace`      | The local refs fetched for a pull request that is closed, merged or stale                                                                                                              | `git update-ref -d` on that ref                                                    |
| `worker-run`        | `fleet`          | A run directory a connected worker reported idle (no shard or command in it) and older than the threshold                                                                              | the worker's Release                                                               |

`worker-run` lists only directories on a worker connected right now: nobody here can delete one on a disconnected
machine, and its next start prunes it. Pictures and pages a run made there are moved to `kept-pictures/` in the worker's home first. `process` ignores the age: an orphaned process is a leftover as soon as its output is lost. An expired `artifact` ignores it too (its own
`expiresAt` is the grace period; one of an archived thread waits the threshold from the archive), and `jj-workspace` keeps a workspace whose `@` still carries changes nothing else keeps (the
blocker says to land or abandon them), or whose folder holds files `.gitignore` ignores that are not a regenerable cache, such
as a copied `.env` or a local config: deleting the folder would lose them, so the blocker names up to five and says to move or
delete them first. `node_modules`, `dist`, `build`, `.turbo`, `.cache`, `coverage`, `.vite`, `target`, `.next`, `__pycache__` and
`.venv` never block. A folder the scan cannot read, or a `jj file list` too large to compare, is a blocker too: a doubt keeps the
folder. A kind the installation cannot list
(`leftovers.kinds` names it but its owner is off) reports `unavailable` with the plugin to enable; a kind whose scan throws reports
`failed` with the error, and the others are still listed.

## Managed retention

Use `leftovers.list` with `automatic: true` to preview a scheduled pass. The timer stays off until you enable
`leftovers.autoReap`. These installation-wide kinds skip project and thread cleanup. Their minimum age is
`leftovers.olderThanDays`. A configured `leftovers.kinds` list limits both manual removal and scheduled work.

- For a longer cache lifetime, set `disk.cacheDays`. The optional `disk.compileCacheBytes` and
  `disk.commandCacheBytes` budgets select the oldest eligible entries first after the minimum age. Unmarked
  builds and manifests with unknown projects stay. A live or unverified reader keeps a build.
- Set `agent-runtimes.claudeCompressDays` to enable verified gzip archives. The managed CLI restores the file
  before resuming the session. A separate `agent-runtimes.claudeDeleteDays`, strictly greater than the compression
  age, permits permanent deletion of verified archives. Both ages count from the original modification time.
  List session IDs in `agent-runtimes.claudeTranscriptPins` to keep them out of both actions. A busy profile,
  ambiguous session or failed verification blocks cleanup. Conversion reserves 15 GiB of free space.
- A server log rotation receipt requests a new log at the next managed restart. Existing descriptors keep writing
  to the archived file. This action claims no freed bytes.
- For expired artifact candidates, `artifacts.prune` without confirmation shows holder references.
  Leftovers skips held files and checks again when deleting.

## The ownership ledger

Every starter that leaves something behind records it with `leftovers.own` in `<home>/leftovers/owners.json`:
`processes.start` and the verification scratch instance do it today — the first through the operation, the second through
`makeOwners` when it has no kernel, and `processes.stop` or `down` drops the record again. Two starters write the row
themselves, because each runs before it could have a kernel: the shared server daemon (`notre server run`) records the login
whose terminal started it, its own pid and the command line removal proves, and drops the row on the clean stop a drain
is; the CLI test harness records every scratch home it makes (kind `scratch`, the test file vitest names and the worker's
pid, a marker inside the root), so a home a crashed worker left behind is a leftover instead of an orphan. A record names
what it is (`process`, `server`, `daemon`, `job`, `workspace`, `scratch`), the thread, run, test or person that owns it,
the pid and command line it can prove later, or the directory and the marker file written inside it. A record is listed
once its owner is gone (an archived or purged thread, a dead pid) and after the grace period.

Removal of an `owned` record never trusts the record alone: a pid is signalled only while `ps -p <pid> -o command=` still
contains the command line recorded at start, and a directory is deleted only while its marker file still holds the record's
id and the process group the record names as running inside it (a scratch instance's dev server) is gone. A pid that was handed to another program, a folder without the marker, a record with neither, and a ledger that cannot be
read are refusals naming the next step, never a guess.

## Thread cleanup

A thread declares, as it goes, what it creates that outlives a call (`leftovers.declare`, or the starter's own
`leftovers.own`), and its cleanup is the same three operations as any leftover, narrowed by `thread`:
`leftovers.list { thread }` is the plan, `leftovers.preview { action: 'remove', ids, thread }` the receipt and its token,
`leftovers.remove` the apply. With `thread`, every kind is narrowed to rows whose owner is that thread (another thread's
row is never listed, whichever owner scanned it), the grace period does not apply, and every row of a thread that is not
gone is listed blocked. The ledger kinds `bookmark`, `remote-branch`, `trigger` and `notification` are recorded (a ref
with the `revision` it pointed at) and released through the plugin that owns the kind: `leftovers.releaseCheck` says
in the preview what it would do or why not, `leftovers.release` does it. With no such plugin the row stays blocked.
This package releases the two ref kinds itself, as a default another plugin may replace: a ref declared with its
repository as `path` (`<branch>` for a bookmark, `<remote>/<branch>` for a remote branch) is deleted only while it still
points at its `revision` and every commit of it is on `main` by patch-id or an empty interdiff (`git cherry`, then
`git merge-tree`). A remote branch is read fresh with `ls-remote` and deleted with `--force-with-lease` on the revision.
A `tmp` folder with a marker is released like a scratch home.

Safety rules:

1. A declaration cannot carry a pid, command or process group: a declared process is listed but blocked.
2. Only a `tmp` folder below a `.tmp/` segment can be declared with a path, and its marker must sit directly inside it.
3. A key another thread already declared is refused.
4. A thread-scoped removal, or one naming a released kind, needs the preview token. The token covers each row's blocker
   and the owner's stated action.
5. Owner releases run only for a person, never for the sweep.
6. Releases run in rank order (triggers, clean-up steps, processes, folders, bookmarks, remote branches, tmp,
   notifications). A trigger, step or process that is not released stops every later rank.
7. Ledger writes are serialized by a lock file beside `owners.json`. A forget after release removes the row only while
   it is still the row that was released.

### A clean-up step

A step is what a declared thing cannot say: one more call to make when the thread is done, like the function an effect
returns. An agent registers it with `leftovers.declare { kind: 'step', … }`, naming one NOTREcode tool and its input, and
withdraws it with `leftovers.undeclare`. It is a row of the same ledger, not a second registry.

1. It runs only inside a removal a person confirmed, never on archive and never in the sweep.
2. Steps run one at a time, the last declared first, after the wakes are off and before the processes stop.
3. The tool runs through `tools.call` as the participant `cleanup:<key>`, on behalf of the agent that declared it and
   without the person's own rights, so every guard of that tool still applies. It has two minutes.
4. A step may not start a process, use a shell, a terminal or codemode, call `leftovers.*` or `tools.*`, or name a tool that
   asks for approval or belongs to the owner; its input is at most 2,000 characters. The refusal says which.
5. A step that fails keeps its row with the reason, and everything after it stays.

### The Clean-up card

Beside a thread, the `Clean-up` card in the Context column (the strip above the composer on a phone) lists what the
clean-up covers: what happens to each thing (`Delete`, `Stop`, `Run`, `Turn off` or `Keep`), what it is, and why. The
card, the review and the receipt list the order the clean-up runs in, kept rows last. Who started them is said once, or on
each row when they differ; a row that names nobody, as a workspace does, does not count as another starter. A scratch folder names its first three files and its size, up to 2,000 entries;
past that its size reads "not measured", and a delete nothing can remake says "gone for good". A step reads in its tool's own words with every input; the row's drawer has the exact call. No card is drawn when the last look found nothing. It is declared as data (`threadCleanupCard` in `src/ui-metadata.ts`) over
`leftovers.known`, the last answer of `leftovers.list { thread }`, whose rows carry `plan` and whose answer carries the totals (`src/plan.ts`), so
`notre leftovers --thread <id>` prints the same words. The card removes nothing: its one action opens the Leftovers panel
for that thread (`Preview clean-up` while the thread is open, `Review clean-up` once it is archived).

Opening a thread searches nothing: the card shows the last look and when it was (`Looked up`), and says `Not looked up
yet` when nobody has looked since the server started or since something was removed. The terminal has no button there, so it draws the card only once somebody looked. Only the review looks, once, and the
card then shows that look. Nothing refreshes it in the background yet, also not after archiving. A removal never acts on
the last look: it always looks again.

A workspace whose folder holds files no commit carries (an agent's `.tmp` notes, a copied `.env`) is a `Keep` row. While
the thread is open that is read from what `jj` last recorded, so the card never snapshots a working copy; the review of
an archived thread and the removal itself record the folder and look again.

Design and slices: [research/thread-cleanup-2026-12-20.md](../../research/thread-cleanup-2026-12-20.md).

## Configuration

`plugins.builtin.leftovers.config`:

| Field                     | Default                                                                                                                                                                                                                                        | Meaning                                                                                      |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `kinds`                   | `process`, `workspace`, `unlanded-thread`, `jj-workspace`, `git-lock`, `run`, `artifact`, `node-compile`, `cli-commands`, `keeper-spool`, `keeper-log`, `claude-transcript`, `serve-log`, `owned`, `trigger`, `pull-request-ref`, `worker-run` | The kinds to fan out over                                                                    |
| `olderThanDays`           | `7`                                                                                                                                                                                                                                            | Grace period: a younger leftover is left alone                                               |
| `autoScan`                | `false`                                                                                                                                                                                                                                        | Answer the last scan while it is fresh instead of scanning on open                           |
| `autoScanIntervalMinutes` | `60`                                                                                                                                                                                                                                           | How long a scan stays fresh with auto-scan on, and the sweep period                          |
| `autoReap`                | `false`                                                                                                                                                                                                                                        | Apply eligible managed retention actions and clean up archived thread resources on a timer   |
| `autoReapAfterDays`       | `7`                                                                                                                                                                                                                                            | With `autoReap` on, how many days after its thread's archive a scratch home or artifact goes |
| `branchBudget`            | `20`                                                                                                                                                                                                                                           | How many branches a remote the ledger names may hold before `leftovers.list` warns           |

Nothing runs until an operation is called: loading the plugin registers the operations and the Settings section only. With `autoReap` on, a sweep every `autoScanIntervalMinutes` takes the receipt a person's removal takes and removes what it says would go, through each owner's own reap and as the `automation:leftovers-reap` participant:

1. `workspace` leftovers, without force: unlanded work, ignored files, a live session and a process that works in the folder keep a workspace, and an open thread keeps its own, also the record of a folder that is gone. A `jj-workspace` (made by hand, no thread record) is never swept: nothing says its maker is done with it, so it stays listed until a person removes it. The workspace of an archived thread is due `olderThanDays` after the thread's last message, and at least one day after its archive, so the days auto-archive already waited are not waited again.
2. Scratch homes (`owned:scratch/…` records) and artifacts whose recorded thread was archived or purged at least `autoReapAfterDays` ago, as `leftovers.ownerGone` dates it (the threads plugin keeps each purge's time). An open thread, a thread nobody can read, and a thread purged before purges were dated keep theirs. The artifacts owner never lists a pinned artifact or one a holder (`run:<id>`, `space:<pageId>`) keeps, and never removes a picture, a recording, a page, a report (`md`, `pdf`), a patch or a data file (`csv`, `tsv`, `json`, and a named `txt` or `log`), nor a scratch home that holds one: nothing records whether a person has looked at it. The JSON, text and log files a scratch server writes for itself (the paths its record names in `made`) and the system prompts the run record stores do not count. A file in a scratch server's own file store has a digest for a name, so nobody can tell what it is: it keeps the home. So does a file stored in the home's database (the artifacts option `store: 'sqlite'`), which is opened read-only to look; a database that is locked, damaged or of another format keeps the home too, and the row says so. A scratch home is deleted only while its marker still names the record. Other `owned` records (servers, daemons, jobs) are never swept.

`notre leftovers --automatic` (`leftovers.list { automatic: true }`) lists what a sweep would remove now, with sizes, also while `autoReap` is off, and removes nothing. It is the sweep's own selection; the sweep checks each row again right before it deletes it, so it may keep more, for example a folder a process works in.

A sweep starts `autoScanIntervalMinutes` after the last one ended, also when the server restarted in between, and never in the first five minutes after a start. `notre leftovers last-cleanup` (`leftovers.lastCleanup`) and Settings › Leftovers say when the last one finished, how many leftovers it looked at, what it removed (title, thread and folder), what it could not and the bytes freed; it is kept in `<home>/leftovers/last-cleanup.json`.

Each sweep logs one `leftovers: auto-reap swept` line (level info, which `notre serve` does not write to its log) inside the `leftovers auto-reap` span, with the counts (`listed`, `due`, `removed`, `refused`), `graceDays`, the removed ids and each refused id with its owner's reason. A scratch instance records the thread it was started in (`NOTRE_THREAD_ID`); one started outside a thread names only its verifier's pid and is never swept.

## Removing

`leftovers.remove` cannot be undone and takes `confirm: true` with no default. It groups the ids by kind, reaps each kind, and
answers one outcome per id. A stale or guessed id, an unknown kind, or a blocker answers `removed: false` with what to do:
`leftovers.list` again, or resolve the blocker it names. Removing a thread workspace that still holds unintegrated changes is
refused by `workspaces.remove` and reported as that refusal.

## TUI

`/leftovers` (and the palette row) opens the same preview: one row per item, sections `owner gone`, `removable` and
`blocked`, and `x` asks once, then calls `leftovers.remove` with `confirm: true` for that row's id. The module is declared in
`notrecode.tui` and loaded the first time the screen opens.

## The Leftovers panel

The list lives in its own panel (`src/ui/panel.ts`, panel kind `leftovers`), not in Settings (owner round 84; layout after GitHub's branches page: the name leads the row with one status beside it, per-copy facts
in a drawer, one state-dependent verb at the row's end; no sidebar, avatars or pull-request column). A search, one filter with a
count per state, then one card per section — grouped by **the reason it needs a decision** (`Holds work`, `In use`,
`Holds ignored files`, `Could not be read`, `Safe to remove`) or by kind or project, sortable by size, age or name. A row
shows the copy's name and path, when it was last written, what it holds in words (`2 commits`, `Used by node 4321`,
`nothing`), its size with a bar scaled to the largest copy (`not measured` when nothing measured it, never `0`), and its
one verb with that verb's consequence under it. Opening a row reads `leftovers.inspect` and draws the held commits
(subject, change, age, lines, whether a bookmark already keeps it) and the ignored files as headed rows. An artifact is a
blob, not a folder: its own `size` is the bytes removing it frees, so its row names a real size and the Storage walk is
only asked about the folders nothing else measured.

Four verbs, each behind a receipt (`leftovers.preview`): **land** (a thread workspace through `workspaces.integrate`, a
stray JJ workspace through a `leftovers/<name>` bookmark), **abandon** (through `vcs.abandon`, which Undo brings back),
**save files** (copies the ignored files out before a removal; a file whose save, or the project's own checkout, still
holds the same bytes no longer keeps the folder, compared again at each removal, while unlanded commits still do) and **remove** (through each owner's own reap). A write
takes the receipt's token back, so a selection that moved returns a fresh receipt and changes nothing. A receipt folds
identical items into one `×N` row (a scan lists `system-prompt.md` once per run), prints a fact only when it is not zero
and names the bytes it frees only when its owner measured them. `j`/`k` walk the
rows, `x` selects the open one, `a` selects the group, `l`/`d`/`r` open that verb's receipt; the row
actions, the selection bar and the receipt are also typed page commands, so the palette reaches them. Grouping, sorting,
the reason filter, the search, the selection and the `path` a cross-link carries live in the address bar.

Opened for one thread (the card's action, or the `thread` param), the panel lists only that thread's rows, grouped by what
happens to them, and says whether each stays, waits for the archive or is ready. Once the thread is archived, `Clean up…`
opens the receipt of every row that is not kept; one row's own verb is in its drawer. A kept branch whose
repository is known has `Compare with main`, here and in the receipt: it lists the commits main lacks, read from the refs as
last fetched, or says that deleting the branch loses none (`leftovers.inspect` answers the same), and scrolls that answer into view.
The summary counts the things per kind, in the button's verbs (`Turn off 1 automation · delete 2 branches · keep 2 folders`); the card, which
has less room, only the numbers (`Turn off 1 · delete 2 · keep 2`).

Every receipt is the page's modal dialog. Its rows stand under what happens to them, in the order they run, kept rows last,
and scroll. Under them, always in view: what cannot be undone, what can be got back and how, what a failure skips, why a run was refused, `Cancel` (which
has the focus) and the confirm button. The confirm button
of a thread's clean-up says what it does and to which things (`Turn off 1 automation, delete 1 folder`). In a very low window the list still scrolls above
the two buttons, and one line beside them says what is gone for good (`Deletes 3 scratch folders for good, 1.2 GiB`), so nobody
confirms without having seen it. A row kept for the unsaved files in its folder names them, or counts the pictures, pages, reports,
patches and tables among them when there are more than five, says which folder, and has `Save 5 files`, which opens the receipt of that copy. Once saved, the row and the question before deleting say where the files are
(`Deletes its folder; its 5 files are saved in ~/…`), the row has `Open saved files`, and only the folder with its build output and caches is called final.
That button opens the folder in the machine's file manager (`leftovers.openSaved`, `notre leftovers open-saved <path>`), because the file
tools keep the installation's home closed. It opens nothing but a folder a save made, only for the person at that machine, and names
what the file manager hides (`.tmp`); on a phone or another computer the button is `Copy folder path`.
A file that differs from its saved copy keeps the folder (`1 unsaved file: report.md (no longer matches its saved copy). The other 4 are saved in …`), with `Save files` on the row. When that
happens while the question is open, the press does nothing and the answer names the file. A thread's folder that lost its `.jj` or `.git` is kept the same way
while files are left in it, for a person's forced removal too; an empty one can go. `More below` stays on the list's edge until its end is in view. A press outside it answers nothing; `Esc` cancels.

`Leftovers from all threads` leaves the thread. The thread lives in the address
bar of its own panel, so a second Leftovers panel keeps its own.

`Settings › Leftovers` keeps only the settings: the grace period, the kinds and auto-scan, plus one button that opens the
panel. A folder's size column and the "in use" reason come from `plugins/disk` by operation id — `disk.sizes` (batched,
from its snapshot) and `disk.liveness` — decoded here, so an installation without that plugin shows `?` for a folder and
keeps working; an artifact's size is its own and needs no plugin.

## Design notes

1. **Two operations, not one with a mode.** A scan is a read and a reap is a write, so `leftovers.scan` and
   `leftovers.reap` are separate: an agent calling `leftovers.list` never touches a mutation guard. Both dispatch on the
   kind (`matchKey: input => input.kind`), and an owner contributes its implementation under that key with `whenLoaded`, so
   an owner still loads without this plugin.
2. **The preview owns the ids.** `leftovers.remove` never trusts an id: each owner re-scans with the same criteria and
   touches only what that fresh scan lists `removable: true`. Anything else answers `{ removed: false, message }`.
3. **Every channel from one declaration.** The exposures live in `src/exposures.ts`; the plugin contributes them with
   `whenLoaded(exposeTools(...))` from `@notrecode/runtime-contracts/exposure`, so it loads without the mcp plugin. The
   Settings entry is data selected by id, because this package may not depend on `@notrecode/docklayout` (it reaches
   `@notrecode/runs`, which depends on this package).
4. **A kind never hides the others.** `leftovers.list` answers one report per kind: `ok` with its count, `unavailable` when
   no owner is loaded (naming the plugin to enable), or `failed` with the message.

## Tests

`pnpm exec vitest run plugins/leftovers` covers the fan-out, an unavailable kind, forged ids, the required `confirm`, the
exposures and the Settings module; `test/owned.test.ts` covers the ledger itself against real pids and real folders (a live
owner is not listed, a dead one is, a reused pid is refused, a folder without the marker is kept, an unreadable ledger fails
its kind). `packages/runtime/test/leftovers-builtin.test.ts` covers the built-in in a booted runtime
(its Settings section and the default kinds), `test/cleanup-card.test.ts` renders the card from real list answers,
`test/panel-opened-with.effect.test.ts` mounts two panels with different params, `plugins/mcp/test/leftovers-cleanup-steps.test.ts`
runs steps through a real tool registry, and `plugins/leftovers/test/screen-leftovers.test.ts` renders the screen in the TUI's real loop: the
sections, the armed `x` and the reload after the removal result. Each owner's `test/leftovers*.test.ts` covers its own kind
against the real operation; the `system` ones start a real supervisor, a real JJ repository and real workspaces.

## Open

1. **`project` narrows only some kinds.** A recorded workspace and a process carry a project; a run names a thread and an
   artifact has no project, so those two answer for the whole installation even when `project` is passed.
