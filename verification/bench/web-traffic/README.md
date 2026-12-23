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

| Scenario          | Recording (`recorder` in `budgets.json`) | Baseline (2026-12-20, `main` `bfa30728`)  | Total ceiling          |
| ----------------- | ---------------------------------------- | ----------------------------------------- | ---------------------- |
| `cold`            | 30 s, list tab, Host panel open          | 88 calls, 4 029 kB                        | 110 calls, 4 836 kB    |
| `idle`            | 5 min, list tab, Host panel closed       | 97 calls, 284 kB                          | 100 calls (the target) |
| `idle-host-panel` | 5 min, list tab, Host panel open         | 142 calls, 6 187 kB (84 calls Host panel) | 178 calls, 7 425 kB    |
| `idle-2min`       | 2 min, list tab, Host panel closed       | 74 calls, 282 kB (max of two runs)        | 93 calls, 338 kB       |

Per-operation ceilings are the baseline with headroom: calls `max(n + 1, ⌈1.25 n⌉)`, bytes `max(1.2 b, b + 2 kB)`
rounded up to a kB; `unlisted` is 2 calls and 16 kB. The scratch home is the default one (scripted model, no seeded
threads), so thread-list and thread-open bytes are far below a real home. The goals for a home with 200 threads and a
500-message thread: catalogs on an unchanged reload ≤ 10 kB, a cold thread open ≤ 150 kB, a reopen ≤ 5 kB with no list
call, archiving one thread ≤ 2 kB with no `threads.list`, a hidden tab with no periodic request, and `messages.list` p95
≤ 100 kB on the server. When a slice lowers a number, re-record and lower its
ceiling in the same revision.
