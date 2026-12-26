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

- [ ] Share picked work with contributors, through a small service of our own ^k4synca7
      They pick from the same work the owner uses (ask `ehmyszb2`; the first ask was `htg0mt0z`). Linear is rejected, see
      below. The owner chose the service on 2026-12-26. The first slice is the Worker and its test in
      workerd, with invented items; it starts when the orchestrator says go. Going online needs a further yes.
- [x] The backlog's Linear source reads one page of 250 issues and still calls the read complete, so a team with more
      issues gets wrong "no longer on Linear" flags (`plugins/backlog/src/trackers/linear.ts`; read in the code, not
      run). It waits because no Linear team is linked today; it starts before the first one is (ask `htg0mt0z`). Built 2026-12-26: every page is read, up to
      10,000 issues, and only a whole read counts an issue as gone (`plugins/backlog/test/linear-sync.test.ts`). ^n7pg25wk
- [x] Sending to a linked tracker is off until a person switches it on. Built 2026-12-26: a source sends only when it
      says `push: true` (`plugins/backlog/src/sync.ts`, `plugins/backlog/test/linear-sync.test.ts`; ask `htg0mt0z`). ^p5hdf8tw
- [ ] The slice table still says "next" for B9, although `plugins/workstream-github` is on main. It waits for whoever
      takes the next slice: read what B9 left open, then correct the row. ^b9rwst4e

## Work shared with contributors (DECIDED 2026-12-26: a service of our own)

**Linear is REJECTED** (owner, 2026-12-26): its free plan ends at 250 issues (linear.app/pricing, read that day) and 321
of the open items could be shared. The owner asked for a small backend of our own on Cloudflare instead, without a web
page, that others can host too (ask `ehmyszb2`). Sources, costs and what was looked at:
[research/shared-work-service-2026-12-26.md](../../research/shared-work-service-2026-12-26.md).

**A service of our own (DECIDED, owner, 2026-12-26).** It runs in a separate free Cloudflare account, which stops at its
daily limit and is never billed. Going online needs a further yes from the owner. Each fact has one owner, so nothing is merged.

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

**Taking an item.** One transaction, one holder, a number that only grows. A claim ends after 7 days unless its holder
extends it, a hand-in 14 days after it when it never landed. Our own agents take a shared item in the service too,
before they start; linking a thread to an item is not taking it. The first version has no comments: talk happens on
the pull request.

**REJECTED (owner, 2026-12-26).** GitHub Issues with a small bot that hands out items: no service and no sign-in
to run, but up to 321 public issues and slower, less strict taking. The words of a shared item are public in both ways.

**Where it is built.** `apps/work-service` and one plugin in this repository, after the pattern of
`apps/landing-store-worker`; the Worker imports only its contract, so it can move to a repository of its own later.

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
