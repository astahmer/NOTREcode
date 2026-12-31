---
work: plan
id: yrbfazdx
short: Terminology
audience: internal
---

# One word per concept, everywhere

The owner asked (ask `ap4qdgyz`, 2026-12-30): "look at our whole app and ensure that we always use the same
vocabulary/terminology so we need some kind of glossary and then we need to ensure that we use it properly and dont use
different names for the same things; we have to look everywhere".

`DECIDED` (council, 2026-12-31; the owner may veto, question `6f0a6863`): the rows of
[PRINCIPLES.md § One word per concept](../../PRINCIPLES.md#one-word-per-concept), the verbs and the identifier
renames are those of `.tmp/terminology/2026-12-30/glossary-v2.md` ([09](../09-decisions.md), "One word per concept,
everywhere"). The sweep's findings per slice, the council round and the label dump script are in the same folder.

Resume here: the label sweep is on bookmark `keep/terminology` (not landed: no fleet or landing queue on that host, and
the owner decides on the push). Next: the open decisions under ^37ds81b2, then the tree rule and the id renames.

- [x] Sweep: 8 read-only researchers over 23,981 labels, 679 operations, the CLI help and 533 docs; findings per slice in `.tmp/terminology/2026-12-30/findings-*.md` ^t73mfj4a
- [x] Council on the draft: Opus 6/10, Flash 7/10, both for machine, agent CLI, Run now, sign-in and Update; `node --run council:check` "round counts: decision, 2 seats" ^drxhcera
- [x] Glossary rows and verbs in PRINCIPLES.md ^vnpx76se
- [ ] The `labels` tree rule reads `apps/cli/src` and `apps/tui/src`, and a docs pass reads `docs/**` and READMEs for the backticked words; waits for the rows ^wqyg2af6
- [x] Fix the breaks of the existing rows (conversation, worktree, stale, PR, diff as a label, read-only thread, queued turn, Interrupt, review alone, background job); proof: the executor revisions on `keep/terminology`, `node --run lint:changed` 0 findings each, their touched unit files green ^80bfzpjc
- [ ] Labels and descriptions to the new rows and verbs. Done in 6 executor slices (docs; apps and packages; plugins in 4 alphabetical slices) and one fixup, on `keep/terminology`. Still open, with the reason each waits ^37ds81b2
  - Glossary decisions, waiting on a council round:
    - the approval policy wording ("Approval mode", "Model & approvals", "standing approvals", "approval envelope"; tied to `approvals.*`) and "Waiting for your approval"
    - TUI "screen"; the device's physical screen ("3D view", "live screen")
    - thread-notify "notices" and the plugin-manager "Notices" slot
    - "parked run" outside landings
    - the "Peers" label for peer installations
    - the whiteboard "Recently deleted" state
    - the share role "View"
    - awkward "only reads" on archived and replay threads and on "DSH session that only reads"
  - Not swept yet, waiting on a second executor pass: `plugins/*/features.json`, plugin README prose in launcher..shared-panels, `docs/start/quick-start.transcript.txt` (re-record) and the `plugins/*/artifacts/generated/` proofs (`node --run proofs:generate`).
  - The full list is in `.tmp/terminology/2026-12-30/left-alone.md`
  - Not run here, waiting on a fleet host: 13 system test files still expect the old words (list in `.tmp/terminology/2026-12-30/stale-tests.txt`, the `.system.` lines), the typecheck of the stack, and the CLI artifact `apps/cli/artifacts/setup-pty-walk.txt` (setup's step "Connect a model" is now "Add an account"). The 28 unit files that failed after the sweep are green (`.tmp/terminology/2026-12-30/stale-run4.log`).
- [x] Identifier renames (owner on question 6f0a6863: "Go with the council's list."): `triggers.fire` → `triggers.runNow`, `runs.cancel` → `runs.stop`, `threads.purge` → `threads.delete`, `leftovers.rescue` → `leftovers.keepCopy`, `login` → `sign-in`, `upgrade` → `update`, `host.*` → `machine.*` and `fleet.hosts` → `fleet.machines`, each with its CLI command; `harness.*` stays (council). Proof: the revisions on PR 206, scoped vitest batches green but the named reds of main ^eyvtnx4a
- [ ] Config `scope` → `layer` (`--scope` → `--layer`), from the same council list (ask ap4qdgyz: "ensure that we always use the same vocabulary/terminology"). Waits for its own pull request: about 200 hits in `plugins/config/src`, the word collides with Effect `Scope` and other plugins' own `--scope`, and the export and history formats change. Starts again once PR 206 is merged ^k7zq3c9w
- [x] One visual review of the renamed visible labels (desktop and phone): review 8047c517 (Accounts and Settings search, before/after desktop and phone, pictures in .tmp/terminology/2026-12-31/review/), owner answered Good on 2026-12-31 ^jds2y64e
- [ ] Rerun the sweep in the next quality session to catch new synonyms ^5yrxjvgp
