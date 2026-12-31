# What a tool call costs along a long turn

Every tool call asks the run journal whether it was reported before, and how often its activity started. Both questions
read and parsed every event of the run, so each call of a long turn cost more than the one before. The journal
(`keysOf` in `plugins/runs/src/journal.ts`) now remembers where each key is and reads only the events since the last call.

```sh
node verification/bench/run-events/main.ts        # 1,000 calls
node verification/bench/run-events/main.ts 4000   # a longer turn
```

`measure.ts` runs one turn on a scratch database: a started report, one journaled activity and a finished report per
call, four events a call. To compare two versions, run it with each version of `journal.ts`.

## Numbers

2026-12-24, fleet worker `eve`, 1,000 calls (4,003 events), three rounds, run beside other unit tests, both versions on
the same base. Milliseconds of journal work per call, mean of each tenth of the turn, the range over the rounds:

| part of the turn          | before       | after        |
| ------------------------- | ------------ | ------------ |
| first tenth               | 1.8–3.6      | 1.6–3.4      |
| fifth tenth               | 5.4–7.1      | 1.5–2.2      |
| last tenth                | 9.9–12.5     | 1.5–1.8      |
| write-ahead log per event | 16.1–16.2 kB | 15.5–15.7 kB |

Nothing about what a tool call writes changed, so the small difference in the log is not a saving to count on.

A table of keys filled by triggers was measured first: 2.0–2.3 ms in the last tenth, but 19.8 kB of log per event (+22%),
because each key touches one more page.

## The watchdog's looks

The watchdog asks three questions about running turns on every look: which calls hang (`hungCalls`), which runs stand
still (`stalledRuns`) and how often a call was started again (`countRedrive`). They read every event of each run too.
Now the journal also remembers which calls are open, and a look at a run that moved ends at its newest event.

```sh
node verification/bench/run-events/watchdog.ts 10 1000   # 10 runs of 1,000 calls
```

2026-12-24, `eve`, median of five looks in milliseconds, both versions in one run:

| look                           | 10 runs × 1,000 calls | 1 run × 4,000 calls |
| ------------------------------ | --------------------- | ------------------- |
| `hungCalls`                    | 52.9 → 4.6            | 19.3 → 0.84         |
| `hungCalls`, first after start | 60 → 176              | 21 → 64             |
| `stalledRuns`, runs that moved | 8.8 → 0.26            | 2.6 → 0.35          |
| `stalledRuns`, quiet runs      | 8.8 → 6.0             | 3.8 → 4.0           |
| `countRedrive`, every run      | 19.8 → 5.0            | 7.2 → 0.8           |

The first look after a start costs about three times what it did, once, and a single quiet run gains nothing in
`stalledRuns`. The journal remembers 64 runs: with more quiet runs than that, some are read again on each look.

## Limits

- The first call after a restart reads all the events of its run once.
- The tool itself does nothing here, so this is the journal's share of a call, not what a person waits for.
- Events are small. Larger bodies made the old read slower still.

A quiet run was still compared by the newest time among all its events, read again at every look. The journal now
remembers that time with the keys. 2026-12-31, this repository's orchestrating Linux host (8 cores), two rounds of each
version, 10 runs × 1,000 calls, `stalledRuns` on quiet runs, median of five looks: 5.96–6.44 → 0.68–0.75 ms (the first
look after the hung-call look, which already read the events: 6.3–6.5 → 0.87–0.98 ms).
