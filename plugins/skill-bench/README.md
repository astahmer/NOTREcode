# @notrecode/skill-bench

Says whether a skill (a `SKILL.md` folder) is any good, and plays two skills against each other: a new skill against no
skill, two versions of one skill, or up to six rival skills for the same job. Every run is an ordinary `evals.run` run
(isolated, budgeted, recorded); the bench adds a static lint, trigger accuracy, a blind pairwise judge played in both
orders, the statistics that say whether a difference is real, and an Elo leaderboard
([plan](../../plans/work/agent-profiles-and-evals.md) §14).

**Off by default**: a match spends tokens, so only a person can start one (or a draft): an agent, a trigger or an
a scheduling trigger is refused and told which command to give you. Reading results, estimates and the lint stay open to agents.
Turn it on with `notre plugins enable skill-bench` (it needs `evals`,
`models` and `skills`).

| Operation                | Kind     | What it does                                                                                                                                |
| ------------------------ | -------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `skillbench.lint`        | query    | Free checks of a skill: front matter, name, description length and wording, body size in tokens and lines, files it names that are missing. |
| `skillbench.draft`       | mutation | One model call proposes tasks (judged by a rubric) and trigger cases (should load, should stay out) as `.eval.json` files to review.        |
| `skillbench.estimate`    | query    | The match's tasks, runs, eval cost, pairwise judge cost and total, and every reason `skillbench.run` would refuse. Spends nothing.          |
| `skillbench.run`         | mutation | Plays the match through `evals.run`, judges each pair blind in both orders, stores and returns the match.                                   |
| `skillbench.matches`     | query    | Stored matches, newest first, optionally for one skill.                                                                                     |
| `skillbench.match`       | query    | One match whole (default: the newest).                                                                                                      |
| `skillbench.leaderboard` | query    | Elo per player (`name@hash8`, or `none`) over every stored pair.                                                                            |

The Skill arena panel shows a contest's ranking and its duels, and the latest match as a versus card (each side's score, passes, cost, tokens, time, how often
the skill loaded, trigger recall and specificity), the verdict, the score-difference and win-rate intervals as gauges,
each task's pair, the leaderboard and every match.

A match in play shows live in the panel, whether the panel started it or `notre skill-bench run` in a shell. Every process on one home shares the board through the event bus, so an open app follows a match a shell plays
(with `events.backend` set to `in-process`, it does not). A match that is stopped or killed ends its board and says so
within 30 seconds.

## A match

```sh
notre skill-bench lint --dir /abs/path/release-notes
notre skill-bench draft --source '{"dir":"/abs/path/release-notes"}' --model opencode-go/deepseek-v4.1-flash --budget-micros 50000
# read and edit ~/.notrecode/evals/skill-release-notes-*.eval.json (or the project's .notrecode/evals), then:
notre skill-bench estimate --a '{"dir":"/abs/path/release-notes"}' --b '"none"' --budget-micros 200000 \
  --judge.model opencode-go/glm-5.1 --judge.budget-micros 100000
# or judge on a subscription: a claude or codex account of evals.accounts, no API key, no price
#   notre config set evals.accounts '["codex-main"]'
#   --judge.model gpt-6.3-astra --judge.account codex-main --judge.budget-micros 1
notre skill-bench run … --accept-total-micros <the estimate's total>
notre skill-bench leaderboard
# several skills for the same job, on the same tasks, ranked
notre skill-bench estimate --a '{"skill":"release-notes"}' --b '{"skill":"changelog"}' --more '["none"]' …
```

1. **Sides**: `a` is a skill, installed (`{"skill":"name"}`) or a folder (`{"dir":"/abs/path"}`); `b` is another one
   or `"none"` (the default). The same folder twice is refused.
2. **One seat**: both sides are installed under one name (A's, or B's when A is `none`), so trigger cases name one skill
   for both, routing reads only each side's description, and the judge never learns which side is which.
3. **Tasks**: by default every eval task whose `skill` names a side; or pass `tasks`. A task graded only by
   `skill-loaded` scorers is a trigger case: it counts toward recall and specificity, never toward a pair.
4. **Mode**: `installed` (default) puts the skill in the run's own home, so the agent must find it by its description;
   `inline` puts its instructions in the prompt, which measures the guidance alone. A CLI agent on a subscription
   account always plays `inline`: it reads its own skills folder, not notrecode's. Trigger cases need `installed`, so they
   are left out there, and the estimate and the result name them.

5. **Contest**: `more` adds one to four players (three to six in all). Each plays every task once, every two of them are
   judged against each other, and each duel is stored as its own match with the ranking of the whole contest. A winner
   is named only when it beat every other player beyond chance; otherwise the summary names the duel still open. In
   the panel, press **Add skill**.
6. **Parallel** (`parallel`, off by default): agents on different subscription accounts play at the same time, and runs
   on one account still take turns. Every player plays on every agent, so no side gets a faster lane. Runs then share
   the machine, so their times compare less well. A judge on an account that also plays waits for that account's run:
   give the judge an account of its own to finish sooner. In the panel, tick **Play different accounts at the same
   time**, offered once two accounts play.

## Accounts

1. A match uses only the accounts you list: `notre config set evals.accounts '["claude-main"]'`. Another account is refused
   with that command. So is one whose plan is used up, or one that may bill extra usage.
2. Each run, judge call and draft on an account is an ordinary agent turn with the account's own limits. No sign-in is
   copied, moved or linked. Runs work in a folder of their own, removed afterwards; the judge and the draft get no tools.
3. Your own skills and instructions are kept out of the turns, with one exception: Codex always reads its profile's
   `AGENTS.md`. Both sides then play with the same file, and the panel and the command output say so.
4. A draft sends the skill's own files (up to 20,000 characters each, 60,000 in all) to the account or model you picked,
   and nothing from your threads or repositories. The panel says what is sent, and where, before you press it.

## Is the difference real

1. **Repeats** (default 3): each task runs that many times per side, and the pairs are matched by task and attempt.
2. **Score difference**: the mean of A − B over the pairs, with a seeded 95 % bootstrap interval. Under three pairs the
   interval is [-1, 1]: nothing is decided.
3. **Pairwise judge**: each pair is judged twice, the side shown first drawn at random, then swapped. A judge that
   picks the same position both times has a position bias, and the pair is a tie. A's win rate (a tie counts half)
   carries a Wilson interval.
4. **Verdict**: `a` or `b` only when the evidence clears chance on that side and nothing points the other way;
   otherwise `unclear`, with the summary saying why.
5. **Leaderboard**: Elo (start 1000, K 32) over every stored pair, oldest first; the judge's winner, else the higher
   score. Dry matches stay off it unless `includeDry`.

## Cost

`skillbench.estimate` adds the eval's estimate and the pairwise judging's (two calls per judged pair, priced from the
judge's model). The judge has its own hard budget (`judge.budgetMicros`): an estimate above it is refused, and so is a
judge whose price is unknown. A judge on a subscription `account` runs each comparison as one `evals.ask` turn
and is priced at zero. `skillbench.run` refuses a match above `acceptTotalMicros`. A draft is one call, refused
above its own `budgetMicros`, and never overwrites a file.
