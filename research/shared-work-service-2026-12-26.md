# How do outside people take work from a public task list without two of them doing the same?

The repository carries the text, a small always-on service carries only who has a task. The text
of every shared item is public in the repository before the service sees it, so the service can hold nothing private,
and there is nothing to merge: the list has one writer. The one hard part is the claim: exclusive, expiring, numbered,
checked on every write, and obeyed by the maintainer's own agents too. No existing tracker does this and runs on
Cloudflare with SQLite; the parts to copy are named below. Decision:
[plans/work/workstream-backends.md](../plans/work/workstream-backends.md).

## References

Asked as a neutral need to three models (GPT-6.3 Astra, Claude Opus 5.6, DeepSeek Flash), then read at the source on
2026-12-26. Star counts are of that day.

1. Beads (`gastownhall/beads`, MIT, 29,870 stars): short ids, `ready`, claim, JSON output for agents.
2. git-bug (GPL-3.0, 10,928 stars): issues as append-only operations inside git.
3. TaskChampion sync server (MIT, 204 stars): a very small server that stores versions and knows nothing of tasks.
4. bolt-issues (MIT, new, 0 stars) and slate (MIT, new, 0 stars): small trackers on Workers and Durable Objects.
5. Linear's free plan: 250 issues (<https://linear.app/pricing>).
6. Cloudflare's own pages: [Durable Objects pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/),
   [Durable Objects limits](https://developers.cloudflare.com/durable-objects/platform/limits/),
   [spending limits](https://developers.cloudflare.com/durable-objects/platform/spend-management/),
   [extra free accounts](https://developers.cloudflare.com/fundamentals/account/create-account/).
7. Our own `apps/landing-store-worker`: one SQLite Durable Object that already hands out leases, tested in workerd.

## Findings

| Finding | Who | How known | Constraint | Ours today | Verdict |
| --- | --- | --- | --- | --- | --- |
| A claim is a lease; a second taker is told who holds it | bolt-issues | source | needs one place that decides | `backlog.claim`, one installation only | adopt |
| A claim carries a number that only grows; an old one is refused | landing store | our source, tested in workerd | the server gives the number | pushes to main only | adapt to every write |
| A write repeated with the same id gives the same answer | bolt-issues, slate | source | the service keeps the ids | none for claims | adopt |
| Tokens and invitations are stored as hashes and checked against the member on every request | slate | source | no cache | `plugins/team` stores invitation hashes | adopt |
| One plain "what is free" command with JSON | Beads | docs | short ids | `backlog.list ready: true` | adopt |
| A restored service must not revive old claims | slate | source (its failure list) | clients can be ahead of it | not handled | adopt: a new epoch ends all claims and tokens |
| The claim itself lives in git | Beads | docs | two clones that have not synced can both claim | no | reject |
| Issues as operations in git | git-bug | docs | contributors need its tool; same claim problem | no | reject |
| Issues on the code host, with a bot that serialises `/take` | GitHub | docs; all three reviewers would start here | assignees do not expire; an outsider can be assigned after commenting | `plugins/workstream-github` maps a plan to an issue, not an item | rejected: the owner chose the service (2026-12-26) |
| A hosted tracker | Linear | pricing page | free plan ends at 250 issues, 321 items could be shared | adapter planned as B5 | reject |
| Contributors connect to the maintainer's own server | our `team`, `members`, `federation` | our source | must be awake; holds everything private | built | reject for this |

## Cost

Read on Cloudflare's pages on 2026-12-26, load calculated, nothing deployed.

| | Free plan, a day | Expected, a day | Paid plan ($5), a month |
| --- | --- | --- | --- |
| Requests to the object | 100,000 | 5,760 | 1 M, then $0.15 a million |
| Time awake | 13,000 GB-s | at most 10,800 GB-s | 400,000 GB-s, then $12.50 a million |
| Rows written | 100,000 | under 1,000 | 50 M, then $1.00 a million |
| Storage | 5 GB | a few MB | 5 GB, then $0.20 a GB |
| At the limit | requests fail until 00:00 UTC, no bill | | is billed, unless a spending limit is set |

Expected load: 20 computers reading every 5 minutes (5,760); taking and handing in add a few dozen. An object awake
all day costs 0.125 GB × 86,400 s = 10,800 GB-s; between requests it can sleep, which is not counted. A spending limit
on the paid plan covers the whole account, does not promise a maximum bill and stops the account's other objects as
well. One person may open up to five extra free accounts under the same login.

## What the reviews changed

Three models reviewed the design against a copy of the code without names (scores 4, 5, 4), then its next version (7,
6, 6.5). All three would start with GitHub Issues and a bot, and build the service only when that falls short. Kept
from it: the list is replaced only if its version has not moved; claims end after a restore, under a new random epoch;
our own agents take shared items as well, and landing refuses an item somebody else holds; linking a thread is not
taking, because threads are linked to work they put off; a hand-in has a deadline; no comments in the first version,
so no outside text reaches an agent through the service.

## Skip

- D1, R2, Queues, WebSockets: one object with SQLite covers this size.
- `packages/outside-sync` for this path: it merges fields two sides may edit, and here each fact has one owner. Its
  outbox also keeps one waiting write per item, so a second comment would replace the first.
- An offline queue: a failed write says so and can be repeated safely.

## Couldn't check

- What the Cloudflare account uses today: that needs a sign-in.
- Whether one publish of 321 items stays under the free plan's 10 ms of processor time per request; the
  first test in workerd measures it, and the list goes in parts only if it does not.
- `lomeyollc/hive`, named by one model: the page answers 404.
- Whether a claim in Beads is exclusive between two computers that have not synced: its docs do not show it.
