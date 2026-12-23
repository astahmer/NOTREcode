# Web traffic: per-operation call and byte budgets

```sh
node verification/src/scratch/main.ts record --dir <scratch> --minutes 5 --thread-tabs 0 --no-host-panel --out <out>
node verification/bench/web-traffic/judge.ts idle <out>/summary.json
```

`judge.ts` reads a `scratch record` `summary.json` and judges it against one scenario of `budgets.json`: the window's
total WebSocket calls and logical bytes received, each operation the baseline recorded, and `unlisted` for an operation
the baseline never saw (a new poll). A value at its ceiling is in budget. It prints the totals and every red row and
exits 1 on any red row. `verification/test/traffic-budget.test.ts` holds the judge to that.

CI runs `verification/test/web-traffic-budget.system.test.ts` in the `system` job: it starts a scratch instance, records
`cold` (30 s) and `idle-2min`, and fails on any red row. The 5-minute scenarios stay manual.

| Scenario          | Recording (`recorder` in `budgets.json`)   | Baseline (2026-12-24, max of two runs) | Total ceiling       |
| ----------------- | ------------------------------------------ | -------------------------------------- | ------------------- |
| `cold`            | 30 s, list tab, Host panel open            | 93 calls, 3 219 kB                     | 110 calls, 3 863 kB |
| `idle`            | 5 min, list tab, Host panel closed         | 54 calls, 207 kB                       | 68 calls, 249 kB    |
| `idle-host-panel` | 5 min, list tab, Host panel open (one run) | 146 calls, 3 499 kB                    | 178 calls, 4 199 kB |
| `idle-2min`       | 2 min, list tab, Host panel closed         | 54 calls, 207 kB                       | 68 calls, 250 kB    |

`host.processes` lists every process of the host, so its bytes follow the machine: its ceiling is twice a busy host's.
`onboarding.status` says what each setup step found on the host, so its bytes follow the agent CLIs installed there: one
read takes about 9 kB on `m1`, which has eight, and its ceiling holds a page to one read there.
Per-operation ceilings are the baseline with headroom: calls `max(n + 1, ⌈1.25 n⌉)`, bytes `max(1.2 b, b + 2 kB)`
rounded up to a kB; `unlisted` is 2 calls and 16 kB. The scratch home is the default one (scripted model, no seeded
threads), so thread-list and thread-open bytes are far below a real home. The goals for a home with 200 threads and a
500-message thread: catalogs on an unchanged reload ≤ 10 kB, a cold thread open ≤ 150 kB, a reopen ≤ 5 kB with no list
call, archiving one thread ≤ 2 kB with no `threads.list`, a hidden tab with no periodic request, and `messages.list` p95
≤ 100 kB on the server. When a slice lowers a number, re-record and lower its
ceiling in the same revision.

## What the byte work saved (2026-12-24)

A folded page, brotli page files, and the contract list only when it changed. An idle tab makes 54 calls in 5 minutes instead
of 97, on a scratch home (measured); the page of the 60 most recent real threads has a median of 18.5 kB deflated instead of
31.6 kB (calculated). Live updates sent within 30 ms of one another share one message (`server.joinWindowMs`): a streamed turn
takes 23 kB instead of 40 (measured, before folding). What was left out:
[31-deferred](../../../plans/31-deferred.md#network-traffic-2026-12-23).
