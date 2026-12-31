# Settings › Harnesses: what a person waits for, and what a read costs

## What a person waits for: Settings › Harnesses, from opening the section to rows drawn

One `notre serve --port 0` per build with `plugins enable tracing` on a fresh home, owner link minted from
`<home>/secrets/SERVER_OWNER`, Chromium at 1280×800. The server gets 8 s after it prints its address, then the page opens
Settings and leaves the dialog 3 s before the tab is pressed, so the capture measures the section rather than a Settings
shell still drawing. The timer is the `Harnesses` tab's click → the first CLI row drawn
(`#harnesses [data-provider="claude"]`). Cold = the first open in that process; warm = a fresh document on the same
process (reload → Settings → Harnesses). 3 runs each, medians; `notre traces list --operation harness.updatePlan` reads the
request's own spans back.

| cell (wall, ms)                   | before (main@origin)         | after, as committed       | after, this revision      |
| --------------------------------- | ---------------------------- | ------------------------- | ------------------------- |
| cold: first open, fresh server    | 859                          | 853                       | 855                       |
| warm: every open after            | 1 336                        | 326                       | **117**                   |
| cold, traced `harness.updatePlan` | 762                          | 453                       | 443                       |
| warm, traced `harness.updatePlan` | 846                          | 268                       | **96**                    |
| runs (cold / warm), mm            | 859/1336, 1336/832, 853/1361 | 860/343, 847/326, 853/324 | 857/206, 848/117, 855/111 |

What the numbers say:

1. The owner's wait is the repeat open, and it is gone: 1 336 ms → 117 ms (11×). Before the cache every open probed every
   CLI again; a warm read now stats the candidates and spawns nothing.
2. The first open on a fresh process is unchanged (859 → 855 ms), because it still probes every CLI once. Its traced span
   did drop (762 → 443 ms): the probes overlap six at a time instead of two.
3. The remaining wall (≈ 400 ms) sits between the click and the operation: the Settings dialog and the section's island.

One cell not to quote as the read's cost: when the tab is pressed while the Settings shell is still drawing, cold reads
842 → 1 869 ms on both after builds. That follows the page's own work, not the read: with the dialog settled it
disappears (855 ms), and removing the read's duplicate `PATH` scan and dropping probe concurrency back to 2 each left
that cell unchanged (1 850 / 1 846 ms). The section's cost is the two rows above.

## The CLI wall 1653 → 2708 ms was not a boot regression

Same build, one fresh process and home per run, median of 3 (a fresh process is the only cold read: the cache lives in
the process):

| command                               | before   | after, as committed | after, this revision |
| ------------------------------------- | -------- | ------------------- | -------------------- |
| `notre --version`                     | 27 ms    | 24 ms               | 25 ms                |
| `notre ops list` (boot, all builtins) | 358 ms   | 340 ms              | 341 ms               |
| `notre harness versions`              | 1 357 ms | 1 201 ms            | 1 170 ms             |
| `notre harness plan`                  | 1 324 ms | 1 193 ms            | 1 125 ms             |
| traced `harness.versions`             | 644 ms   | 472 ms              | 447 ms               |

Boot is identical (`ops list` boots every builtin and prints the registry), and the version read is faster, not slower.
The 2 708 ms came from the machine, not the code: the change's own run at the time recorded `notre harness versions` median
2 058 ms with a 5 331 ms maximum, on a loaded host. What did grow inside the operation on the committed build is real but
small in a quiet process: the read ran two passes over `PATH` before the first probe — a fingerprint pass (`stat` plus an
unused `realPath` for every candidate) and then `locate` (`stat` plus `realPath`) — and the fingerprint pass was serial
(552 pairs, 326 ms of the warm open above).

## What this revision changes

1. One scan over `PATH` per read: a cold read takes its stamps from the `locate` pass it already runs; a warm read stats
   concurrently and never locates. The stamp format is unchanged, so an installer that swaps an executable still
   invalidates the row (`plugins/ai-accounts/test/harness-versions.system.test.ts`, 7 tests, passes).
2. The fingerprint `stat` pass overlaps 8 at a time instead of one at a time.
3. `Fingerprint.real` is deleted: it was written on every read and never compared.

## Reproducing

```sh
# one bundle per revision you compare
node apps/cli/build.ts --no-binaries --out-dir <out>/bundle
```

Then, per build: a fresh `NOTRECODE_HOME`, `notre plugins enable tracing`, `config set web.settingsOpensIn overlay`,
`config set web.setupOpens never`, `notre serve --port 0`; mint the owner link by `POST <url>/invoke/web.signIn` with
`Bearer <home>/secrets/SERVER_OWNER`; Playwright: `#connection[data-status="connected"]` →
`[data-plugins="loaded"]` → `#open-settings` → `dialog role=tab name="Harnesses"` → time to
`#harnesses [data-provider="claude"]`; then reload the page and repeat for the warm cell. Read the spans with
`notre traces list --operation harness.updatePlan --json --since <epoch-ms>` and `notre traces get <trace> --json`.
The CLI rows are `node apps/cli/src/main.ts <command> --json` with `HOME`/`NOTRECODE_HOME` on a fresh directory.
