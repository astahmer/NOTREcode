---
work: plan
id: wsbknds7
workstream: rcjhw814
short: Backends
audience: internal
---

# Workstream backends: the Markdown files and a tracker at once (WH28)

Mechanical plan for the tracker adapters [work-hierarchy.md](work-hierarchy.md) WH28 decided (owner, 2026-12-07:
"several at once, e.g. .md AND Linear"). Research and council:
[research/workstream-backends-2026-12-07.md](../../research/workstream-backends-2026-12-07.md). B1 is built and
queued for the lander (`l-ws-backend-b1`), B2 and B3 are built, and B4–B9 wait on the sync engine (below) and on the
decisions, every one of which is now answered at the end of this plan. The lead parked it on 2026-12-07 after the keeper
landed.

Fixed by WH28: the work files are the one source of truth; a tracker is a projection with per-field ownership. The repo
owns title, checklist and status (status comes from landed trailers). The tracker owns assignee, priority and comments.
A tracker edit to a repo-owned field becomes a proposed change to the work file, never an overwrite. Deletions are
tombstones. The sync runs from main after landing.

Owner decision 1 (2026-12-12): GitHub Issues first, on the repository `astahmer/NOTREcode` (the repository was renamed, and
those capitals are part of its name), and the adapter reuses what it can from `plugins/backlog/src/trackers/github.ts`
instead of duplicating its `gh` plumbing. B9 is therefore the first adapter, before B5.

Owner decision 2 (2026-12-12): one workstream per repository, the tree's root, so the hierarchy maps one way: a phase
becomes a milestone, a plan becomes an issue, and a task becomes a task-list item in its plan's issue body. There is no
`ws:` label because the repository is the workstream; a milestone is flat and an issue carries one, so a phase owns its
milestone and a plan its issue, never the other way round. Every node and item keeps the `^id` it already has in the
markdown, and that id, not a title, is what a link follows through renames and moves.

Owner decision 3 (2026-12-12): polling a tracker and following a link through renames and moves are the sync engine's
job, not a GitHub adapter's. The engine is the domain-free core in `packages/outside-sync`: a reconcile pass over entities with
fields whose owner is declared as data, a link row per entity carrying the agreed base values, an intent outbox, the
proposals waiting for a person, and one state row (scanned commit, cursor) per binding, driven by each consumer as its
own run. It is built on the unlanded engine line (`l-r75-sync`, refused by the lander over a `VISION.md` edit) and is not
on main yet, so each slice that needs it names the engine slice it waits for; nothing here grows a timer, an event table
or a second sync loop while it waits.

## Slices (in order; each lands alone, failing-first test first)

| #        | Slice                                 | Files                                                                                     | Schemas                                                                                                                                                                                                                                                                                                                                                                                                          | Failing-first test                                                                                                                                                                                          |
| -------- | ------------------------------------- | ----------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| B1 ✓ 2026-12-12 | The backend seam: operations, no adapter | `plugins/workstream/src/backend.ts` (new), `contracts.ts`, `plugin.ts`                     | `WorkBackend` (`id`, `kind: 'linear' \| 'github'`), `Projection { nodeId, title, checklist[{ id, text, checked }], status: 'open' \| 'partial' \| 'done' \| 'reverted' }`, `RemoteState { remoteId, url, assignee: NullOr, priority: NullOr, title, checklistText }`; ops `workstream.backends` (query), `workstream.sync` (mutation, `dryRun` default true) | `test/backend.test.ts`: an in-memory backend registered as a contribution gets one `Projection` per node changed in `from..to`; `dryRun` writes nothing and lists the calls it would make                       |
| B2 ✓ 2026-12-12 | The link in front matter (owner decision 2) | `markdown.ts` (front matter `links`), `check.ts` (rule `bad-link`)                     | `links: Schema.optionalKey(Schema.Struct({ linear: optionalKey({ team: String, issue: String, id: NullOr(String) }), github: optionalKey({ repo: String, number: Int, id: NullOr(String) }) }))`, read from an indented two-level `links:` block; `id` is the tracker's immutable id, null until someone writes it and a `bad-link` error meanwhile; `repo` is `astahmer/NOTREcode`, and `number` is the milestone on a phase and the issue on a plan (a task is a line in its plan's issue and carries no link)                          | `test/check.test.ts`: a link with no `id`, or two nodes linking one issue, are `bad-link` errors; `recap.test.ts`: a linked file still decodes and recaps the same                                              |
| B3 ✓ 2026-12-12 | Repo → tracker projection, pure (owner decision 2) | `projection.ts` (new)                                                         | `ProjectionDiff { create[], update[{ remoteId, fields }], tombstone[] }` from (work files at `to`, recap, `RemoteState[]`, last-synced hashes): one `create` per phase and plan with the title, checklist and folded status; an `update` names the remote id and only the repo-owned fields that moved since the last sync and that the tracker still agrees on; a `tombstone` names a node the files no longer hold, never a delete; a field the tracker owns is never in a `fields` | `test/projection.test.ts`: unchanged node → no call; title edited in the file → one update; node removed → tombstone, never delete; a field the tracker owns (assignee) is never in an update                |
| B4 ○ engine: storage | Sync state outside main, on the sync engine (owner decisions 3 and 4) | the engine's tables through `packages/outside-sync` (prefix `workstream`), `plugin.ts` (`migrate`); no `sync-state.ts` | the engine's `sync_link` (`binding`, `local_id`, `remote_id`, `remote_version`, `base`, `promoted`), `sync_proposal`, `sync_outbox` and `sync_state` (`scanned_commit`, `cursor`, `label`, `last_run_at`), installed by the workstream plugin's own `migrate`; the hash B3 compares is derived from the link's base, never a second column | `test/sync-state.test.ts`: a second sync of the same tip makes no call (echo suppression from the base); the link survives a work file renamed on disk because it is keyed on the `^id`, and a base written by the bot is not read back as a person's edit. Prerequisite: the engine's storage slice (`packages/outside-sync` store and its prefixed migrations) |
| B5 ✗ rejected 2026-12-26 | Linear adapter                        | `plugins/workstream-linear/` (new plugin, off by default)                                 | Linear GraphQL responses decoded once (`Issue { id, identifier, title, description, state { type }, assignee, priority, updatedAt }`); token as `secret:LINEAR_API_KEY`                                                                                                                                                                                                                                          | `test/linear.test.ts` against a loopback HTTP fixture (recorded responses, no network): create, update, archive; a 429 waits; a 401 names the secret to set                                                |
| B6 ○ engine: proposals | Tracker → repo intake, on the sync engine (owner decisions 3, 5 and 6) | `intake.ts` (the `proposals:` front-matter block and the revision it builds), the engine's pass, and the trigger that starts it every 10 minutes; no timer and no event table of its own | the engine's `sync_proposal` row (`local_id`, `remote_id`, `field`, `from`, `to`, `remote_version`, `state`, `generation`, `decided_by`) is the intake record; a person or the lead accepts one and it becomes the work file's `proposals:` block in front matter plus one revision with a `Proposal: <id>` trailer, author `notre-sync <sync@notrecode.local>`; idempotent by the engine's `(binding, remote_version)` and generation | `test/intake.test.ts`: a title edited in the tracker yields one proposed work-file change, the same event twice yields it once, an assignee change yields none (tracker-owned). Prerequisite: the engine's proposal slice and its dry-run pass (P1); polling is the trigger calling that pass in 10-minute batches |
| B7 ○ after B6 | Tracker-created issue → intake stub   | `intake.ts`, `markdown.ts` (id allocation)                                                | `Stub { remoteId, title, target: plan id }`                                                                                                                                                                                                                                                                                                                                                                       | `test/intake.test.ts`: an issue with no link gets one stub item with a new `^id` and a `links` entry; a retry finds the same stub                                                                           |
| B8 ○ engine: run kind | Run from main after landing, on the sync engine (owner decisions 3 and 7) | `plugins/integration-queue` observer starting the engine's pass as a run, `README.md`    | no state of its own: one engine pass per window, keyed by the binding, and its scanned commit is the engine's `sync_state`                                                                                                                                                                                                                                                                                        | `test/after-land.test.ts`: a pushed landing with a `Work-Done` trailer calls the engine's pass once for the window; with no backend configured it calls nothing, and a failed pass warns without blocking. Prerequisite: the engine's pass as a run kind (W1) with its exclusive key |
| B9 ○ next: decisions 1, 2 and 8 | GitHub Issues adapter (writes the links) | `plugins/workstream-github/` (new, off by default), `plugins/backlog/src/trackers/github.ts` (reused) | REST `Issue { node_id, number, title, body, state, assignees, labels, updated_at }` and `Milestone { node_id, number, title, state }`; checklist as task-list Markdown in the body; token as `secret:GITHUB_SYNC_TOKEN` (the target is a fine-grained token scoped to this repository's issues read and write; the alias holds the owner's token until a scoped one is swapped in, since GitHub has no API to mint one) | same shape as B5 against a loopback fixture, plus: the adapter writes `links` itself, in its own revision, idempotent for a tip already linked, and a dry run names the component each call would take (an issue, a milestone) |

Every operation exists on every channel (`exposeTools` in `plugin.ts`), each mutation says it runs only when the user
asked, and `workstream.sync` without `dryRun: false` previews only (golden rule 17). The only writer of `links` is the
sync bot, in its own revision, queued for the lander like any other line (decision 2), and a failed run warns and retries
on the next batch instead of blocking (decision 7).

## Found beside this plan

- [x] The first deploy needs NOTREcode's own state store, `notrecode-state` ^wst9bd2r
      A person runs
      `node --run state -- bootstrap notrecode-state --profile <profile>` in `apps/work-service` once, before the
      first plan. Read in the installed source: with a name, Alchemy makes that Worker and two secrets named after it and
      leaves the account's default store alone; without one it acts on the default store, so the command refuses a
      missing or misspelled name. `teardown` with the same name undoes it. Done 2026-12-27: the bootstrap ran, the
      default store read the same before and after, and a second `plan` after the first deploy changes nothing.
- [x] Export the list and restore it once, before real work goes in (ask `0mt5rd42`) ^x3vqwk2m
      The whole list read out, written
      back into an empty workspace, and the rows compared. Built: `node --run backup -- export|restore <file>` in
      `apps/work-service`, compared row by row in workerd with invented items. A restore gives access to the maintainer
      who restores and to nobody else. The full restore is proven in workerd with
      invented items only, not on the live service. Done there 2026-12-27: one export of the empty workspace, and a
      restore of another workspace's backup that was refused and wrote nothing.
- [ ] Share picked work with contributors, through a small service of our own ^k4synca7
      They pick from the same work the owner uses (ask `ehmyszb2`; the first ask was `htg0mt0z`). Linear is rejected, see
      below. The owner chose the service on 2026-12-26. Built and tested:
      `apps/work-service` is the Worker, tested in workerd with invented items. Its host name, its workspace name and
      its setup code are read from the deploy configuration, so no deployment's values are written here.
      Prepared: `apps/work-service/alchemy.run.ts` (the Worker, the object, a per-address throttle in front
      of it, a CPU limit that fits the largest publish, the DNS check, no workers.dev address), the plan and deploy scripts, and README › Deploy
      with the cost of a flood and the way back. What it holds has ceilings and proofs: five claims an item,
      five items a contributor holds at once, a hundred people, a hundred open invitations, five computers a person, 2000
      items and 8000 characters of text. A person adds and ends their own computers, a maintainer sees who is in, each
      refusal is said in words a person can act on, and the proofs are tests in `apps/work-service/test` and
      `packages/work-service-contract/test`. The first page that shows this list draws its text as a text node, with a
      test, before anyone reads it there. The first deploy ran on 2026-12-27 (see `wst9bd2r`). An outside review of the Worker
      is still pending.
- [x] The backlog's Linear source reads one page of 250 issues and still calls the read complete, so a team with more
      issues gets wrong "no longer on Linear" flags (`plugins/backlog/src/trackers/linear.ts`; read in the code, not
      run). It waits because no Linear team is linked today; it starts before the first one is (ask `htg0mt0z`). Built 2026-12-26: every page is read, up to
      10,000 issues, and only a whole read counts an issue as gone (`plugins/backlog/test/linear-sync.test.ts`). ^n7pg25wk
- [x] Sending to a linked tracker is off until a person switches it on. Built 2026-12-26: a source sends only when it
      says `push: true` (`plugins/backlog/src/sync.ts`, `plugins/backlog/test/linear-sync.test.ts`; ask `htg0mt0z`). ^p5hdf8tw
- [ ] The slice table still says "next" for B9, although `plugins/workstream-github` is on main. It waits for whoever
      takes the next slice: read what B9 left open, then correct the row. ^b9rwst4e
- [ ] Moving a thread to another installation can leave a message behind: `hosting.export` reads the messages before it
      saves the fence (`plugins/federation/src/plugin.ts`), so one written in between stays on the old host. The test
      "the move fences before it reads the thread" pauses after both steps, so it stays green. Read in the code, not
      run. It waits for whoever owns thread moves, apart from the shared-task work it was found beside (ask `htg0mt0z`);
      they start with a test that writes between the two steps and fails. ^t6hnw3ec
- [x] A task's thread, shared from the task: start or link it, invite people with today's roles, see who is in it
      (section "A shared task and its threads"; ask `ehmyszb2`). No online service. Built 2026-12-27: the task's sheet
      lists its threads and starts, links, shares (an icon named "Share this thread…", on the owner's review) and unlinks
      them (`plugins/workstream/src/ui/work-threads.ts`, `plugins/workstream/test/work-threads.system.test.ts`, and the
      picker's `packages/web-plugin/src/thread-picker.kit.ts`). On main 2026-12-27: f4ca0baf, gate green at 12:44. ^rm4x7dqa
- [x] No commit can close an item of this plan by its id: `workstream.check` and the board know none of this file's items,
      so a `Work-Done:` naming one is an `unknown-id` error, and only landing proves the work (found 2026-12-27 while
      closing ^rm4x7dqa; the front matter matches a plan the reader does read). Fixed 2026-12-27. The reader takes the final id
      of a wrapped item (`plugins/workstream/test/board.test.ts` and `plugins/workstream/test/check.test.ts`). ^wbrd7xk2
- [ ] A shared task's branch pushes by itself: secret scan first, own unpushed commits rebased on top of the others', never
      a forced push, stop on a conflict (ask `ehmyszb2`). It starts after ^rm4x7dqa, and after an answer to the open
      point "Whom a commit credits" below. ^c7wd3hsn
- [ ] The summary a person approves, and Continue from the last pushed commit (ask `ehmyszb2`). It starts after
      ^c7wd3hsn. ^v5kn8tqe
- [ ] The service knows several people on one task, whether their threads run, takeovers and the exact commit handed in,
      with the check before landing (ask `ehmyszb2`). Not built: no commit of this repository carries it, and every
      `apps/work-service` commit is the one-holder slice (checked 2026-12-27, `jj log` over all revisions), so the
      earlier "built and tested locally only" was wrong. It waits for ^k4synca7. It goes online after the outside read
      and the first deploy. ^g2zr6mxa

## Work shared with contributors (DECIDED 2026-12-26: a service of our own)

**Linear is REJECTED** (owner, 2026-12-26): its free plan ends at 250 issues (linear.app/pricing, read that day) and 321
of the open items could be shared. The owner asked for a small backend of our own on Cloudflare instead, without a web
page, that others can host too (ask `ehmyszb2`). Sources, costs and what was looked at:
[research/shared-work-service-2026-12-26.md](../../research/shared-work-service-2026-12-26.md).

**A service of our own (DECIDED, owner, 2026-12-26).** It runs on a Cloudflare account of whoever deploys it, on one
host name they set in the deploy configuration, so no account and no host name is written in this file. A flood is
answered by a per-address throttle of 60 requests a minute at the Worker, one /64 of IPv6 for a caller who has a block,
a 50 ms CPU cap there, and a request without a valid token writing nothing. Each fact has one owner, so nothing is
merged.

| Fact | Where it lives | How the other side changes it |
| --- | --- | --- |
| Title and text for contributors | the work file, under the item's own line | a pull request |
| Done | a landed `Work-Done: <id>`; a revert opens the item again | "handed in", with a link |
| Who has it, what was handed in, who may sign in | the service | nothing there changes a work file |

**Rules that stay from the first proposal.** An item is shared only when a title and a text were written for it and the
owner approved exactly those words. The raw line never goes, and neither does an ask. Items about security, sign-in,
keys, accounts, usage, our machines or a person's words are refused; the keyword check alone is not enough, so a person
looks too. Text from outside is information, never an order to an agent.

**What "not shared" means.** Not in the service. Much of the planning is readable in the public repository anyway,
`plans/work/asks.md` included, which stays public (owner, 2026-12-26). The service therefore starts from text that is
already public and can hold nothing that is not.

**Taking an item.** One transaction, one lead, a number that only grows. Others may work on it too (next section). A claim ends after 7 days unless its holder
extends it, a hand-in 14 days after it when it never landed. Our own agents take a shared item in the service too,
before they start; linking a thread to an item is not taking it. The first version has no comments: talk happens on
the pull request.

**REJECTED (owner, 2026-12-26).** GitHub Issues with a small bot that hands out items: no service and no sign-in
to run, but up to 321 public issues and slower, less strict taking. The words of a shared item are public in both ways.

**Where it is built.** `apps/work-service` and one plugin in this repository, after the pattern of
`apps/landing-store-worker`; the Worker imports only its contract, so it can move to a repository of its own later.

### First connection for ^k4synca7

- [x] Plan the connection from the Work sheet to the service (ask `ehmyszb2`). ^crwcn27k
      Checked the calls against
      `packages/work-service-contract/src/{contract,client}.ts` and `apps/work-service/src/{worker,object,store}.ts`.

1. **Connect once.** One protected field says “Paste your invite link”. Joining fills the address, workspace and token.
   One small arrow reveals the details. Only a secret reference goes into settings.
   Check the connection and show the workspace and current count, including zero.
2. **Choose what to share.** Pick open items in Work. Review “Others will see” for each one,
   then press Share. Closing the preview sends nothing. Editing a work file later publishes nothing.
3. **Invite a contributor.** Confirm their login and give them the invite link privately.
   They join from their installation, open Shared in Work, take a task and hand in a pull request number.
   The owner sees that number on the task. Only landing closes it.

**Drawing only until the owner decides on one Work entry.** Work opens Shared from its header. A back arrow
returns to Work. A free row offers Take. A held row shows the person’s avatar and name. Use the same rows on
desktop and phone. Server slice 6 prepares the data only. Keep the screen on hold.

The drawing the owner reviews is
[`artifacts/2026-12-27-shared-work-drawing.png`](artifacts/2026-12-27-shared-work-drawing.png), desktop 1440 and phone
390 side by side: a tick means done in the lists, a checkbox means chosen under Choose tasks, “Others will see” names
the project rather than an item id, and the invite field carries a link icon while Join carries none.

**Reuse what exists.** The Worker already handles membership, whole-list replacement, claims and hand-in.
`apps/work-service/src/backup-main.ts` uses `makeWorkService` outside tests. The Work sheet in
`plugins/workstream/src/ui/work.ts` reads the local board. The Tasks panel in `plugins/task-collab/src/ui/tasks.ts`
reads backlog contributions and receipts. Keep those separate. Add the client to `plugins/shared-work/package.json`.
Register the following Schema operations in `plugins/shared-work/src/plugin.ts` under `sharedWork.*`. Expose each once for CLI,
agents and web commands. Keep approval with the person. Use scratch installations and the Worker fixture from
`apps/work-service/test/worker.system.test.ts` throughout. Paths below are relative to `plugins/shared-work` (the plugin moved out of `plugins/workstream`).

- [x] Connect and list (fleet e8bebb8b63bd1826, ask `ehmyszb2`). ^crw27a1x
- [x] Preview picked work (fleet 012372b54434f724, ask `ehmyszb2`). ^crw27a2x
- [x] Share approved text (fleet 3bdfe311ab54317c and b0cb26c56fcf1898, ask `ehmyszb2`). ^crw27a3x
- [x] Invite and join (fleet 502d029fd6cd1a68 and 387100fb644ef2be, ask `ehmyszb2`). ^crw27a4x
- [x] Take and hand in (fleet 3f471151b25533c6, ask `ehmyszb2`). ^crw27a5x
- [x] Prepare shared rows for the Work sheet on the server (fleet 225af30713b1e49d, ask `ehmyszb2`). ^crw27a7x
- [ ] Build the Work sheet and protected field after the owner decides on one Work entry. Expose Invite and Join only with the field provider (ask `ehmyszb2`). ^crw27a6x
- [x] Rebase shared work onto the landed work service and refresh public discovery (ask `ehmyszb2`). Fleet runs `5089ad85f27277e6` and `25fb3525fd618e63` regenerated the lists and verified the seven commands on `f15e9ed2cd81`. ^shwrkb29
- [ ] Shared work plugin (`plugins/shared-work`): the plugin and its nine `sharedWork.*` operations are built and a person can switch it off alone. What remains is its item in the `workstream.item` slot, which calls `sharedWork.*` while `plugins/workstream` names none of its ids; it waits for the line that holds that slot. Proof: with shared-work off the sheet opens and works, with no empty row and no dead button. ^shwpkgn2
- [ ] Test `sharedWork.preview` with tasks picked while no program answers. It waits there for a fresh board read on purpose, so nobody approves outdated text; `packages/runtime/test/reads-without-programs.test.ts` covers only the empty selection. The test states what a person sees during the wait, and that an outdated text is never offered for approval. Waits for the handover of the shared-work line. ^shprvwt1

| Slice | Write this failing test first | Implement and stop when it passes |
| --- | --- | --- |
| 1. Connect and list | `test/shared.system.test.ts` connects, restarts and reads an empty list. A failed replacement leaves the first connection usable. | In `plugins/shared-work/src/client.ts`, resolve the alias on the host, call `makeWorkService` at the origin plus `/workspaces/<workspace>` and verify with `list()`. Save only the address, workspace and reference in installation settings. Disconnect clears them. Local Work still opens offline. |
| 2. Preview | `plugins/shared-work/test/shared-preview.test.ts` selects two open ids beside an ask, a closed item and a private note. Assert the exact output and zero writes. | In `src/preview.ts` read explicit `Public title:` and `Public text:` fields from each board row's `body` (`workstream.board`, `changelog: false`). Apply the exclusions above, reject missing fields and duplicate ids, and show only id, title and text. Start with nothing selected. |
| 3. Share | Extend `shared.system.test.ts`. Assert agent calls to Share, Invite and Disconnect are refused. Seed A, preview B, change B before approval. Nothing changes remotely. Repeat with a concurrent publish. Fresh approval leaves A and B. | In `plugins/shared-work/src/client.ts` merge by id into the full remote list, preserving untouched public fields. Bind approval to the destination, version and exact preview. Rebuild and compare on Share. Send `Publish` with that version as `replaces`. On mismatch or `Moved`, reopen review. Only a person may press Share, Invite or Disconnect. Agents can prepare previews only. |
| 4. Invite and join | In the same fixture a second installation joins once, restarts and lists B. Reusing the invitation fails. Check logs, traces, command results and test output for both secrets without printing either. | Map invite to `Invite` with contributor role. Show the invitation and token once each in their protected field only. Join calls `Join`, stores the returned token in the host secret store and reuses slice 1. Ordinary results show identity and expiry where applicable. |
| 5. Take and hand in | Race two members for B, retry the winner's request, reject a stale claim and PR zero, then read the winning PR from the owner's list. | Map take to `Take` with one operation id per attempt, reused on retry. Show `Held` and refresh on refusal. Pass the granted epoch, item id and claim number to `HandIn` with a positive integer. Keep hand-in distinct from done. |
| 6. Work sheet | `test/shared-work.system.test.ts` drives both roles on desktop and phone, renders literal markup as text and compares results with CLI and agent calls. | Bind `src/ui/work.ts` to those commands. Show Shared independently of local rows, including on an installation without local work files. Show holder, expiry and PR. Capture both sizes and CLI output. |

Keep completion separate. A later `PublishDone` needs the complete landed id set including reversions. Never
infer it from a filtered board or from a hand-in. Multiple collaborators follow in ^g2zr6mxa.

## A shared task and its threads (DECIDED 2026-12-26: together in one thread, in your own, or continue)

**The owner's answers (2026-12-26, ask `ehmyszb2`).** On the shape: "i guess what you describe is nice but we rly do have
a multiplayer plugin right now that already lets us have multiple people gang prompt in the same thread on someone's
machine etc. im saying we can have this integrated with the task system. and yeah what you describe can also be nice (A
Continue action lets a collaborator pick up from your last pushed commit + the last summary you approved, when your
machine is off.) we need a mix of that i guess." On pushing: "automatic push are fine; if anyone else contributed on the
same branch then we just gotta rebase on top of it i mean just like the usual".

| Decision | Status |
| --- | --- |
| Three normal ways to work on a task, freely mixed: together in its thread on the lead's computer; in a thread of your own linked to it; Continue when the lead's computer is off | DECIDED (owner) |
| Sharing a task's thread uses the members, invitations, presence and drafts that exist; no second sharing or rights system | DECIDED (owner: "integrated with the task system") |
| The task's lead invites people with a role, and a role that may prompt today may prompt there. Approving stays with whoever may approve in that thread today | PREFERRED (the orchestrator's reading, not the owner's words) |
| Listing a task, taking it or linking a thread to it gives nobody access to a thread | DECIDED (orchestrator) |
| A shared task's branch may push by itself | DECIDED (owner) |
| It is on once the lead shares the task, with a switch to turn it off, and never for other work | PREFERRED (the orchestrator's reading, not the owner's words) |
| Several people on one branch: fetch, rebase your own unpushed commits on top, push normally | DECIDED (owner) |
| A hand-in names one exact commit, because a shared branch no longer tells people apart | PREFERRED (follows from the row above) |

**Pushing.** At each stop, and every 20 minutes of a long turn when nothing has to be rebased, so files never move under a
running agent. Every new commit is scanned for secrets first and a finding blocks the push. The task says that the branch
is public. The fetched tip must be an ancestor of what is pushed, so nobody's commits are replaced. A conflict undoes the
rebase, pushes nothing, stops pushing by itself for that task and tells the person which files.

**Whom a commit credits (OPEN).** When somebody else prompts in the lead's thread, the commit carries only the lead's git
identity. Until this is decided it stays so, and nobody else's name or address is added to a public commit. It goes
through `ask-rephrased` before pushing by itself starts.

**Continue.** A new thread on the coworker's own computer, from a named commit, with the summary marked as another
person's text and not as orders. The thread itself cannot be read while its computer is off, and the task says so.

**Giving a task to somebody else.** Nobody's thread runs it, or the lead's is idle for an hour: any trusted person, at once.
Working or waiting: they ask the lead. The maintainer always can. It changes who leads, not who may read or prompt in a
thread; it stops no run and deletes no branch.

**Late work.** The check before landing is green only when the claim is still the current one and the branch's tip is the
commit that was handed in. Any later push turns it red until the lead hands in again; a takeover voids the old hand-in.

**What each part gets.** `workstream`: starting, linking and listing a task's threads, the switch. `web-plugin`: the row of
faces that `presence` draws today. `workspace`: fetch, rebase, scan and push. `handoff`: Continue. The service: lead,
takeovers, states, hand-ins. `members`, `invites` and `team` stay as they are; `team` is the list of trusted people.

**REJECTED.** A separate reader for shared tasks, one branch per person as a rule, and "nobody prompts in another person's
thread by default" (all from the first proposal).

**To confirm once something is online (unknown today).** Cloudflare's own processor count per request (the measured
5.0 ms for a request the Worker answers alone was our own Linux count), whether the per-address throttle holds an
unwanted flood in practice, and that the custom domain leaves the zone's wildcard and every other name alone.

## Stop and ask (every one answered 2026-12-12; the answer is the decision)

1. **Answered (owner):** GitHub Issues comes first, for the repository `astahmer/NOTREcode`. Linear was to be the second
   adapter; the owner rejected it on 2026-12-26 (above).
2. **Answered (council, 3/3):** the sync bot writes `links` and nothing else does, in its own revision, idempotent for a
   tip it already linked, and queued for the lander like any other line; an agent never edits a link.
3. **Answered (owner; council change folded in):** one workstream per repository, the tree's root, so a phase becomes a
   milestone, a plan becomes an issue and a task becomes a task-list item in its plan's issue body. No `ws:` label,
   because the repository is the workstream, and no workstream object in the tracker: the council's label idea assumed
   several workstreams per tracker, which is not the shape we build.
4. **Answered (council 3/3; owner):** the state is the sync engine's, in the workstream plugin's SQLite in the lander's
   home, and it must be rebuildable from the repository plus GitHub alone. The engine's link, proposal, outbox and state
   tables are that state; the workstream plugin only installs them under its own prefix.
5. **Answered (council 3/3):** a proposed change reaches the repository as a jj revision queued for the lander, never as
   a pull request; accepting a proposal builds one revision with a `Proposal: <id>` trailer, and a refused or abandoned
   one sends it back to the tracker with the reason.
6. **Answered (owner; council 3/3 on the author):** intake batches every 10 minutes; the author of record is
   `notre-sync <sync@notrecode.local>`. A person's tracker comments stay on GitHub and are never mirrored into a thread.
7. **Answered (council 3/3):** a failed sync warns, never blocks the landing that triggered it; it retries on the next
   batch and raises a visible alert a person already looks at.
8. **Answered (council 3/3 change; owner):** the token is `secret:GITHUB_SYNC_TOKEN` and nothing else. The target is a fine-grained
   token scoped to this repository's issues, read and write; the alias holds the owner's token today, because GitHub has no
   API to mint a fine-grained one, and the lead swaps a scoped one in through the web UI. The owner's broad token is never
   read by an adapter. A colleague's tracker comments stay in the tracker (WH28).
9. **Answered (the three the first round missed):** intake is polling every 10 minutes, because there is no public webhook
   endpoint to receive an event; the link follows the work item's stable `^id` through renames and moves, never a title
   match; a GitHub edit to a repository-owned field becomes a `proposals:` block in the work file's front matter, resolved
   by a person or the lead, and never an overwrite.
10. **Answered (owner):** polling and link-following sit on the sync engine (`packages/outside-sync`), not on the workstream
    plugin: the cadence is a trigger that starts an engine pass, a link is the engine's `sync_link` row keyed on the two
    stable ids, and a tracker edit is the engine's proposal. The engine is not on main yet: B4 waits for its storage
    slice, B6 for its proposal slice and dry-run pass, B8 for its pass as a run kind, as the table says. Until those land
    B4, B6 and B8 are blocked, not redesigned.

## Open work from the December 7 list

- [ ] **NOT STARTED** The asks captured before a thread was recorded are linked to the thread they were written in, without looking started (mail 71a2ae41). A link moves an ask to In progress (`askStage`) and stamps it as `Work-Item:` on that thread's commits (`work-stamp.ts`). Proposed: a link says whether the ask was written there or is worked on there, and only the second does both; starts with the lead's choice ^k7askfrm
- [ ] Old asks get their subject in the title, by hand and only where the entry before surely names it (asks `qa85njzd`); the owner's words stay as written and each change can be undone. Waits so that all titles are made one way; starts once `l-ask-subjects` is landed and live. ^as7kttea
- [ ] A thread can undo a wrong capture it made itself, as long as nobody has touched those asks since; today only a person can close them, so eight false asks wait for the owner (ask `rf8h94p3`; the orchestrator asked for this line on 2026-12-26). Recorded, not started; starts when the orchestrator says so. ^as7kvndw

### Earlier decisions

- OW12. Workstream follow-ups: plugin named `workstream`, schema-checked markdown, derived changelog, context-column cards, landing queue consumer — owner 2026-12-07 00:00 (queue D), VISION 8.9–8.10 (the hierarchy and recap), `DECIDED` (owner)
