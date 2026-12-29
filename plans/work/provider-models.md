---
work: plan
id: pm8g4d6z
workstream: rcjhw814
short: Models
audience: user
---

# Allowed models per provider, set once, followed by every account

Owner asks f00qy1gy, gs5pcb4p, nbwzy80k (thread provider-models, 2026-12-26), about "every enabled Claude profile now
carries your list of allowed models (Opus 5.6 and Haiku 5.5)": _"is there an easy way to do that per provider? like if i
add a claude acc that should easily be the default right? megacook this. (not just for claude ofc)"_

The setting `ai-accounts.only` already holds one list per provider, and is already read at every call. What is
missing is a place to set it, a default that says what an unset list means, and a decision about the models a provider
ships after the list was written. §1–§9 are the study and the decision; §10 says what is built and what waits.

## 1. What the code does today (read on main b1b082e2e923, proved by one test run)

`cli.<kind>.only` is read from the plugin's settings on every call, never copied into an account:

- `plugins/ai-accounts/src/plugin.ts:1082` `cliOf(kind)` → `only: override?.only ?? []`.
- Picker: `withAllowedModels` (`src/cli-catalog.ts:478`) cuts every catalog reading last, whatever the CLI answered.
- Lease, ordinary path: `plugin.ts:804` turns a model outside the list into an exclusion list of local accounts.
- Lease, strict path: `plugin.ts:727` refuses before any host is tried, naming the list.
- A CLI that reports another model mid-session: `plugin.ts:1380` answers `agentExternalModelAllowed`, and
  `plugins/agent-runtimes/src/turn.ts:1446` ends the turn on a refusal.
- Claude Code's own file: `plugin.ts:463` writes `availableModels` + `enforceAvailableModels` into a managed profile's
  `settings.json` (`src/claude-settings.ts`), at every start for enabled local profiles (`plugin.ts:508`) and before
  each local Claude turn (`plugin.ts:495`), never into the person's own `~/.claude`.

One test, `plugins/ai-accounts/test/provider-models-study.test.ts` (13 cases, kept in
`.tmp/provider-models/2026-12-26/`), on a scratch home, no CLI started:

| Provider kind | Picker cut at once, account added later | Turn refused (ordinary / strict) | Its own CLI bound beside us | Written at `accounts.add` |
| ------------- | --------------------------------------- | -------------------------------- | --------------------------- | ------------------------- |
| `claude` | yes | yes / yes, the strict one names the list | yes, `availableModels` in that profile | no: the file arrives at the first turn |
| `codex` | yes | yes / yes | not known: nothing written into `CODEX_HOME` | not applicable |
| `opencode` | yes | yes / yes | not known: nothing written into its XDG dirs | not applicable |
| `copilot` | yes | yes / yes | not known: nothing written into `COPILOT_HOME` | not applicable |
| `vibe` | yes | yes / yes | not known: nothing written into `VIBE_HOME` | not applicable |
| `antigravity` | yes | yes / yes | not known: nothing written into its home | not applicable |
| `api` (a key) | no such list exists | `account.models`, per account, at model routing | not applicable | not applicable |

Where a model outside the list still runs (proved where marked):

1. **No account of that kind**: the turn keeps the CLI's own login and no list is consulted (proved, `claude`). The
   plugin returns the ambient environment before it looks at `only` (`plugin.ts:798`).
2. **A profile on a worker**: the ordinary path's exclusion list is built from local accounts only, so with
   `remoteTurns` on the worker's profile takes the turn (proved); a strict turn refuses it (proved).
3. **Claude, a profile whose first turn never came**: `accounts.add` writes no file, so a `claude` run beside us in
   that profile before its first notrecode turn offers every model (proved). The same holds for a profile on a worker,
   which the start pass never reaches (`store.list({ kind: 'claude', host: localHost })`).
4. **Every kind but Claude, run by hand**: the CLI's own `--model` and its in-session `/model` are unbound (read in
   source; no file is written for those kinds).
5. **API-key providers**: no provider-level list exists; `plugins/ai-accounts/src/options.ts:199` names six CLI kinds
   and no `api` (proved: `drivers` has no `api` key).
6. **After the CLI started**: a CLI that moves to a refused model is stopped by the runtime, so the first exchange is
   already billed (read in source: `turn.ts:1446`).

Two defects the test found: the ordinary path's refusal reads `claude-late (already tried for this request)` and never
names the list (only a strict turn does), and an installation with a list but no account of that kind answers the turn
on the ambient login.

## 2. What good software does (asked: Opus 5.6, GPT 6.3 Astra, DeepSeek 4.1 Flash; sources read 2026-12-26)

| Finding | Who does it | How I know | Today | Verdict |
| --- | --- | --- | --- | --- |
| One policy per provider, every seat follows it | GitHub Copilot model policies | documented, [docs.github.com](https://docs.github.com/en/copilot/how-tos/administer-copilot/manage-for-organization/manage-default-models) | `only` exists, no screen | copy |
| A released model's default is itself a policy: on, or off until an admin turns it on | Copilot "Default availability for released models" | documented, [docs.github.com](https://docs.github.com/en/copilot/concepts/models/default-availability) | a new id is off once a list is set, and nobody is told | copy the "off, and said so", skip the third "delegate" state (no per-account list to delegate to) |
| An explicit choice survives a later change of the default | Copilot | documented (same page) | `only` is a plain list, so an explicit choice is all there is | copy (nothing to build) |
| A ceiling that future children inherit, that a child may only narrow | AWS Organizations SCPs, cloud IAM | recall (both seats named it; not opened) | the provider list is already the ceiling | copy the shape, skip the policy language |
| Allow-list enforced at request time, per key, intersected with the parent's | OpenRouter guardrails, LiteLLM virtual keys | documented, [openrouter.ai](https://openrouter.ai/docs/guides/features/guardrails), [docs.litellm.ai](https://docs.litellm.ai/docs/proxy/model_access) | `account.models` for API keys | adapt: one provider list for API keys too, later step |
| A list in a file the tool owns, that outranks the person's own settings, with the "Default" entry pinned to it | Claude Code `availableModels` + `enforceAvailableModels` | documented, [code.claude.com](https://code.claude.com/docs/en/settings) | written today | copy, and say which providers it covers |
| An ask from the one who cannot change it, answered by the one who can | Apple Screen Time restrictions, "ask to use" | recall | nothing: no ask, no answer | copy: an agent asks for a change, a person answers with a card that says what changes |
| Say where a bound is real and where it is only ours | Astra: "label enforcement partial" | seat finding | no label at all | copy |
| Show what a restriction would have blocked before saving it | Astra: policy rehearsal | seat finding | nothing | adapt to one line: the threads on a model being switched off |

Rejected from the research: a per-account allow-list (weakens "set once", and `shown` already covers picker taste);
a policy file to hand-edit (golden rule 11); a separate object with a third "inherit" state (one word per concept).

## 3. Decision (DECIDED, owner may veto in one line)

1. **One row per provider, on the Accounts page.** Each provider group (already one group per kind,
   `src/ui/settings-accounts.ts:584`) gets a second line: `Allowed models · 2 of 9 · also in Claude Code` when set, or
   `Allowed models · all models` when unset. Pressing it opens the list in place, one checkbox per model, with the ids
   that provider's CLI lists now first and the rest under "no longer offered by the CLI". Every account card under it
   says `follows Claude's list`. Setting it once covers every account of that provider, now and later, because the list
   is read at every call rather than copied into an account. The model picker carries one link to the same row, so a
   person who meets the bound while choosing a model lands where it is set.
2. **Unset means every model, and the row says so**: `All models, including new ones`. This keeps today's behaviour
   for an installation that never asked (Copilot's own default). The panel makes the choice two explicit options, because
   ticking every box today is not the same as having no list: `All models, including new ones` or `Only selected`. A list
   never becomes empty: the last box is refused with `Turn the provider off instead`, in the mutation and not only in the
   panel, and clearing a list back to unset is offered as `Allow every model, including new ones` — widening, in those
   words.
3. **A model a provider ships later stays off while the list is set**, listed last with a `new` mark, and the provider
   row reads `2 of 9 · 1 new` until a person decides. With no list, it is on, marked `new`, and nothing has to be
   pressed. No "newest Opus" rule: a set that changes without a person's act is the spend surprise the list exists to
   prevent, and it cannot be said in one line. An id is **resolved before it is compared**: the catalog's own aliases
   (`opus` → `claude-opus-5-6`, `maintainedAliases`, and a read's `aliases`) are followed first, so an alias is neither
   refused as an unknown id nor allowed to slip past the list, and an id that resolves to nothing is refused rather than
   guessed.
4. **One account may not widen its provider's list.** Per account, the picker's own `shown` flag still hides a model
   from that account only — the words say exactly that, `hidden from picker`, never from running — and the opened panel
   then says `3 hidden from claude-work-1's picker`. Words: a provider **allows**, an account **hides from its picker**.
5. **Adding an account shows the list it inherits**, read-only, in the add step (`src/ui/add-account.ts`):
   `Follows Claude's allowed models: Opus 5.6, Haiku 5.5`, with `Change` beside it for a person. The step also says
   which of them that plan may not include, once the CLI answered, instead of promising a model the plan lacks.
6. **A thread already on a just-switched-off model**: the running turn finishes (never cut mid-answer); the next turn
   is refused with words that name the provider's list and two ways out, `Switch this thread to Haiku 5.5` first and
   `Allow Opus 5.7 again` after it. No silent fallback to another model, in a person's turn or an agent's. The confirm step (a
   draft with Save, from Opus' round 2) says how many threads and agents the change strands, and offers a replacement
   model for them, chosen by the person. An unattended agent on such a model pauses and tells the owner; its refusal is
   not two buttons nobody is there to press.
7. **One operation pair for every channel**: `accounts.models.allowed` (query: per provider, the list, the catalog with
   `allowed`/`new`/`gone`, the accounts covered and where it is enforced) and `accounts.models.allow` (mutation: add or
   remove ids, or clear the list). The web row, `notre accounts models --provider claude --allow <id>`, the palette,
   MCP and agents all come from that one declaration. An agent may call the mutation: it asks, and nothing applies until
   a person says yes. Each call puts one card in front of that person — the provider, the models before and after, and
   `Applies to every account of this provider` — and the answer is that call's only, asked again every time: no kept yes,
   no mode that skips it, exactly as the rights line asks for a change to what an agent may do. The setting's other ways
   in — the panel, the CLI, `config.set` on `ai-accounts.only` — follow the same rule.
8. **Honest labels, per kind.** The opened panel ends with where the list bites: `also in Claude Code` when a managed
   profile carries it; `Applies inside NOTREcode only` where no CLI file exists and a subagent or a provider fallback could still pick
   another model (the five others, until each is tested); `1 account out of sync` when a Claude profile lacks the file.
   Enforcement is never promised beyond what the test proves, and the row itself stays one line: the count, `new`, and
   the out-of-sync count.
9. **The existing `only` setting stays the storage**, so nothing migrates and the same JSON a person already wrote
   keeps working. The new operations write it through `config.set`, which the config plugin already validates. Claude's
   `settings.json` is a **derived copy** of that setting, reconciled when an account is added, when the list changes and
   when a worker reconnects, with a failed or missing write reported as `1 account out of sync` and never as silence.
   The `new` mark needs one remembered catalog reading per account (the store already records one, `catalogStore`), kept
   apart from the setting itself, so a catalog that failed to read never changes what is allowed.

## 4. States that must not read as "everything allowed"

1. Every id a list names has been retired by the CLI: the panel says so and every turn is refused; it never reads as an
   empty list, which the code today spells "no limit" (`plugin.ts:1093`, `override?.only ?? []`).
2. A malformed stored list (a value the Schema refuses): the plugin must refuse turns for that provider and say which
   setting to fix, not fall back to all.
3. No catalog read: the saved list still bounds every turn; only the panel's `new`/`gone` marks wait for a read.
4. A change of the list is answered by a person every time: an agent may ask, and nothing applies without that person's
   yes (see §3.7). Every write is logged with who made it. The panel says in one line that the list is a setting a person
   confirms, and that a change made by editing the setting by hand needs no ask.
5. The **effective model** a turn would run is resolved (alias, tier default) before it is checked, and a restricted
   provider whose effective model cannot be established refuses the turn. Same rule for every retry, resumed session and
   worker-hosted turn.

## 5. Where the decision is enforced, and the three gaps it closes

1. `accounts.add` writes the Claude allow-list into the profile it just made, instead of waiting for the first turn
   (gap 3, and the one a person hits by running `claude` beside us right after adding).
2. The ordinary lease path's exclusion list covers every host, so a worker's profile cannot take a model the list
   leaves out; its refusal names the list instead of `already tried for this request` (gaps 2 and the wording defect).
3. An installation with a list and no account of that kind refuses the turn and says where to add one, instead of
   handing it to the CLI's own login (gap 1) — as a named migration step, not a silent hardening (Flash, round 2): the
   first such turn asks `Sign in an account, or clear Claude's list`, and a person's answer is kept, so a setup that
   worked yesterday is never locked out by an upgrade that says nothing.

## 6. Steps, smallest first, each with its test

1. **The words and the read.** `accounts.models.allowed` over the existing `cliOf` and `withAllowedModels`, marking
   `new` (an id the catalog lists that no list names, added since the catalog was recorded) and `gone`. Test:
   `plugins/ai-accounts/test/provider-models.test.ts`, one case per kind over the study file's fixtures, plus a case
   where the CLI answers nothing.
2. **The mutation, owner-only.** `accounts.models.allow` writing through `config.set`, refusing an agent caller and an
   empty result. Tests: the same file (person allowed, agent refused, empty refused with the hint to turn the provider
   off), and `node --run council:check`-free: the exposure guard test `plugins/project-checks` already runs for a new
   operation (every channel present or a declared reason).
3. **The three gaps in §5.** Extend the study test's cases into it and keep them: a lease on a worker profile for an
   outside model fails, `accounts.add` leaves the file, no account plus a list names the account step.
4. **The provider row**, first read-only (`2 of 9 · also in Claude Code`) on the Accounts page, phone 390 and desktop,
   then the checkbox list behind it. Tests: `src/ui` render test next to `accounts-add-render.test.ts` for the words,
   and the phone screenshot evidence in `verification/` (golden rule 9).
5. **The add-account line** (`Follows Claude's allowed models: …`) and the refusal's two buttons (switch the thread,
   allow again) in the thread's model picker.
6. **Other providers' own files**, per kind, only where that CLI documents one: for each, a step of its own with a
   scratch-profile test, or a written "not possible, labelled `Applies inside NOTREcode only`".
7. **API-key providers**: a provider list for `models.*` keys (OpenRouter/LiteLLM shape), recorded in
   `plans/31-deferred.md` until step 6 lands.

## 7. What the council changed, and what it kept

Two rounds, three providers, answers kept in `.tmp/provider-models/2026-12-26/council/round-1` and `round-2`
(`node --run council:check` counts both; round 2's median is 8).

| Seat | Round 1 | Round 2 |
| --- | --- | --- |
| Claude Opus 5.6 | no score | 8/10 |
| GPT 6.3 Astra | no score | 9/10 |
| DeepSeek 4.1 Flash | no score | 8/10 |

Folded in from round 2: two explicit modes so ticking every box is never "every future model" (all three); ids resolved
through the catalog's aliases before the check, and a turn refused when its effective model cannot be established (Opus,
Astra); the no-account refusal as a named migration prompt instead of a lockout (Flash); Claude's file as a derived copy
reconciled at three moments (Astra); a draft with Save, a confirm that counts the threads and agents a change strands, and
paused agents told to their owner (Opus); `hidden from picker` for the per-account flag; per-kind enforcement labels with
`Applies inside NOTREcode only` where no CLI file exists (Opus, Flash); an empty or retired list refused in the mutation, never read as
"all" (Opus); the collapsed row kept to the count, `new` and out-of-sync (Opus, Astra).

Declined: a third "inherit" state; leasing or expiring allowed models; a separate policy page or database; automatic
fallback to another model for a stranded thread. Each is in §8 with its reason.

Every seat said it could not name what it dropped from its own round-1 answer, because the CLI seats start each call
without the earlier conversation. The prompts carry the decision, not the history: a later round re-reads the round folder
and says which of its own lines it retracts.

## 8. Deferred, and why

- **Per-account allow-lists**: refused in §3.4, not deferred.
- **A third "inherit" state**: unnecessary while no account may have its own list.
- **A date or a lease on an allowed model** (Flash, Opus): a model that expires itself is a second engine for a list
  that fits on one screen; revisit if the list ever exceeds a screen on every provider.
- **API-key provider lists**: step 7.
- **The `after the CLI started` case**: the runtime's stop stays the last guard; no new check before a turn's first
  exchange until a measurement shows what it costs.

## 9. Settled, so nobody asks again

- The list lives on the Accounts page, one row per provider, and the model picker carries one link to it (decided
  2026-12-26; the owner may veto).
- In a refused turn `Switch this thread` comes first, `Allow … again` after it (same decision).

## 10. Work this plan leaves for later

- [x] Build steps 1–3 of §6 (the query, the mutation, the three gaps), each with its test, and corrected where the real
      save proved the setting wrong: `ai-accounts.only` is one field the config plugin can carry, the card writes out
      every id it adds and takes away, a change that cannot be applied asks nobody, an answer applies to the list the
      card was written against, and aliases resolve in one place. The setting stayed `ai-accounts.cli` (a live
      installation holds a Claude list under it), the field is marked a person's setting in the entry, a change an agent
      asks for is kept by the approved-changes service so a yes writes the value its card showed and a moved one is asked
      again, and a change that cannot be applied is refused before anyone is asked. Three rules the reading of the diff
      added: `disallow` refuses an id nobody knows (it would store the catalog as a fixed list) and a list that would not
      move answers that nothing changes; a turn that names no model runs one the list keeps rather than stopping (below);
      and the card is put to anyone who is not a person acting for themselves (`callerIsPerson`), so an agent acting for a
      person answers one too. Proved by unit `c36601b2aafc488c` (31 tests on the line, before the model-less rule was
      replaced), system `0e00868815a1a669` (23) and typecheck `d36d2874033ee5e3`. ^pm7k2rta
- [x] A turn that names no model runs one from the list, not nothing. The refusal this plan first wrote would have stopped
      live work: on this installation only Claude has a list, and of its 22,276 turns in the 7 days to 2026-12-27,
      11,916 named their model, 10,352 carried the session's, and 8 named none anywhere — seven first turns of a new thread
      with no model route, one a wake of such a turn — which the refusal would have stopped. So the account plugin decides
      the model (`ProviderLists.runnable`: the first id the list keeps that the provider still offers, the first of the
      list when nothing was read for it) and the lease answers it, so the runtime hands it to the CLI and records it on the
      session marker and the usage rows; a list whose every id the provider stopped offering is still refused. Proved by
      unit `f96c6d47931b491a` (44: the plain and strict path, the ambient login, a named model left alone, the retired
      list), and by `ProviderLists.runnable`'s own cases. The ending of `^pm7k2rta`'s model-less sentence is this line:
      the row now reads `a turn that names no model runs one of these`. ^pm4k9bxt
- [x] Make the line pass `preflight`: green on `300027c140aff2` (preflight `5a20133ddbd2c1b8`), 25 changed files and
      426 tests in 81 files, `fmt` included: the six files it named are formatted, so the lander has nothing to repair.
      Earlier greens on the way: `55196c1a05c5` (preflight `ee2dfb4fd44dae3d`, 424 tests) and `306d9d20` (preflight
      `b347868035dd32a2`, 420 tests), each before a later correction. What it took: the asking guard is settled by `personSettings: ['enabled', 'cli']` in the entry,
      `provider-models.ts` is one namespace class over one named write contract, `Record.filter` and the `Object.keys`
      emptiness checks are the named combinators, the export bag in `src/index.ts` is down to what other packages import,
      the two operations reach `exposure-audiences` (@ui, @admin) and `command-budget`, the generated table is
      regenerated, `plans/work/README.md` indexes this plan exactly once, and the type assertions oxlint named are
      annotations or narrowed values instead. ^pmpr3fts
- [x] The test that says an agent cannot write the setting itself: `ai-accounts.cli` is marked `personSettings` in the
      entry, and the config service refuses a caller that is not a person on `config.set`, `config.unset` and
      `config.import` while the guarded store refuses a write no card covers. `provider-models.test.ts` now runs all
      three as an agent (each refused, the refusal naming the card and `accounts.models.allow`, nothing written) and two
      as a person (unset puts every model back, import stores the list it names). Red first with `cli` taken out of
      `personSettings` (`c041ad60f2139101`: the one new test red, 34 green), then green
      (`63ca4f444516088e`, 35 tests). ^pmgk7n2r
- [x] The Allowed models row on the Accounts page, over `accounts.models.allowed` and `accounts.models.allow`: under each
      provider's group, one line with the ids it allows, `N of M models`, that every account of it follows the list (the
      ones added later too), where the list bites, and the rule a list brings (a turn that names no model runs one of these);
      Change opens the checklist in place, two modes as radios, every model the CLI offers and the ones it no longer
      does, what the change applies to beside Save. Replicated from the group head (`panel-list.ts`), the models tab's
      checkbox row and fold (`panel-models.ts`), the kit's failed-read strip and the design preset's radios. An alias got
      no box and no count of its own after the council asked; a provider's read runs beside the others, since a `switch`
      left the later groups reading forever. Pictures at 1280 and 390 on the fleet, before (`35fedfa03cf9`, main) and
      after, in `.tmp/provider-models/2026-12-27/{before-main,after}`; the rendered words are proved by
      `provider-models-row.test.ts` and the running page by `provider-models-row.system.test.ts`. The visual council's
      round is `.tmp/provider-models/2026-12-27/council/round-3` (`node --run council:check`: Claude Opus 8, Codex 8,
      Mistral Vibe 8, median 8); round 1 scored 6 and its four asks are in the row. The reads ride the list's own
      subscription (`liveProviderModels`, six `accounts.models.allowed` beside one `accounts.list`): as commands they
      were work the panel's scenes could not settle, and a `switch` left the later groups reading forever. Proved by unit
      `230f694a75d4e6f5` (45, the panel's 35 scenes included), unit `862fa9c2355c12c3` (32), system `2b1737e8acb37dd6`,
      typecheck `dcf35fee5d1936c6` and preflight `9589f5e62b4a598f` (green, 35 files, 446 tests, `fmt` included). After
      the list took over the model-less turn, and the clause went to lower case: unit `6dfffe1779a4a8cb` (79, the row's
      10 and the panel's 35 scenes), system `97fba0453d2ee403`, and the pictures retaken. ^pm9x4kde
- [ ] The add-account line and the refused turn's way out (step 5): the add step shows `Follows Claude's allowed models: …`
      read-only with Change beside it, and a thread parked on a model the list just dropped gets `Switch this thread` first
      and `Allow … again` after. Waits: the row landed (`^pm9x4kde`) and the add dialog and model picker are two files of
      their own; the lead has not asked for it yet. Starts again: one revision on the row's tip, its own render test and
      pictures. ^pm5ts8qe
- [ ] Other providers' own files (step 6): a per-kind test of whether that CLI documents an allow-list, or the label
      `Applies inside NOTREcode only` in writing. Waits: read in source only so far for codex, opencode, copilot, vibe, antigravity.
      Starts again: one kind at a time, its docs and a scratch profile. ^pm2w8nqf
- [ ] API-key providers get a provider-level list, in the models plugin (step 7, OpenRouter/LiteLLM shape). Waits: it is a
      second system for one concern until step 6 lands. Starts again: after step 6, with `plans/31-deferred.md`. ^pm5c1jyd
- [ ] The model picker names the ids an allow-list leaves out when the list matches only in part. Today it shows the models
      that match, and the ids that match nothing are counted only in the catalogue detail; the picker's text with the
      command to copy comes only when no id matches. Waits: found in the review of pull request 166, kept for later by
      the orchestrator. Starts again: `ProviderLists.noneListed` and the `notice` row of `picker-rows.ts`, with a render
      test and pictures. ^pm4v7rkx
- [ ] Take the Opus 5.6 pins off the two threads that kept them when Opus 5.5 became the default (ask cm2zb9t5,
      thread ae2be877, 2026-12-29: "ok then lets just default to opus 5.5"). The `claude-work` profile moved to Opus 5.5;
      the landing lead and one more thread named no model of their own and had a warm cache, so each got its own
      `agent-loop.modelRoute` of `claude-code/claude-opus-5-6`. Waits: those threads still run, a switch would throw
      their cache away. Starts again: no turn on that thread for 4 hours; then
      `notre config unset agent-loop.modelRoute --scope thread --thread <id> --remote` for each id in
      `.tmp/opus-default/2026-12-29/claude-work-pinned-5-6.txt` of the orchestrator's folder. ^pm6w3k2q

## Can one model have defaults across providers and harnesses? (6e1e5tze)

**DECIDED and built.** In Settings › Models › Shared defaults, choose New group and name it. Use Add model
to pick each member, then set effort and context cap. For example, choose Medium and 64k, then pick OpenAI
under Add provider override and lower its cap to 32k. Focus a cap to edit the exact token count. Clear a
group cap to use the model limit or clear an override to inherit from the group. Each route can belong to
only one group. Matching names never join a group automatically.

The flat settings control writes `models.defaults` through the existing form. The picker, native invocation and CLI dispatch share `models.defaults.resolve`. For each value, explicit
turn and thread choices precede named account and exact route settings, then a group’s provider override,
then its shared value and finally the provider default. A cap cannot raise a known model window.

The cap is a local context budget. Native compaction reads it through `models.limits`. CLI reports respect it.
Claude Code also gets a smaller compaction window when the cap exceeds its 33,000-token reserve. Other CLIs
retain their own compaction behavior. No CLI profile is edited.

**Not wanted unless asked.** A second fallback list. `models.fallbacks` already crosses providers.

- [x] 6e1e5tze — Shared effort and context caps with a source per value. Red f1bfc6833c4d8bf2, green 6b61e313bc4a8fcb. The scratch form saved a new group and provider cap through reload.
- [ ] A thread shows a loud warning chip when an allowed but different model answered (fast mode, or
      `switchModelsOnFlag` on a flagged request), and usage is recorded under the model that answered (ask bmvcg83n,
      2026-12-29). Waits: the first half of that ask turns the switch off; an allowed model is still adopted in silence.
      Starts again: the `Model` event per answer already reaches `turn.ts`; a chip kind beside the model-change line and
      the `Usage` model of `result` are the two places. ^pmw4rnch
- [ ] The watchtower tracks the Claude Code settings keys that switch a session's model by themselves (`fastMode`,
      `switchModelsOnFlag`, and any new one in a release), so a new one is written off in the managed profiles before it
      moves a thread (ask bmvcg83n, 2026-12-29). Waits: the first half of that ask comes first. Starts again: a watchtower
      source that reads the settings reference of each Claude Code release and the key names in its binary, and a row
      per new key. ^pmsk7tfx
