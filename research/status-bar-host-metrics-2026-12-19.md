# How do the best tools show live host metrics in a status bar? (2026-12-19)

The Host status items read `host.metrics` every 5 s per item: 61 of the 265 calls an idle page makes in five minutes,
each answer the full metrics payload. Owner: "replicate best".

## Leaders (seats Opus 5.5 and GPT-6.3 Astra, from recall; `.tmp/replicate-best/2026-12-19/r1/`; Flash unavailable)

| Tool                         | Refresh                               | Push or pull                  | Hidden           |
| ---------------------------- | ------------------------------------- | ----------------------------- | ---------------- |
| Stats (exelban), iStat Menus | 1–2 s, per module, disk slower        | local sampler                 | n/a              |
| btop / htop                  | 2 s / 1.5 s, CPU as an interval delta | local sampler                 | n/a              |
| Windows Task Manager         | 0.5 / 1 / 4 s or paused               | local sampler                 | paused option    |
| Netdata dashboard            | 1 s collection                        | server collects, page streams | stops refreshing |
| Grafana                      | 5 s minimum by default                | query poll                    | visibility-aware |

Common shape: one sampler shared by every viewer, compact rounded values in the bar, detail in the panel, nothing
sent to a view nobody looks at.

## Decision

1. `host.status` is a server stream: it samples every `statusIntervalMs` (5 s by default) and pushes the five fields the
   bar shows only when the words it draws change (CPU percent, memory used, disk free, as `HostFormat` writes them).
2. Each status item follows it only while its tab is visible (`PageVisibility.follow`): a hidden tab costs nothing and a
   shown one gets the current reading at once. A failed feed hides the item and follows again after 30 s.
3. `host.metrics` stays the tool and the Host panel's read on every channel.

Deferred: a cadence per metric (disk every 60 s) and process-free probes (`os.cpus` deltas, `statfs`).
