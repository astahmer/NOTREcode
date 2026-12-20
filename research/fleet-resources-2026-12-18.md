# Fleet panel: every machine's resources at a glance (2026-12-18)

The need: one glance at the Fleet panel tells which machine is busy, which is near full and which can take more work.

## References

1. Beszel, All Systems (https://beszel.dev/image/dashboard.png): one row per system, a value then a thin bar per
   metric (CPU, memory, disk), green under the threshold and amber over it, Net as a number.
2. Proxmox VE, node and datacenter summaries (pve-docs `gui-node-summary.png`, `gui-datacenter-summary.png`): usage
   bars with the value beside them, a cluster-wide total.

## Element by element

| Element                   | Best product                           | Before                       | Verdict                                                                                                     |
| ------------------------- | -------------------------------------- | ---------------------------- | ----------------------------------------------------------------------------------------------------------- |
| Per-host meters           | Beszel: value then bar, one per metric | Text summary (`resourcesOf`) | Adopt: CPU, memory, load, disk and slots as value plus a 6 px bar, the Host panel's meter markup and tokens |
| Threshold colour          | Beszel: green → amber                  | None                         | Adapt: success under 65 %, warning from 65 %, danger from 90 %; a red step Beszel lacks                     |
| Aligned columns           | Beszel table                           | n/a                          | Adapt: a five-column grid up to 48rem, so meters line up across rows without a table header                 |
| This machine              | Proxmox node summary                   | Only workers listed          | Adopt: the local host first, read by `host.metrics` with no worker                                          |
| Busy slots                | none of the references                 | `Busy · n/m` badge           | Build: a slots meter, the signal the references lack for "can take more work"                               |
| Phone                     | Beszel scrolls a table sideways        | n/a                          | Build: the five meters stay in one row, label over value over bar                                           |
| Sort and filter by metric | Beszel                                 | none                         | Deferred: four to ten hosts do not need it yet                                                              |
| History sparklines        | Beszel system page                     | none                         | Deferred (VISION §11 line 40)                                                                               |

## Council

Seats: Claude Opus 5.5, Codex (default model, gpt-6-luna; Astra was not selected), DeepSeek v4.1 Flash (OpenCode free).
Pair: our panel against Beszel's All Systems at 1280, plus ours at 390.

| Seat           | Round 1 | Round 2 |
| -------------- | ------- | ------- |
| Claude Opus    | 6.5     | 7       |
| Codex          | 7       | 8       |
| DeepSeek Flash | 7.5     | 7       |
| Median         | 7       | 7       |

Round 1 findings acted on: meters took only the left 60 % of a row (now five equal columns up to 48rem); the normal
meter shared the busy dot's blue (now the success tone); the phone wrapped meters 3 + 2 (now one row of five).

Left outside this change (pre-existing chrome, named by the seats): the header count leaves out a host named before it
joined, the `×N` chip has no label, `now` repeats on connected rows, and the Add a machine button outweighs the title.

Round 2 asks left open, all in the panel's existing row chrome rather than the meters: a labelled column header with
sort and filter, shorter rows, a placeholder where this machine has no slots. Tracked as plans/17 FR1; the meters land
at median 7 with every seat choosing ours over Beszel for the need.
