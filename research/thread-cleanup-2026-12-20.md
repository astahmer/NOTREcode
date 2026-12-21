# Thread cleanup: how does a thread declare what it creates, and release it all at its end with a preview? (2026-12-20)

**Answer.** Replicate Terraform's state + `plan -destroy` on top of the ownership ledger that already exists
(`plugins/leftovers`, `<home>/leftovers/owners.json`), with Kubernetes owner references as the identity rule: every
resource a thread creates is one ledger row whose `owner.thread` is the declaring thread, written at creation time by the
plugin that created it (or by the agent through `leftovers.declare`, whose owner is always the caller's own thread);
`leftovers.list { thread }` is the plan, `leftovers.preview` its receipt with a token, `leftovers.remove` the apply.
Nothing of a live thread is ever released, each row is released only through the proof it recorded (a command line, a
marker, a revision), and a resource without a release provider is listed as blocked, never guessed. Departures: no
desired-state reconcile (we only release), no global lock (the receipt token already refuses a moved world), and
containment (per-thread ref namespace, per-thread process group) is a later slice, not the base.

Owner ask, 2026-12-20 02:09: each thread declares, as it goes, the resources it creates (processes, jj/git branches and
bookmarks, remote branches, workspaces, scratch serves, triggers, `.tmp` dirs …), and one cleanup op releases them when
the thread ends or is archived, with a preview. Reuse `leftovers/owners.json` and the Leftovers ops, behind a port like
the other plugins. Never delete live data, remote branches with unlanded work, or another thread's resources;
notifications are archived, never deleted.

## What exists (main 593d7786)

1. `leftovers.own` / `leftovers.disown` (seams) write `<home>/leftovers/owners.json`: kind, key, owner (`thread`, `by`,
   `pid`, `test`), and the proof removal takes (`pid` + `command`, or `path` + `marker`). Written today by
   `processes.start`, `shell.run` background jobs, the scratch instance, the server daemon and the CLI test harness.
2. `leftovers.list` fans out over `leftovers.scan` per kind; the `owned` kind lists a row only once
   `leftovers.ownerGone` says its owner is gone **and** it is older than the grace period (7 days).
3. `leftovers.preview` answers a receipt with a token; `leftovers.remove` takes `confirm: true` + the token, only from a
   person, and each kind reaps through a fresh scan.
4. Missing: no way to ask "what does thread T hold" (the grace period hides a thread archived today, and nothing narrows
   to one thread); no ledger kind for a bookmark, a remote branch, a trigger, a `.tmp` dir or a notification; no
   recorded revision to prove a bookmark was not moved; no agent-facing declaration (the seam takes any owner, so an
   agent could write another thread's row).

## Round 1 (`ask-rephrased`, knowledge only, neutral need, verbatim in `.tmp/megacook/2026-12-20/thread-cleanup/r1/`)

| Seat               | References                                                                                                   | What to copy                                                                                                                                                          |
| ------------------ | ------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Claude Opus 5.5    | Terraform/Pulumi state + plan, Kubernetes ownerReferences + finalizers, systemd scopes, Effect `Scope`/defer | State ledger per owner, plan→confirm→apply, retain flag; owner edges + finalizer guards; one process group per owner; reverse-order release that runs every finalizer |
| DeepSeek 4.1 Flash | Kubernetes owner refs + cascading GC, Terraform/OpenTofu, systemd transient scopes, Docker Compose labels    | Owner ref by uid, server-side dry run; reverse-topological destroy, drift = recorded identity ≠ current ⇒ refuse; cgroup as identity; one label + one collect command |

Both agreed on: a per-row fingerprint checked at plan **and** apply time (pid + start/command, bookmark + commit id with
compare-and-swap, remote branch + "merged into trunk"), per-item outcomes that never roll back, "already gone" is
success, undeclared resources stay with the existing sweep and are never auto-released, notifications archive last.
Ideas we would not have had: snapshot-diff each tool call to auto-declare what a raw shell created (Opus); contain
instead of enumerate — a per-thread ref namespace and process group, so release is "drop the container" (Flash).

## Element → best reference → today → decision

| Element                              | Best reference                         | Today                                      | Decision                                                                                                  |
| ------------------------------------ | -------------------------------------- | ------------------------------------------ | --------------------------------------------------------------------------------------------------------- |
| State ledger                         | Terraform state                        | `owners.json`                              | **Copy**: the same file, new kinds (`bookmark`, `remote-branch`, `trigger`, `tmp`, `notification`)        |
| Owner identity                       | k8s ownerReferences                    | `owner.thread`                             | **Copy**: the agent entry `leftovers.declare` always writes the caller's own thread                       |
| Fingerprint                          | Terraform drift / `--force-with-lease` | `pid`+`command`, `path`+`marker`           | **Adapt**: add `revision` (the commit a bookmark or remote branch pointed at when declared)               |
| Plan                                 | `terraform plan -destroy`              | `leftovers.list` (grace period, no thread) | **Copy**: `leftovers.list { thread }` lists every row of that thread at any age, live ones blocked        |
| Receipt + token                      | Terraform saved plan                   | `leftovers.preview` token                  | **Keep**                                                                                                  |
| Apply, per-item outcome              | Terraform apply / Effect Scope         | `leftovers.remove` outcomes                | **Keep**; release per kind through a `leftovers.release` seam (slice 2)                                   |
| Finalizer guards                     | k8s finalizers                         | blockers                                   | **Adapt**: a live thread, an unmerged remote branch, a moved bookmark are blockers                        |
| Release order                        | Terraform reverse graph                | per-kind concurrency                       | **Adapt** (slice 2): triggers → processes/servers → workspaces → bookmarks → remote → tmp → notifications |
| Undeclared resources                 | Nix GC roots / Compose labels          | the existing sweep                         | **Keep**: never auto-released                                                                             |
| Auto-declare from a shell            | Opus: snapshot-diff per tool call      | —                                          | **Later** (slice 4): costs a snapshot per call; record as follow-up                                       |
| Containment                          | systemd scopes, Flash: ref namespace   | —                                          | **Skip for now**: changes how agents name branches; revisit after slice 3                                 |
| Desired-state reconcile, global lock | Terraform                              | —                                          | **Skip**: we only release, and the token already refuses a moved world                                    |

## Slices

1. **Registry + preview** (this slice): new ledger kinds and the `revision` fingerprint; `leftovers.declare` (agent
   entry, owner = caller's thread, refused outside a thread); `thread` criterion on `leftovers.list` and
   `leftovers.preview` that narrows every kind to that thread, lists a thread's rows at any age, and blocks every row of
   a thread that is not gone. Removal behaviour is unchanged: a kind without proof stays blocked.
2. **Release port**: `leftovers.release` seam matched on the owned kind, contributed by the plugin that owns the
   resource (vcs: bookmark deleted only while it still points at `revision` and that revision is in trunk; remote
   branch only when merged; triggers: `triggers.delete`; inbox: archive; `tmp`: marker), ordered release, receipt
   steps.
3. **Starters declare**: `processes.start`, scratch serves, workspaces, `triggers.create`, `vcs` push/bookmark, inbox
   write their own rows; thread archive offers the preview (one mail with the receipt, nothing removed unattended).
4. **Auto-declare** from shell snapshot-diff, contested rows left to the person.

## Council on slice 2 (`blind-council`, three seats, verbatim in `.tmp/megacook/2026-12-20/thread-cleanup/council/r1`, `r2`)

The release-port design was reviewed by three blind seats (GPT sol, Opus, DeepSeek flash) over an unlabelled snapshot.
Every claim below was checked against the code before it changed anything.

| Round         | Sol  | Opus | Flash | Consensus                                                                                                                                                                                      |
| ------------- | ---- | ---- | ----- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1 (design v1) | 4/10 | 5/10 | 3/10  | A declaration is only a claim; the ledger has no write lock; the token is optional and does not bind the action; `remove` runs the mutating reaper on skipped ids                              |
| 2 (design v2) | 4/10 | 5/10 | 4/10  | v2 fixes the orchestration; declared `pid`/`path`/`marker` still authorise a kill or a recursive delete; ref provenance does not exist in the queue ledger; trigger delete lacks creator proof |

Verified and acted on (slice 2a):

1. ✓ `owners.record` is an unlocked whole-file read-modify-write: concurrent writes lost 23 of 24 rows in a test. Now a
   `wx` lock file (the workstream asks pattern) serializes writes, and `forget` takes the row it acted on.
2. ✓ `leftovers.declare` accepted `pid`, `command`, `path`, `marker`; `removeRecordedPath` never checked the marker is
   inside the folder, and the sweep reaps `owned:scratch/*` with no person. Declarations now refuse pid/command/group,
   accept a path only for a `tmp` folder below `.tmp/` with its marker directly inside, and removal requires the marker
   inside the folder for every row.
3. ✓ A key another thread holds was silently re-owned. `declare` now refuses it (`Owners.claim`).
4. ✓ `expectedToken` was optional and the token omitted the blocker and detail. A thread-scoped or owner-released
   removal now requires it, and the token covers both, so "disable" previewed cannot apply as "delete".
5. ✓ `remove` explained receipt-skipped ids by calling the mutating reaper (a skipped jj workspace could be deleted,
   then reported as "became removable"). Skipped ids now keep the receipt's note.
6. ✓ Release seams were reachable by automation. They now run only for a human participant.
7. ✓ A failed trigger or process release now stops every later rank.

Verified, not acted on:

1. ⚠ A thread that is not found and has no purge record reads as `gone` (`threads/src/portable.ts:609-613`). The
   threads test asserts this deliberately (purges that predate purge records). Changing it is an owner call.
2. ⚠ The landing ledger records branch, state and `by=`, and a pushed verdict names the landed main commit, not the
   branch revision. There is no evidence that a thread's exact revision landed, so refs stay blocked (advisory) until
   the queue records it.
3. ⚠ Trigger rows carry `createdBy` (a participant) but no creating thread; the same agent id serves many threads.
   Delete therefore needs creation proof that does not exist yet: disable only.
4. ⚠ Inbox archive is undone by a later material event (`inbox/src/store.ts`). That fits "archived, never deleted".

Discarded: "`reapKind` drops `thread`" (the criteria object is spread at runtime) and flash's "remove has no thread"
(snapshot older than the edit). Deferred: a SQLite ledger with row versions (all three seats; the lock closes the lost
write now), a server-held token, and a release lease the threads plugin's unarchive respects.

### Design v3 (what slice 2 builds)

1. **2a leftovers** (above).
2. **2b triggers**: release = `triggers.disable` only, for an `origin: 'api'` trigger whose action is exactly a Wake of
   the row's own thread. Already disabled or missing is released; anything else is blocked. No delete until triggers
   record the creating thread.
3. **2c inbox**: release = archive through the inbox store for an item whose `thread` is the row's thread and that asks
   nothing still open. Never deleted.
4. **2d refs**: stay blocked with a manual hint until the queue ledger records the landed revision per line.
