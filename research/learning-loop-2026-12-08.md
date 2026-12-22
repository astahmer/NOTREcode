# How should an agent's lessons be captured, stored by task type and read again at the right moment? (2026-12-08)

Owner's question: "we should have a skill or something for the learnings, so I don't have to tell you to go learn from
your previous work. It could be one or many learning skills depending on the task (council, night session, design,
performance…). Or should we 'just' improve the self-improve loop plugin we already have?"

Answer this note gives: **both, but the store is the task skill we already have — not a second lessons library.** A
short `learn` procedure turns a session's corrections into a proposal, `self-improve` stays the gate that carries the
evidence, proof and verdict, the lesson lands in the lessons section of the task skill whose description already
triggers on that kind of work, and a lint keeps entries honest: a reason, a date, and a check that retires the prose.
Two rules bound what may be stored (both from round 2, §10): **only a skill the repo owns is edited** — a vendored or
shared skill gets a sibling `LESSONS.md` / `DESIGN.md` next to it — and **nothing is kept without a measured effect**
(owner, 2026-12-08): every lessons section or skill, `learn-taste` included, is reviewed against a named metric within
four weeks of the section landing and is removed when the metric does not move.

## 1. What exists tonight (evidence, not plans)

| Recorder                       | What it records                                                                                                                                                                                     | How it is read later                                                                           | What it cannot do                                                                                                                                                                                                                                                                     |
| ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@notrecode/self-improve`        | Friction per call: `failure:<op>:<error>`, `slow:<op>`, `approval-rejected`, `run-retried`, and `correction:messages.send:<theme>` from a human message after an agent's                            | `improve.signals`, `improve.patterns`, `improve.review` → proposals with evidence + proof      | It proposes into `AGENTS.md`, `.agents/skills/**` or `docs/**`; it has **no retrieval by task type** and no review date. A proposal only exists after **2 threads or 3 hits** (`recurring.threads                                                                                     | hits`: the check is an OR, `plugins/self-improve/src/signals.ts:73`, with the defaults at `settings.ts:143`) |
| `@notrecode/memory`              | Notes (`user`, `feedback`, `project`, `reference`), scoped `personal › project › team › role:<preset>`, supersede chain, archive instead of delete                                                  | Bounded `memory.digest` in every prompt, ranked `memory.search`, role notes opt-in             | The digest is global; nothing joins a note to a skill or to a task family, so a note is either always in the prompt or found only by an agent that thought to search                                                                                                                  |
| `@notrecode/skills` (27 in repo) | A folder with `SKILL.md` (front-matter `description`), loaded on demand when a task matches                                                                                                         | `skills.list` / `skills.get` / `tools.search`; the model loads it when the description matches | No trigger beyond the description, no expiry, no "why", no evidence; `AGENTS.md` §Skills names all 27 in 19 numbered rows (a row names several skills) and `tooling/agents-md/test/agents-md.test.ts:134` fails when the named set and `.agents/skills/` disagree in either direction |
| `learn-taste` skill            | The only learnings skill that exists: design corrections → a rule with its why in `DESIGN.md`, or a lint check ("a check beats a sentence")                                                         | Manual (`disable-model-invocation: true`), propose-then-stop, `learn-taste prune`              | One task family; needs a person to invoke it; nothing routes a design lesson to any other family                                                                                                                                                                                      |
| The helper's `00-rules.md`     | 30 rules, **12 added today**: same-millisecond ordering, portable shell, generated files, never rewrite a workspace another thread holds, no typecheck on the M4, queue only after a green precheck | A person points at the file; a brief must say "read it"                                        | It is outside the repo, so no check sees it, nothing prunes it, and it already repeats itself                                                                                                                                                                                         |

Three measurements on that table, all cheap to re-run:

1. **A 30-line rules file already duplicates itself**: rule 2 (jj, `-m`, one change) and rules 3/19 (check `jj status`
   before a history edit, never rewrite another workspace's revision) overlap; rule 7 (one test at a time on the M4)
   and rule 28 (no typecheck or test batch on the M4 at all) contradict; rule 27 (queue after a green precheck) and rule
   30 (queue only through `qadd.sh`) are one rule split in two. A "one big lessons file" shape lost in 48 hours.
2. **The lessons that did land came from edits the owner made by hand** to `00-rules.md` between rounds. Nothing in the
   loop turned a correction into that line.
3. **The lesson note the brief expected, council-and-design-lessons-2026-12-08, does not exist** on
   `main@origin` nor in the r95 workspace on 2026-12-08 12:30. Tonight's lesson corpus is `00-rules.md` rules 19–30,
   `research/lead-tools/audit-rules-2026-12-08.md` and the `*-council-*.md` research notes — files a person must point an agent
   at. That absence is itself the finding.

## 2. The need, stated neutrally (what the seats were asked)

An AI coding agent keeps relearning the same lessons across sessions. A correction that took a conversation to
establish disappears when the session ends: the person says it again next week, in another project, to another agent.
Written notes exist — repo instruction files read by every session, per-task playbooks loaded on demand, a local note
store, friction telemetry — but they grow into a long file nobody rereads, they contradict each other, and they keep
rules that a tool now enforces anyway.

Constraints:

1. Context is expensive; nothing earns a place in every prompt unless it is short and applies to every task.
2. A durable rule stays the person's decision; an agent proposes, it does not silently write.
3. Two lessons must not contradict or duplicate; a repeated rule is an amendment, not an addition.
4. A lesson a deterministic check now enforces is removed from the prose.
5. A lesson is project-specific or personal, and belongs to a task family.
6. Retrieval happens at the right moment with no one asking "did you read the lessons?".
7. One person on a laptop first, a fleet of agents later.

## 3. What the two seats said

Both ran blind on that description through `flash-seat.sh` (DeepSeek 4.1 Flash, `opencode-go-mathias` and
`opencode-go-alex`), answers verbatim in §9.

They agreed on the shape without coordinating, and it is not one of the three options in §5 as written — it is a
four-layer split:

1. **Invariants** — short, universal, always in the prompt.
2. **Task skills** — on-demand playbooks, loaded when the task matches.
3. **Scoped lessons** — project/personal/task-family entries with a trigger, scoped ranking and supersession.
4. **Mechanical checks** — once enforceable, the prose is deleted and a check runs instead.

Both also invented the same guard, unprompted: a lesson must prove itself. Mathias: "a lesson compiler with
counterfactual replay — candidate rules must replay against past transcripts/friction and prove they would have
blocked the error". Alex: "**lesson-as-replay-test** — every durable lesson keeps the transcript slice that taught it
and a tiny replay eval that fails without it. If it cannot yield a failing replay or a mechanical check, do not store
it."

That guard is the one idea the three options below do not have, and it is affordable here: the self-improve ledger
already stores the event ids and their thread, so a lesson proposal can cite the run that would have caught it.

The systems both seats named, in order: Agent Skills (`SKILL.md`, description-triggered), the
`AGENTS.md`/`CLAUDE.md` hierarchy plus hooks or linters, a memory service with scopes and supersession (Mem0, Zep,
Letta/MemGPT), and CI/lint with replay evals. They both said **skip** auto-written learnings and giant always-on
lesson files.

## 4. Reference table (replicate-best, light)

Sources read on 2026-12-08; ⚠ marks a claim taken from a search snippet or recall, not from the page itself.

| Element                      | Best in class                                                                                                                                                                                                                                                                                                      | notrecode today                                                          | Verdict                                                                                                                                                                                                              |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Always-on invariants         | Claude Code `CLAUDE.md` in four scopes (managed › user › project › local), "target under 200 lines", files over 200 lines "consume more context and reduce adherence", and "if two instructions contradict each other, Claude may pick one arbitrarily" ([docs](https://code.claude.com/docs/en/memory))           | one `~/.dsh/AGENTS.md` + one repo `AGENTS.md`, no nesting                | Copy the **line budget** and the contradiction warning as a check; skip four scopes (we have project + personal only)                                                                                                |
| Rules scoped to a file type  | Claude Code `.claude/rules/*.md` with `paths:` glob front matter, loaded when a matching file is touched; Cursor `.cursor/rules/*.mdc` with `description` / `globs` / `alwaysApply`, and a plain `.md` is ignored without front matter ⚠ ([cursor](https://cursor.com/docs/context/rules))                         | nothing                                                                  | **Skip for lessons** (our task families are not file types) but keep the shape in mind: a glob-scoped rule is a cheap second router when a lesson is about a file kind                                               |
| Task-family lessons          | Devin's Knowledge items **require a "trigger description"** that decides when Devin recalls the item, are suggested from chat feedback and edited by a person, and are being **migrated onto skills**: trigger → skill `description` ([docs](https://docs.devin.ai/product-guides/knowledge))                      | 27 skills, description-triggered, no lessons section                     | **Copy**: a lesson lives in the skill whose description already routes that task, and the description names the trigger. This is the strongest external signal — the vendor collapsed three products into this shape |
| Personal cross-project taste | Claude Code **auto memory**: per-repo folder, `MEMORY.md` index of one line per memory (first 200 lines / 25 KB loaded), detail in topic files read on demand, a `modified` timestamp, and a reminder to merge or drop stale entries when the index nears its limit                                                | `@notrecode/memory` notes + digest + supersede                             | Copy the **index + detail split** and the **staleness reminder**; skip a second store (memory already is it)                                                                                                         |
| Capture from corrections     | Claude Code auto memory records `feedback` notes (corrections and confirmed approaches) and skips what the code or `CLAUDE.md` already says; Devin suggests Knowledge from feedback in chat and lets the person edit before saving                                                                                 | `improve.signals` corrections theme; `learn-taste` by hand               | **Copy** both halves: automatic candidates, person edits and saves. We have neither the suggestion surface nor the "skip what `AGENTS.md` already says" rule                                                         |
| Review and approval          | Claude Code `/doctor prompt-audit` reports outdated, contradictory and dangling instructions and changes nothing until asked ([docs](https://code.claude.com/docs/en/memory))                                                                                                                                      | `improve.apply` needs `confirm: true`; `learn-taste` proposes then stops | **Copy** the audit prompt as the periodic pass; we already have the approval gate                                                                                                                                    |
| Prose vs enforcement         | Claude Code: `CLAUDE.md` "isn't enforced configuration — to block an action regardless of what Claude decides, use a PreToolUse hook"; `learn-taste` rule 4: "a check beats a sentence"                                                                                                                            | lint caps, tree guards, `tooling/agents-md`                              | **Copy** the demotion rule: when a check lands, the entry is deleted and `enforced-by:` leaves a pointer                                                                                                             |
| Per-repo conventions file    | Aider `CONVENTIONS.md`, read with `/read` or `read:` in `.aider.conf.yml` so it is always in the chat ([docs](https://aider.chat/docs/usage/conventions.html)); Codex reads `AGENTS.md` before any work, global then project in precedence order ⚠ ([codex](https://developers.openai.com/codex/guides/agents-md)) | `AGENTS.md`                                                              | Skip: hand-loaded files are the failure mode the owner named, and Codex's merge order is what our single file already does                                                                                           |
| Auto-generated memories      | Windsurf Cascade "Memories" (auto-generated) beside manual rules and workflows ⚠ (its docs now redirect to `docs.devin.ai`, the same migration as Devin's)                                                                                                                                                         | `improve.patterns` + memory notes                                        | Skip: unapproved auto-writes are exactly what `learn-taste` rule 3 and `improve.apply` forbid                                                                                                                        |

What none of them do that this project needs:

1. **Retire a lesson when a check takes over.** Nobody demotes prose to `enforced-by: <check>`; Claude Code has a
   prompt audit, not a dependency from a rule to the check that makes it obsolete.
2. **Triggers for our task families** (council, overnight batch, design review, performance, landing) rather than file
   globs or a whole-repo trigger.
3. **Fleet distribution with an approver**: a lesson approved in the lead's thread reaching six helper workspaces by
   skill install rather than by copy-paste into a brief.
4. **Replay evidence for a lesson**, which both seats proposed and none of the products ship.

## 5. Options

Costs: **S** = an hour, docs and one skill file; **M** = a day with a check and tests; **L** = a plugin subsystem.

### (a) One learnings skill per task family, auto-loaded by its trigger

| Aspect    | Answer                                                                                                                                                                                                                           |
| --------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Capture   | An agent runs a short `learn` procedure at the end of a task (or when a person says "learn that"): read the session, list each correction with the person's words, classify by family, propose an entry. Learned, not automatic  |
| Storage   | `.agents/skills/<family>/SKILL.md`, a `## Lessons` section: `- **Rule.** Why. <!-- yyyy-mm-dd, thread -->`                                                                                                                       |
| Retrieval | The existing router: the skill's `description` makes the model load it when that kind of task starts. `AGENTS.md` §Skills names the families                                                                                     |
| Staleness | A `review-after:` date in front matter and a `lessons:check` that refuses an entry with no why, no date, or more than N lines per file; an entry a check now enforces is deleted                                                 |
| Cost      | S per family (5 families ≈ 100 lines), one procedure skill, one lint. No plugin change. Weaknesses: capture still needs a trigger; no evidence trail; each family's file grows alone, so a cross-family duplicate needs the lint |

### (b) `self-improve` proposes, the person approves, the lesson lands in the skill or `AGENTS.md` for that task type

| Aspect    | Answer                                                                                                                                                                                                                                                                                                           |
| --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Capture   | Automatic: existing collectors (`corrections`, `failure`, `slow`, `approval-rejected`, `run-retried`) → `improve.review` → a proposal whose `target` is `skill` or `agents-md`, with the events as evidence and a per-target proof                                                                               |
| Storage   | The skill file (or `AGENTS.md` for an invariant), written by `improve.apply` in the caller's working copy, `confirm: true`, no default                                                                                                                                                                           |
| Retrieval | None by task type today: a `skill` target makes the lesson read when that skill is read; an `agents-md` target makes it always-on                                                                                                                                                                                |
| Staleness | Verdicts: `helped` is demoted to `confounded` after `review.watchDays` if the key did not fall; a model patch that restates an existing `AGENTS.md` rule is dropped in favour of amending it. No review dates, nothing retires a rule a check now enforces                                                       |
| Cost      | M: the `skill` target exists, so the work is routing (choose the family), the entry format, and prompts; but capture only fires on friction the collectors see and only after `recurring` thresholds, and a person still has to run review. The modal correction stays invisible, which is the owner's complaint |

### (c) Both: `self-improve` is the proposer and the gate, the task skills are the store and the router, a `learn` procedure closes the capture gap

| Aspect    | Answer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Capture   | Three inputs, one gate: friction (automatic, as in (b)); a session's corrections (the `learn` procedure at the end of a task — what `learn-taste` does for design, generalized); and a person's one-liner ("learn that"). Each produces a **proposal**, never a write. `learn` does not run at the end of every task: it runs **after a landing, after a night session, or on request** (round 2, §10; §8.2 answered)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| Storage   | The lessons section of the task skill that already owns that work (design → `learn-taste`/`DESIGN.md`, council → `ask-council`, overnight batches → `plan-and-delegate`, performance → `performance-optimization`), or one line in `AGENTS.md` when it must hold in every prompt. **Only a skill the repo owns is edited**: the nine vendored skills under `.agents/skills/` (each ships a `LICENSE` + `PROVENANCE.md`: `animate`, `animation-performance`, `break-ui`, `emil-design-eng`, `learn-taste`, `mobile-native`, `remove-animations`, `review-animations`, `unslop`) and the shared `~/.agents/skills/` ones (`performance-optimization`, `focused-validation`…) are re-vendored or shared, so a lesson goes in a sibling `LESSONS.md` — `DESIGN.md` for `learn-taste` — next to the copy, never inside it. The entry format is fixed: rule, why, date, source thread, `enforced-by:` when a check exists |
| Retrieval | The skill's own description (the router that already works), plus the `AGENTS.md` §Skills row that names the family. A lesson costs nothing until a matching task starts                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Staleness | Four rules, each checkable: an entry needs a why and a date; an amendment rewrites instead of adding a duplicate (normalized-line comparison in the lint); `enforced-by:` names a **check id the lint resolves** (its own table of ids: `agents-md:skills-index`, `plans:check`, `fmt:check`, `node --run lint`…; an unknown id is a lint error), and the lint reports entries whose check now passes so a person deletes them; `review-after` past due produces a proposal from `improve.review`, not a silent edit. Fifth, from the owner: every section is reviewed against a metric within four weeks of landing and removed when it does not move (§10)                                                                                                                                                                                                                                                        |
| Cost      | M: one `learn` skill (≈60 lines), 3–5 lesson sections, one check **inside `tooling/agents-md`** (a function and its test, no new tool: `tooling/agents-md` has no main entry, and `tooling/agents-md/test/*.test.ts` is already a tree guard at `plugins/project-checks/src/tree-guards.ts:38`), and a small `self-improve` change: the `skill` target carries the entry format, and a model patch that does not match it is dropped like a restated `AGENTS.md` rule. No new store, no new router                                                                                                                                                                                                                                                                                                                                                                                                                  |

### What each option does about the owner's actual sentence

1. "so I don't have to tell you to go learn": (a) still needs the `learn` step to be triggered by someone; (b) learns
   without being told but only for what it can see repeat; (c) learns from both, and a person's one-liner is a proposal
   like any other.
2. "one or many learning skills depending on the task": (a) yes, many, one per family. (b) no skill of its own. (c) the
   lessons live in the skills that already exist, so "many" costs no new file per family beyond a section.
3. "or just improve the self-improve loop plugin": (b) is that, and alone it lands everything in the file that is
   already too long — the failure mode both seats named and the one measured in §1.

## 6. Pick: (c), in this order, and what it refuses

1. **The entry format and the check first, inside `tooling/agents-md`** (a function and its test there, not a new
   `tooling/lessons` tool): rule, why, date, source, optional `enforced-by` resolved against the lint's own check-id
   table; refuses a missing why, a duplicate line, an over-budget file and an `enforced-by` naming no check. This is the
   cheapest piece and it is what stops the file from rotting; without it (a) and (b) both grow a longer file.
2. **The `learn` procedure second** (one skill): the generalized `learn-taste` — mine the session, keep only what the
   person said or confirmed, classify by family, propose amendments, stop. It also handles "learn that". It runs **after
   a landing, after a night session, or on request**, never at the end of every task: a task with no landing and no
   night run has nothing to mine, and a procedure that spends tokens every turn is the always-on cost this design
   refuses.
3. **Three lesson sections, not twenty**: design (exists), council, overnight/landing batches. Performance and docs
   when they have three lessons each. A family gets a section when a lesson has nowhere else to go.
4. **Wire `self-improve`'s `skill` target to the format**, and let it propose a lesson from a `correction:*` signal
   even below the recurring thresholds when a person asks for a review by hand. Keep the ledger evidence: the entry
   can cite the thread ids the proposal carried.
5. **The replay guard, cheaply**: an entry names the thread or signal key that taught it; `improve.review` reports
   entries whose key rose again (the lesson did not take), and the `learn` procedure refuses an entry that cannot name
   one. No new eval harness.
6. **The sunset rule (owner, 2026-12-08)**: nothing is kept on faith. Every lessons section and every skill that
   carries lessons has a review row — a metric, a due date and the verdict that removes it — and one that shows no
   measured effect by its date is deleted with its entries. `learn-taste` gets the first row, because it is the only
   store that predates the rule.

| Store / skill                                  | Metric (measured, not estimated)                                                                                                                               | Due                             | If it misses                                                                                       |
| ---------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------- | -------------------------------------------------------------------------------------------------- |
| `learn-taste` + `apps/web/DESIGN.md`           | design corrections per week after the rule (`correction:*` on the design theme) and the visual council median on screens whose change cites a `DESIGN.md` rule | 2027-01-05                      | delete its unenforced rules; keep only entries a lint, a token restriction or the council enforces |
| Council lessons (`.agents/skills/ask-council`) | findings the seat repeats in round 2 that round 1 already answered: must trend to zero                                                                         | 4 weeks after the section lands | delete the section and lose the raw round notes instead                                            |
| Overnight / landing (`plan-and-delegate`)      | refused landings per attempted landing (the r85 baseline: 98 of 166)                                                                                           | 4 weeks after                   | delete the section                                                                                 |
| `AGENTS.md` §Skills invariant lines            | line count, at most one line per landed lesson; a rule a check enforces leaves the prose                                                                       | every landing                   | fold the line back into the family skill                                                           |

Refused, with the reason written down for the council:

1. **A separate lessons store or database.** `@notrecode/memory` is that store, its digest is already in every prompt, and
   a second one needs a second hygiene loop (proposals, supersede, archive) for the same job.
2. **A vector or temporal memory service** (Mem0, Zep, Letta). A single user, one repo, and a bounded digest; both seats
   liked their supersession model, which `memory.note { replaces }` already has. Revisit only when a measured search
   miss says so.
3. **Auto-written lessons without a person** — `learn-taste` rule 3 and `improve.apply`'s `confirm: true` already
   forbid it, and a wrong rule repeats every session.
4. **One big lessons file.** Measured in §1: 30 lines already duplicate in 48 hours.
5. **A lessons store or skill nobody can show a measured effect for.** The owner's rule (§6.6, §10): it is removed, not
   maintained on hope.

What it costs per month, honestly: 3–5 files to review, one lint to keep green, one procedure that spends a few
thousand tokens when it runs. What it saves: the Owner's repeated corrections, which are already 12 rules of 30 in one
day.

## 7. What to measure (and the one thing that would falsify the pick)

**The starting number.** On 2026-12-08 12:55 the live ledger (`~/.notrecode/data/notrecode.sqlite`, read-only with
`sqlite3 'file:…?mode=ro'`, never written) held **658 events spanning 2026-11-26 to 2026-12-08 and not one
`correction:*`**: 434 `failure:*`, 224 `slow:*`, 0 corrections, 0 `approval-rejected`, 0 `run-retried`, with 3 open
proposals. That zero is the falsifier's baseline, so "the corrections fall" cannot be read off this signal yet: the
collector only fires on a human message that follows an agent's in the same thread (`plugins/self-improve/src/plugin.ts:371`,
`:376`), and on this install it has produced nothing.

1. `improve.signals` keys `correction:*`: do they **start** registering, then fall per week once the sections exist?
   (The honest default for one run with no counterfactual is `confounded` — recorded, not celebrated.)
2. `AGENTS.md` and each skill file's line count: the invariant file must not grow past one line per landed lesson.
3. `analytics.operations` for `skills.get`: is a family skill actually read before the task it covers, or is the
   description not matching? A skill read after the task starts proves the trigger, not the lesson.
4. The sunset rows in §6.6: each store reports its own metric by its due date; a row that cannot show a move is
   deleted, and the deletion is the change, not a plan.

Falsifier: if, in two weeks, no family skill is read before its task and `correction:*` stays at its baseline of 0 while
the owner still corrects agents by hand, the capture path is the defect — the collector or `learn`, not the store — and
the per-family store is the wrong router; the answer is to put the invariants in `AGENTS.md` and drop the rest. A store
that cannot move its metric by its sunset date is removed even if it is otherwise sound.

## 8. The questions round 2 answered

1. Lessons inside the existing task skill (one file, one router) or a dedicated `lessons` index with a router of its
   own? The pick says the former; the counter-argument is that an agent reads a skill when it starts a task, and a lesson
   is often learned _during_ one. **Still open**, and round 2 did not move it: the yes/no rests on the "read before the
   task" measurement in §7.3.
2. Does the `learn` procedure pay for its tokens at the end of every task, or only on a landed change, a night session,
   and on request? **Answered: only after a landing, after a night session, or on request.** A task with nothing landed
   has nothing to mine, and the point of the procedure is to turn a session's corrections into a proposal, not to tax
   every turn.
3. Is the replay guard worth a `self-improve` column now, or does the event-id citation in the entry carry it? **Still
   open**; the pick keeps the citation and `improve.review`'s re-rise report, which needs no column until a second
   reader wants the link.
4. Should the lint live in `tooling/agents-md` (one more check on skills) or as `tooling/lessons/main.ts` with its own
   a `lessons:check` script? **Answered: inside `tooling/agents-md`**, as a function plus its test. The folder already
   owns "the files every agent reads first", its test directory is already a tree guard, and a second tool would be one
   more script to wire, run and keep in the landing path.

## 9. Seat answers, verbatim

### Seat 1 — `opencode-go-mathias` (2026-12-08, 4 320 tokens, `.tmp/seat-mathias2.md`)

```text
1. **Pick 4**
- **Agent Skills (Anthropic)**: task-family routing by description; loads only when relevant.
- **AGENTS.md/CLAUDE.md + hooks/linters**: tiny always-on invariants plus mechanical enforcement.
- **Zep**: cross-session semantic/temporal memory with namespaces and supersession.
- **Letta/MemGPT**: explicit core/archival memory with edit tools.
Why: separates always-on rules, task playbooks, cross-session recall, and enforcement.

2. **Mechanics**
- **Skills**: capture=agent proposes `SKILL.md` diff from a correction; approve=human PR. store=repo `.agent/skills/<task>/`, personal `~/.agent/skills`. trigger=description match at task start or explicit load. prune=amend same skill; delete if linter covers; quarterly review. copy=description-as-router, progressive disclosure, scripts. skip=auto-write, always-loaded text.
- **AGENTS/CLAUDE + hooks**: capture=only short invariants via PR. store=repo/personal hierarchy. trigger=session start; hooks run checks. prune=demote detail to skill, remove enforced prose. approve=PR. copy=scope hierarchy/hooks. skip=giant lessons file.
- **Zep**: capture=correction/friction event creates candidate; approve before durable. store=namespaced user/project/task with timestamps/confidence. trigger=semantic search before task, on retry, or failure. prune=TTL/conflict detection/supersede. copy=temporal validity, namespaces, retrieval API. skip=silent auto-learn, global scope.
- **Letta**: capture=agent memory-tool proposal; human commit. store=small core blocks + archival. trigger=core always in prompt; archival search on demand. prune=edit/supersede blocks; archive stale. copy=explicit tools, small core. skip=overstuffed core, autonomous edits.

3. **Failure modes; make it good**
- Skills: too many/description drift. Instructions: bloat/contradiction. Zep: false recall/privacy/poisoning. Letta: core bloat/thrash.
- Steps: instrument corrections+friction; triage recurring vs one-off; route invariant→AGENTS, task→skill, fact→memory, mechanical→test/lint; propose provenance/scope/trigger/expiry; human approve; replay-test retrieval; CI dedupe/contradiction/TTL; delete enforced prose; measure recurrence/friction.

4. **Idea**
- **Lesson compiler with counterfactual replay**: candidate rules must replay against past transcripts/friction and prove they would have blocked the error; auto-generate a check when possible; promote only proven, enforced rules.
```

### Seat 2 — `opencode-go-alex` (2026-12-08, 4 089 tokens, `.tmp/seat-alex2.md`)

```text
1. **Best systems**
- **Agent Skills (`SKILL.md`)**: task-family storage; description-triggered, progressive disclosure.
- **Claude Code memory hierarchy + hooks**: tiny always-on invariants; deterministic session/correction capture points.
- **Mem0** (or Letta/Zep): transcript-derived candidate memories, scoped, ranked, deduped, superseded.
- **CI/lint + replay evals**: enforce mechanically, then delete prose.

2. **Lifecycle**
- **Agent Skills**: capture when a repeated correction fits a task family; store repo `skills/<name>/SKILL.md` with narrow description, evidence link, scope. Read when task description matches. Prune by merging techniques, not adding; human approves PR. Copy progressive disclosure; skip auto-generated skills and broad descriptions.
- **Claude Code**: hooks record correction/friction slices; miner proposes. Store only short universal invariants in root `CLAUDE.md`, personal cross-project memory, or task skill. Read at session start via hierarchy; task skills only on match. Remove when a check enforces it. Human approves edits. Copy hierarchy/hooks; skip dumping transcripts or all rules into always-on files.
- **Mem0**: miner extracts candidates with scope, task family, evidence, confidence; stored pending, not active. Read via ranked bounded digest at task start and after a correction; supersede older/contradictory memories by scope + timestamp. Human approves promotions. Copy dedupe/supersession/bounded retrieval; skip autonomous writes and opaque store as source of truth.
- **CI/lint/evals**: capture when rule is mechanical; store as test/linter/check; read every run/PR; remove prose. Human reviews code. Copy enforcement; skip brittle overfit checks.

3. **Failure modes / make good**
- Skills: bad descriptions → never/always load.
- Instruction files: bloat/rot → ignored.
- Memory stores: hallucinated, stale, contradictory memories.
- Checks: brittle, false confidence.
Steps: instrument friction; mine transcripts weekly; propose lesson with scope/evidence; human triage; classify invariant vs skill vs check; amend duplicates; add replay eval; delete superseded; quarterly review; version in git for fleet sync.

4. **One idea**
- **Lesson-as-replay-test**: every durable lesson keeps the transcript slice that taught it and a tiny replay eval that fails without it. If it cannot yield a failing replay or a mechanical check, do not store it. Fleet agents run these as behavior regression tests.
```

## 10. Council round 2: the Opus seat (2026-12-08)

After the two Flash seats, the Opus council seat read this note. Its findings are kept verbatim below, then the
amendments they produced and the line that verified each one against main `190c0f28`.

### The findings, verbatim

- store lessons only in skills the repo owns; vendored or shared skills (learn-taste, performance-optimization) get a
  sibling LESSONS.md or DESIGN.md;
- the lint is a rule inside tooling/agents-md, not a new tool;
- `learn` runs only after a landing, after a night session, or on request;
- `enforced-by:` names a check id that the lint resolves;
- record the current correction:\* count as the falsifier's starting number;
- fix the "19 of 27" and recurrence-rule (threads ≥2 OR hits ≥3, self-improve/settings.ts:143) errors.

### The amendments

| #   | Finding                                   | Amended as                                                                                                                                                                                                                             | Verified on main `190c0f28`                                                                                                                                                                                                                                |
| --- | ----------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| P1  | A vendored skill is not ours to edit      | §5(c) storage and the header: only a repo-owned skill is edited; the nine vendored skills (each with `LICENSE` + `PROVENANCE.md`) and the shared `~/.agents/skills/` ones get a sibling `LESSONS.md`, `DESIGN.md` for `learn-taste`.   | ✓ nine skills carry `PROVENANCE.md`: `animate`, `animation-performance`, `break-ui`, `emil-design-eng`, `learn-taste`, `mobile-native`, `remove-animations`, `review-animations`, `unslop`; `performance-optimization` is not in `.agents/skills/` at all. |
| P2  | A second tool for one check is debt       | The lint moves into `tooling/agents-md` as a function and its test; no `tooling/lessons/main.ts`, no `lessons:check` script.                                                                                                           | ✓ `tooling/agents-md/` holds `agents-md.ts`, `gitignore.ts` and tests; `tooling/agents-md/test/*.test.ts` is already a tree guard (`project-checks/src/tree-guards.ts:38`).                                                                                |
| P3  | `learn` at the end of every task is waste | §5(c) capture and §6.2: `learn` runs after a landing, after a night session, or on request; §8.2 is answered.                                                                                                                          | ✓ nothing in the proposed flow needs a task that neither landed nor ran overnight.                                                                                                                                                                         |
| P4  | `enforced-by:` must resolve               | §5(c) staleness: the lint owns a table of check ids and refuses an id it cannot resolve; a check that passes turns its entry into a deletion report.                                                                                   | ✓ `plans:check`, `fmt:check` and `lint` are real commands (`package.json`), and the skills index is enforced by `tooling/agents-md/test/agents-md.test.ts:134`.                                                                                            |
| P5  | The falsifier needed a starting number    | §7 opens with the measured baseline: 658 events, **0 `correction:*`**, so "the corrections fall" is unreadable until the signal registers at all.                                                                                      | ✓ live ledger read read-only: 434 `failure:*`, 224 `slow:*`, no correction, approval or retry keys; 3 open proposals.                                                                                                                                      |
| P6  | Two factual errors in §1                  | §1 fixes both: `AGENTS.md` §Skills names **all 27** skills in 19 numbered rows (and the test compares the sets both ways), and recurrence is threads ≥ 2 **OR** hits ≥ 3 (`signals.ts:73`, defaults `settings.ts:143`), not "≥2 / ≥3". | ✓ 27 directories with a `SKILL.md` under `.agents/skills/`; `@notrecode/skills` row; the OR is `signals.ts:73-74`.                                                                                                                                           |

### The blind council (round 2)

Two seats met this note cold as "Harness X" (plans, agent files and screenshots removed, the document included as a plain
file): DeepSeek 4.1 Flash through `flash-seat.sh` (text only, document inlined) and `gpt-6.2-sol` through
`codex exec -s read-only` in the snapshot. Full answers: `.tmp/council-r2/q2-flash-retry.out` and `.tmp/council-r2/q2-sol.out`;
scores 6/10 and 6/10, both "the shape is sound, the first slice tests neither load-bearing assumption". Claims were checked
on main `190c0f28` before folding; the seats' scope opinions were not folded.

| #   | Seat claim                                                                                                                                      | Verdict on main                                                                                                                                                                                          | Folded as                                                                                                                    |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| C1  | Sol: a sibling `LESSONS.md` is never read — a skill load delivers only `SKILL.md`'s body unless the caller asks for `files`.                    | ✓ `plugins/skills/src/plugin.ts:70` lists the folder's files, `:146` returns `contents` only with `files: true`, and `instructions` is the parsed body.                                                  | §6.3: the loader appends the sibling body, or the lesson goes in a repo-owned skill.                                         |
| C2  | Sol: `apps/web/DESIGN.md`, where `learn-taste`'s rules live, is outside the checked files.                                                      | ✓ the walk covers `AGENTS.md`, `PRINCIPLES.md`, live plans and `.agents/skills/**/*.md` (`tooling/agents-md/test/agents-md.test.ts:153`), not `apps/web/DESIGN.md`.                                      | §6.1: the walk includes `apps/web/DESIGN.md` and every sibling `LESSONS.md`.                                                 |
| C3  | Sol: a docs-only change never runs the unit job, so the check would not run.                                                                    | ✓ `.github/workflows/ci.yml:289` skips `unit` when `docs-only` is true. The landing gate's selection still maps any `.md` to its readers (`project-checks/src/test-select.ts:427`), so the hole is CI's. | §6.1: the docs lane runs the check too.                                                                                      |
| C4  | Sol: `analytics.operations` does not measure skill loads; `analytics.skills` does, and slash bypasses it.                                       | ✓ `analytics.skills` reads trace rows where `operation_id = 'skills.get'` (`plugins/tracing/src/analytics.ts:156`, `:191`).                                                                                | §7.3: measure `analytics.skills`, and a slash load proves nothing.                                                           |
| C5  | Sol: a whole-line comparison lets a re-dated duplicate through, and the Markdown helper strips HTML comments, so comment metadata is invisible. | ✓ `tooling/agents-md/agents-md.ts:35` strips HTML comments before any check reads the prose.                                                                                                             | §6.1: compare the rule text with the metadata line stripped; metadata is a plain line.                                       |
| C6  | Flash: nothing invokes `learn` — "no corrections captured -> `learn` not invoked -> no proposals -> lint passes vacuously".                     | ✓ nothing in the design named the step that runs it; the ledger's 0 corrections (§7) is the same symptom from the other side.                                                                            | §6.2: the landing agent runs it as its last step, the night recap runs it, and the first slice proves one lesson end to end. |
| C7  | Flash: the sunset rule deletes useful low-frequency lessons, given a baseline of zero.                                                          | ⚠ a judgement, not a code claim, and the risk is real at these sample sizes.                                                                                                                             | §6.6: a row is judged only with 3 landed lessons and one confirmed pre-task load; one re-date before deletion.               |
| C8  | Flash: start with one family and 3–5 seeded lessons, not three sections.                                                                        | ⚠ scope judgement; it does not conflict with the pick, which already lands the sections one at a time.                                                                                                   | Not folded beyond §6.4 (a family gets a section when a lesson has nowhere else to go).                                       |
| C9  | Both: the lint cannot catch a contradiction, only a duplicate line.                                                                             | ✓ true of any line comparison; `00-rules.md`'s rule 7 vs 28 (§1) is the counter-example, and no cheap check finds it.                                                                                    | Not folded as a check; the amendment stays a human decision, and `improve.review` reports a re-rising key.                   |

### The owner's sunset rule

The owner added, with round 2: **feel free to trash anything that does not bring a real, significant, measured
improvement.** As a design rule (§6.6): every lessons section and every skill that carries lessons has a review row with
a metric, a due date and the verdict that removes it; `learn-taste` gets the first row because it is the only store that
predates the rule. The rule applies to this note's own picks: a section that cannot show its metric moving by its date is
deleted with its entries, and the deletion lands as the change.

## Sources

1. Claude Code memory (fetched 2026-12-08): <https://code.claude.com/docs/en/memory>
2. Devin Knowledge, deprecated in favour of skills (fetched 2026-12-08): <https://docs.devin.ai/product-guides/knowledge>
3. Aider coding conventions (fetched 2026-12-08): <https://aider.chat/docs/usage/conventions.html>
4. Cursor rules (search snippet only — the page redirected; ⚠): <https://cursor.com/docs/context/rules>
5. Codex `AGENTS.md` (search snippet only; ⚠): <https://developers.openai.com/codex/guides/agents-md>
6. Windsurf Cascade memories (search snippet; its docs now redirect to `docs.devin.ai`, ⚠): <https://docs.windsurf.com/plugins/cascade/memories>
7. Seats: `lead-tools/briefs/flash-seat.sh`, outputs in `.tmp/seat-{mathias,alex}2.md` of this workspace.
