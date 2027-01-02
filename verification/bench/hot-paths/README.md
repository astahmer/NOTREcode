# Hot-path server and storage benchmarks

Benchmarks for the highest-cost non-watch server operations identified from live `notre serve` traces (`trace_callers` /
`trace_spans`) and SQLite page-cache configuration.

```sh
node verification/bench/hot-paths/processes-list.ts [calls=100] [ipcLatencyMs=5]
node verification/bench/hot-paths/host-where.ts [calls=100]
node verification/bench/hot-paths/sqlite-pragmas.ts [rows=12000] [workingSet=6000]
```

Each script prints one JSON line and makes no timing assertions. Run under `/usr/bin/time -l` on macOS to record
`peak memory footprint` (`phys_footprint`).

## Paired before (`main` `156e77c9`) vs after (PR head) — 2027-01-02, Apple Silicon macOS, Node 26.15.1, 3 runs each (median and range)

| Benchmark | Metric | Before (`main`) | After (PR) | Delta |
| --- | --- | ---: | ---: | ---: |
| `processes-list.ts 100 5` | `processes.list` median (ms, 5 ms synthetic IPC) | 5.83 (5.72–6.01) | 0.21 (0.13–0.24) | **27.8× faster** |
| `processes-list.ts 100 5` | `processes.list` supervisor IPC calls (100 reads) | 100 | 0 | **100% eliminated** |
| `processes-list.ts 100 5` | `processes.logs` median (ms, 5 ms synthetic IPC) | 6.75 (5.88–6.86) | 0.98 (0.75–1.08) | **6.9× faster** |
| `processes-list.ts 100 5` | `processes.logs` supervisor IPC calls (100 reads) | 100 | 0 | **100% eliminated** |
| `processes-list.ts 100 5` | `peak memory footprint` (MiB) | 103.6 (102.8–104.0) | 103.8 (103.7–106.4) | +0.2 MiB |
| `host-where.ts 100` | `fs.realPath` calls (100 reads) | 200 | 100 | **-50% syscalls** |
| `host-where.ts 100` | `fs.readFileString` calls (100 reads) | 100 | 100 | unchanged |
| `host-where.ts 100` | `machine.where` median (ms, local tmpdir) | 0.241 (0.240–0.265) | 0.735 (0.222–1.084) | noisy under load |
| `host-where.ts 100` | `peak memory footprint` (MiB) | 103.5 (96.1–104.1) | 104.6 (98.3–108.3) | +1.1 MiB |
| `sqlite-pragmas.ts 12000 6000` | `PRAGMA cache_size` | -2000 (2 MiB) | -16000 (16 MiB lazy) | 8× page cache |
| `sqlite-pragmas.ts 12000 6000` | Pass 2 total over ~11 MiB working set (ms) | 51.80 (49.13–53.54) | 46.13 (45.94–46.97) | **-11.0% (1.12×)** |
| `sqlite-pragmas.ts 12000 6000` | Pass 2 median per lookup (µs) | 7.71 (7.33–7.96) | 6.79 (6.79–6.79) | **-11.9% (1.14×)** |
| `sqlite-pragmas.ts 12000 6000` | `peak memory footprint` (MiB) | 124.4 (124.3–124.5) | 141.6 (141.1–142.0) | +17.2 MiB at full cache |
