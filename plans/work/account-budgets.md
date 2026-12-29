---
work: plan
id: acbdgt27
workstream: rcjhw814
short: Budgets
audience: user
---

# Account budgets: combinable rules on subscription windows

Owner round 18 item 8 (2026-12-04): an AI account card shows the rules that hold its subscription windows, with a link
to configure them, and the rules combine: "20 % of the weekly window for the next 2 h (or 2 days)", "100 % of the next
two 5-hour windows", "use everything while at least 10 % of the weekly and the 5-hour windows remain, until Monday, then
100 %", one or several at once.

## What `plugins/budgets` supports today (read 2026-12-04)

A budget is one rule: `scope` (installation, project, thread, agent, participant, trigger, run) × `metric` (`costMicros`,
`tokens`, `calls`, `wallMillis`, `quotaPercent`) × `window` (`run`, `day`, `week`, `month` in UTC, `rolling` N minutes,
`total`) × `limit`, with `alertPercent`, `pausePercent` and `onExceed` (`deny` or `ask`). `quotaPercent` names an
ai-accounts `account` and a `quotaWindow` (an id such as `five_hour`, or a kind: `session`, `weekly`); its spend is the
provider's own used percent of that window, so `limit: 90` keeps a 10 % floor. Every enabled rule applies at once, so
rules already combine as a conjunction: a call passes only when every rule in scope passes.

Missing: a rule cannot start or stop on a date, cannot count spend since a moment (only the provider's absolute used
percent), and cannot count windows.

## Rule shapes and how each maps

| Shape                                             | Example                                         | Needs                                                                                  | Status                  |
| ------------------------------------------------- | ----------------------------------------------- | -------------------------------------------------------------------------------------- | ----------------------- |
| Floor: keep X % of a window                       | keep 10 % of weekly and of 5 h                  | `quotaPercent`, `limit: 100 − X`, one rule per window                                  | ✓ today                 |
| Dated floor: keep X % until a date, then all      | keep 10 % until Monday 09:00, then 100 %        | `from` / `until` on any rule                                                           | ✓ 2026-12-04 (smallest) |
| Share over a period: Y % of a window for a period | 20 % of weekly over the next 2 h or 2 days      | `quotaShare`: spend = used % now − used % at `from`, across resets; a stored baseline | ✓ 2026-12-05            |
| Next N windows                                    | 100 % of the next two 5 h windows, then stop    | `windows: N`: the rule ends when the Nth reset after `from` passes (`until` computed) | ✓ 2026-12-05            |
| Several combined                                  | dated floor + share, on two accounts            | several rules; every active one holds (existing conjunction)                           | ✓ today                 |

## Engine design (DECIDED, owner may revise)

1. **Activation period** (built): `from` and `until` (epoch ms, `until` exclusive) on every budget. The engine's
   `active` set keeps a rule only inside its period, so a dated rule costs one comparison per call and a schedule is a
   list of dated rules. `budgets.status` lists only the rules in their period; `budgets.list` lists every definition.
2. **Share over a period** (`metric: quotaShare`): at `from` (or the first check after it) the engine stores the
   window's used percent and its `resetsAt` as a baseline row in the budgets store. Spend is `used − baseline` while
   `resetsAt` is unchanged; after a reset the spend so far is carried and the new window counts from 0. `limit` is the
   share in percent. A missing reading keeps the last spend (never resets it to 0), and a rule whose account never
   reported is `unknown`, which the card says.
3. **Next N windows** (`windows: N` on a `quotaPercent` or `quotaShare` rule): the rule records the window's
   `resetsAt` at `from`; each later reset counts one, and the rule's `until` becomes the Nth reset. Nothing else in the
   engine changes: the activation period from point 1 does the rest.
4. **Presentation**: each rule reads as one sentence on the account card ("Keeps 10 % of Weekly until Mon 09:00",
   "20 % of Weekly until 23:00 · 6 % used"), the card links to Settings › Budgets, and `notre budgets set` takes
   `--from` / `--until` (built) and later `--share` / `--windows`.

## Progress

| Step                                                       | State                           |
| ---------------------------------------------------------- | ------------------------------- |
| Account maximum per window (jjz313hd, jdzfqgyz) | AI accounts owns the maximum. PlanGuard checks provider usage before routing and during a turn. Only a person can approve changes. |
| Account card (plan badge, bars, resets, menu, budget line) | landed in this round            |
| `from` / `until` on budgets, CLI flags, test               | landed in this round            |
| `quotaShare` baseline                                      | landed 2026-12-05               |
| `windows: N`                                               | landed 2026-12-05               |
| Card and panel sentences for both                          | landed 2026-12-05               |
| Announced Codex resets (mthwteqa) | Landed, not seen on the server yet. Optional tracker and per-account owner switch. A regular announcement pauses the maximum for 12 hours by default. Withdrawal, expiry or two missed reads restore it. Forecasts and banked credits never qualify. |
| Saved Codex resets (c3dydpdh, kyhb3kk1, xhz3cm86) | Built, not landed. One switch per account, off by default, only a person changes it. On: a saved reset is used when the week is used up (100 %, or the account's lower maximum) unless a free reset is announced or the week refills within 12 hours, and in any case 5, 10 or 15 minutes before it expires. A person's own press is only warned about these waits, not refused. Codex is started when stored data gives a reason and every 30 minutes, not every minute. Below the limit nothing is used. One notice after each use. The rule is one function, `plugins/codex-resets/src/rule.ts`. |
| Settings › Budgets editor for the four shapes              | next; open question             |

Owner asks this plan covers (built, not live yet; ticked once they run on the server):

- [ ] An account can have its own weekly maximum, such as 40 %, on any provider; left: see it hold on the server ^jjz313hd
- [ ] That maximum is set on the account's page in AI accounts; left: set one there on the server ^jdzfqgyz
- [ ] NOTREcode knows of announced Codex resets from codex-resets.com, so an account is used up before one instead of wasted; left: switch it on and see one announced reset ^mthwteqa
- [ ] A saved Codex reset is not used while enough of the week is left, only shortly before it expires; left: switch it on and see one real use ^c3dydpdh
- [ ] An account with a lower weekly maximum uses a saved reset at that maximum by itself, without a button; left: switch it on and see one real use ^kyhb3kk1
- [ ] The card has one simple view: a reset is used 5 minutes before it expires or when the week is used up; left: switch it on and see one real use ^xhz3cm86
- [x] An agent can ask for a saved reset ^5th89bg3
- [ ] A saved reset can be used while the person sleeps, without wasting one; left: switch it on and see one real use ^eah1c3m9
- [x] A simpler card that also uses a reset 5 minutes before it expires ^636zytbv
- [x] The same on a phone ^dk7ajyz8
- [ ] Where Revoke stands on a computer: the approval form it was about is gone, the one switch replaces it; left: land it ^sn4t8dhn
- [ ] Where Revoke stands on a phone: the approval form it was about is gone, the one switch replaces it; left: land it ^7jgftnj0
- [ ] The wording and width of the approval form on a computer: the approval form it was about is gone, the one switch replaces it; left: land it ^agwgvbq6
- [ ] The wording and width of the approval form on a phone: the approval form it was about is gone, the one switch replaces it; left: land it ^mh5nm7d6

Resume here: the Settings › Budgets editor for the four shapes (the card and panel Budgets buttons open
Settings › Budgets today); "then stop" after N windows needs a follow-up rule whose `from` is the computed `until`.

## Open work from the December 7 list

- [x] Find why some keep-warm calls write thousands of tokens instead of one short word ^k3wpt8mz
  - Cause, reproduced on 29 Dec 2026 (claude 2.1.354): a session at its size limit is summarised first, and the call throws the summary away. Built: no call when the size or the limit is unknown (also window `auto`), the turn's own output counts in the size, 10,000 tokens stay free, and the call runs with `DISABLE_AUTO_COMPACT=1`, which leaves the cached prompt as it is.
  - Closed on 29 Dec 2026 after a look at the calls of the running version since the repair: none wrote more than one short word, and none went to a thread with a newer turn.
- [ ] After a restart, a thread pinned to one Claude account while another stands in for it gets its keep-warm call too. Today the routing check (`cache-warm-restored.ts`) reads only the pinned account and refuses as `routed-elsewhere`; `accounts.thread` names the other one as `standIn`. Seen once on 29 Dec 2026; the cost is one full write at the next turn. Waits for the full measured day of keep-warm calls; starts with the next change to them ^p5rk8tnw
- [x] Keep-warm calls for a helper thread that has reported its result: the measured day of 29 Dec 2026 (four-hour wait) ended in a small net gain, and most of what the calls cost went to threads nobody had come back to when it ended, nearly all of them helper threads. ^t8nq4wzc
  - Closed without a build on 29 Dec 2026, after a replay (calculated). On that quiet day a stop at the first report would have saved more than it lost, but it lost one warm return. The seven days up to its end say the opposite: Opus helpers came back often enough to pay for every call up to the fourth, even after their last known report. Haiku helpers almost never came back, but their calls cost too little to build a rule for.
- [ ] **NOT STARTED** A few keep-warm calls still store a part of the conversation again although the rest is read from the cache. Cause unknown; the part is nearly the same size each time, so a fixed part of the start or end is a guess. Compare the request of one such call with its turn's. Starts with the next change to the calls ^h6vz2kfm
- [ ] Switch the output-cap trial on again. Waits for the marker repair to be live, the orchestrator's word, and one session on a scratch home that shows: a background command ends and the next turns still cut, the standing instructions are not sent again, a failed command over the cap keeps its error readable, a keep-warm call of a capped session reads the cache ^d6vk3rwt
- [ ] **WAITS** Before the output cap is ever switched on again (d6vk3rwt): one real wake that has to start the CLI itself, on a scratch home, runs with the cap its session was opened with. Today only the rule that picks the cap is tested; the launch was read, not run. Starts when the orchestrator wants the cap back ^r9wc2hxn
- [x] The summary inside a wake kept no record of what was lost: the wake's compaction branch read no state, so it wrote no marker and the session was not told its changed documents again. Done: red on main `e29bba0020c28fb1` (the wake wrote no summary marker, 2 of 3), green `f071d217a1b27829` and `780be619ed597666` (3 tests, 0 red); revision 44d003bc8413. ^k3p9x7q2
- [ ] The session marker keeps `skillNamesOnly` the way it keeps the window and the output cap, so a wake or a replay reads it from there. First a test that is red without it; with no red case, stop and say why. In work as its own revision after the fresh-session repair. Open: the case of a summary in a wake (`k3p9x7q2`) keeps the flag, green `780be619ed597666`, so no revision for it was made; the wake-carried-to-another-account and replay paths are not run yet ^m5tq8dzn
- [ ] **NOT STARTED** Test a server restart in the middle of a turn that opened a fresh Claude session: the replayed turn must not write a second session marker. Reading the code showed no fault, no test runs it. Starts after m5tq8dzn, in the same test files ^z3hk7wpb
- [ ] Long patches and command results fill the room after a summary, so the next summary comes early. Find which results fill it and what a smaller read would save; waits for the output cap to run again, since it cuts the same results ^q8hn5tzc
- [x] Right before a keep-warm call, check that the turn that set it up is still the thread's newest Claude turn; send nothing otherwise, nor while a Claude turn runs, nor when the lookup fails ^q7hv4mzd
  - Part A proof: `node --run test:remote -- unit plugins/agent-runtimes/test/cache-warm-check.test.ts plugins/agent-runtimes/test/cli-cache-warm.test.ts plugins/agent-runtimes/test/cache-warm-claim.test.ts` green `abd57feb7bbf30f6` (3 files, 18 tests); the first two files red without the check `d595c47cc320aedc` (5 red).
  - DECIDED (orchestrator, 28 Dec 2026): the check comes after any wait in a queue, and each skipped call is logged with its reason (newer turn, running, lookup failed). A session that woke itself then loses its call; that price is accepted for now.
- [x] Part B: the keep-warm wait survives a server restart (one launch builder, journaled facts, restore task in forkScope, a routing and lease check before each restored call). ^w3hr6tnq
  - Proof: restart system test `cf9013850dd6922c` green (1 test); red without the restore fork `a1d96a9cb08e9c74` and red without the Kernel wait `fd73405f3d09f53b`; typecheck `ff974d62ad8c1742` (0 errors, before the squash, same content).
- [x] Part C: a call after a wake turn arms the same way as an ordinary turn (test 12 of the brief, facts from the same sources). Proof: wake system file green `d09531b7d6bd818d`, red without the wake's arm `0d94f67ec0975432`; unit file green `45b257b5d1bea3dc`; claude-live green `83cae7908d0f0a95`; handover green `7f771f62a11a70e7`. ^c8zb5mxk
- [ ] **NOT STARTED** Find why the Flash models send old prompt text again uncached within 5 minutes of the last request: 0.90 points of the prompt here against 0.38 in dshfiles, after 17 Dec 2026 (ask t13bqr5w) ^f5hk8rwe
  - Known: account changes explain 0.03 points. Opus 5.6 does not have this (0.02 points).
  - The stored records do not show the cause. One small record per request would: a hash of each part of the prompt (instructions, tools, messages) and the provider that answered, so a miss shows either a changed part or an unchanged prompt the provider did not find. The compaction trial it waited for ended on 28 Dec 2026; starts with the cache study's plan.
- [x] The Usage page shows the cache hit per model over time, and a notice says when a model falls clearly below its last days (asks k2ww3w19, vase2ntn, jp89kxks) ^6hbkgz69
  - A model without enough earlier days of its own is compared with the model it replaced; a day with too few calls is left out of its line and of the judgement.
  - Proof: unit tests of the judge, the by-model card and the floor, and the scene lists, green in fleet run 90cb96312e4f3043 (9 files, 35 tests); the card and the warning pictured in fleet run 87f2bc62362262ab, in .tmp/cache-alert/2026-12-28/pictures/.
- [ ] **NOT STARTED** The same notice speaks for a second reason: text paid for again because its cache had expired costs at least double the model's usual day and more than a fixed amount (ask wc76ye8q) ^v7c3xk9m
  - DECIDED (orchestrator, 28 Dec 2026): its own small revision in the same operation, settings group and card, once per rise, naming the cause and the largest threads. Both numbers are settings.
  - Checked on the transcripts of December 2026, reading only: 20 and 21 Dec were as bad as 24 to 27 Dec, by amount and by share, so a rule that speaks on 24 Dec also speaks on 20 Dec. That is accepted: those were bad days.
  - The rule was fitted to these days. Before it is on by default it is checked on days after 28 Dec 2026.
  - The usual day must not creep up with a run of bad days. A test says what happens on the fourth bad day in a row. Proposed: a day the rule called bad does not count as a usual day.
  - Tests, comments and documents use invented amounts only.
  - Waits until `q7hv4mzd` and `w3hr6tnq` are live, because it changes what a usual day costs, and until the Usage data has 3 full days with causes for the model (causes are recorded since 24 Dec 2026). Starts on 30 Dec 2026 at 06:00 at the earliest.
- [x] The cache card and its warning read better: the scale uses round steps (75, 80, 85 %) and the card says when it does not start at 0 %; the warning names the setting by its title and where to find it, not `usage.cacheAlert` ^r4nd5tep
  - Proof: the new tests red before the change `65aaa0322001ff50` (4 red), green after it `f9d3975378de5d79` (4 files, 36 tests); the changed Health scene and usage tests green `ba00d4bd37fb2a26` (4 files, 34 tests); the card and the warning pictured in fleet run `90cb4c0424a90a39`, in `plugins/usage/artifacts/usage-panel/`. Grid lines at the labels' heights (one line per round tick, no quarter lines): the card's system test red before the change `bf5xg5ysx` (grid lines missing), green after it `794e9589fbeb6c07` with pictures.
  - Changed on 29 Dec 2026 (owner, asks kj0vc8ds and v826a43p: "no need for the additional text"): the card no longer says where its scale starts, on desktop and phone; the round labels say it.
- [ ] **WAITS** The cache warning also sees a drop that already became normal: a model's usual hit follows the last days, so after a lasting drop, or a slow slide, it sits lower and nothing warns. Compare also with the best earlier week, or with a fixed floor per model. The value is chosen from the first full measured day of the keep-warm calls; that result starts it ^w4kd7rnx
- [ ] **WAITS** AGENTS.md rules for web, plans, CLI and package edits load only where that work happens: about 1,000 tokens less per start and summary (calculated, 2026-12-28). Needs our own hook: Claude Code's path rules load for only about a fifth of the stretches that write such files. Waits until the shorter summary and the lower output limit are measured and that limit brought the hook (lead, f8d34bc1). Rejected: moving code, plugin and test rules: most stretches need them ^yn4hw8qc
- [ ] **WAITS** The output of a recognized successful test run shrinks to its counts and warnings before an agent reads it; a failed run stays as it is. Waits until the lower output limit is measured: it uses the same hook ^zt6kq3wm
- [x] Keep the account filters, refresh and add buttons reachable on a 390 px phone above a wrapped status bar. Separate from #154 per review e394d10c. The toolbar test failed in 4676afba2346ab30 and passed in fee76bf690ec3b43 with the popover height fix (jj qrwllsny). ^k7hr9c2m
- [ ] **PARTIAL** AI account cards ported from dshfiles — per-provider cards (`nlzuulxx`) and status-bar popover (`tpwoqnwu`) landed; queue C still lists it ⚠ what is missing is not written down ^n2cmjqx3
- [ ] **PARTIAL** Usage tables sort by their headers; two Usage panels keep their own controls — sorting `2ce12d5afe`; the two-panel independence is ⚠ unverified ^qxjemdzh
- [ ] **PARTIAL** Find what makes Opus 5.6 take in 3 to 4 times more new text per call than Opus 5.5 (ask rp9jqwpt): large tool outputs, repeated reads of the same file, or longer answers ^n8fr5mqd
  - Known, 22 Dec 2026, both models on the same day, turns of 4 calls or more: 5,067 against 1,538 new tokens per call after a mail, and 5.13 against 1.33 compactions per 100 calls. Turns of 1 to 3 calls are nearly equal.
  - Found, 27 Dec 2026, from stored records: the main source is long Bash results. They are 5,653 of the 7,462 characters added per call, with a mean of 7,429 characters against 1,600 on Opus 5.5, at the same number of Bash calls per request (0.76 and 0.77). In a sample of 222 sessions and 66,341 results, about 5 % of that text had been read before since the last compaction, so repeated reads are not the cause. Most of it comes from calls that print or search files, often several commands joined in one call.
  - Opus 5.6 also writes more per call (887 against 459 tokens). Per written token it takes in 10 % more uncached text, not 3 to 4 times more. The two models did different work, so this is no proof that the model is the cause.
  - Not known: how much of the printed text was needed. One small record per Bash call would show it: the length of the result, the kind of command, and whether a later step used the file or lines it printed. The compaction trial it waited for ended on 28 Dec 2026; starts with the cache study's plan. A cap on Bash output changes a default and needs its own decision.
  - Tried, 29 Dec 2026, two rounds on two small bug-fix tasks from this repository, against three stored Opus 5.6 runs per task; every run at medium effort unless said otherwise, cost with everything read again included. The rule for a win was written before each round. Round 1: 25 % cheaper on average and cheaper on both tasks. Round 2: 15 % or more on both tasks. Both: no hidden test fails, and a blind score at most 0.3 lower.
    - Long results cut at 8,000 characters (3 runs per task): 6 % cheaper, blind score 7.83 against 8.50. Not adopted.
    - A standing rule to read parts instead of whole files: 18 % cheaper in round 1 (2 runs per task), which did not hold. All 6 runs per task: 7 % and 12 % cheaper, blind score equal. Not adopted.
    - Low effort (2 runs per task): 11 % and 12 % cheaper, blind score 8.25 against 8.50. Unclear, not adopted.
    - All hidden tests passed. One low-effort patch failed a test it had written itself: cause unknown, run once.
  - What is left (calculated): Opus 5.6 costs 1.85 times Opus 5.5 on these two tasks, and about 1.65 times with either the rule or low effort. About nine tenths of the difference is command results stored in the cache. Both models run about as many commands, but Opus 5.6 takes in nearly four times the text: whole files read with `cat` (6.2 against 0.5 per run) and larger ranges. The rule did not change the whole-file reading. Two tasks and few runs: a hint about other work, not a proof.
  - DECIDED (orchestrator, 29 Dec 2026): nothing is switched on and the comparison is closed, no more paid runs for it.
- [ ] **WAITS** Opus 5.6 reads whole files where a part would do; it is the largest part left of its extra cost (n8fr5mqd), and an instruction did not change it. If it is tried again, then as a mechanism in the tool, not as a sentence. Not to be started now: waits for the orchestrator's word (29 Dec 2026) ^vt6kq9rn
- [ ] The status bar's accounts are read to the end while the person changes threads. Read from the code, not reproduced: each change starts the read anew (`status.ts`, key `asked`), and after a write the one before it ends 2 s later, so a list that takes longer than the person stays on a thread never answers. Wanted: a thread change waits for the read under way, with a test. Found repairing the accounts panel (orchestrator's order 4f9056e0), not started. ^w4cr7nzb
- [ ] The Spend API credit switch does not cover a Mistral key written straight into `models.accounts` with no AI account row: `mistral/*` calls on it are billed whatever the switch says (`plugins/ai-accounts/README.md`, rule 8). No such key is set on 2026-12-26, so nothing spends today. Waits until one is set or the lead starts it: refuse the key, or put it under the same switch (lead, mail 2a607d31) ^d8n3w6tk
- [ ] The extra usage amount of an account is kept over time beside its quota readings (`ai_accounts_quota_readings` holds only the windows), so "when did it last grow, and which turns ran then" has an answer. Seen 26 December: 56 EUR on one login, day unknown, while calls had run with its 5-hour window at 100 % on 20 and 21 December. Lead mail bcbfaacc. Recorded, not started. ^r4k8w2nx
- [ ] An account pin records who set it. Today `ai_accounts_sticky` keeps no author, so the sweep for stopped subagents (`personPicked` in delegation) reads every pin as a person's choice and leaves the child waiting, even when an agent set the pin: seen 26 December. A turn's own follow-up does move on. Left: store person or agent with the pin, and let only a person's pin hold a child. Waits for the lead to start it (mail af0282c6) ^p3n7v9kt
- [ ] **WAITS** A thread is warned when its project's rules file is larger than what Codex reads: the warning names the file, its size, the limit and the setting to raise, so that a cut is never silent. Also open: a check of the app-server launch against the real CLI. Starts when the setting for that limit is on main ^hw5rk8dn

- [x] Label old or missing account limits explicitly (bdf878b5cdba). ^0hbtdfrk

## Compaction summary

- [x] Claude Code's compaction summary can be held to a number of words. ^m6tq2sbz
- [x] The short summary is tried on a real thread; not adopted, stays off (orchestrator, 29 Dec 2026). It wrote less than half the usual words, though a third more than asked, and the size after a summary fell by about a third; it lost working rules, although the rules had been written to a file just before. One sample, no second one planned ^r4dn8wcy
- [x] The last line of an agent mail says that thanks or a plain status go with `"wake": false`; today such a mail starts a turn that does nothing. `mail-text.ts` in the threads plugin reads that line and must still match. Done: `node --run test:remote -- submit unit` on the agent-mail and mail-text tests, red `7c83e0bb553c2758`, green `62e74a32776996e4`; commit e50bdc51844. ^m6wq3tvh
- [x] Check in the running version: the claude.ai skills listed by name (`agent-runtimes.claudeAiSkillsByName`, without their descriptions). Asked: a named skill still loads its body, a new session shows the fifteen skills by name, an existing session keeps its setting, and the prompt size of a start is measured again on the running version. Starts when the change is on main. ^k7swr3tc
  - Done on 29 Dec 2026 (claude 2.1.354). Two small real calls with the same `skillOverrides` loaded the body of `anthropic-skills:pdf`, once by its name and once picked from a plain request. New sessions of the running version list all fifteen by name in less than half the characters; sessions opened before keep the long list. The size of the list was measured, not the whole first prompt.
