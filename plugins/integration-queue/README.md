# @notrecode/integration-queue

A queue that lands thread workspaces **one batch at a time per target**, on by default. `workspaces.integrate` rebases a
thread and moves its base in one call, so two threads integrating at once race, and nothing runs the project's checks on
the rebased tree. The queue claims up to `batchSize` queued entries (four by default), stacks them on one scratch bookmark at
the target (`workspaces.stack`), runs the project checks **once** on the stack, then advances the base to the whole stack
in one move. A batch whose gate fails is bisected by prefix, so the culprit costs O(log N) gate runs and every other
entry still lands; an entry that conflicts with the stack is taken out and landed alone afterwards. A single entry, or
`batchSize: 1`, is the old behavior: one durable run per entry that rebases, gates and lands.

On by default. It implements `landing.enqueue`, which every Land arrives through: an installation without the queue
could not land anything, so landing through a queue is no longer a workflow choice a person opts into. It needs no fleet
and no declared checks to land a plain project — `remote` and `fleet` unset means the landing is local and nothing is
pushed — and a queue with nothing queued and no fleet configured does no recurring work and spawns nothing.
Turn it off with `notre plugins disable integration-queue` (`plugins.builtin.integration-queue.enabled: false`); every
surface still boots then, and `landing.enqueue` answers that it has no implementation instead of running a landing.
Gap row 5.6 of [plans/14-gap-audit.md](../../plans/14-gap-audit.md).

## What it provides

| Export                                               | What                                                                                                            |
| ---------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `integrationQueuePlugin(options?)`                   | The queue (`integration-queue@0.1.0`): the four operations, the `integrations.batch` run kind, the pump.        |
| `IntegrationQueueOptions`                            | The config Schema; the runtime built-in decodes it from `plugins.builtin.integration-queue.config`.             |
| contracts (`@notrecode/integration-queue/contracts`) | `integrations.enqueue/list/cancel/watch`, `IntegrationEntry`, `IntegrationStatus`, errors (each with a `hint`). |

### Operations

All four are exposed: agent tool, MCP tool, generated `notre integrations …` command, web palette action.

| Id                     | Kind         | What                                                                                                                                                                                                                                                                                                                     |
| ---------------------- | ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `integrations.enqueue` | mutation     | Queues a thread for integration. Idempotent: a thread already queued or running returns that entry. Runs only when the user asked. A landing enqueued without a `description` lands under the thread's title.                                                                                                            |
| `integrations.list`    | query        | Queued and settled entries in queue order (`enqueuedAt`, then insertion), filtered by `thread`, `target` or `status`.                                                                                                                                                                                                    |
| `integrations.cancel`  | mutation     | Takes the full id or any unique prefix of at least 8 characters (what `integrations.list` prints); a queued entry becomes `cancelled` at once, a running one is cancelled through `runs.cancel` and settles `cancelled` at its next step boundary. A settled entry is refused, an ambiguous prefix names its candidates. |
| `integrations.watch`   | subscription | The matching entries now, then every change (a new entry, a status move).                                                                                                                                                                                                                                                |

An entry records the thread, the project, the base, its target (`${project}#${base}`), the status, the run that works
it, the check receipt the landing was decided on, the conflicted revisions (`changeId description`), and a note: what
happened, or how to recover when it parked. The statuses are `queued`, `running`, then one of the settled ones:
`landed`, `conflicted`, `refused`, `skipped`, `failed`, `cancelled`.

## Configuration (`integration-queue.*`, `plugins.builtin.integration-queue.config`)

| Key             | Default | Meaning                                                                                                                                                                                                               |
| --------------- | ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `requireChecks` | `false` | `true`: refuse to land a thread whose project declares no checks. With `false` such an entry lands with a note.                                                                                                       |
| `checks`        | all     | The check ids passed to `checks.run` before landing.                                                                                                                                                                  |
| `notify`        | `true`  | Post the recovery to the thread and notify the person who asked.                                                                                                                                                      |
| `paused`        | `false` | Hold the queue: entries stay `queued` and nothing is claimed.                                                                                                                                                         |
| `batchSize`     | `4`     | How many queued entries of one target are stacked and gated together. `1` lands one entry at a time.                                                                                                                  |
| `remote`        | off     | `{ name: "origin", fetch: true, push: true }`: fetch the base first, push the checked commit once, never forced. Off (the default) is a local-only landing: nothing is fetched and nothing is published.              |
| `hostLockPath`  | off     | An absolute path on this host's local disk that every landing holds under an exclusive `flock`, across targets and installations. Operator-provisioned: one same path per host, never inside a workspace or `TMPDIR`. |
| `queues`        | none    | The landing queues of other repositories, by name: `{ ledger, repo }` ([below](#the-landing-queues-of-other-repositories)).                                                                                           |

## The landing queues of other repositories

`fleet` names one queue. `queues` names the queues of other repositories, each with its own `landq.conf`, ledger, landers
and consumer ([tooling/land-queue/README.md](../../tooling/land-queue/README.md#land-another-repository) sets one up):

```sh
notre config set integration-queue.queues '{"my-app":{"ledger":"/path/to/landq/ledger.tsv","repo":"/path/to/my-app"}}'
```

- A thread whose workspace has the same origin as a queue's `repo` lands through that queue, as a thread of NOTREcode
  lands through `fleet`. A project with neither keeps the local pump and its declared checks.
- Every `landing.*` operation that reads or changes lines takes `queue: "my-app"` (`notre landing queue --queue my-app`);
  left out, it means `fleet`. `landing.enqueue` takes it for a revision only: a thread's origin already names its queue.
- The Landing queue panel offers the names beside its title. Two panels can show two queues.
- `landq.conf` is read only from the ledger's folder or the one above it. The `LANDQ_*` variables are ignored here: on a
  fleet host they name the fleet's queue.
- The queue keeps its ledger in files. Its lines are drained by its own `landq.sh run`, not by the consumer inside
  `notre serve`, and leases (`landing.claim`) stay the fleet's.
- A queue taken out of the setting leaves its waiting entries as they are; `integrations.cancel` closes one and says its
  ledger was not asked.

## Landing leases (the shared landing store)

A fleet host can take its own lines from the queue on a time-limited lease and push in one fenced turn, instead of
waiting for the central consumer ([plan](../../plans/work/shared-landing-store.md)). `landq.sh run` on each host does
it once the queue is shared ([the recipe](#recipe-land-from-several-hosts)). The store is a port with two adapters on one state machine (`src/landing-store-model.ts`): a local
one that keeps leases in `leases.json` beside the ledger, and an HTTP one (`makeHttpLandingStore`) for the Cloudflare
Durable Object in [`apps/landing-store-worker`](../../apps/landing-store-worker/README.md).

The fleet setting `integration-queue.fleet.leases` chooses it. Where fleet hosts take landing leases (`landing.claim`):

| Value                                                                              | Store                                                                                 |
| ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| absent (the default)                                                               | Claims are refused and the central consumer alone lands.                              |
| `"local"`                                                                          | Leases in `leases.json` beside the ledger.                                            |
| `{"url": "https://<worker>/queues/<name>", "token": "secret:LANDING_STORE_TOKEN"}` | The shared Cloudflare store; each host resolves the token from its own secrets store. |

| Id                 | What                                                                                                                                                |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `landing.claim`    | Claims up to `max` queued lines for one host on a lease of `leaseMillis` from the store's clock; an expired lease's lines come first.               |
| `landing.renew`    | Extends a live lease; `Lost` once it expired and its lines went back to the queue.                                                                  |
| `landing.pushTurn` | Takes the one push turn for a live lease and answers the fence its settle must carry; `Busy` names the lease holding it.                            |
| `landing.settle`   | Ends a lease with its lines' ledger rows: `pushed` (needs the fence), `refused` or `host-failed` (queued again). `Fenced` or `Lost`: not this push. |

All four are mutations, refused unless `leases` is set, and run only when the user or a landing worker asked.

The worker is deployed with Alchemy from `apps/landing-store-worker` (`node --run deploy`, its README has the commands).
Deploying spends the owner's Cloudflare account: it runs only with the owner's approval.

## What the recorded landing phase measures

Every settled entry carries `phases`: what it spent in each phase of its landing, in ms. `phases.push` is the **landing
attempt** — the `workspaces.stackLand` (or `workspaces.integrate`, for a target no stack holds) call that advances the
base, publication included when it is configured. It is a duration, not a receipt:

- **Nothing is published unless `integration-queue.remote` is set**, which is the default. A landing then moves the local
  base only, and `phases.push` still records the landing it spent doing that. Both shapes settle `landed`, so the field
  never says whether a remote moved.
- **The setting that turns publication on** is `plugins.builtin.integration-queue.config: { remote: { name: "origin" } }`:
  once `remote` exists, `fetch` and `push` default to true, and `{ name: "origin", fetch: true, push: true }` is the
  explicit form. `{ name: "origin", fetch: true, push: false }` keeps the fetch and publishes nothing.
- **`phases.push: 0` is a fast landing, not a missing phase.** A phase the entry never reached is absent from `phases`
  altogether; a `0` is a measured instant. A resumed run replays the committed activity without running its body, so a
  replayed landing phase stays absent instead of claiming a wrong `0`.
- **A published landing is proven by the remote, not by this field.** `test/remote.system.test.ts` pins both shapes with a
  real bare origin: with publication on, the remote's base moves to the exact commit the local base moved to, carries the
  landed file and leaves every other ref alone; with publication off, the same timed landing leaves every remote ref
  where it was.

## What a base-reds record answers

`land-git.sh`'s `record_answer` asks main-check's record whether a gate's red test file is already red on main
(`plugins/integration-queue/src/base-reds.ts`). The record was written on an older main, so it answers only when it was
written on the base itself, or on an ancestor of it with no toolchain change since (`package.json`, the lockfile, the
workspace file, `.node-version`, any `vitest` config, any `tsconfig*.json`) and for a file that is neither a tree guard
nor one whose recorded modules, reads, probes and listed folders all stayed untouched. A red answer goes stale the same
way. Anything else is `unknown`, and the base rerun decides; a file with no result row or no input row is `unknown`,
never green.

## The pushed line is the thread's to clean up

An enqueue from a thread records the line in the Leftovers ownership ledger (`leftovers.own`, kind `remote-branch`,
key `origin/<bookmark>`, at the commit origin holds). Once the thread is archived, its cleanup deletes the line on origin
only if it still points there and its commits are proven on main. Without the leftovers plugin, or without a thread,
nothing is recorded and the enqueue stands.

## The fleet queue's preflight stamp

`notre landing enqueue <id12> <bookmark>` reads a preflight stamp before it queues the line in the ledger. A green
`node --run test:remote -- preflight` writes `.notrecode/preflight/<merged tree>.json` in the workspace it ran from. The
key is the tree the landing would test: `@` merged onto main@origin. That run is a small first look: the typecheck, the
lint of the changed files and at most ten unit files near the change. It loosens nothing: the gate runs its whole
selection and refuses a red the small check did not see. `preflight --full` runs that selection beforehand, only for who
asks for it by name. Where `LANDQ_PREFLIGHT_COMMAND` is set, a full stamp passes at once and a small one still asks the command. The stamp also binds main@origin's commit, a hash of
the check plan (the files `checks.select` picks, every tree guard and the static steps) and a hash of the toolchain
(`pnpm-lock.yaml`, `.node-version`, `package.json`). The enqueue merges the commit onto today's main@origin in
`integration-queue.fleet.repo` and accepts only a stamp for that exact tree. Otherwise the answer is "stale preflight,
rerun" (or "does not merge cleanly"), with the one command to run: `node --run test:remote -- preflight`.

`LANDQ_PREFLIGHT_STAMP` decides what that answer does:

| Value           | What a missing or stale stamp does                                              |
| --------------- | ------------------------------------------------------------------------------- |
| unset, `shadow` | enqueues, and appends `would refuse: <why>` to `queue-ops.log` beside the queue |
| `enforce`       | refuses the line; nothing is appended                                           |
| `0`             | skips the check: the lead's bypass, not for helpers                             |

## When a refused line stops asking for attention

A refusal asks for attention only while somebody could still act on it (`src/landing-refusals.ts`). It leaves Needs
attention by itself, for Recent, with the reason in words, when any of these holds:

1. a newer attempt of the same work exists — same bookmark stem, queued afterwards by the same owner, at a higher seq, or
   landed/refused itself — so every older attempt reads `replaced by <seq>` and one piece of work asks at most once;
2. its changes are already on main, under other commits (`on main`, the `git cherry`/`merge-tree` read);
3. origin no longer has its branch (`gone from origin`);
4. nobody touched it for `integration-queue.fleet.refusedStaysFor` seconds — default 86 400 (24 h), `0` keeps a refusal
   until something else answers it — which reads `untouched for 24 h`.

The answer is the operations' own field (`attention` on `landing.queue` entries and `landing.history` rows), so the panel,
the CLI, the TUI and the count beside Needs attention agree; the panel only places the row. Two facts not in the ledger
are read once per ledger version through one `git` run each (never one per row per redraw), and are never guessed:
a repo the plugin setting does not name answers nothing. Nothing is deleted: the row, its log and its `Requeue` stay
under Recent, and `Requeue` queues the line again with an attempt of its own.

## Work attribution at landing (WH25)

A landed revision that names no `Work-Item` or `Work-Done` would reach `workstream.recap` as unattributed. When
`landing.enqueue` sees such revisions (`origin/main..<id>`), it reads the queuing thread's links through
`workstream.thread` and writes their ids to `work-items/<bookmark>` beside the ledger. The lane passes them to the gate as
`LAND_WORK_ITEMS`, and the lander's `carry-change-ids` appends `Work-Item: <id>` to each replayed commit that names none.
A revision that names its own work keeps it. With no thread or no link, the line still queues and the answer carries a
`warning` naming `workstream.link`. Without the workstream plugin, nothing is stamped.

`landq.sh enqueue <bookmark> --by thread-<id>` writes the same file. It reads the links with the checkout's CLI
(`workstream thread --remote --json --thread <id>`, or the command `LANDQ_WORK_LINKS` names). That read gives up after 30
seconds, and the line then queues unstamped with the same warning.

## Design

1. **One batch per target is the invariant.** `integration_batches` holds one row per target (`target TEXT PRIMARY KEY`),
   so SQLite — across processes — refuses a second running batch for one target. `claimBatch(target, size)` inserts that
   row first and then claims up to `size` queued entries in one statement; an insert that conflicts reads as "another
   process won the target", not as an error. The row is deleted when the batch ends, and a boot deletes the rows a dead
   process left with no running entry.
2. **One host, one lander.** `integration-queue.hostLockPath` names one absolute path on the host's local disk that every
   participating installation sets to the same file, and a batch holds an exclusive `flock` on it from its first staging
   step to its scratch drop — so two targets of one host never stack, gate or push at the same time, which the per-target
   claim cannot do. The holder is `flock -x -w 30 <path> /bin/sh -c 'printf "held\n"; read _'`: one ready line proves the
   lock, stdin stays open for as long as the body runs, and the body races the holder's exit, so a holder that goes away
   mid-landing fails the landing instead of letting two run. Closing the scope — a pass, a red, a cancellation, the
   process dying — kills the child and releases the path; the file is never unlinked, so the next lander opens the same
   one. A path that cannot be taken (no parent, no `flock`, another lander past the 30 s wait) refuses the entries with
   the setting to fix and stages nothing: the resumed batch body takes the lock too, because the body is what resumes.
   The claim and the base CAS still do their work — a lander on another host is outside what one file can order.

3. **A durable run per batch.** The pump claims the batch, sets one run id on every entry, and starts
   `integrations.batch` with the service participant (`service:integrations`, on behalf of the first requester,
   correlated as `integration:<id>`). Its activities are journaled under a deterministic sequence (`stack:1`, `gate:2`,
   `land:3`, `drop:4`, …), so a crash resumes at the step it stopped at instead of rebasing twice or notifying twice.
   `runs.start` drives synchronously, which is why `enqueue` forks the pump instead of running it on the caller's fiber:
   a one-shot `notre integrations enqueue` would otherwise exit first.
4. **Stack, gate once, land.** `workspaces.stack` stacks the entries in queue order on `merge-queue/staging-<run id>`
   (local, never pushed) and reports each one's conflicts; `checks.run` + `checks.done` then run once, in the last
   entry's workspace, which holds the whole stack (and once more, on its isolated argv, only for a proven watchdog red —
   item 5). On a pass, `workspaces.stackLand` moves the base to the stack tip with
   `expectedBaseCommit` — a base that moved under it requeues the entries while their attempts last. With `remote.push`
   it then publishes that exact commit in one non-forced push: a remote that moved while the gate ran is `baseMoved`, so
   the entries go back in line and are stacked and gated again on the new base, and a push the remote refused settles them
   `failed` with the `jj git push` recovery rather than a landed entry nobody could check out. Each gate run leaves
   one span (`integration queue gate`, with `batch` and `depth`), and `workspaces.stackDrop` deletes the bookmark as the
   run ends, success or failure. Before running anything the gate asks the shared result cache (`cache.get`) whether a
   pass covers **every** check it would run for that tree (`workspaces.stack`'s `topCommit`, the only content id the queue
   is given): a pass signed by a key the project enrols in `tooling/cache/trusted-keys.json` skips the run, and the landed
   entry's note says `cached from <machine>`. A pass for another tree, one signed by a key the project does not enrol, a
   tree the stack did not report (`topCommit: ''`), a cache that cannot answer and a queue without a cache plugin all run
   the checks; a partial hit does too, because a receipt of a subset is not a landing's proof.
5. **Only a proven watchdog red is rerun, once, on its own argv.** A red gate is rerun exactly when every failed required
   check's receipt carries `tests.timeoutOnly` — the reporter proved the whole failed tally was the runner's own per-test
   watchdog — and the project gave those checks a `timeoutRerunArgs`. The rerun runs the **same** full selection with
   `checks.run`'s `isolatedTimeoutChecks` for the failed ids, so it answers in one command and no second rerun follows.
   A passing rerun is a flake the landing accepts, names, and journals (`rerun: { of, receipt, isolated }` on the gate's
   activity) — both receipts must describe the same candidate, or the landing refuses with the reason the rerun proves
   nothing about the gated tree. A rerun that is red too refuses and keeps the gate's own receipt as the evidence; a
   mixed red, a killed run (no report at all), an unknown receipt and a check with no `timeoutRerunArgs` are never rerun,
   and no cached pass stands in for a rerun.

6. **Bisection finds the culprit in O(log N) gate runs.** A red batch is probed by prefix: gate the first half; pass, and
   that half lands and the search moves right; fail, and it moves left. Three probes name one bad entry in a batch of
   four, and its verdict carries the failing gate, the batch size and the first line the check printed. The entries after
   the culprit are then restacked on what landed (`from` names where each one sits) and gated again, so they still land.
7. **Parking is a recovery, not a dead end.** A conflict, a failing required check or a moved base settles the entry and
   posts, as the service in the thread, what to do next: resolve and re-enqueue for a conflict, `notre checks get <id>` for
   a failing check, enqueue again otherwise. The person behind the requester also gets an inbox notification
   (`source: { kind: 'integration', id }`). It also publishes `integration.parked` on `events.watch` (source
   `plugin:integration-queue`), whatever `notify` says, so one trigger can wake the thread's agent to fix the entry and
   enqueue again (the recipe below). Notification is best effort: a missing threads, inbox or `events.publish` plugin, or
   a local failure, is logged and never fails the run.
8. **Restart recovery.** Setup releases the batch rows a dead process left with no running entry, settles every
   `running` entry whose run already ended (or whose journal is gone) from the run's output, then drains every target
   that still has a queued entry. A `paused` queue does none of it.

## Recipe: fix a parked landing

A parked entry is a thread whose workspace needs an edit: resolve the conflict or break the check, snapshot, enqueue
again. The event carries the entry id, the thread, the status and one bounded line (the first line of the entry's note),
so a trigger can hand an agent exactly that and nothing more:

```json
{
  "name": "fix a parked landing",
  "source": { "type": "event", "config": { "sources": ["plugin:integration-queue"], "types": ["integration.parked"] } },
  "where": [{ "path": "data.data.status", "in": ["refused", "conflicted"] }],
  "action": {
    "_tag": "Wake",
    "threadId": "{{event.data.data.threadId}}",
    "message": "Your landing {{event.data.data.entryId}} parked ({{event.data.data.status}}): {{event.data.data.firstLine}}. Fix it in this workspace, snapshot with `notre workspaces snapshot {{event.data.data.threadId}}`, then run `notre integrations enqueue {{event.data.data.threadId}}`."
  }
}
```

```sh
notre triggers create --input '<the JSON above>'
notre triggers history <id>     # fired, filtered by where, or rateLimited
```

The recipe is not created for you: a wake spends model tokens, so it is yours to add. A loop is bounded twice:
`maxAttempts` (default 2) stops the queue re-enqueuing the same entry, and the trigger's rate limit (30 fires per hour
unless you set `rateLimit`) stops the waking. Leave `firstLine` in the message: it is the one line that answers "what do
I fix", and the full check output stays in the thread and `notre checks get <id>`.

## Recipe: land from several hosts

One host normally runs the queue and gates on the others over ssh. With a shared store each host runs its own
`landq.sh run`: it takes lines on a lease, gates them on itself, takes the one push turn, pushes, and writes the lines'
rows. A host that dies loses nothing: its lease runs out and its lines wait again for the next host. Every host keeps a
copy of the ledger in its own `landq/`, so `status`, `wait` and the panel read as before.

`landq.conf` needs two keys, written by `node tooling/land-queue/setup-lander.ts --queue --landing-store <url>
--landing-store-token <file>`:

| Key                   | What                                                                                                                              |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `landing_store`       | `https://<worker>/queues/<name>`, or `file:///<folder>` for hosts that share a disk (no server, nothing to pay).                  |
| `landing_store_token` | The file holding the store's bearer token, readable by the queue's user only. Never the token itself. A `file://` store has none. |

The keys alone change nothing: `landq.sh share` does, and `landq.sh unshare` undoes it. A `host` line with `ssh=local`
is the host the worker runs on: it is asked in its own shell, without ssh.

**Switch over**, one step at a time, each with its way back:

1. Deploy the store's Worker again if it is older than `landing.settle` with rows
   ([its README](../../apps/landing-store-worker/README.md)): an old one answers 400 to a settle and has no
   `/events`. `share` asks `/events` first, so an old store refuses it and nothing changes.
2. On the queue host, let the running gates end, stop the consumer, add the two keys and run `landq.sh share`. The waiting
   lines and the next number move to the store. Start `landq.sh run` and land one line. Nothing else is different yet: this
   host still drives the landers its conf names.
3. On one more host, write a `landq.conf` with the same two keys and one `host` line, itself, with `ssh=local`. Remove
   that host from the queue host's `landers`: one worker drives a lander, never two. Run `landq.sh share` there (an empty
   ledger joins the queue), then `landq.sh run`. Land lines on both and read `landq.sh status`.
4. Repeat step 3 for each host you want. A host in `never` stays out.

**Way back**, at any step: stop every host's `landq.sh run` and let the gates end, run `landq.sh unshare` on the queue
host, remove the two keys and put the hosts back in its `landers`, then start `landq.sh run` there. Its own ledger holds
every row, so numbers and history go on. When the store does not answer, `landq.sh unshare --offline` leaves with the
copy as it stands, and a line that read as running waits again; the push itself is still guarded by git, so a line that
did land is seen on main and not pushed twice.

Main-check, the hooks after a push, `hold_on_red`, the base status and the post-merge backstop stay on the queue host:
leave their keys out of the other hosts' conf. An idle host asks the store about once every 5 seconds, some 17 000
requests a day.

## The landing queue CLI

`tooling/land-queue/landq.sh` is a launcher: it finds landq.conf (`LANDQ_CONFIG`, default beside it) and the main
checkout its `checkout=` key names (or `LANDQ_CHECKOUT`), then runs
`node plugins/integration-queue/src/landing-ledger-main.ts --conf <landq.conf> <command>`. The tool reads landq.conf
(`src/landing-config.ts`: the keys and host lines `node tooling/land-queue/setup-lander.ts --queue` writes, then each `LANDQ_*` override) and
binds the consumer's host steps itself (`src/landing-host-steps.ts`: drift read and auto-deploy, lander choice, lanes,
hooks, mirror). Every `host` line is a candidate, in order; there is no last resort. The launcher also sets
`GIT_SSH_COMMAND`, unless you set your own: every git the queue starts shares one GitHub connection
(`~/.ssh/landq-*`), closed two minutes after its last use and dropped when it is silent for about 20 seconds. The
consumer inside `notre serve` starts without the launcher and shares the same connection
(`src/landing-git-connection.ts`).

A line that lost its push to the other lane pushes next (`src/next-push.ts`). The other lane keeps checking and holds
its green line back until that line pushed or was refused, 15 minutes at most. A line moved to the front of the queue
does not wait. The ledger notes both ends of a wait: `push held: …`, then `push held <N>s: …`.

The later lane gates on top of the other lane's batch (`src/lane-candidates.ts`), so that main is exactly what it gated on
once that batch is pushed, and it pushes without a second gate. Its row says so: `on top of 3387, 3389`.

- Only on a batch that stands on main itself, has its commit staged and holds at most `LANDQ_STACK_LINES` lines
  (`limits.stackLines`, 2 by default, 0 turns it off; read when the consumer starts). Urgent lines gate on main.
- A line that shares files with the other batch normally waits for it. On top of that batch it need not: when no line that
  shares nothing is queued, the first one that merges with each of the batch's lines without a conflict is taken, alone.
  A line that conflicts keeps waiting and its row names the other line: `…; merge conflict with <branch>`.
- The commit goes from one lander to the other as `refs/landq/stack`, through the consumer's own clone.
- Green first: it waits until the other batch is pushed or not. The push is still fast-forward only, and only when main is
  the commit it gated on; anything else on main means another gate.
- The other batch is refused, split, withdrawn, held or gated again: the later lane stops at once and gates on main.
- Red or out of time on top of the other batch: nobody is refused for it. The batch is gated again on main, and that
  verdict counts. The row then says `on main again without 3387, 3389: <why>`.

The queue keeps its own scripts current on every host (`src/landing-scripts.ts`): the script each `host` line's `cmd=`
runs, when it is `land-git.sh` or `land-project.sh`, and the copy of `landq.sh` beside landq.conf. Any other script in
`cmd=` is that host's own and is left alone. Before each landing the consumer compares their hashes with the versioned
files and installs what differs through `tooling/land-queue/deploy-lander.ts`: syntax check first, never on a host a
landing holds, the old file kept beside the new one as `<script>.bak-<stamp>`. An install that fails is not tried again
until the versioned script changes, unless no host is current; the landing goes to a current host meanwhile. `LANDQ_AUTO_DEPLOY=0` only compares.

- `notre landing scripts` lists each host with its script: `current`, `outdated`, `missing`, `unreachable`, `unknown` or
  `own`. It changes nothing.
- `notre landing install-scripts [--hosts <name>]` installs now and names each host it skipped with the reason.

To go back to an older script, write `land_scripts=keep` in landq.conf, then move the `.bak-<stamp>` file back. The consumer
reads that line before each landing: no restart, nothing compared or installed, and every lander still lands. Remove it to update again.

A gate over its budget is stopped after the grace, with two exceptions: one whose steps have all ended gets the verdict
wait, and one that repairs generated files gets `LANDQ_REPAIR_LIMIT` seconds (600) for the repair and its checks. The start
and the end of a repair are lines in the gate's log (`DERIVED_REPAIR`) and in `landq.sh status`. Before the stop the queue
copies the gate's logs on the lander to a `-host` folder of its gate logs and names it in `land-queue.log`; a copy that
fails or takes over 30 s is noted there, and the stop goes on.

The consumer keeps itself on main the way the auto-deploy keeps the landers (`src/landing-checkout.ts`). Every
`LANDQ_SELF_UPDATE_EVERY` seconds (60) it compares main@origin with the commit its checkout had when it started, also
while nothing waits (a line that arrives then finds the move done), so a checkout moved by hand still leads to a fresh
consumer. When main changed the queue's own code (`plugins/integration-queue`, `tooling/land-queue`, `tooling/land-line`)
or a package it runs with, it starts no new batch, and the waiting lines say `the queue updates itself: …` with what it
still waits for (on a shared queue only this host's log says it). When main changed only a file the queue imports from
another package, the lanes go on, and it updates when both happen to be idle, or holds new batches back after
`LANDQ_SELF_UPDATE_LIMIT` seconds (7200). A new `pnpm-lock.yaml` counts only when
it gives the queue's imports, or anything they depend on, another version or content
(`tooling/land-queue/consumer-packages.ts` compares both lockfiles); one that cannot be compared counts. Once lane 1
is idle (lane 2: see the handover below) it fast-forwards the checkout (a jj workspace keeps its working-copy
change), reinstalls when `pnpm-lock.yaml` changed, and ends. It records `consumer re-exec: …` on the next queued line,
and a fresh consumer on the new code takes the lease. The old consumer then watches for `LANDQ_HANDOVER_WATCH` seconds
(60) and records on that line and in `land-queue.log` which pid took the lease and whether it still runs at the end,
or a `WARNING consumer handover: …` when none took it or it is gone; then the old consumer takes a fresh lease and keeps
landing, so a failed launch never leaves the queue without a consumer. Both records are `note` rows: every ledger reader
skips them, so the line keeps its state and a refusal still counts once. A dirty checkout, a commit that is not on main, or a failed
install leaves the checkout as it was, with a `WARNING self-update … skipped` line in `land-queue.log`. It only moves
the checkout landq.conf names, and only when that is the code running. `LANDQ_SELF_UPDATE=0` turns it off.

A gate that still runs in lane 2 is handed over instead of waited for (`limits.selfUpdateGates`, `LANDQ_SELF_UPDATE_GATES`:
the most gates that may still run, 2 by default; 0 waits until both lanes are idle).

- The lane stops at one of its waits, never between a launch and its lock or between a green verdict and its row. A lane
  that pushes finishes first. The gate runs on, on its lander.
- `consumer.lock/owner` is the only right to push. The old consumer writes `handed:<pid> …` there, which names no process:
  from then on nobody may push, until the fresh consumer takes the lease as it does after a crash and follows the gate.
- The gate ends by the rules it started with. The ledger names both versions: `started by <old>, followed by <new>`.
- The checkout cannot move: the old consumer follows its gate again at once. The new code does not start: the old one takes
  the lease back after the watch, follows the gate and says so.
- On a shared queue nothing is handed over: a lease ends with the lane that holds it, so the update waits for both lanes.

```text
enqueue <branch>... [--by <who>]   `QUEUED <seq> <branch>`, or `QUEUED <seq> <branch> (already <state>)`; then starts
                                   the consumer in the background (LANDQ_NO_START=1: not)
stage <tip> <bookmark>             rebase the line at commit <tip> onto main@origin, resolve its routine conflicts
  [--repo <ws>] [--forget-workspace <name>] [--by <who>]
                                   (src/landing-staging.ts, tooling/land-line/README.md), push it as <bookmark>,
                                   then enqueue it as above; exit 1 unreadable tip, 2 a real conflict, 4 push refused
cancel <seq|branch> hold | replaced | drop <why> [--by <who>]
                                   `CANCELLED <seq> <branch>`; `WITHDRAWN <seq> <branch>` for a running one: its gate
                                   goes on, a green one lands it only with `replaced`,
                                   no later gate of its batch takes it,
                                   and it ends `cancelled`; exit 1 when nothing is queued. `drop` is `hold` plus
                                   a written reason that gives its commits up
drop <seq|branch> <why> [--commit <sha>] [--by <who>]
                                   closes an entry that already stopped, or one commit of it
open-lines                         compares the stopped entries with main now
wait <seq> [--timeout <s>]         the final ledger row; exit 1 for an unknown entry, 2 on timeout
status [--json] [--all]            the consumer, the lander it picked, each lane and the entries; a refused entry in
                                   --json carries its last gate record's `repro` and `tail`
unlock                             remove a consumer lock whose owner is gone; exit 1 while it is alive
share [--replace]                  put this queue on the store `landing_store` names (the recipe above); --replace
                                   ends the open lines the store has and this ledger does not
unshare [--offline]                this host's copy of the ledger is the queue again; --offline does not ask the store
run                                the consumer: the lease and the loop (the launcher passes --pid, node's own); it
                                   drains, then idles (LANDQ_STOP_WHEN_EMPTY=1 ends it once the queue is empty)
landers                            each candidate probed now: can-land, stale (older land-git.sh), skipped, never-lands
refused [<branch>]                 the branches with a refusal note, or one branch's note (its verdict, gate-log
                                   directory and repro); exit 1 while any is unresolved
log <seq>                          every red step's full log from the entry's last refusal, task records as plain
                                   text, and the gate-log folder; a refused row names it (`full reds: landq.sh log <seq>`)
stats [args]                       landq.conf's stats_cmd with the arguments appended
```

A refusal leaves `landq/refused/<branch>.txt` (F7, 2026-12-14): the verdict line, the gate's own log directory under
`<state>/gate-logs/<ts>-<branch>/`, and the repro from `gates.jsonl`. Enqueuing the branch again or pushing it removes
the file, so the directory only ever names lines that are stuck right now. About 15 lines sat refused for hours before
it existed, because `landed.log`'s `rc=0` read as "landed" and no verdict file was there to contradict it. The Fleet
panel reads the same note and logs through `landing.log`: the note text, the gate log directory and the `.log` files it
holds (the failed gate's own file first, each cut to its last 4 000 characters), so a refusal row opens its log in
place.

`landing.queue` lists the lines the ledger alone holds open after the file's own lines, each with `by` (who queued it)
and `reds`, because `landq.sh enqueue` writes no file line. `landing.requeue <bookmark>` appends a queued event under
the line's last owner, as `enqueue` would; `landing.drop` also cancels the line in the ledger as `cancel` does (a
running one is withdrawn, on `hold` unless `withdraw` says `replaced`; a gate whose lines are all on `hold` is stopped), so a dropped file line does not come back as a ledger-only one. On a stopped line `landing.drop` needs a written
`reason`, and `commit` drops one of its commits alone. In the Landing panel, Requeue calls the first, "Drop…" gives work up
with a reason, and Stop takes a waiting line out of the queue: its work then stays listed as stopped.

Exit 64 for a command line it cannot read, 78 for a landq.conf it cannot use (the message names the setup step).

`enqueue` also runs the preflight stamp step before it starts the consumer, the same `preflightIntake` the
`landing.enqueue` operation runs (`src/landing-preflight.ts`): with `queue=` in landq.conf it resolves the branch's tip
in the queue repo and treats a line whose merged tree has no fresh stamp as `would refuse: …` in `queue-ops.log`
(`LANDQ_PREFLIGHT_STAMP=shadow`, the default), refuses it (`enforce`) or skips the check (`0`). A check command's
`notice: …` lines (files the line deletes or puts back to an older version) are printed and kept in the same log; they
never refuse a line. Helpers stamp with
`node --run test:remote -- preflight`.

### Stopped lines stay open

A line that ends `cancelled`, `refused` or `host-failed` stays **open** until its commits are on main, a later line that
carries them lands, or somebody drops it with a reason. On 2026-12-25, 28 commits stopped since 23 December were found on
no queued line and not on main; nothing had named them. `src/open-lines.ts` keeps the tip of each queued line under
`refs/landq/stopped/<seq>` in the queue's repository, so a deleted branch loses nothing, and writes its answer to
`open-lines.json` beside the ledger. Every status read takes that file; none compares commits.

- **When.** The consumer starts `landq.sh open-lines` when main or the ledger moved, at most once a minute, and every ten
  minutes in case a run failed. While main, the stopped lines, the waiting tips and the drops are the same it reads no commit.
- **What counts as the same work.** The same patch, or the same title with nearly all the added lines, in the same file
  name (a file may land in another folder). A title alone proves nothing.
- **Where it shows.** `landing.queue` returns `open` beside `entries`; `landq.sh status` and the Landing panel list them
  under "Stopped, not on main"; the Work board marks a built ask whose line stopped. In the panel a refused line stands
  there alone, with its failing check, Log, Requeue and Drop…, and under "Needs attention" only while it is not listed as
  stopped (its commits are not compared yet).
- **No mail yet.** Nobody is written to about an open line: the host's `notre agents send` has no way to name the queue as
  the sender, so a reminder would arrive as the owner's words. `thread` is the `by=` of the line when it names one.
- **Limits.** A line that was never queued is not seen, and a commit rewritten under another title reads as open until
  it is dropped.

### The flake decision (F1)

`node plugins/integration-queue/src/flake-decision-main.ts decide --first <run.json> --quarantine <quarantine.json>
[--retry <run.json>] [--base <run.json>] [--failures N --runs N] [--now YYYY-MM-DD]` answers what a failed test shard
means, from the runs' own output (`src/flake-signature.ts`): the failed test ids, their first assertion and their frames.

```text
waived-rerun <signature> <test>       the same configuration rerun passed it: intermittent, recorded, the line is not refused
waived-quarantine <signature> <test>  a quarantine entry covers that signature (owner, expiry, platform, ceiling, base evidence)
already-red-on-base <test>            the base without the patch reproduces it: the main-red path decides
refused <test>: <reason>              this line's own real red, or a new signature no earlier waiver covers
verdict=waived|refused                the gate's answer for the shard
```

Exit 0 when nothing refuses, 1 when a test refuses, 64 for a call it cannot read. The retry command itself stays in the
gate shell (the lead wires it): a different configuration can mask a failure, so the rerun repeats the failed command,
environment, seed and order, and a red lint, typecheck, fmt, regen, map or generated diff is never rerun at all.

A signature is the test id plus the first assertion normalized (durations, counts, ids, timestamps and line numbers
folded away) plus the repo-relative frames plus the platform, hashed with `ContentHash.short`. A changed assertion, a
changed frame or another platform is a new signature, and no earlier waiver covers it. A batch member leaves the batch
only after three successive failures and never when a rerun passed it.

### Base status and the hold on a red main

Each consumer turn turns main-check's known reds (`<fleet>/known-reds.txt`) and the last gate's
(`<state>/known-reds.txt`) into one record per main sha, `<state>/base-status/<sha>.json` (`src/base-status.ts`): the
red test ids that ran on that sha (a red carried from the previous main is not one), static diagnostics without line
numbers, and each red file's inputs from the test map (`dependencies.json` and `reads.json`). `node
plugins/integration-queue/src/base-status-main.ts status --dir <state> --sha <sha>` prints `red <ids>`, `green` (the
whole project ran there) or `unknown`; `write` adds what a writer saw (`--reds`, `--diagnostics` files).

With `hold_on_red=on` in landq.conf (`shadow`: each decision is only logged once to land-queue.log as `hold (shadow): …`, the ledger and order unchanged; anything else: off), while the newest main is red on X a line dispatches only when it is a fix (an `l-fix-`
branch, an enqueue `--by` detail that says `fix`, or a line that changes a red test file), which goes to the head of the
queue, or when it touches none of X's inputs. Any other line moves to the ledger state `held`; it wakes once, oldest
first, when a later sha ran its red files green, and dispatches anyway after `LANDQ_HOLD_MAX` seconds (7200) with a note.
A line whose files no lander can answer, or a red file the test map does not know, holds.

### The lander CLI

`land-git.sh` hands its decisions to `node plugins/integration-queue/src/lander-main.ts <command> <arg>...`
(one-landing-path P16). A missing input file reads as empty.

```text
failing-ids <log>      the failing test ids, one per line, sorted
ended-files <log>      every test file a run finished, a wholly skipped one too (what a cut run did not name did not run)
complete <log>         exit 0 when vitest printed its summary, else 1
kr-drop-passed <known reds> <log>...
                       drop the known reds whose file ran in the logs without that test failing; no file, no change
repro <gate> <gates dir> <reds> <max workers> <sha> [<test file>...]
                       `<sha> <command>` that reruns each red step after an install, or nothing
log-tail <gate> <gates dir> <reds>
                       the last 40 lines of the red steps' logs, colors stripped
kr-reds <known reds>   the red ids whose test file still exists (relative to the working directory), one per line
kr-for-main <known reds> <main sha> <time>
                       start the list over for a new main, carrying the reds whose file still exists
kr-unchecked <known reds> <failing ids>
                       the failing ids' files nothing checked on this main, one per line
kr-record <known reds> <record answers>
                       mark the files main-check answered green or red checked; print the ones it could not answer
kr-rerun <known reds> <log> <test file>...
                       after a finished rerun on main: drop what passed, mark the files checked, add the reds
kr-main-reds <known reds> <record answers>
                       the reds main owns: a red whose file main-check ran green is not one
known-flaky <flakes> <gates dir> <gate> <cut day> [<test file>...]
                       move `<gate>.new` ids flakes.txt recorded since the cut day to `<gate>.flaky` and `<gate>.known`
triage-new <gates dir> <gate>
                       write `<gate>.new`: the `<gate>.failing` ids `reds.main` does not hold
triage-rerun <gates dir> <gate> <rerun exit code> [<the line's test file>...]
                       read `<gate>-rerun.log`: what failed again stays in `<gate>.new`, the rest goes to `<gate>.flaky`;
                       what failed alone on one host and passed on the next goes to `<gate>.hostred`, or stays new and is
                       printed when its file is one the line changed
triage-flakes <gates dir> <gate> <flakes> <time> <line branches>
                       append one flakes.txt row per `<gate>.flaky` id, marked `line=known:…` when it was not rerun
triage-verdict <gates dir> <gate> <strict 0|1>
                       print the notes of a gate triage passes; exit 1 when it does not pass
triage-skip <gates dir>
                       the first red static step (typecheck, lint) the host did not kill, or nothing: no test red reruns
host-death <step> <gates dir>
                       exit 0 when that step's exit code says the host ended it (137, 143, or 71: no room to start a child),
                       4 when the step failed on its own, whatever its log prints; any other code is no answer
host-retry-steps <gates dir>
                       the red steps the host killed and no deadline stopped: each one is retried once
host-verdict <step> <why> <gates dir>
                       after that retry: exit 0 when the step passed, else 1; a second host kill writes `<step>.host`
static-shadow-steps <gates dir>
                       the red static steps the host did not kill: M3's comparison is asked about each one
static-shadow-record <step> <rc> <gates dir> <time>
                       log `<step>.m3.log`'s answer: `<step>.m3.rc`, its first line in `<step>.m3` and select.note, the whole in static-shadow.log
map-age-note <clone> <test map dir> <stale commits>
                       the verdict's note on a test map with no sha, a sha the clone lacks, or one more than the stale count behind origin/main
record-answer <test map dir> <base> <clone> <gates dir> <file>...
                       one `<green|red|unknown> <file>` line per red file from main-check's record; the tree's own guards go to `own-guards.txt`
select-files <gates dir> <file max seconds> <tree guards list> [<re-gate test file>...]
                       the files a `Selected` select.json runs, with the tree guards it did not add and the re-gate's unit files; writes select.note; exit 1 when the selector refused
select-reason <gates dir>
                       why the selector refused: its reason and first three paths, `selector-failed` for an answer it could not read
shard-work <results.json> <workers> <file>...
                       the seconds the files take (3 s for a file with none) and 2 s to start each, over the workers that run them
cache-hits <cache plan>
                       the hits of the plan's last line, 0 for one it cannot read
reuse <gates dir>
                       the verdict line's `reused N of M checks (…)`: typecheck packages, static steps, test files and system files
listed-files <vitest list json> <root>
                       the listed files relative to the root; exit 1 when it lists none
carry-change-ids <base> <original tip> [branch]
                       in the rebased clone: give each commit base..HEAD its original's jj change id, append the branch's
                       LAND_WORK_ITEMS ids as `Work-Item:` to each commit that names no work (WH25), print the tip to stage
rebase-resolve <classify.ts> <merge-tool.ts> <budget file>...
                       at a stopped rebase: resolve each conflict as classify.ts names it, print REGEN=1/BUDGETS=1; exit 1 when one stays
clean-checkout
                       after a checkout (gate, main rerun, main-check): git clean, then drop each directory under apps, packages or
                       plugins that git tracks no file in; print STALE_PKGDIR with their names
derived-owned <gates dir>
                       exit 0 when the only red steps are the generated output derived_fix repairs, else 1
derived-commit <start epoch seconds>
                       commit what the derived repair changed and print its note (`; derived …`)
derived-rerun-files <gates dir>
                       the files tests.new names, once each: the reds derived_fix reruns
red-line <gate> <gates dir>
                       the one line a refusal names that red step by
host-times <gates dir> <results.json> <kept times dir> <max seconds>
                       price every unit file by its own runs on this host (`host-times.json`, in the shape of results.json) and
                       name those three or more runs here put over the max seconds in `host-slow.files`: `<file> <seconds> <runs>`
keep-times <gates dir> <shard hosts file>
                       one `<file> <milliseconds> <blob>` row per green unit file this gate ran on this host, tab-separated
budget-slow <results.json> <max seconds> <gates dir> <test file>...
                       print the files recorded at most that long; write the others to `slow.files`
budget-full <results.json> <gates dir> <guards file> <budget> <max files> <overhead> <unknown cost> <changed> <file>...
                       print what a bounded gate runs; write `deferred.full` and `deferred.unknown`
budget-note <gates dir> <unknown cost> <budget>
                       the `; untested N …` clause of a bounded gate, or an empty line
floor-split <gates dir> <guards> <changed> <test file>...
                       write `floor.files` (the guards and the line's tests among them) and `extra.files`
red-first <gates dir> <gate logs> <results.json> <count>
                       move the files most likely red (near a changed path, or red in earlier gates) to the front of
                       `floor.files` and print them in order; every file still runs
triage-early <gates dir>
                       exit 0 when the floor's own triage may refuse the line while the rest still runs: a red new to main that
                       failed again alone on two hosts and reads no generated file; else 1 (`LAND_EARLY_TRIAGE=0` skips it)
```

## The post-merge backstop (X1)

X1 moves only checks whose red M1 can scope by dependency: the single moved-check plan is
`src/post-merge-plan.ts` (one family at a time). Its only check today, the feature-map test, is also a tree guard, so every
landing still runs it before the push and this job is a second net. The job
reuses main-check's complete unit reds (`<fleet>/known-reds.txt`), subtracts the system baseline
(`<fleet>/main-system/reds.txt`), and reads M1's base-status inputs (`<state>/base-status/<sha>.json`). A red file whose
inputs are unknown is skipped with its reason rather than moved.

The consumer tick starts `landq.sh post-merge` (`src/post-merge.ts`, `src/post-merge-plan.ts`); the job is
`post_merge=shadow` by default: it confirms the culprit on its parent (green) and itself (red) from main-check's
recorded runs, logs `post-merge (shadow): would revert <culprit> on <tip> for <check>` to `<fleet>/land-queue.log`
and `<fleet>/post-merge.log`, and records the escape in `<state>/post-merge.jsonl` without calling a revert. A later
commit touching the culprit's files blocks the revert, names the rotating owner (`main_check_leads`, else
`main-check`) and says to hold dispatch for the check's inputs; a revert is never forced. `post_merge=revert` calls
the conditional revert (worktree revert, moved checks on the reverted tip, `publish.ts`) and halts when the daily
red-tree-minutes cap (`LANDQ_POST_MERGE_RED_MINUTES`, default 30) is reached; `post_merge=off` disables the tick.
`tooling/land-queue/report.ts` reads the ledger into `postMerge.escaped/reverted/blocked/escapedPer100Landings`.

## Tests

`pnpm exec vitest run plugins/integration-queue` (77): the exposure test pins all four tool ids; the post-merge suite (`test/post-merge.test.ts`) pins the scoped selection, bisection, shadow logging, the blocked-revert hold and the revert-mode ledger; the system tests drive a
real `jj` repository and the real runs engine — two threads land in order with `batchSize: 1` (the second's check sees the
first's file, and `startedAt` of the second follows `settledAt` of the first), a conflicted thread parks with
`notre integrations enqueue` in its thread while a clean sibling lands, a failing check refuses the landing with a `failed`
receipt and an unchanged base, a queued entry survives a restart and lands on the next boot, and a queued entry can be
cancelled once. The batch suite (`test/batch.system.test.ts`) gates with a real check command that is red when one
entry's file is in the stack: a green batch of four lands in one gate run on a stack that leaves no bookmark behind, a
failed batch is bisected to its culprit in three gate runs with the other three landed, a conflicting entry is taken out
and landed alone afterwards, and `batchSize: 1` behaves exactly like the old queue. The gate's cache suite
(`test/gate-consults-cache.test.ts`) counts `checks.run` through a contribution: a pass a trusted key signed for the
stacked tree skips the run and the entry lands with `cached from m1`, while a pass for another tree, a stranger's key or
a stack that reports no tree still run the checks. The host-lock suite (`test/host-lock.system.test.ts`) drives two
kernels with their own queue database and their own repository against one lock path: neither stages while the other
holds it, a holder that dies mid-stage frees the path for the one waiting (and both leave the file alone), and a path
that cannot be taken refuses the entry instead of landing it. The timeout-gate suite
(`test/timeout-gate.system.test.ts`) prints real Vitest reporter text from a `/bin/sh` check: a watchdog-only red lands
after one isolated rerun that both receipts agree is the same candidate, while a mixed red, a run the watchdog killed,
a rerun that is red too and a rerun on another revision all refuse — the last two naming the original receipt — and a
batch of four whose red no receipt proves is still bisected with no rerun recorded. The remote suite (`test/remote.system.test.ts`) drives a real bare
origin: a landed batch reaches it, a base that moved before the stack is fetched and landed on top of, a base that moved
while the gate ran keeps the competing tip because the stack is re-stacked and re-gated instead of published, and a push
the remote refuses withholds the landing and names the `jj git push` that publishes it. Two cases pair publication on and
off on the same timed landing: with `remote.push` on, the remote's base moves to the exact commit the local base moved to,
carries the landed file and touches no other ref, and the receipt the landing was decided on passed the check that looked
for that file; with `push: false`, the entry still settles `landed` with a recorded landing phase and every remote ref
stays where it was.

The guards were broken once each to prove the tests bite: dropping the unique index and the `NOT EXISTS` makes the second
thread refuse (two claims of one target), skipping the rebase makes its check find no `a.txt` (refused), and returning
`passed` from `checks` lets the failing check land. The landing-phase proof was broken too: publishing the same landing
with `remote.push` off leaves the local base moved and `phases.push` recorded while the remote-tip assertion goes red,
which is the difference between a timed landing and a published one.

## Limits

1. `integrations.watch` is in-process: another process's changes are not pushed (its own watchers are), so a UI watching
   a queue served by another process re-reads with `integrations.list`. `goals.watch` has the same boundary.
2. A check that writes an untracked file changes the workspace revision between the rebase and the landing, so
   `checks.done` reports the receipt stale and the landing is refused. Declare read-only checks (typecheck, lint, test
   in a clean tree) for the queue.
3. Only `workspaces.integrate` moved behind the queue. `reviews.accept` (with `integrate`) and the backlog's item flow
   still integrate immediately; routing them through the queue is open work
   ([plans/14-gap-audit.md](../../plans/14-gap-audit.md) row 5.6).
4. One target is one `project#base` pair: two bases of the same project (a release branch next to `main`) land in
   parallel, on purpose.
5. `hostLockPath` orders the landers that name it, on one host, and nothing else: another tool that pushes to the same
   base, or a coordinator landing on a second host, is outside what one file can see. It also never infers liveness from
   a PID — `flock` owns that — so nothing must delete the file, and an operator who removes it while a landing holds it
   lets a second lander in.
