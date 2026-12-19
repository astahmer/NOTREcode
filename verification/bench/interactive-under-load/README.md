# Interactive calls under load

Measures what the page waits for while the host is busy. It probes `ui.contributions` (no SQL), `inbox.counts`, `inbox.list`, `threads.get` and `inbox.markRead` every 250 ms on a fixed clock. Background workers cycle `usage.thread`, `ui.contextCards`, `threads.list`, `runs.list` and `workstream.board`, and a writer sends `notifications.send` every 500 ms.

```sh
NOTRECODE_TOKEN=… node verification/bench/interactive-under-load/main.ts <ws-url> <seconds> <backgroundWorkers> <threadId>
```

Run it against a scratch serve, never the live one: it writes notifications.

1. Data: an APFS clone of the live DB (`cp -c` of the file and its WAL, `PRAGMA wal_checkpoint(TRUNCATE)`, `PRAGMA quick_check`).
2. Serve: `serve --port 0 --no-hot --json` on that data.
3. CPU load: busy shell loops, one per core you want to take.

Land gates run on fleet hosts, so local "gate load" here means CPU burners plus whatever the host already runs.

## Baseline, 2026-12-19 (M4, 10 cores, 1.6 GB DB)

Idle (host load 8-14, 60 s, includes post-boot), ms:

| op               | p50 | p95  | max  |
| ---------------- | --- | ---- | ---- |
| ui.contributions | 34  | 5646 | 8407 |
| inbox.counts     | 62  | 5693 | 8458 |
| inbox.list       | 38  | 5658 | 8422 |
| threads.get      | 39  | 5660 | 8425 |
| inbox.markRead   | 49  | 5689 | 8454 |

Loaded (12 burners + 6 background workers + writer, 120 s, load 16-24), ms:

| op               | p50  | p95   | max   |
| ---------------- | ---- | ----- | ----- |
| ui.contributions | 3552 | 13386 | 16647 |
| inbox.counts     | 7374 | 18265 | 20367 |
| inbox.list       | 5806 | 16380 | 19702 |
| threads.get      | 5505 | 15929 | 19543 |
| inbox.markRead   | 5696 | 16253 | 19663 |

`ui.contributions` reads no SQL and still waits seconds. The serve's one synchronous SQLite connection blocks the event loop for 1.4-16.6 s in most 5 s windows; 99 s of the 125 s window ran inside statements of 20 ms or more.
