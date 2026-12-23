# boot-audit: what every command boots

The follow-up to [config-set.md](config-set.md): `notre config set` booted all 74 built-ins and built a second generation,
and the owner asked whether that was systemic. It was. This note measures every hand-written and generated command of
the bundle (plugins booted, generations built, wall time), with and without a running `notre serve`, names the causes,
and measures the generic fix (golden rule 10, [plans/03 § performance budgets](../../../plans/03-harness.md#performance-budgets)).

## Headline

713 rows: the 710 commands `notre guide commands --json` lists below the bare `notre`, plus `notre --version`, `notre help` and
`notre --help`. "After" counts the five `knownWidened` rows (below) as the whole boots they now are.

| Rows                                | Before |  After |
| ----------------------------------- | -----: | -----: |
| boot every built-in (66–80 entries) |    490 |    234 |
| boot every built-in twice           |      5 |      4 |
| boot their plan (3–12 entries)      |    117 |    374 |
| boot nothing (`--version`, help, …) |     90 |     90 |
| long-running or skipped             |     11 |     11 |
| build two generations               |    310 |    153 |
| plugins resolved, all rows summed   | 38 077 | 19 994 |

The 257 commands that moved from every built-in to their plan (164 generated writes, 83 generated queries, 10
hand-written) resolve a median of 80 → 5 built-ins; their median wall time went 2 452 → 1 461 ms without a server and
2 235 → 1 530 ms with one (single samples per command on a loaded host, so read the medians, not one row). A running
`notre serve` changes no boot set: only `notre serve` itself (it exits at once when one runs) and `notre web login` differ
between the two columns.

## The causes

1. **A write derived no boot set.** Only queries recorded the built-in entries of their plan (`exposed/manifest.ts`),
   because only a query may be run again when the narrowed boot left something out. All 322 exposed writes, and every
   hand-written command that names one, booted every built-in. `config set` was the one row that listed its entries by
   hand, and that list was incomplete: `config.set`'s plan also holds `self-improve`'s timing wrapper and `mcp`'s caller
   guard.
2. **A generated query without `cli.capabilities` ignored its recorded set.** 98 exposed queries carry a boot set but no
   capability list. Their one-shot boot asked for the plugin host (a run pins it, so a command that may start or wake a
   run must load it), and a boot that loads the plugin host composes every enabled built-in, whatever set it was given:
   every built-in plus an extra generation, for `notre config history` as for `notre threads list --json` from a script.
3. **Legitimately whole** (still every built-in after the fix: 233 rows in the sweep, before the five widened ones): queries about the runtime itself (`plugin-manager`,
   `mcp`, `compositions`: 72), operations served or touched by a keyed entry nobody can bound (`runs`, `ai-accounts`,
   `triggers`, `models`, `secret-stores`, …: 67, and 13 more whose plan reaches one), writes that may start a run
   (`agent-loop`, `plans`, `watchtower`: 18), commands that name no operation (`ops run`, `tool`, `replay record`: 6),
   commands of plugins a default installation leaves off (`budgets`, `compute`, `fleet`, `drop`, `accounts provision`,
   …: 41; 16 of them boot nothing since, below), whose operations the shipped snapshot does not hold, and 16 with a set that still booted whole in the sweep
   (the manifest rewrite after a config write, below, or a widen the sweep's own home had learned).

## The fix

Since 2026-12-23 no write narrows and a read narrows only when it is in `tooling/cli-exposed-snapshot/compared.ts` (checked by `apps/cli/bench/compared-reads.ts`); `knownWidened` is gone.
The rows below are the state of 2026-12-12.

One derivation for every operation, from the registry (rules 15 and 16): the entries of every plugin in the operation's
plan, `runs` and `plugin-manager`, and what those entries require. Nobody lists a set by hand; `config set`'s declared
`boot` is gone.

1. A write records its set like a query, unless a run-kind entry is in its plan (the run would pin a narrowed generation
   `notre serve` cannot resume) or a runtime-describing entry serves it (`plugins.enable`). A runtime-describing entry that
   only guards or observes a write (`mcp`'s caller check sits on every write) is booted with the rest of the plan.
2. A narrowed boot never loads the plugin host: it starts and wakes no run.
3. A write is never run twice. When the narrowed boot reaches an operation it left out before any write began, the call
   runs once more on every built-in (as a query always did). When a write had begun, the command stops with the missing
   operation, its plugin and the next step, and the installation remembers the operation
   (`<home>/cache/cli-boot-widened.json`), so its next call boots whole.
4. Operations whose answer differed on their derived set are listed in `exposed/widened.ts` (`knownWidened`) and boot
   whole: the sweep found five (`agentPresets.set`, `disk.rootAssign`, `host.open`, `notifications.sendTest`,
   `toolkit.describe`). Their implementations test for an operation outside their plan and report its absence themselves,
   so no resolution failure reaches the boot. A guard test keeps the list to operations this build exposes.

## Wall time, representative commands

Ten alternating pairs per row, one scratch home per side (median of 10, ms; load 14–30):

| Command                                  | Before, no server | After, no server | Before, server | After, server |
| ---------------------------------------- | ----------------: | ---------------: | -------------: | ------------: |
| `notre --version`                        |                99 |               93 |             73 |            81 |
| `notre threads new` (hand-written write) |             1 926 |            1 455 |          1 705 |         1 212 |
| `notre drafts create` (generated write)  |             1 942 |            1 318 |              — |             — |
| `notre config history` (generated query) |             3 392 |            1 787 |          1 636 |         1 094 |
| `notre config get` (already narrowed)    |             1 632 |            1 330 |            763 |           773 |
| `notre config set` (was hand-listed)     |             1 157 |            1 317 |            776 |           784 |

`threads new` boots 80 → 9 entries, `drafts create` 66 → 5, `config history` 78 → 3 with one generation instead of two.
`config set` boots 5 entries instead of the 3 its row listed: the two it had left out are in `config.set`'s plan
(`self-improve`'s timing wrapper and `mcp`'s caller guard), and the derived set boots them; that costs it about 0.15 s
without a server and nothing measurable with one.

## Follow-ups fixed (same day)

1. **A config write left the command manifest stale.** Two effects. A write that keeps the installation a default one
   (`config set server.port`, `cli.aliases`) still sent the next generated command through a whole boot to rewrite a
   manifest the shipped snapshot already is: the snapshot is now the table whenever this build shipped it, the config
   names no plugin of its own and no plugin file is loaded, whatever older manifest sits on disk. A write that turns a
   plugin on or sets one of its settings did the opposite: hand-written commands kept narrowing on the snapshot's sets,
   which a default installation derived, so the plugin was left out of plans it now belongs to (with `tracing` on,
   `config.get`'s plan holds `tracing`, and `notre config get` booted without it; `threads.create` no longer narrows at all,
   and `notre threads new` still booted 8 entries). A hand-written command now narrows on the snapshot only where it is the
   table, else on this project's manifest while its key holds, else on every built-in. The config switches that change
   what boots also count `federation.enabled` and a selected user profile beside `plugins.*`.
2. **A command of a plugin that is off booted every built-in before it said so.** A contributed command run here
   (not `--remote`, not server-bound) whose plugin the config files and this build's declarations say is off runs its
   own module with nothing booted: every call it makes reaches a caller that serves none of the plugin's operations,
   the answer a full boot gave it, so a module with its own words keeps them (the relay names `notre web login`, then
   `notre plugins enable relay` and the `relay.url` it needs). A module that only reaches such a call, dies on it or
   needs its `prepare` gets the plugin, that it is off and `notre plugins enable <id>` (rule 11): the same refusal the
   pre-boot guard gives a generated command. A plugin one of whose own commands switches it on (`notre budgets set`
   enables budgets) keeps answering in its own words, so `budgets` still boots.

Scratch homes on a 12-thread Linux CI host (Node v24.21.0, load 2–9), `--no-binaries --no-web` bundles: base = `351ac219`,
fix = this change. Cells are `plugins booted · generations built · wall ms` from `NOTRECODE_BOOT_TRACE=1`.

| Row                                                                     |          Base |          Fix |
| ----------------------------------------------------------------------- | ------------: | -----------: |
| `notre drop` (and its 8 verbs), off by default                          |  66 · 1 · 755 |  0 · 0 · 215 |
| `notre pair`, `devices list/trust/revoke/self`, `relay status`          |  66 · 1 · 740 |  0 · 0 · 215 |
| `notre portals attach <link>`                                           |  78 · 2 · 992 |  0 · 0 · 213 |
| `notre budgets`, `budgets list` (answers for itself)                    |  66 · 1 · 745 | 66 · 1 · 750 |
| `notre config history` after `config set server.port`, manifest on disk | 78 · 2 · 1266 |  3 · 1 · 612 |
| `notre config get` with `tracing` on, manifest current                  |   3 · 1 · 591 |  4 · 1 · 643 |
| `notre threads new` with `tracing` on, manifest current                 |   8 · 1 · 566 | 67 · 1 · 862 |

Ten alternating pairs (median ms): `notre drop list` 746 → 214, `notre devices list` 740 → 215, `notre config history` right
after a config write on a home with a manifest 1 234 → 591. The last two rows are the price of a correct set: the base
booted without a plugin in the command's plan.

The relay rows were measured on the first version, which refused before the module loaded. Running the module instead
was re-timed on one later bundle on the same host while the lander loaded it, 10 runs each (median ms): `devices list`
424, `relay status` 409, `drop list` 419, `portals attach` 442. That is the same as `drop`, which loads no module, and
the scratch home still has no `data` directory.

## Not fixed here

1. An implementation that degrades on a missing operation without failing (`toolkit.describe` answered "the agent-loop
   plugin is off") is only caught by comparing answers, as this sweep did: rerun it after a change to the derivation.
2. After a write that names a plugin, hand-written commands boot whole until the next generated command (or a
   `plugins` command) rewrites the manifest: a hand-written boot may leave capabilities out, so it never writes one.
3. Rows still booting whole while a feature is off, none of them a built-in entry the config switches off: `budgets` (7,
   answers for itself), the server-bound `compute` and `fleet` rows (10, the work is the server's), `federation` (4,
   hosted by `federation.enabled`), `accounts provision` (5), `assist` (2), `join`, `plugins forget`.

## Method

Built on the Mac (`node apps/cli/build.ts --no-binaries --no-web`, about 3 s), copied to a 12-thread Linux CI host (Ryzen 5
2600, 12 threads, Linux 6.18, Node v24.21.0) and run there: before = `446b37ba` (`config set` with its declared set),
after = this change. Each side had its own scratch `NOTRECODE_HOME`, `HOME` and project directory under `~/fleet/tmp-ci`;
the "server" columns ran a scratch `notre serve --port 0` on that home. The host also ran fleet CI and other helpers' runs
(load 22–47), so wall times are single samples with wide error bars; the boot counts are exact.

Per row: `NOTRECODE_BOOT_TRACE=1 node <side>/notre.mjs <words> --json`, stdin closed, 20 s limit (a stream or daemon that
outlives it is "long-running"). A generated command gets its required fields from its input schema as `--input`; a
hand-written one gets the positional or flag its `missing_required` refusal names, up to four retries. Plugins booted is
the count of `plugin resolve` rows of the trace, generations the count of `registry build` rows. Six commands that touch
the host outside the scratch home were skipped (`serve install`, `lkg install-shim`, `lkg promote`, `lkg rollback`,
`lkg config`, `upgrade`). Answers were compared by exit code and error code between before and after; the five that
differed for a reason other than the scratch home's state became `knownWidened`.

Cells are `plugins booted · generations built · wall ms`. † boots every built-in after the fix (`knownWidened`): its
"after" cell is from the final bundle, without a server.

| Command                               | Kind                     | Before, no server | Before, server | After, no server |  After, server |
| ------------------------------------- | ------------------------ | ----------------: | -------------: | ---------------: | -------------: |
| `notre --version`                     | hand local               |       0 · 0 · 107 |     0 · 0 · 91 |      0 · 0 · 104 |     0 · 0 · 69 |
| `notre help`                          | hand local               |       0 · 0 · 687 |    0 · 0 · 696 |      0 · 0 · 756 |    0 · 0 · 630 |
| `notre --help`                        | hand local               |       0 · 0 · 486 |    0 · 0 · 481 |      0 · 0 · 408 |    0 · 0 · 476 |
| `notre repl`                          | hand mutation            |       0 · 0 · 582 |    0 · 0 · 612 |      0 · 0 · 501 |    0 · 0 · 734 |
| `notre replay`                        | hand local               |       0 · 0 · 436 |    0 · 0 · 586 |      0 · 0 · 418 |    0 · 0 · 613 |
| `notre replay record`                 | hand local               |     78 · 2 · 3507 |  78 · 2 · 2892 |    78 · 2 · 3344 |  78 · 2 · 3789 |
| `notre replay play`                   | hand local               |       0 · 0 · 892 |    0 · 0 · 610 |      0 · 0 · 810 |   0 · 0 · 1059 |
| `notre tui`                           | hand local               |       0 · 0 · 575 |    0 · 0 · 582 |      0 · 0 · 545 |    0 · 0 · 502 |
| `notre status`                        | hand query               |     66 · 1 · 2828 |  66 · 1 · 2848 |    66 · 1 · 2357 |  66 · 1 · 2685 |
| `notre ops`                           | hand local               |      0 · 1 · 1034 |   0 · 1 · 1046 |      0 · 1 · 968 |   0 · 1 · 2023 |
| `notre ops list`                      | hand local               |      0 · 1 · 1306 |    0 · 1 · 822 |     0 · 1 · 1106 |   0 · 1 · 1117 |
| `notre ops describe`                  | hand local               |      0 · 1 · 1138 |    0 · 1 · 508 |      0 · 1 · 915 |    0 · 1 · 912 |
| `notre ops run`                       | hand local               |     78 · 3 · 2769 |  78 · 3 · 2220 |    78 · 3 · 2411 |  78 · 3 · 2717 |
| `notre ops watch`                     | hand local               |     78 · 2 · 2178 |  78 · 2 · 2696 |    78 · 2 · 3928 |  78 · 2 · 3409 |
| `notre ops explain`                   | hand query               |     78 · 2 · 2042 |  78 · 2 · 3458 |    78 · 2 · 2041 |  78 · 2 · 3564 |
| `notre ops exposed`                   | hand query               |      0 · 0 · 1061 |   0 · 0 · 1739 |      0 · 0 · 797 |   0 · 0 · 1340 |
| `notre chat`                          | hand mutation            |     78 · 2 · 2608 |  78 · 2 · 4033 |    78 · 2 · 2224 |  78 · 2 · 4043 |
| `notre server status`                 | hand local               |       0 · 0 · 566 |    0 · 0 · 901 |      0 · 0 · 756 |    0 · 0 · 739 |
| `notre server stop`                   | hand local               |       0 · 0 · 521 |    0 · 0 · 744 |      0 · 0 · 594 |    0 · 0 · 700 |
| `notre server restart`                | hand local               |      0 · 0 · 1702 |   0 · 0 · 2251 |     0 · 0 · 1663 |   0 · 0 · 2015 |
| `notre server reload`                 | hand local               |       0 · 0 · 621 |    0 · 0 · 913 |      0 · 0 · 421 |    0 · 0 · 861 |
| `notre server unload`                 | hand local               |       0 · 0 · 757 |    0 · 0 · 884 |      0 · 0 · 354 |    0 · 0 · 881 |
| `notre serve`                         | hand local               |      long-running |   0 · 0 · 1721 |     long-running |   0 · 0 · 1727 |
| `notre serve install`                 | hand local               |           skipped |        skipped |          skipped |        skipped |
| `notre plugins revert`                | hand mutation            |      0 · 0 · 2136 |   0 · 0 · 1202 |      0 · 0 · 931 |   0 · 0 · 1274 |
| `notre plugins forget`                | hand (op off by default) |     76 · 2 · 4558 |  76 · 2 · 2788 |    76 · 2 · 2210 |  76 · 2 · 2839 |
| `notre setup`                         | hand query               |     78 · 2 · 4090 |  78 · 2 · 4287 |    78 · 2 · 4000 |  78 · 2 · 4415 |
| `notre trust`                         | hand query               |     66 · 1 · 3284 |  66 · 1 · 2640 |    66 · 1 · 2217 |  66 · 1 · 3118 |
| `notre logs`                          | hand query               |      0 · 0 · 1727 |   0 · 0 · 1451 |      0 · 0 · 889 |   0 · 0 · 1311 |
| `notre tool`                          | hand local               |     78 · 2 · 4948 |  78 · 2 · 4247 |    78 · 2 · 2878 |  78 · 2 · 4696 |
| `notre guide`                         | hand local               |       0 · 0 · 691 |    0 · 0 · 719 |      0 · 0 · 548 |    0 · 0 · 796 |
| `notre completions`                   | hand local               |       0 · 0 · 806 |    0 · 0 · 771 |      0 · 0 · 552 |    0 · 0 · 717 |
| `notre lkg status`                    | hand local               |       0 · 0 · 745 |   0 · 0 · 1022 |      0 · 0 · 554 |    0 · 0 · 869 |
| `notre lkg list`                      | hand local               |       0 · 0 · 670 |    0 · 0 · 823 |      0 · 0 · 565 |    0 · 0 · 863 |
| `notre lkg promote`                   | hand local               |           skipped |        skipped |          skipped |        skipped |
| `notre lkg rollback`                  | hand local               |           skipped |        skipped |          skipped |        skipped |
| `notre lkg install-shim`              | hand local               |           skipped |        skipped |          skipped |        skipped |
| `notre lkg config`                    | hand local               |           skipped |        skipped |          skipped |        skipped |
| `notre upgrade`                       | hand local               |           skipped |        skipped |          skipped |        skipped |
| `notre acp`                           | hand mutation            |     78 · 2 · 2549 |  78 · 2 · 3638 |    78 · 2 · 2223 |  78 · 2 · 3169 |
| `notre activity`                      | hand query               |     78 · 2 · 2299 |  78 · 2 · 3161 |    78 · 2 · 1940 |  78 · 2 · 3162 |
| `notre threads steer`                 | hand query               |     78 · 2 · 2226 |  78 · 2 · 2920 |    78 · 2 · 2109 |  78 · 2 · 2775 |
| `notre threads interrupt`             | hand query               |     78 · 2 · 3351 |  78 · 2 · 2999 |    78 · 2 · 1932 |  78 · 2 · 2933 |
| `notre accounts provision plan`       | hand (op off by default) |       0 · 0 · 577 |    0 · 0 · 530 |      0 · 0 · 468 |    0 · 0 · 530 |
| `notre accounts provision approve`    | hand (op off by default) |       0 · 0 · 472 |    0 · 0 · 513 |      0 · 0 · 589 |    0 · 0 · 529 |
| `notre accounts provision send`       | hand (op off by default) |     66 · 1 · 2609 |  66 · 1 · 2063 |    66 · 1 · 2071 |  66 · 1 · 2110 |
| `notre accounts provision list`       | hand (op off by default) |     66 · 1 · 2406 |  66 · 1 · 1983 |    66 · 1 · 1983 |  66 · 1 · 2299 |
| `notre accounts provision revoke`     | hand (op off by default) |     66 · 1 · 2661 |  66 · 1 · 1994 |    66 · 1 · 2250 |  66 · 1 · 2788 |
| `notre get-help`                      | hand (op off by default) |      0 · 0 · 1074 |   0 · 0 · 1194 |     0 · 0 · 1220 |   0 · 0 · 1361 |
| `notre assist`                        | hand (op off by default) |     70 · 1 · 2322 |  70 · 1 · 2520 |    70 · 1 · 2258 |  70 · 1 · 2966 |
| `notre assist list`                   | hand local               |     66 · 1 · 1983 |  66 · 1 · 3154 |    66 · 1 · 1981 |  66 · 1 · 3001 |
| `notre assist mcp`                    | hand local               |     66 · 1 · 2434 |  66 · 1 · 2604 |    66 · 1 · 2717 |  66 · 1 · 2178 |
| `notre budgets`                       | hand (op off by default) |     66 · 1 · 2329 |  66 · 1 · 3099 |    66 · 1 · 2073 |  66 · 1 · 2627 |
| `notre budgets status`                | hand (op off by default) |     66 · 1 · 2137 |  66 · 1 · 2105 |    66 · 1 · 2092 |  66 · 1 · 2615 |
| `notre budgets list`                  | hand (op off by default) |     66 · 1 · 2589 |  66 · 1 · 2703 |    66 · 1 · 2516 |  66 · 1 · 2372 |
| `notre budgets show`                  | hand (op off by default) |     66 · 1 · 1965 |  66 · 1 · 2249 |    66 · 1 · 2667 |  66 · 1 · 2533 |
| `notre budgets set`                   | hand (op off by default) |    157 · 3 · 2901 | 157 · 3 · 3504 |   157 · 3 · 3709 | 157 · 3 · 3998 |
| `notre budgets remove`                | hand (op off by default) |       0 · 0 · 549 |    0 · 0 · 680 |      0 · 0 · 756 |    0 · 0 · 620 |
| `notre budgets override`              | hand (op off by default) |     79 · 2 · 2219 |  79 · 2 · 2716 |    79 · 2 · 3055 |  79 · 2 · 3387 |
| `notre budgets resume`                | hand (op off by default) |     79 · 2 · 2583 |  79 · 2 · 3069 |    79 · 2 · 2556 |  79 · 2 · 2398 |
| `notre checkpoints rewind`            | hand mutation            |     70 · 1 · 1971 |  70 · 1 · 2353 |     6 · 1 · 1844 |   6 · 1 · 1631 |
| `notre compute providers`             | hand (op off by default) |     67 · 1 · 1812 |  67 · 1 · 2141 |    67 · 1 · 2840 |  67 · 1 · 2187 |
| `notre compute provision`             | hand (op off by default) |       0 · 0 · 539 |    0 · 0 · 549 |      0 · 0 · 568 |    0 · 0 · 886 |
| `notre compute list`                  | hand (op off by default) |     67 · 1 · 2125 |  67 · 1 · 2254 |    67 · 1 · 2562 |  67 · 1 · 2904 |
| `notre compute show`                  | hand (op off by default) |     67 · 1 · 2227 |  67 · 1 · 2842 |    67 · 1 · 3371 |  67 · 1 · 2919 |
| `notre compute release`               | hand (op off by default) |     67 · 1 · 1864 |  67 · 1 · 2737 |    67 · 1 · 1835 |  67 · 1 · 2507 |
| `notre config get`                    | hand query               |      3 · 1 · 1346 |   3 · 1 · 1825 |     3 · 1 · 1341 |   3 · 1 · 2279 |
| `notre config set`                    | hand mutation            |      3 · 1 · 1265 |   3 · 1 · 1416 |     5 · 1 · 1416 |   5 · 1 · 1933 |
| `notre config unset`                  | hand mutation            |      3 · 1 · 1420 |   3 · 1 · 1798 |     5 · 1 · 1430 |   5 · 1 · 1579 |
| `notre config undo`                   | hand mutation            |      3 · 1 · 1197 |   3 · 1 · 1890 |     5 · 1 · 1517 |   5 · 1 · 1405 |
| `notre config diff`                   | hand query               |      3 · 1 · 1273 |   3 · 1 · 1773 |     3 · 1 · 1237 |   3 · 1 · 1671 |
| `notre config search`                 | hand query               |      3 · 1 · 1466 |   3 · 1 · 1449 |     3 · 1 · 1397 |   3 · 1 · 1284 |
| `notre config schema`                 | hand query               |      3 · 1 · 1479 |   3 · 1 · 1569 |     3 · 1 · 1250 |   3 · 1 · 1316 |
| `notre config export`                 | hand query               |      3 · 1 · 1707 |   3 · 1 · 1992 |     3 · 1 · 1618 |   3 · 1 · 1935 |
| `notre config import`                 | hand mutation            |     67 · 1 · 1974 |  67 · 1 · 2661 |     5 · 1 · 1570 |   5 · 1 · 1366 |
| `notre config edit`                   | hand query               |     67 · 1 · 2125 |  67 · 1 · 2403 |    67 · 1 · 2280 |  67 · 1 · 2959 |
| `notre drafts watch`                  | hand query               |     67 · 1 · 1821 |  67 · 1 · 2304 |    67 · 1 · 1954 |  67 · 1 · 2027 |
| `notre drop`                          | hand (op off by default) |     67 · 1 · 1973 |  67 · 1 · 2433 |    67 · 1 · 2137 |  67 · 1 · 1985 |
| `notre drop send`                     | hand (op off by default) |     67 · 1 · 2004 |  67 · 1 · 2423 |    67 · 1 · 2120 |  67 · 1 · 2125 |
| `notre drop targets`                  | hand (op off by default) |     67 · 1 · 1859 |  67 · 1 · 2114 |    67 · 1 · 2297 |  67 · 1 · 1981 |
| `notre drop list`                     | hand (op off by default) |     67 · 1 · 2073 |  67 · 1 · 2087 |    67 · 1 · 2197 |  67 · 1 · 2146 |
| `notre drop open`                     | hand (op off by default) |     67 · 1 · 1880 |  67 · 1 · 2125 |    67 · 1 · 2103 |  67 · 1 · 2186 |
| `notre drop watch`                    | hand (op off by default) |     67 · 1 · 1450 |  67 · 1 · 1969 |    67 · 1 · 1869 |  67 · 1 · 2054 |
| `notre drop accept`                   | hand (op off by default) |     67 · 1 · 1558 |  67 · 1 · 2158 |    67 · 1 · 1841 |  67 · 1 · 2738 |
| `notre drop decline`                  | hand (op off by default) |     67 · 1 · 1292 |  67 · 1 · 2398 |    67 · 1 · 1630 |  67 · 1 · 3201 |
| `notre drop revoke`                   | hand (op off by default) |     67 · 1 · 1457 |  67 · 1 · 3128 |    67 · 1 · 1951 |  67 · 1 · 2145 |
| `notre threads remote list`           | hand (op off by default) |     67 · 1 · 1414 |  67 · 1 · 2376 |    67 · 1 · 1672 |  67 · 1 · 2041 |
| `notre identity`                      | hand query               |     67 · 1 · 1428 |  67 · 1 · 2156 |    67 · 1 · 1941 |  67 · 1 · 2626 |
| `notre federation id`                 | hand (op off by default) |     67 · 1 · 1779 |  67 · 1 · 2496 |    67 · 1 · 1920 |  67 · 1 · 3236 |
| `notre share`                         | hand (op off by default) |       0 · 0 · 525 |    0 · 0 · 611 |      0 · 0 · 757 |    0 · 0 · 427 |
| `notre accept`                        | hand (op off by default) |     67 · 1 · 2103 |  67 · 1 · 2807 |    67 · 1 · 2567 |  67 · 1 · 3403 |
| `notre fleet enroll`                  | hand (op off by default) |     67 · 1 · 1631 |  67 · 1 · 2898 |    67 · 1 · 2666 |  67 · 1 · 1416 |
| `notre fleet workers`                 | hand (op off by default) |     67 · 1 · 1509 |  67 · 1 · 1138 |    67 · 1 · 2491 |  67 · 1 · 1201 |
| `notre fleet run`                     | hand (op off by default) |     67 · 1 · 1304 |  67 · 1 · 1478 |    67 · 1 · 2107 |  67 · 1 · 1324 |
| `notre fleet drain`                   | hand (op off by default) |     67 · 1 · 1551 |  67 · 1 · 1284 |    67 · 1 · 2367 |  67 · 1 · 1576 |
| `notre worker join`                   | hand local               |       0 · 0 · 450 |    0 · 0 · 399 |      0 · 0 · 568 |    0 · 0 · 450 |
| `notre worker cache clear`            | hand local               |       0 · 0 · 705 |    0 · 0 · 724 |      0 · 0 · 811 |    0 · 0 · 691 |
| `notre tests run`                     | hand (op off by default) |     67 · 1 · 1329 |  67 · 1 · 1678 |    67 · 1 · 1821 |  67 · 1 · 1577 |
| `notre mcp serve`                     | hand query               |     79 · 2 · 2496 |  79 · 2 · 2454 |    79 · 2 · 3731 |  79 · 2 · 2077 |
| `notre mcp add`                       | hand mutation            |     67 · 2 · 1743 |  67 · 2 · 1538 |    67 · 2 · 2436 |  67 · 2 · 1535 |
| `notre mcp login`                     | hand mutation            |     67 · 1 · 1594 |  67 · 1 · 1505 |    67 · 1 · 2561 |  67 · 1 · 1566 |
| `notre memory note`                   | hand mutation            |     68 · 1 · 1801 |  68 · 1 · 1473 |     5 · 1 · 1561 |    5 · 1 · 934 |
| `notre usage`                         | hand query               |       3 · 1 · 997 |    3 · 1 · 854 |     3 · 1 · 1562 |    3 · 1 · 821 |
| `notre usage report`                  | hand query               |       3 · 1 · 917 |    3 · 1 · 823 |     3 · 1 · 1099 |    3 · 1 · 802 |
| `notre join`                          | hand (op off by default) |     67 · 1 · 1677 |  67 · 1 · 1508 |    67 · 1 · 2312 |  67 · 1 · 1481 |
| `notre plugins discover`              | hand query               |     67 · 2 · 1892 |  67 · 2 · 1540 |    67 · 2 · 2387 |  67 · 2 · 1679 |
| `notre plugins list`                  | hand query               |     79 · 2 · 2272 |  79 · 2 · 1860 |    79 · 2 · 2798 |  79 · 2 · 1971 |
| `notre plugins info`                  | hand query               |     79 · 2 · 1750 |  79 · 2 · 1777 |    79 · 2 · 1946 |  79 · 2 · 2278 |
| `notre plugins permissions`           | hand query               |     79 · 2 · 1655 |  79 · 2 · 1820 |    79 · 2 · 2249 |  79 · 2 · 1996 |
| `notre plugins install`               | hand mutation            |     79 · 2 · 3402 |  79 · 2 · 3439 |    79 · 2 · 4532 |  79 · 2 · 5182 |
| `notre plugins add`                   | hand mutation            |     79 · 2 · 2733 |  79 · 2 · 4347 |    79 · 2 · 3713 |  79 · 2 · 3225 |
| `notre plugins update`                | hand mutation            |     79 · 2 · 1741 |  79 · 2 · 2750 |    79 · 2 · 2196 |  79 · 2 · 2091 |
| `notre plugins remove`                | hand mutation            |     79 · 2 · 1786 |  79 · 2 · 2100 |    79 · 2 · 2298 |  79 · 2 · 2189 |
| `notre plugins enable`                | hand mutation            |     79 · 2 · 1629 |  79 · 2 · 1999 |    79 · 2 · 2529 |  79 · 2 · 2246 |
| `notre plugins disable`               | hand mutation            |     79 · 2 · 2171 |  79 · 2 · 2157 |    79 · 2 · 2334 |  79 · 2 · 2037 |
| `notre plugins configure`             | hand mutation            |     79 · 2 · 1831 |  79 · 2 · 2116 |    79 · 2 · 2060 |  79 · 2 · 2643 |
| `notre plugins onboarding`            | hand query               |     79 · 2 · 1711 |  79 · 2 · 2483 |    79 · 2 · 2131 |  79 · 2 · 3249 |
| `notre packs preview`                 | hand query               |     79 · 2 · 2029 |  79 · 2 · 2620 |    79 · 2 · 2616 |  79 · 2 · 2912 |
| `notre packs install`                 | hand query               |     79 · 2 · 1758 |  79 · 2 · 2966 |    79 · 2 · 2929 |  79 · 2 · 2667 |
| `notre packs update`                  | hand query               |     79 · 2 · 1481 |  79 · 2 · 2736 |    79 · 2 · 2822 |  79 · 2 · 2746 |
| `notre packs export`                  | hand query               |     79 · 2 · 1973 |  79 · 2 · 2445 |    79 · 2 · 3858 |  79 · 2 · 2671 |
| `notre portals attach`                | hand (op off by default) |     79 · 2 · 1762 |  79 · 2 · 2800 |    79 · 2 · 3497 |  79 · 2 · 2787 |
| `notre processes logs`                | hand query               |     71 · 1 · 2101 |  71 · 1 · 3214 |    71 · 1 · 3034 |  71 · 1 · 2935 |
| `notre pair`                          | hand (op off by default) |     67 · 1 · 1580 |  67 · 1 · 1998 |    67 · 1 · 2047 |  67 · 1 · 2099 |
| `notre devices list`                  | hand (op off by default) |     67 · 1 · 1806 |  67 · 1 · 2516 |    67 · 1 · 2110 |  67 · 1 · 1903 |
| `notre devices confirm`               | hand (op off by default) |       0 · 0 · 354 |    0 · 0 · 563 |      0 · 0 · 655 |    0 · 0 · 427 |
| `notre devices trust`                 | hand (op off by default) |     67 · 1 · 3423 |  67 · 1 · 2576 |    67 · 1 · 2386 |  67 · 1 · 2695 |
| `notre devices revoke`                | hand (op off by default) |     67 · 1 · 1636 |  67 · 1 · 2446 |    67 · 1 · 2522 |  67 · 1 · 2138 |
| `notre devices self`                  | hand (op off by default) |     67 · 1 · 1584 |  67 · 1 · 1814 |    67 · 1 · 2438 |  67 · 1 · 1690 |
| `notre relay status`                  | hand (op off by default) |     67 · 1 · 1862 |  67 · 1 · 1761 |    67 · 1 · 2162 |  67 · 1 · 1220 |
| `notre review list`                   | hand query               |      4 · 1 · 1265 |   4 · 1 · 1478 |     4 · 1 · 1335 |   4 · 1 · 1554 |
| `notre review comment`                | hand mutation            |     67 · 1 · 1858 |  67 · 1 · 1815 |     6 · 1 · 1483 |   6 · 1 · 1795 |
| `notre envelopes list`                | hand query               |      4 · 1 · 1108 |   4 · 1 · 1405 |     4 · 1 · 1189 |   4 · 1 · 1395 |
| `notre threads digest`                | hand query               |     67 · 1 · 2080 |  67 · 1 · 2404 |    67 · 1 · 2028 |  67 · 1 · 2967 |
| `notre runs watch`                    | hand query               |      long-running |   long-running |     long-running |   long-running |
| `notre runs follow`                   | hand query               |     67 · 1 · 2928 |  67 · 1 · 1598 |    67 · 1 · 1604 |  67 · 1 · 1879 |
| `notre runs stop`                     | hand query               |     67 · 1 · 1936 |  67 · 1 · 1832 |    67 · 1 · 2283 |  67 · 1 · 1742 |
| `notre runs approve`                  | hand query               |     79 · 2 · 3630 |  79 · 2 · 2123 |    79 · 2 · 2358 |  79 · 2 · 2130 |
| `notre secrets`                       | hand query               |     70 · 2 · 3136 |  70 · 2 · 2243 |    70 · 2 · 2169 |  70 · 2 · 2313 |
| `notre secrets set`                   | hand mutation            |     67 · 1 · 2148 |  67 · 1 · 1706 |    67 · 1 · 1853 |  67 · 1 · 1741 |
| `notre secrets remove`                | hand mutation            |     67 · 1 · 2346 |  67 · 1 · 1855 |    67 · 1 · 1518 |  67 · 1 · 1856 |
| `notre sessions enable`               | hand mutation            |       0 · 0 · 528 |    0 · 0 · 491 |      0 · 0 · 423 |    0 · 0 · 421 |
| `notre skills show`                   | hand query               |     79 · 2 · 2769 |  79 · 2 · 1964 |     3 · 1 · 1049 |    3 · 1 · 914 |
| `notre threads messages`              | hand query               |      5 · 1 · 1459 |   5 · 1 · 1029 |     5 · 1 · 1702 |   5 · 1 · 1122 |
| `notre threads send`                  | hand mutation            |     67 · 1 · 1911 |  67 · 1 · 1771 |    13 · 1 · 1346 |  13 · 1 · 1533 |
| `notre threads tail`                  | hand query               |     67 · 1 · 1955 |  67 · 1 · 2119 |    67 · 1 · 1794 |  67 · 1 · 2027 |
| `notre threads new`                   | hand mutation            |     67 · 1 · 1968 |  67 · 1 · 2243 |     8 · 1 · 1318 |   8 · 1 · 1188 |
| `notre threads show`                  | hand query               |      5 · 1 · 1275 |   5 · 1 · 1082 |     5 · 1 · 1144 |   5 · 1 · 1341 |
| `notre threads import`                | hand mutation            |     67 · 1 · 1596 |  67 · 1 · 2071 |     5 · 1 · 1158 |   5 · 1 · 1266 |
| `notre wake`                          | hand mutation            |       0 · 0 · 456 |    0 · 0 · 737 |      0 · 0 · 636 |    0 · 0 · 725 |
| `notre triggers run`                  | hand (op off by default) |      long-running |   long-running |     long-running |   long-running |
| `notre servers add`                   | hand mutation            |     67 · 1 · 1286 |  67 · 1 · 2311 |    67 · 1 · 4582 |  67 · 1 · 2558 |
| `notre servers list`                  | hand query               |      3 · 1 · 1376 |   3 · 1 · 1488 |     3 · 1 · 1522 |   3 · 1 · 1431 |
| `notre servers remove`                | hand query               |     67 · 1 · 2159 |  67 · 1 · 2311 |    67 · 1 · 1792 |  67 · 1 · 2429 |
| `notre page tools`                    | hand query               |      3 · 1 · 1102 |   3 · 1 · 1527 |     3 · 1 · 1725 |   3 · 1 · 1704 |
| `notre page call`                     | hand mutation            |     67 · 1 · 1534 |  67 · 1 · 2210 |     5 · 1 · 1214 |   5 · 1 · 1382 |
| `notre workspaces recipe`             | hand query               |       5 · 1 · 903 |   5 · 1 · 1562 |     5 · 1 · 1331 |   5 · 1 · 1657 |
| `notre workspaces create`             | hand mutation            |     69 · 1 · 1265 |  69 · 1 · 2349 |     7 · 1 · 1794 |   7 · 1 · 1608 |
| `notre accounts add`                  | gen mutation             |    159 · 3 · 2436 | 159 · 3 · 4146 |   159 · 3 · 3915 | 159 · 3 · 3850 |
| `notre accounts adopt`                | gen mutation             |     80 · 2 · 2472 |  80 · 2 · 3644 |    80 · 2 · 5805 |  80 · 2 · 4150 |
| `notre accounts declare`              | gen mutation             |     80 · 2 · 1683 |  80 · 2 · 2203 |    80 · 2 · 3182 |  80 · 2 · 2498 |
| `notre accounts detect`               | gen query                |     80 · 2 · 2094 |  80 · 2 · 2182 |    80 · 2 · 2880 |  80 · 2 · 2298 |
| `notre accounts disable`              | gen mutation             |     80 · 2 · 1942 |  80 · 2 · 1980 |    80 · 2 · 2688 |  80 · 2 · 2051 |
| `notre accounts enable`               | gen mutation             |     80 · 2 · 1561 |  80 · 2 · 2098 |    80 · 2 · 2680 |  80 · 2 · 2119 |
| `notre accounts import-from`          | gen mutation             |     80 · 2 · 1423 |  80 · 2 · 2158 |    80 · 2 · 2955 |  80 · 2 · 2177 |
| `notre accounts list`                 | gen query                |     69 · 1 · 1268 |  69 · 1 · 2172 |    69 · 1 · 2477 |  69 · 1 · 2130 |
| `notre accounts login`                | gen mutation             |     80 · 2 · 1325 |  80 · 2 · 1772 |    80 · 2 · 2885 |  80 · 2 · 2012 |
| `notre accounts merge-homes`          | gen mutation             |     80 · 2 · 1357 |  80 · 2 · 3888 |    80 · 2 · 3082 |  80 · 2 · 3350 |
| `notre accounts models`               | gen query                |     80 · 2 · 1534 |  80 · 2 · 2689 |    80 · 2 · 2669 |  80 · 2 · 3281 |
| `notre accounts quota`                | gen query                |     80 · 2 · 1700 |  80 · 2 · 3459 |    80 · 2 · 2881 |  80 · 2 · 2097 |
| `notre accounts refresh`              | gen query                |     80 · 2 · 1388 |  80 · 2 · 2673 |    80 · 2 · 3259 |  80 · 2 · 2352 |
| `notre accounts remove`               | gen mutation             |       0 · 0 · 352 |    0 · 0 · 590 |      0 · 0 · 747 |    0 · 0 · 601 |
| `notre accounts status`               | gen query                |     80 · 2 · 1293 |  80 · 2 · 2220 |    80 · 2 · 3039 |  80 · 2 · 2441 |
| `notre accounts update`               | gen mutation             |     80 · 2 · 1652 |  80 · 2 · 3743 |    80 · 2 · 2873 |  80 · 2 · 2515 |
| `notre agent children`                | gen query                |     80 · 2 · 2052 |  80 · 2 · 3419 |     6 · 1 · 1713 |   6 · 1 · 1987 |
| `notre context`                       | gen query                |     80 · 2 · 1709 |  80 · 2 · 4751 |     6 · 1 · 1677 |   6 · 1 · 2182 |
| `notre agent delegate`                | gen mutation             |     80 · 2 · 1907 |  80 · 2 · 2625 |     8 · 1 · 1669 |   8 · 1 · 1816 |
| `notre agent interrupt`               | gen mutation             |     80 · 2 · 2802 |  80 · 2 · 3756 |    80 · 2 · 2727 |  80 · 2 · 4073 |
| `notre mode`                          | gen mutation             |     80 · 2 · 2640 |  80 · 2 · 3403 |    80 · 2 · 2734 |  80 · 2 · 3271 |
| `notre plan approve`                  | gen mutation             |     80 · 2 · 2211 |  80 · 2 · 2934 |    80 · 2 · 2295 |  80 · 2 · 3354 |
| `notre agent steer`                   | gen mutation             |     80 · 2 · 2669 |  80 · 2 · 3011 |    80 · 2 · 2300 |  80 · 2 · 3757 |
| `notre agent tools`                   | gen query                |     80 · 2 · 2617 |  80 · 2 · 3610 |     5 · 1 · 1428 |   5 · 1 · 1830 |
| `notre presets create`                | gen mutation             |     68 · 1 · 2180 |  68 · 1 · 3071 |     5 · 1 · 1321 |   5 · 1 · 1902 |
| `notre presets disable`               | gen mutation             |     68 · 1 · 2187 |  68 · 1 · 3681 |     5 · 1 · 1326 |   5 · 1 · 1653 |
| `notre presets enable`                | gen mutation             |     68 · 1 · 2057 |  68 · 1 · 3787 |     5 · 1 · 1496 |   5 · 1 · 1889 |
| `notre presets list`                  | gen query                |      3 · 1 · 1326 |   3 · 1 · 1720 |     3 · 1 · 1825 |   3 · 1 · 1576 |
| `notre presets remove`                | gen mutation             |     68 · 1 · 2454 |  68 · 1 · 3339 |     5 · 1 · 1766 |   5 · 1 · 1897 |
| `notre presets resolve`               | gen query                |      3 · 1 · 1247 |   3 · 1 · 1680 |     3 · 1 · 1676 |   3 · 1 · 1800 |
| `notre presets set` †                 | gen mutation             |    136 · 2 · 3062 | 136 · 2 · 3550 |    66 · 1 · 3454 | (as no server) |
| `notre presets show`                  | gen query                |     80 · 2 · 3719 |  80 · 2 · 3851 |     3 · 1 · 1298 |   3 · 1 · 2187 |
| `notre presets update`                | gen mutation             |     68 · 1 · 2646 |  68 · 1 · 2534 |     5 · 1 · 2025 |   5 · 1 · 2243 |
| `notre agents enable`                 | gen mutation             |     80 · 2 · 3319 |  80 · 2 · 4569 |     9 · 1 · 1956 |   9 · 1 · 2251 |
| `notre agents events`                 | gen query                |     80 · 2 · 3201 |  80 · 2 · 3379 |     7 · 1 · 1411 |   7 · 1 · 2000 |
| `notre agents show`                   | gen query                |      6 · 1 · 1992 |   6 · 1 · 2078 |     6 · 1 · 1694 |   6 · 1 · 2309 |
| `notre agents list`                   | gen query                |     80 · 2 · 4223 |  80 · 2 · 4045 |     6 · 1 · 1698 |   6 · 1 · 2192 |
| `notre agents mail`                   | gen query                |      4 · 1 · 1646 |   4 · 1 · 1957 |     4 · 1 · 1267 |   4 · 1 · 1715 |
| `notre agents of-thread`              | gen query                |     80 · 2 · 3500 |  80 · 2 · 4040 |     6 · 1 · 1640 |   6 · 1 · 2269 |
| `notre agents read`                   | gen query                |      4 · 1 · 2280 |   4 · 1 · 1746 |     4 · 1 · 1482 |   4 · 1 · 1526 |
| `notre agents remove`                 | gen mutation             |       0 · 0 · 720 |    0 · 0 · 960 |      0 · 0 · 645 |    0 · 0 · 700 |
| `notre agents save`                   | gen mutation             |     80 · 2 · 3950 |  80 · 2 · 4267 |     9 · 1 · 1716 |   9 · 1 · 2090 |
| `notre agents send`                   | gen mutation             |     80 · 2 · 2469 |  80 · 2 · 2907 |     6 · 1 · 1591 |   6 · 1 · 1637 |
| `notre agents templates`              | gen query                |     80 · 2 · 2446 |  80 · 2 · 3335 |     7 · 1 · 1463 |   7 · 1 · 2166 |
| `notre agents threads`                | gen query                |     80 · 2 · 2484 |  80 · 2 · 3119 |     7 · 1 · 1684 |   7 · 1 · 2157 |
| `notre annotations add`               | gen mutation             |     80 · 2 · 2518 |  80 · 2 · 3529 |     6 · 1 · 1610 |   6 · 1 · 2172 |
| `notre annotations list`              | gen query                |      4 · 1 · 1194 |   4 · 1 · 1241 |     4 · 1 · 1226 |   4 · 1 · 1319 |
| `notre annotations remove`            | gen mutation             |       0 · 0 · 676 |    0 · 0 · 803 |      0 · 0 · 642 |    0 · 0 · 619 |
| `notre annotations reveal`            | gen mutation             |     80 · 2 · 2839 |  80 · 2 · 3214 |     6 · 1 · 1629 |   6 · 1 · 2126 |
| `notre annotations send`              | gen mutation             |     80 · 2 · 3043 |  80 · 2 · 3525 |     6 · 1 · 1619 |   6 · 1 · 1947 |
| `notre annotations update`            | gen mutation             |     80 · 2 · 2753 |  80 · 2 · 3710 |     6 · 1 · 1439 |   6 · 1 · 1929 |
| `notre approvals get-mode`            | gen query                |     80 · 2 · 2636 |  80 · 2 · 4213 |     3 · 1 · 1193 |   3 · 1 · 2137 |
| `notre approvals set-mode`            | gen mutation             |     80 · 2 · 3415 |  80 · 2 · 3289 |     5 · 1 · 1250 |   5 · 1 · 2106 |
| `notre artifacts get`                 | gen query                |      4 · 1 · 1772 |   4 · 1 · 1878 |     4 · 1 · 1326 |   4 · 1 · 1948 |
| `notre artifacts list`                | gen query                |      4 · 1 · 2229 |   4 · 1 · 1945 |     4 · 1 · 1168 |   4 · 1 · 1977 |
| `notre artifacts media`               | gen query                |      4 · 1 · 1770 |   4 · 1 · 1779 |     4 · 1 · 1372 |   4 · 1 · 1968 |
| `notre artifacts prune`               | gen mutation             |       0 · 0 · 879 |    0 · 0 · 875 |      0 · 0 · 583 |    0 · 0 · 789 |
| `notre artifacts put`                 | gen mutation             |     68 · 1 · 3217 |  68 · 1 · 3133 |     6 · 1 · 1514 |   6 · 1 · 1861 |
| `notre artifacts release`             | gen mutation             |       0 · 0 · 674 |    0 · 0 · 942 |      0 · 0 · 586 |    0 · 0 · 706 |
| `notre artifacts remove`              | gen mutation             |       0 · 0 · 505 |    0 · 0 · 883 |      0 · 0 · 677 |    0 · 0 · 655 |
| `notre artifacts reveal`              | gen mutation             |     68 · 1 · 2375 |  68 · 1 · 3271 |     6 · 1 · 1920 |   6 · 1 · 1649 |
| `notre catch-up recap`                | gen query                |     80 · 2 · 6098 |  80 · 2 · 3172 |     4 · 1 · 1522 |   4 · 1 · 1511 |
| `notre checkpoints create`            | gen mutation             |     80 · 2 · 4049 |  80 · 2 · 3056 |     6 · 1 · 1647 |   6 · 1 · 2083 |
| `notre checkpoints diff`              | gen query                |      4 · 1 · 1450 |   4 · 1 · 1560 |     4 · 1 · 1338 |   4 · 1 · 2006 |
| `notre checkpoints list`              | gen query                |      4 · 1 · 1297 |   4 · 1 · 1388 |     4 · 1 · 1477 |   4 · 1 · 1996 |
| `notre clients disconnect`            | gen mutation             |     68 · 1 · 2319 |  68 · 1 · 2342 |     5 · 1 · 1396 |   5 · 1 · 2195 |
| `notre clients rename`                | gen mutation             |     68 · 1 · 2407 |  68 · 1 · 2404 |     5 · 1 · 1322 |   5 · 1 · 1877 |
| `notre clients revoke`                | gen mutation             |     68 · 1 · 2653 |  68 · 1 · 2637 |     5 · 1 · 1604 |   5 · 1 · 1737 |
| `notre code actions`                  | gen query                |     80 · 2 · 2665 |  80 · 2 · 3756 |     4 · 1 · 1530 |   4 · 1 · 1595 |
| `notre code apply-action`             | gen mutation             |     80 · 2 · 2698 |  80 · 2 · 4965 |     6 · 1 · 1513 |   6 · 1 · 2177 |
| `notre code diagnostics`              | gen query                |      4 · 1 · 1333 |   4 · 1 · 2053 |     4 · 1 · 1378 |   4 · 1 · 2094 |
| `notre code rename`                   | gen mutation             |     80 · 2 · 2727 |  80 · 2 · 3587 |     6 · 1 · 1400 |   6 · 1 · 2090 |
| `notre code rename-preview`           | gen query                |     80 · 2 · 2595 |  80 · 2 · 3784 |     4 · 1 · 1223 |   4 · 1 · 2112 |
| `notre code symbols`                  | gen query                |     80 · 2 · 2388 |  80 · 2 · 3064 |     4 · 1 · 1205 |   4 · 1 · 1991 |
| `notre comments add`                  | gen mutation             |     80 · 2 · 2596 |  80 · 2 · 3686 |     8 · 1 · 1769 |   8 · 1 · 2357 |
| `notre comments list`                 | gen query                |      5 · 1 · 1352 |   5 · 1 · 2136 |     5 · 1 · 1082 |   5 · 1 · 1983 |
| `notre comments resolve`              | gen mutation             |     80 · 2 · 2446 |  80 · 2 · 3108 |     7 · 1 · 1268 |   7 · 1 · 2010 |
| `notre compositions approve`          | gen mutation             |       0 · 0 · 623 |    0 · 0 · 948 |      0 · 0 · 629 |    0 · 0 · 670 |
| `notre compositions blocks`           | gen query                |     80 · 2 · 2418 |  80 · 2 · 2310 |    80 · 2 · 2971 |  80 · 2 · 3978 |
| `notre compositions diff`             | gen query                |     80 · 2 · 2323 |  80 · 2 · 3031 |    80 · 2 · 3046 |  80 · 2 · 3758 |
| `notre compositions get`              | gen query                |     80 · 2 · 2930 |  80 · 2 · 2392 |    80 · 2 · 2592 |  80 · 2 · 3501 |
| `notre compositions history`          | gen query                |     80 · 2 · 3220 |  80 · 2 · 2910 |    80 · 2 · 2400 |  80 · 2 · 3972 |
| `notre compositions proposals`        | gen query                |     80 · 2 · 3754 |  80 · 2 · 2043 |    80 · 2 · 2385 |  80 · 2 · 2888 |
| `notre compositions propose`          | gen mutation             |     80 · 2 · 2644 |  80 · 2 · 1816 |    80 · 2 · 2515 |  80 · 2 · 2795 |
| `notre compositions reject`           | gen mutation             |     80 · 2 · 2595 |  80 · 2 · 2717 |    80 · 2 · 2375 |  80 · 2 · 2594 |
| `notre compositions resolve`          | gen query                |     80 · 2 · 2435 |  80 · 2 · 2585 |    80 · 2 · 2429 |  80 · 2 · 3079 |
| `notre compositions rollback`         | gen mutation             |       0 · 0 · 611 |    0 · 0 · 574 |      0 · 0 · 576 |    0 · 0 · 698 |
| `notre config history`                | gen query                |     80 · 2 · 2975 |  80 · 2 · 2252 |     3 · 1 · 1396 |   3 · 1 · 1769 |
| `notre config location`               | gen query                |     80 · 2 · 4064 |  80 · 2 · 1696 |     3 · 1 · 1404 |   3 · 1 · 2197 |
| `notre config resolve`                | gen query                |     80 · 2 · 3014 |  80 · 2 · 2556 |    80 · 2 · 2927 |  80 · 2 · 5686 |
| `notre config revert`                 | gen mutation             |     80 · 2 · 2672 |  80 · 2 · 2040 |     5 · 1 · 2148 |   5 · 1 · 2204 |
| `notre context compact`               | gen mutation             |     80 · 2 · 3665 |  80 · 2 · 2541 |    80 · 2 · 2732 |  80 · 2 · 3997 |
| `notre decide callers`                | gen query                |     80 · 2 · 3063 |  80 · 2 · 1446 |    14 · 1 · 1570 |  14 · 1 · 2159 |
| `notre decisions`                     | gen query                |      3 · 1 · 1404 |   3 · 1 · 1034 |     3 · 1 · 1503 |   3 · 1 · 1504 |
| `notre delegation activity`           | gen query                |     80 · 2 · 2452 |  80 · 2 · 1899 |     5 · 1 · 1783 |   5 · 1 · 2036 |
| `notre delegation running`            | gen query                |     80 · 2 · 2495 |  80 · 2 · 1536 |     5 · 1 · 1340 |   5 · 1 · 2201 |
| `notre delegation turn-children`      | gen query                |     80 · 2 · 2579 |  80 · 2 · 1462 |      5 · 1 · 925 |   5 · 1 · 2226 |
| `notre disk headroom`                 | gen query                |     80 · 2 · 2898 |  80 · 2 · 1676 |      3 · 1 · 983 |   3 · 1 · 1954 |
| `notre disk preview`                  | gen query                |     80 · 2 · 2593 |  80 · 2 · 1560 |      3 · 1 · 761 |   3 · 1 · 1363 |
| `notre disk reclaim`                  | gen mutation             |       0 · 0 · 647 |    0 · 0 · 320 |      0 · 0 · 394 |    0 · 0 · 765 |
| `notre disk roots add` †              | gen mutation             |    160 · 3 · 3170 | 160 · 3 · 1820 |   156 · 3 · 4044 | (as no server) |
| `notre disk scan`                     | gen mutation             |     80 · 2 · 3667 |  80 · 2 · 2126 |      5 · 1 · 811 |   5 · 1 · 1352 |
| `notre disk`                          | gen query                |     80 · 2 · 3208 |  80 · 2 · 1998 |     3 · 1 · 1111 |   3 · 1 · 1718 |
| `notre docklayout get`                | gen query                |      3 · 1 · 1498 |    3 · 1 · 857 |      3 · 1 · 778 |   3 · 1 · 1734 |
| `notre docklayout presets apply`      | gen mutation             |     68 · 1 · 2477 |  68 · 1 · 1403 |      5 · 1 · 891 |   5 · 1 · 1753 |
| `notre docklayout presets get`        | gen query                |      3 · 1 · 1606 |    3 · 1 · 754 |      3 · 1 · 789 |   3 · 1 · 1586 |
| `notre docklayout presets list`       | gen query                |      3 · 1 · 1641 |    3 · 1 · 692 |      3 · 1 · 828 |   3 · 1 · 1366 |
| `notre docklayout presets remove`     | gen mutation             |       0 · 0 · 650 |    0 · 0 · 375 |      0 · 0 · 440 |    0 · 0 · 573 |
| `notre docklayout presets save`       | gen mutation             |     68 · 1 · 2255 |  68 · 1 · 1273 |     5 · 1 · 1328 |   5 · 1 · 1373 |
| `notre docklayout reset`              | gen mutation             |       0 · 0 · 776 |    0 · 0 · 999 |      0 · 0 · 385 |    0 · 0 · 504 |
| `notre docklayout set`                | gen mutation             |     68 · 1 · 2409 |  68 · 1 · 1258 |      5 · 1 · 933 |   5 · 1 · 1321 |
| `notre drafts claim`                  | gen mutation             |     68 · 1 · 2366 |  68 · 1 · 1737 |     7 · 1 · 1075 |   7 · 1 · 1222 |
| `notre drafts create`                 | gen mutation             |     68 · 1 · 2234 |  68 · 1 · 2801 |     5 · 1 · 1170 |   5 · 1 · 1080 |
| `notre drafts cursor`                 | gen mutation             |     68 · 1 · 2184 |  68 · 1 · 1152 |      7 · 1 · 818 |    7 · 1 · 978 |
| `notre drafts get`                    | gen query                |      5 · 1 · 1470 |    5 · 1 · 918 |      5 · 1 · 903 |   5 · 1 · 1233 |
| `notre drafts list`                   | gen query                |      3 · 1 · 1163 |    3 · 1 · 855 |      3 · 1 · 939 |   3 · 1 · 1348 |
| `notre drafts open`                   | gen mutation             |     68 · 1 · 2119 |  68 · 1 · 1212 |     7 · 1 · 1057 |    7 · 1 · 945 |
| `notre drafts remove`                 | gen mutation             |       0 · 0 · 636 |    0 · 0 · 381 |      0 · 0 · 454 |    0 · 0 · 766 |
| `notre drafts snapshot`               | gen mutation             |     68 · 1 · 2138 |  68 · 1 · 1505 |      7 · 1 · 981 |   7 · 1 · 1044 |
| `notre drafts update`                 | gen mutation             |     68 · 1 · 8554 |  68 · 1 · 1527 |      7 · 1 · 978 |    7 · 1 · 938 |
| `notre envelopes create`              | gen mutation             |    68 · 1 · 10642 |  68 · 1 · 1837 |     6 · 1 · 1097 |    6 · 1 · 996 |
| `notre envelopes show`                | gen query                |      4 · 1 · 3491 |    4 · 1 · 834 |      4 · 1 · 915 |    4 · 1 · 959 |
| `notre envelopes revoke`              | gen mutation             |     68 · 1 · 2503 |  68 · 1 · 1697 |      6 · 1 · 996 |   6 · 1 · 1672 |
| `notre events publish`                | gen mutation             |     80 · 2 · 2899 |  80 · 2 · 1177 |    80 · 2 · 1887 |  80 · 2 · 7049 |
| `notre events recent`                 | gen query                |     80 · 2 · 2986 |  80 · 2 · 1118 |    80 · 2 · 1775 |  80 · 2 · 3045 |
| `notre fork fetch`                    | gen mutation             |     80 · 2 · 2900 |  80 · 2 · 1189 |      5 · 1 · 903 |    5 · 1 · 653 |
| `notre fork preview`                  | gen query                |     80 · 2 · 2589 |  80 · 2 · 1503 |      3 · 1 · 884 |    3 · 1 · 724 |
| `notre fork status`                   | gen query                |     80 · 2 · 2535 |  80 · 2 · 1372 |      3 · 1 · 838 |    3 · 1 · 613 |
| `notre fork sync`                     | gen mutation             |       0 · 0 · 558 |    0 · 0 · 352 |      0 · 0 · 424 |    0 · 0 · 288 |
| `notre fs reveal`                     | gen mutation             |     68 · 1 · 2393 |  68 · 1 · 1754 |    72 · 2 · 1779 |  72 · 2 · 1633 |
| `notre goals block`                   | gen mutation             |     68 · 1 · 2389 |  68 · 1 · 1995 |    10 · 1 · 1122 |   10 · 1 · 942 |
| `notre goals complete`                | gen mutation             |     68 · 1 · 2199 |  68 · 1 · 1669 |    10 · 1 · 1090 |   10 · 1 · 880 |
| `notre goals create`                  | gen mutation             |     80 · 2 · 2773 |  80 · 2 · 1839 |     7 · 1 · 1164 |    7 · 1 · 948 |
| `notre goals extend`                  | gen mutation             |     80 · 2 · 2507 |  80 · 2 · 1747 |     7 · 1 · 1344 |    7 · 1 · 901 |
| `notre goals show`                    | gen query                |      5 · 1 · 1399 |    5 · 1 · 998 |     5 · 1 · 1075 |    5 · 1 · 904 |
| `notre goals list`                    | gen query                |      5 · 1 · 1305 |   5 · 1 · 1037 |     5 · 1 · 1126 |    5 · 1 · 893 |
| `notre goals pause`                   | gen mutation             |     68 · 1 · 2268 |  68 · 1 · 2767 |     7 · 1 · 1241 |    7 · 1 · 898 |
| `notre goals resume`                  | gen mutation             |     80 · 2 · 2494 |  80 · 2 · 3401 |     7 · 1 · 1732 |    7 · 1 · 969 |
| `notre goals update`                  | gen mutation             |     68 · 1 · 2170 |  68 · 1 · 2945 |     7 · 1 · 1756 |    7 · 1 · 919 |
| `notre threads brief`                 | gen query                |      4 · 1 · 1444 |   4 · 1 · 2014 |     4 · 1 · 1617 |    4 · 1 · 753 |
| `notre handoff list`                  | gen query                |      4 · 1 · 1261 |   4 · 1 · 1342 |     4 · 1 · 1263 |    4 · 1 · 736 |
| `notre harness plan fleet`            | gen query                |     69 · 1 · 2654 |  69 · 1 · 3142 |    69 · 1 · 2111 |  69 · 1 · 1457 |
| `notre harness update fleet`          | gen mutation             |       0 · 0 · 737 |    0 · 0 · 682 |      0 · 0 · 571 |    0 · 0 · 380 |
| `notre harness grant`                 | gen mutation             |       0 · 0 · 791 |    0 · 0 · 604 |      0 · 0 · 544 |    0 · 0 · 436 |
| `notre harness grant-revoke`          | gen mutation             |       0 · 0 · 721 |    0 · 0 · 726 |      0 · 0 · 495 |   0 · 0 · 1097 |
| `notre harness grants`                | gen query                |     80 · 2 · 3082 |  80 · 2 · 3852 |    80 · 2 · 2982 |  80 · 2 · 1973 |
| `notre harness peer-enroll`           | gen mutation             |       0 · 0 · 553 |    0 · 0 · 695 |      0 · 0 · 636 |    0 · 0 · 991 |
| `notre harness peer-remove`           | gen mutation             |       0 · 0 · 684 |    0 · 0 · 688 |      0 · 0 · 512 |    0 · 0 · 861 |
| `notre harness peers`                 | gen query                |     80 · 2 · 2698 |  80 · 2 · 2683 |    80 · 2 · 3165 |  80 · 2 · 3823 |
| `notre harness receipts`              | gen query                |     80 · 2 · 2773 |  80 · 2 · 3907 |    80 · 2 · 2279 |  80 · 2 · 1828 |
| `notre harness update`                | gen mutation             |       0 · 0 · 618 |    0 · 0 · 991 |      0 · 0 · 600 |    0 · 0 · 398 |
| `notre harness plan`                  | gen query                |     69 · 1 · 8289 |  69 · 1 · 7201 |    69 · 1 · 5458 |  69 · 1 · 3893 |
| `notre harness versions`              | gen query                |     69 · 1 · 7775 |  69 · 1 · 5734 |    69 · 1 · 6726 |  69 · 1 · 3160 |
| `notre health dismiss`                | gen mutation             |     68 · 1 · 2379 |  68 · 1 · 1809 |     5 · 1 · 1493 |    5 · 1 · 996 |
| `notre health list`                   | gen query                |      3 · 1 · 1192 |   3 · 1 · 1009 |     3 · 1 · 1115 |    3 · 1 · 981 |
| `notre host editors`                  | gen query                |     80 · 2 · 2622 |  80 · 2 · 2283 |     3 · 1 · 1418 |   3 · 1 · 2533 |
| `notre host kill`                     | gen mutation             |       0 · 0 · 616 |    0 · 0 · 550 |      0 · 0 · 610 |    0 · 0 · 295 |
| `notre host metrics`                  | gen query                |     80 · 2 · 2760 |  80 · 2 · 2241 |     3 · 1 · 1467 |    3 · 1 · 719 |
| `notre host open` †                   | gen mutation             |     80 · 2 · 4712 |  80 · 2 · 4349 |    78 · 2 · 5610 | (as no server) |
| `notre host processes`                | gen query                |     80 · 2 · 2716 |  80 · 2 · 3437 |     3 · 1 · 1458 |    3 · 1 · 767 |
| `notre host targets`                  | gen query                |     80 · 2 · 2581 |  80 · 2 · 3105 |     3 · 1 · 1408 |    3 · 1 · 677 |
| `notre host where`                    | gen query                |     80 · 2 · 2255 |  80 · 2 · 6801 |    85 · 3 · 3367 |  85 · 3 · 2527 |
| `notre improve apply`                 | gen mutation             |      0 · 0 · 1270 |    0 · 0 · 588 |      0 · 0 · 684 |    0 · 0 · 581 |
| `notre improve dismiss`               | gen mutation             |     80 · 2 · 3060 |  80 · 2 · 4108 |     4 · 1 · 1484 |   4 · 1 · 1195 |
| `notre improve patterns`              | gen query                |     80 · 2 · 2639 |  80 · 2 · 2530 |     3 · 1 · 1136 |    3 · 1 · 899 |
| `notre improve proposals`             | gen query                |     80 · 2 · 2335 |  80 · 2 · 2506 |     3 · 1 · 1162 |    3 · 1 · 948 |
| `notre improve record`                | gen mutation             |     80 · 2 · 2316 |  80 · 2 · 3275 |     4 · 1 · 1486 |   4 · 1 · 1094 |
| `notre improve retro`                 | gen mutation             |     80 · 2 · 2632 |  80 · 2 · 2012 |     4 · 1 · 1288 |    4 · 1 · 966 |
| `notre improve retros`                | gen query                |     80 · 2 · 2423 |  80 · 2 · 2428 |     3 · 1 · 1142 |    3 · 1 · 917 |
| `notre improve review`                | gen mutation             |     80 · 2 · 2382 |  80 · 2 · 2195 |     4 · 1 · 1646 |   4 · 1 · 1016 |
| `notre improve signals`               | gen query                |     80 · 2 · 2320 |  80 · 2 · 1900 |     3 · 1 · 1345 |    3 · 1 · 899 |
| `notre improve verdict`               | gen mutation             |     80 · 2 · 2340 |  80 · 2 · 2036 |      4 · 1 · 874 |   4 · 1 · 1994 |
| `notre inbox act`                     | gen mutation             |     80 · 2 · 2411 |  80 · 2 · 2085 |     6 · 1 · 2411 |   6 · 1 · 2290 |
| `notre inbox archive`                 | gen mutation             |     80 · 2 · 2301 |  80 · 2 · 2126 |     6 · 1 · 1440 |   6 · 1 · 1814 |
| `notre inbox counts`                  | gen query                |     80 · 2 · 2232 |  80 · 2 · 2022 |     4 · 1 · 2124 |   4 · 1 · 1524 |
| `notre inbox get`                     | gen query                |     80 · 2 · 2150 |  80 · 2 · 2399 |     4 · 1 · 1531 |   4 · 1 · 1968 |
| `notre inbox list`                    | gen query                |      4 · 1 · 1315 |    4 · 1 · 986 |     4 · 1 · 1429 |   4 · 1 · 2044 |
| `notre inbox`                         | gen query                |      4 · 1 · 1138 |   4 · 1 · 1594 |     4 · 1 · 1329 |   4 · 1 · 1498 |
| `notre inbox read-all`                | gen mutation             |     68 · 1 · 1976 |  68 · 1 · 1644 |     6 · 1 · 1451 |   6 · 1 · 1748 |
| `notre inbox read`                    | gen mutation             |     68 · 1 · 1901 |  68 · 1 · 2482 |     6 · 1 · 1731 |   6 · 1 · 1603 |
| `notre inbox mark-seen`               | gen mutation             |     80 · 2 · 2412 |  80 · 2 · 2450 |     6 · 1 · 1727 |   6 · 1 · 1274 |
| `notre inbox mark-unread`             | gen mutation             |     80 · 2 · 2381 |  80 · 2 · 3198 |     6 · 1 · 1914 |   6 · 1 · 1409 |
| `notre inbox snooze`                  | gen mutation             |     80 · 2 · 2405 |  80 · 2 · 3760 |      6 · 1 · 770 |   6 · 1 · 1435 |
| `notre inbox unarchive`               | gen mutation             |     80 · 2 · 2588 |  80 · 2 · 4330 |     6 · 1 · 1395 |   6 · 1 · 1686 |
| `notre backup create`                 | gen mutation             |     68 · 1 · 2378 |  68 · 1 · 5200 |     5 · 1 · 1293 |   5 · 1 · 1709 |
| `notre doctor`                        | gen query                |     80 · 2 · 7143 | 80 · 2 · 15347 |    80 · 2 · 4856 | 80 · 2 · 10104 |
| `notre installation fetch-updates`    | gen mutation             |     80 · 2 · 1933 |  80 · 2 · 9711 |    80 · 2 · 1824 |  80 · 2 · 4776 |
| `notre backup restore`                | gen mutation             |       0 · 0 · 293 |   0 · 0 · 1216 |      0 · 0 · 419 |    0 · 0 · 646 |
| `notre backup preview`                | gen query                |       3 · 1 · 740 |   3 · 1 · 1851 |      3 · 1 · 871 |   3 · 1 · 1603 |
| `notre installation update`           | gen mutation             |       0 · 0 · 457 |    0 · 0 · 566 |      0 · 0 · 398 |    0 · 0 · 556 |
| `notre installation updates`          | gen query                |     80 · 2 · 1563 |  80 · 2 · 2143 |    80 · 2 · 1848 |  80 · 2 · 2270 |
| `notre installation version`          | gen query                |     80 · 2 · 1712 |  80 · 2 · 3265 |    80 · 2 · 1954 |  80 · 2 · 1919 |
| `notre instructions list`             | gen query                |     80 · 2 · 1765 |  80 · 2 · 8009 |     3 · 1 · 1037 |    3 · 1 · 917 |
| `notre instructions resolve`          | gen query                |     80 · 2 · 2509 |  80 · 2 · 3526 |     3 · 1 · 1019 |    3 · 1 · 873 |
| `notre invites audit`                 | gen query                |     80 · 2 · 2200 |  80 · 2 · 3379 |     8 · 1 · 1040 |   8 · 1 · 1168 |
| `notre invites create`                | gen mutation             |     80 · 2 · 2417 |  80 · 2 · 3660 |    10 · 1 · 1327 |  10 · 1 · 1371 |
| `notre invites link`                  | gen query                |     80 · 2 · 2357 |  80 · 2 · 3605 |     8 · 1 · 1092 |   8 · 1 · 1036 |
| `notre invites list`                  | gen query                |     80 · 2 · 2397 |  80 · 2 · 3864 |     8 · 1 · 1056 |    8 · 1 · 987 |
| `notre invites reset`                 | gen mutation             |       0 · 0 · 552 |    0 · 0 · 865 |      0 · 0 · 537 |    0 · 0 · 603 |
| `notre invites revoke`                | gen mutation             |       0 · 0 · 584 |    0 · 0 · 972 |      0 · 0 · 479 |    0 · 0 · 459 |
| `notre keep-awake`                    | gen query                |     80 · 2 · 2522 |  80 · 2 · 4840 |     3 · 1 · 1036 |    3 · 1 · 777 |
| `notre leftovers abandon`             | gen mutation             |       0 · 0 · 631 |   0 · 0 · 1209 |      0 · 0 · 529 |    0 · 0 · 427 |
| `notre leftovers inspect`             | gen query                |     80 · 2 · 2745 |  80 · 2 · 4162 |    80 · 2 · 2169 |  80 · 2 · 4114 |
| `notre leftovers land`                | gen mutation             |       0 · 0 · 629 |    0 · 0 · 971 |      0 · 0 · 522 |    0 · 0 · 853 |
| `notre leftovers`                     | gen query                |     80 · 2 · 2704 |  80 · 2 · 3632 |    80 · 2 · 2264 |  80 · 2 · 9591 |
| `notre leftovers preview`             | gen query                |     80 · 2 · 2255 |  80 · 2 · 3615 |    80 · 2 · 2024 |  80 · 2 · 5533 |
| `notre leftovers remove`              | gen mutation             |       0 · 0 · 569 |    0 · 0 · 914 |      0 · 0 · 451 |    0 · 0 · 672 |
| `notre leftovers rescue`              | gen mutation             |       0 · 0 · 550 |    0 · 0 · 668 |      0 · 0 · 500 |    0 · 0 · 635 |
| `notre mcp approvals grant`           | gen mutation             |     68 · 1 · 2189 |  68 · 1 · 4318 |    68 · 1 · 1716 |  68 · 1 · 2172 |
| `notre mcp approvals`                 | gen query                |     68 · 1 · 1953 |  68 · 1 · 4333 |    68 · 1 · 1908 |  68 · 1 · 2837 |
| `notre mcp approvals revoke`          | gen mutation             |     68 · 1 · 2125 |  68 · 1 · 4215 |    68 · 1 · 2056 |  68 · 1 · 2012 |
| `notre mcp servers add`               | gen mutation             |     80 · 2 · 2373 |  80 · 2 · 4974 |    80 · 2 · 2544 |  80 · 2 · 2467 |
| `notre mcp servers config`            | gen query                |     80 · 2 · 2180 |  80 · 2 · 5525 |    80 · 2 · 2237 |  80 · 2 · 2532 |
| `notre mcp disable`                   | gen mutation             |     68 · 2 · 2169 |  68 · 2 · 3225 |    68 · 2 · 2120 |  68 · 2 · 1763 |
| `notre mcp enable`                    | gen mutation             |     68 · 2 · 2077 |  68 · 2 · 3568 |    68 · 2 · 2563 |  68 · 2 · 2700 |
| `notre mcp list`                      | gen query                |     68 · 1 · 1872 |  68 · 1 · 2314 |    68 · 1 · 2751 |  68 · 1 · 1829 |
| `notre mcp servers login`             | gen mutation             |     80 · 2 · 2584 |  80 · 2 · 2397 |    80 · 2 · 2705 |  80 · 2 · 2592 |
| `notre mcp servers login-complete`    | gen mutation             |     80 · 2 · 2503 |  80 · 2 · 3025 |    80 · 2 · 2652 |  80 · 2 · 2693 |
| `notre mcp logout`                    | gen mutation             |       0 · 0 · 695 |    0 · 0 · 837 |      0 · 0 · 563 |    0 · 0 · 762 |
| `notre mcp refresh`                   | gen mutation             |     68 · 2 · 2571 |  68 · 2 · 2761 |    68 · 2 · 2080 |  68 · 2 · 1841 |
| `notre mcp remove`                    | gen mutation             |       0 · 0 · 739 |    0 · 0 · 947 |      0 · 0 · 566 |    0 · 0 · 914 |
| `notre members accept`                | gen mutation             |     68 · 1 · 2763 |  68 · 1 · 3115 |     6 · 1 · 1147 |   6 · 1 · 1395 |
| `notre members add`                   | gen mutation             |     68 · 1 · 2331 |  68 · 1 · 2509 |     6 · 1 · 1293 |   6 · 1 · 1796 |
| `notre members candidates`            | gen query                |      4 · 1 · 1349 |   4 · 1 · 1507 |     4 · 1 · 1528 |   4 · 1 · 1354 |
| `notre members decide`                | gen mutation             |       0 · 0 · 685 |    0 · 0 · 750 |      0 · 0 · 549 |    0 · 0 · 710 |
| `notre members hire`                  | gen mutation             |     68 · 1 · 2829 |  68 · 1 · 2981 |     6 · 1 · 1400 |   6 · 1 · 1553 |
| `notre members invitations`           | gen query                |      4 · 1 · 1512 |   4 · 1 · 2138 |      4 · 1 · 997 |   4 · 1 · 1540 |
| `notre members invite`                | gen mutation             |     68 · 1 · 2399 |  68 · 1 · 4022 |     6 · 1 · 1363 |   6 · 1 · 1861 |
| `notre members list`                  | gen query                |      4 · 1 · 1648 |   4 · 1 · 1857 |     4 · 1 · 1237 |   4 · 1 · 2089 |
| `notre members me`                    | gen query                |      4 · 1 · 1694 |   4 · 1 · 2078 |     4 · 1 · 1357 |   4 · 1 · 2496 |
| `notre members remove`                | gen mutation             |       0 · 0 · 880 |    0 · 0 · 771 |      0 · 0 · 580 |   0 · 0 · 1040 |
| `notre members request`               | gen mutation             |     68 · 1 · 2854 |  68 · 1 · 2794 |     6 · 1 · 1380 |   6 · 1 · 2687 |
| `notre members requests`              | gen query                |      4 · 1 · 1806 |   4 · 1 · 1715 |     4 · 1 · 1349 |   4 · 1 · 2864 |
| `notre members uninvite`              | gen mutation             |       0 · 0 · 751 |    0 · 0 · 604 |      0 · 0 · 590 |    0 · 0 · 957 |
| `notre members update`                | gen mutation             |     68 · 1 · 2913 |  68 · 1 · 3204 |     6 · 1 · 1492 |   6 · 1 · 2420 |
| `notre members withdraw`              | gen mutation             |       0 · 0 · 591 |    0 · 0 · 645 |      0 · 0 · 632 |    0 · 0 · 858 |
| `notre memory apply`                  | gen mutation             |     80 · 2 · 3156 |  80 · 2 · 3309 |     5 · 1 · 1513 |   5 · 1 · 2703 |
| `notre memory archive`                | gen mutation             |     80 · 2 · 3605 |  80 · 2 · 3297 |     5 · 1 · 1353 |   5 · 1 · 3307 |
| `notre memory clean`                  | gen mutation             |     80 · 2 · 2489 |  80 · 2 · 3562 |     5 · 1 · 1392 |   5 · 1 · 2211 |
| `notre memory dismiss`                | gen mutation             |     80 · 2 · 2819 |  80 · 2 · 3451 |     5 · 1 · 1378 |   5 · 1 · 1242 |
| `notre memory forget`                 | gen mutation             |       0 · 0 · 746 |   0 · 0 · 1120 |      0 · 0 · 608 |    0 · 0 · 604 |
| `notre memory list`                   | gen query                |     80 · 2 · 3081 |  80 · 2 · 5254 |     3 · 1 · 1312 |   3 · 1 · 1988 |
| `notre memory proposals`              | gen query                |     80 · 2 · 2581 |  80 · 2 · 3571 |     3 · 1 · 1309 |   3 · 1 · 1755 |
| `notre memory propose`                | gen mutation             |     80 · 2 · 3177 |  80 · 2 · 2815 |     5 · 1 · 1438 |   5 · 1 · 1802 |
| `notre memory search`                 | gen query                |     80 · 2 · 3060 |  80 · 2 · 3027 |     6 · 1 · 1523 |   6 · 1 · 2420 |
| `notre memory unarchive`              | gen mutation             |     80 · 2 · 2627 |  80 · 2 · 2634 |     5 · 1 · 1394 |   5 · 1 · 1307 |
| `notre models catalog refresh`        | gen mutation             |     80 · 2 · 3434 |  80 · 2 · 7568 |    80 · 2 · 3497 | 80 · 2 · 10622 |
| `notre models limits`                 | gen query                |     80 · 2 · 2464 |  80 · 2 · 3255 |    80 · 2 · 2131 |  80 · 2 · 5168 |
| `notre models list`                   | gen query                |     80 · 2 · 2311 |  80 · 2 · 2205 |    80 · 2 · 1981 |  80 · 2 · 5072 |
| `notre models providers`              | gen query                |     80 · 2 · 2455 |  80 · 2 · 5641 |    80 · 2 · 1927 |  80 · 2 · 3677 |
| `notre models recommend`              | gen query                |     80 · 2 · 2707 |  80 · 2 · 2981 |    80 · 2 · 2301 |  80 · 2 · 3714 |
| `notre models routes`                 | gen query                |     80 · 2 · 2667 |  80 · 2 · 1819 |    80 · 2 · 2057 |  80 · 2 · 3493 |
| `notre notifications categories`      | gen query                |     80 · 2 · 2394 |  80 · 2 · 1565 |     4 · 1 · 1402 |   4 · 1 · 2253 |
| `notre notifications mute`            | gen mutation             |     80 · 2 · 2844 |  80 · 2 · 2637 |     6 · 1 · 1503 |   6 · 1 · 1624 |
| `notre notifications preferences`     | gen query                |     80 · 2 · 2695 |  80 · 2 · 1780 |     4 · 1 · 1669 |   4 · 1 · 2034 |
| `notre notifications route`           | gen query                |     80 · 2 · 2561 |  80 · 2 · 2562 |     4 · 1 · 2069 |   4 · 1 · 1863 |
| `notre notifications send`            | gen mutation             |     80 · 2 · 2717 |  80 · 2 · 3270 |     6 · 1 · 3552 |   6 · 1 · 2812 |
| `notre notifications send-test` †     | gen mutation             |     80 · 2 · 2820 |  80 · 2 · 3208 |    78 · 2 · 6957 | (as no server) |
| `notre notifications set-preference`  | gen mutation             |     80 · 2 · 2204 |  80 · 2 · 2150 |     6 · 1 · 1210 |   6 · 1 · 2808 |
| `notre notifications set-quiet-hours` | gen mutation             |     80 · 2 · 2034 |  80 · 2 · 2756 |     6 · 1 · 1476 |   6 · 1 · 2177 |
| `notre notifications unmute`          | gen mutation             |     80 · 2 · 2523 |  80 · 2 · 2015 |     6 · 1 · 1290 |   6 · 1 · 2070 |
| `notre onboarding explain-repo`       | gen mutation             |     80 · 2 · 2722 |  80 · 2 · 2100 |    80 · 2 · 3046 |  80 · 2 · 5386 |
| `notre onboarding place`              | gen mutation             |     80 · 2 · 2346 |  80 · 2 · 1507 |    80 · 2 · 2931 |  80 · 2 · 4363 |
| `notre onboarding skip`               | gen mutation             |     80 · 2 · 2879 |  80 · 2 · 1423 |    80 · 2 · 2989 |  80 · 2 · 4788 |
| `notre operations configure`          | gen mutation             |     80 · 2 · 2870 |  80 · 2 · 1752 |    80 · 2 · 2839 |  80 · 2 · 5552 |
| `notre operations contracts`          | gen query                |     80 · 2 · 4937 |  80 · 2 · 3417 |    80 · 2 · 6152 |  80 · 2 · 7625 |
| `notre operations explain`            | gen query                |     80 · 2 · 3497 |  80 · 2 · 2367 |    80 · 2 · 3533 |  80 · 2 · 4946 |
| `notre operations list`               | gen query                |     80 · 2 · 2432 |  80 · 2 · 2150 |    80 · 2 · 3733 |  80 · 2 · 3422 |
| `notre operations options`            | gen query                |     80 · 2 · 2565 |  80 · 2 · 1585 |    80 · 2 · 2842 |  80 · 2 · 2921 |
| `notre orgs create`                   | gen mutation             |     68 · 1 · 2378 |  68 · 1 · 1738 |     6 · 1 · 1473 |   6 · 1 · 1309 |
| `notre orgs get`                      | gen query                |      4 · 1 · 1357 |   4 · 1 · 1127 |     4 · 1 · 1517 |   4 · 1 · 1394 |
| `notre orgs hiring get`               | gen query                |      4 · 1 · 1070 |   4 · 1 · 1565 |     4 · 1 · 1425 |   4 · 1 · 1455 |
| `notre orgs hiring set`               | gen mutation             |     68 · 1 · 1615 |  68 · 1 · 2089 |     6 · 1 · 1910 |   6 · 1 · 1505 |
| `notre orgs join-policy get`          | gen query                |      4 · 1 · 1121 |   4 · 1 · 1196 |     4 · 1 · 1783 |   4 · 1 · 1915 |
| `notre orgs join-policy set`          | gen mutation             |     68 · 1 · 2058 |  68 · 1 · 2557 |     6 · 1 · 1861 |   6 · 1 · 1569 |
| `notre orgs list`                     | gen query                |      4 · 1 · 1331 |   4 · 1 · 1359 |     4 · 1 · 1766 |   4 · 1 · 1867 |
| `notre orgs projects add`             | gen mutation             |     68 · 1 · 2128 |  68 · 1 · 2707 |     6 · 1 · 1982 |   6 · 1 · 1071 |
| `notre orgs projects remove`          | gen mutation             |       0 · 0 · 545 |    0 · 0 · 617 |      0 · 0 · 846 |    0 · 0 · 426 |
| `notre orgs remove`                   | gen mutation             |       0 · 0 · 624 |    0 · 0 · 656 |      0 · 0 · 736 |    0 · 0 · 371 |
| `notre orgs roles list`               | gen query                |      4 · 1 · 1714 |   4 · 1 · 1872 |     4 · 1 · 1660 |   4 · 1 · 1141 |
| `notre orgs roles remove`             | gen mutation             |       0 · 0 · 746 |    0 · 0 · 649 |      0 · 0 · 642 |    0 · 0 · 660 |
| `notre orgs roles set`                | gen mutation             |     68 · 1 · 2896 |  68 · 1 · 2596 |     6 · 1 · 2105 |   6 · 1 · 1594 |
| `notre packs list`                    | gen query                |     80 · 2 · 4048 |  80 · 2 · 2717 |    80 · 2 · 3808 |  80 · 2 · 3082 |
| `notre packs remove`                  | gen mutation             |       0 · 0 · 565 |    0 · 0 · 638 |      0 · 0 · 676 |    0 · 0 · 829 |
| `notre participants avatar`           | gen query                |      3 · 1 · 1323 |   3 · 1 · 1483 |     3 · 1 · 1674 |   3 · 1 · 1895 |
| `notre participants get`              | gen query                |      3 · 1 · 1364 |   3 · 1 · 1384 |     3 · 1 · 1431 |   3 · 1 · 1499 |
| `notre participants list`             | gen query                |      3 · 1 · 1263 |   3 · 1 · 1215 |     3 · 1 · 1137 |   3 · 1 · 2347 |
| `notre participants nickname`         | gen mutation             |     68 · 1 · 2136 |  68 · 1 · 2426 |     5 · 1 · 1347 |   5 · 1 · 1949 |
| `notre participants resolve`          | gen query                |      3 · 1 · 1070 |   3 · 1 · 1590 |     3 · 1 · 1257 |   3 · 1 · 1698 |
| `notre participants set`              | gen mutation             |     68 · 1 · 1820 |  68 · 1 · 2751 |     5 · 1 · 1362 |   5 · 1 · 1512 |
| `notre participants set-for`          | gen mutation             |     68 · 1 · 2025 |  68 · 1 · 2337 |     5 · 1 · 1305 |   5 · 1 · 1942 |
| `notre plans approve`                 | gen mutation             |     68 · 1 · 2323 |  68 · 1 · 2091 |    68 · 1 · 3306 |  68 · 1 · 3625 |
| `notre plans cancel`                  | gen mutation             |     68 · 1 · 2595 |  68 · 1 · 2171 |    68 · 1 · 2777 |  68 · 1 · 3166 |
| `notre plans extend`                  | gen mutation             |     80 · 2 · 2615 |  80 · 2 · 3332 |    80 · 2 · 2832 |  80 · 2 · 3813 |
| `notre plans from-todos`              | gen query                |      6 · 1 · 1355 |   6 · 1 · 1901 |     6 · 1 · 1545 |   6 · 1 · 1744 |
| `notre plans show`                    | gen query                |      6 · 1 · 1184 |   6 · 1 · 1925 |     6 · 1 · 1547 |   6 · 1 · 1751 |
| `notre plans list`                    | gen query                |      6 · 1 · 1335 |   6 · 1 · 3235 |     6 · 1 · 1696 |   6 · 1 · 1803 |
| `notre plans pause`                   | gen mutation             |     68 · 1 · 2044 |  68 · 1 · 5135 |    68 · 1 · 2748 |  68 · 1 · 2968 |
| `notre plans preview-orders`          | gen query                |      6 · 1 · 1346 |    6 · 1 · 812 |     6 · 1 · 1366 |   6 · 1 · 1524 |
| `notre plans reject`                  | gen mutation             |     68 · 1 · 2215 |  68 · 1 · 2024 |    68 · 1 · 2832 |  68 · 1 · 3245 |
| `notre plans resume`                  | gen mutation             |     80 · 2 · 2626 |  80 · 2 · 2578 |    80 · 2 · 3536 |  80 · 2 · 7318 |
| `notre plans start`                   | gen mutation             |     68 · 1 · 2187 |  68 · 1 · 1327 |    68 · 1 · 2527 |  68 · 1 · 3433 |
| `notre plugins allow-network`         | gen mutation             |     80 · 2 · 2485 |  80 · 2 · 1923 |    80 · 2 · 2744 |  80 · 2 · 2634 |
| `notre plugins anatomy`               | gen query                |     80 · 2 · 2576 |  80 · 2 · 2211 |    80 · 2 · 2820 |  80 · 2 · 3062 |
| `notre plugins apply-recommended`     | gen mutation             |     80 · 2 · 2771 |  80 · 2 · 2823 |    80 · 2 · 3433 |  80 · 2 · 3006 |
| `notre plugins asset`                 | gen query                |     80 · 2 · 3161 |  80 · 2 · 2429 |    80 · 2 · 3160 |  80 · 2 · 4467 |
| `notre plugins catalog`               | gen query                |     80 · 2 · 4092 |  80 · 2 · 2613 |    80 · 2 · 3723 |  80 · 2 · 4618 |
| `notre plugins conformance`           | gen query                |     80 · 2 · 3447 |  80 · 2 · 1770 |    80 · 2 · 2759 |  80 · 2 · 2190 |
| `notre plugins create`                | gen mutation             |     80 · 2 · 3803 |  80 · 2 · 1336 |    80 · 2 · 3235 |  80 · 2 · 6136 |
| `notre plugins history`               | gen query                |     80 · 2 · 4375 |  80 · 2 · 2182 |    80 · 2 · 4246 |  80 · 2 · 4744 |
| `notre plugins impact`                | gen query                |     80 · 2 · 2976 |  80 · 2 · 1762 |    80 · 2 · 3434 |  80 · 2 · 2036 |
| `notre plugins isolation`             | gen query                |     80 · 2 · 2650 |  80 · 2 · 1918 |    80 · 2 · 3045 |  80 · 2 · 1754 |
| `notre plugins publish`               | gen mutation             |     80 · 2 · 2598 |  80 · 2 · 2270 |    80 · 2 · 3016 |  80 · 2 · 2222 |
| `notre plugins recommended`           | gen query                |     80 · 2 · 3716 |  80 · 2 · 2473 |    80 · 2 · 3762 |  80 · 2 · 3708 |
| `notre plugins sync`                  | gen mutation             |    160 · 3 · 3299 | 160 · 3 · 1924 |   160 · 3 · 3302 | 160 · 3 · 3658 |
| `notre plugins whats-new`             | gen query                |     80 · 2 · 3431 |  80 · 2 · 2164 |    80 · 2 · 3671 |  80 · 2 · 2872 |
| `notre plugins whats-new ack`         | gen mutation             |     80 · 2 · 2603 |  80 · 2 · 3327 |    80 · 2 · 3034 |  80 · 2 · 2681 |
| `notre presence leave`                | gen mutation             |     68 · 1 · 2472 |  68 · 1 · 2203 |     5 · 1 · 1565 |   5 · 1 · 2029 |
| `notre presence list`                 | gen query                |      5 · 1 · 1240 |   5 · 1 · 1220 |     5 · 1 · 1532 |    5 · 1 · 685 |
| `notre presence set-visibility`       | gen mutation             |     68 · 1 · 2141 |  68 · 1 · 2360 |     5 · 1 · 1518 |   5 · 1 · 1123 |
| `notre presence visibility`           | gen query                |      3 · 1 · 1396 |   3 · 1 · 1420 |     3 · 1 · 1570 |    3 · 1 · 800 |
| `notre presence watch`                | gen mutation             |     68 · 1 · 2091 |  68 · 1 · 2741 |     5 · 1 · 1425 |    5 · 1 · 866 |
| `notre presets apply`                 | gen mutation             |       0 · 0 · 571 |    0 · 0 · 560 |      0 · 0 · 601 |    0 · 0 · 350 |
| `notre presets install`               | gen mutation             |       0 · 0 · 577 |    0 · 0 · 781 |      0 · 0 · 579 |    0 · 0 · 315 |
| `notre presets install-preview`       | gen query                |     80 · 2 · 2452 |  80 · 2 · 3754 |    80 · 2 · 2622 |  80 · 2 · 1876 |
| `notre presets catalog`               | gen query                |     80 · 2 · 2373 |  80 · 2 · 3714 |    80 · 2 · 2837 |  80 · 2 · 1933 |
| `notre presets preview`               | gen query                |     80 · 2 · 2255 |  80 · 2 · 3940 |    80 · 2 · 3183 |  80 · 2 · 1962 |
| `notre processes count`               | gen query                |      3 · 1 · 1316 |   3 · 1 · 3271 |     3 · 1 · 2059 |   3 · 1 · 1446 |
| `notre processes input`               | gen mutation             |     72 · 1 · 2364 |  72 · 1 · 2745 |     6 · 1 · 3094 |   6 · 1 · 1372 |
| `notre processes list`                | gen query                |      3 · 1 · 1264 |    3 · 1 · 993 |     3 · 1 · 2440 |   3 · 1 · 1272 |
| `notre processes probe`               | gen query                |      3 · 1 · 4680 |   3 · 1 · 8041 |     3 · 1 · 5398 |   3 · 1 · 5337 |
| `notre processes resize`              | gen mutation             |     72 · 1 · 1886 |  72 · 1 · 2044 |     5 · 1 · 1799 |   5 · 1 · 1915 |
| `notre processes restart`             | gen mutation             |     72 · 1 · 2091 |  72 · 1 · 1632 |     8 · 1 · 2036 |   8 · 1 · 1503 |
| `notre processes shutdown`            | gen mutation             |       0 · 0 · 586 |    0 · 0 · 497 |      0 · 0 · 772 |    0 · 0 · 711 |
| `notre processes start`               | gen mutation             |     72 · 1 · 2394 |  72 · 1 · 1708 |     8 · 1 · 2286 |   8 · 1 · 2208 |
| `notre processes stop`                | gen mutation             |     72 · 1 · 1982 |  72 · 1 · 1746 |     8 · 1 · 2252 |   8 · 1 · 2028 |
| `notre profiles create`               | gen mutation             |     68 · 1 · 1916 |  68 · 1 · 1519 |     5 · 1 · 2387 |   5 · 1 · 1530 |
| `notre profiles diff`                 | gen query                |     80 · 2 · 2954 |  80 · 2 · 2643 |    80 · 2 · 6618 |  80 · 2 · 4889 |
| `notre profiles export`               | gen query                |      3 · 1 · 1101 |   3 · 1 · 1571 |     3 · 1 · 2326 |   3 · 1 · 1699 |
| `notre profiles show`                 | gen query                |      3 · 1 · 1218 |   3 · 1 · 1634 |     3 · 1 · 1344 |   3 · 1 · 1669 |
| `notre profiles import`               | gen mutation             |     68 · 1 · 2636 |  68 · 1 · 2566 |     5 · 1 · 2052 |   5 · 1 · 1702 |
| `notre profiles list`                 | gen query                |      3 · 1 · 1547 |   3 · 1 · 1692 |     3 · 1 · 1844 |   3 · 1 · 1585 |
| `notre profiles remove`               | gen mutation             |       0 · 0 · 511 |    0 · 0 · 864 |      0 · 0 · 537 |    0 · 0 · 640 |
| `notre profiles update`               | gen mutation             |     68 · 1 · 1904 |  68 · 1 · 3264 |     5 · 1 · 1120 |   5 · 1 · 1792 |
| `notre profiles use`                  | gen mutation             |     80 · 2 · 2995 |  80 · 2 · 4899 |    80 · 2 · 8990 |  80 · 2 · 4518 |
| `notre scripts list`                  | gen query                |     80 · 2 · 2156 |  80 · 2 · 4361 |     3 · 1 · 1630 |   3 · 1 · 1348 |
| `notre scripts run`                   | gen mutation             |     80 · 2 · 2174 |  80 · 2 · 3503 |     5 · 1 · 1566 |   5 · 1 · 1500 |
| `notre scripts stop`                  | gen mutation             |     80 · 2 · 2314 |  80 · 2 · 1810 |     5 · 1 · 2228 |   5 · 1 · 1425 |
| `notre projects add`                  | gen mutation             |     68 · 1 · 2585 |  68 · 1 · 2182 |     5 · 1 · 2954 |   5 · 1 · 1375 |
| `notre projects browse`               | gen query                |      3 · 1 · 1029 |   3 · 1 · 2081 |     3 · 1 · 1028 |   3 · 1 · 1120 |
| `notre projects clone`                | gen mutation             |     70 · 1 · 2314 |  70 · 1 · 5513 |     7 · 1 · 1301 |   7 · 1 · 1697 |
| `notre projects clone-progress`       | gen query                |      5 · 1 · 1289 |   5 · 1 · 1290 |      5 · 1 · 759 |   5 · 1 · 1224 |
| `notre projects list`                 | gen query                |       3 · 1 · 948 |    3 · 1 · 954 |     3 · 1 · 1044 |   3 · 1 · 1540 |
| `notre projects move`                 | gen mutation             |     68 · 1 · 2221 |  68 · 1 · 1583 |     5 · 1 · 1102 |   5 · 1 · 1950 |
| `notre projects remove`               | gen mutation             |     68 · 1 · 2255 |  68 · 1 · 1578 |     5 · 1 · 1332 |   5 · 1 · 1939 |
| `notre questions answer`              | gen mutation             |     80 · 2 · 2169 |  80 · 2 · 3930 |   80 · 2 · 10455 |  80 · 2 · 6098 |
| `notre questions ask`                 | gen mutation             |      long-running |   long-running |     long-running |   long-running |
| `notre questions board`               | gen query                |     80 · 2 · 3033 |  80 · 2 · 6767 |     6 · 1 · 1343 |   6 · 1 · 1795 |
| `notre questions get`                 | gen query                |     80 · 2 · 3793 |  80 · 2 · 5799 |      5 · 1 · 847 |   5 · 1 · 1432 |
| `notre questions link`                | gen mutation             |     80 · 2 · 2979 |  80 · 2 · 4144 |    80 · 2 · 7645 |  80 · 2 · 1967 |
| `notre questions list`                | gen query                |     80 · 2 · 3025 |  80 · 2 · 1861 |      5 · 1 · 904 |    5 · 1 · 676 |
| `notre questions propose-answer`      | gen mutation             |     80 · 2 · 2811 |  80 · 2 · 1701 |    80 · 2 · 1953 |  80 · 2 · 1491 |
| `notre questions unlink`              | gen mutation             |     80 · 2 · 2638 |  80 · 2 · 1640 |    80 · 2 · 2315 |  80 · 2 · 1564 |
| `notre questions withdraw`            | gen mutation             |     80 · 2 · 2851 |  80 · 2 · 1812 |    80 · 2 · 2140 |  80 · 2 · 1938 |
| `notre releases verify`               | gen query                |     80 · 2 · 3101 |  80 · 2 · 1801 |    80 · 2 · 1873 |  80 · 2 · 1676 |
| `notre review accept`                 | gen mutation             |     80 · 2 · 3022 |  80 · 2 · 1682 |     6 · 1 · 1278 |   6 · 1 · 1534 |
| `notre reviews changes`               | gen query                |     80 · 2 · 3015 |  80 · 2 · 1614 |      4 · 1 · 890 |   4 · 1 · 1029 |
| `notre review show`                   | gen query                |      4 · 1 · 1538 |    4 · 1 · 737 |      4 · 1 · 931 |   4 · 1 · 1031 |
| `notre reviews mark-viewed`           | gen mutation             |     80 · 2 · 2664 |  80 · 2 · 1538 |     6 · 1 · 1175 |   6 · 1 · 1171 |
| `notre reviews mode`                  | gen query                |     80 · 2 · 2961 |  80 · 2 · 1549 |     4 · 1 · 1117 |   4 · 1 · 1922 |
| `notre review reject`                 | gen mutation             |     80 · 2 · 3022 |  80 · 2 · 1623 |     6 · 1 · 2153 |   6 · 1 · 1701 |
| `notre review changes`                | gen mutation             |     80 · 2 · 2863 |  80 · 2 · 1785 |     6 · 1 · 1972 |   6 · 1 · 2081 |
| `notre reviews submit`                | gen mutation             |     80 · 2 · 3000 |  80 · 2 · 2035 |     6 · 1 · 1586 |   6 · 1 · 1549 |
| `notre threads changes`               | gen query                |      4 · 1 · 1571 |    4 · 1 · 984 |     4 · 1 · 1657 |   4 · 1 · 1328 |
| `notre runs cancel`                   | gen mutation             |     80 · 2 · 2987 |  80 · 2 · 1793 |    80 · 2 · 3843 |  80 · 2 · 2440 |
| `notre runs children`                 | gen query                |     68 · 1 · 2298 |  68 · 1 · 2048 |    68 · 1 · 3389 |  68 · 1 · 2612 |
| `notre runs compensate`               | gen mutation             |       0 · 0 · 694 |    0 · 0 · 766 |      0 · 0 · 581 |    0 · 0 · 593 |
| `notre runs diff-records`             | gen query                |     80 · 2 · 2485 |  80 · 2 · 1334 |    80 · 2 · 3483 |  80 · 2 · 3064 |
| `notre runs elsewhere`                | gen query                |     68 · 1 · 2410 |  68 · 1 · 1689 |    68 · 1 · 2459 |  68 · 1 · 5297 |
| `notre runs fork`                     | gen mutation             |     80 · 2 · 2260 |  80 · 2 · 1480 |    80 · 2 · 2883 |  80 · 2 · 3880 |
| `notre runs show`                     | gen query                |     68 · 1 · 2065 |  68 · 1 · 1461 |    68 · 1 · 2647 |  68 · 1 · 3841 |
| `notre runs kinds`                    | gen query                |     80 · 2 · 2491 |  80 · 2 · 1570 |    80 · 2 · 3831 |  80 · 2 · 4452 |
| `notre runs list`                     | gen query                |     68 · 1 · 2192 |  68 · 1 · 1307 |    68 · 1 · 2135 |  68 · 1 · 3578 |
| `notre runs pause`                    | gen mutation             |     80 · 2 · 2904 |  80 · 2 · 1787 |    80 · 2 · 3727 |  80 · 2 · 5341 |
| `notre runs prune`                    | gen mutation             |       0 · 0 · 840 |    0 · 0 · 549 |      0 · 0 · 696 |    0 · 0 · 508 |
| `notre runs record`                   | gen query                |     68 · 1 · 2836 |  68 · 1 · 2177 |    68 · 1 · 2398 |  68 · 1 · 1696 |
| `notre runs reject`                   | gen mutation             |     80 · 2 · 3209 |  80 · 2 · 1869 |    80 · 2 · 2299 |  80 · 2 · 1790 |
| `notre runs replay`                   | gen query                |     80 · 2 · 3197 |  80 · 2 · 2314 |    80 · 2 · 2194 |  80 · 2 · 1918 |
| `notre runs resume`                   | gen mutation             |     80 · 2 · 2724 |  80 · 2 · 2167 |    80 · 2 · 1941 |  80 · 2 · 1831 |
| `notre runs retry`                    | gen mutation             |     80 · 2 · 2809 |  80 · 2 · 2829 |    80 · 2 · 1974 |  80 · 2 · 1708 |
| `notre runs signal`                   | gen mutation             |     80 · 2 · 2753 |  80 · 2 · 3006 |    80 · 2 · 2084 |  80 · 2 · 1805 |
| `notre runs simulate`                 | gen query                |     68 · 1 · 2380 |  68 · 1 · 2774 |    68 · 1 · 1709 |  68 · 1 · 2096 |
| `notre runs skip`                     | gen mutation             |     80 · 2 · 2556 |  80 · 2 · 2526 |    80 · 2 · 1928 |  80 · 2 · 2886 |
| `notre runs start`                    | gen mutation             |     80 · 2 · 2792 |  80 · 2 · 2468 |    80 · 2 · 2953 |  80 · 2 · 2601 |
| `notre runs storage`                  | gen query                |     68 · 1 · 2476 |  68 · 1 · 2785 |    68 · 1 · 3064 |  68 · 1 · 3028 |
| `notre runs timeline`                 | gen query                |     68 · 1 · 2444 |  68 · 1 · 2488 |    68 · 1 · 1505 |  68 · 1 · 2572 |
| `notre secrets backends`              | gen query                |     80 · 2 · 2957 |  80 · 2 · 2772 |    80 · 2 · 2995 |  80 · 2 · 2665 |
| `notre server clients`                | gen query                |      3 · 1 · 1214 |   3 · 1 · 1374 |     3 · 1 · 1026 |   3 · 1 · 1544 |
| `notre server history`                | gen query                |      3 · 1 · 1060 |   3 · 1 · 1218 |     3 · 1 · 2702 |   3 · 1 · 1871 |
| `notre servers check`                 | gen query                |      4 · 1 · 1270 |   4 · 1 · 1388 |     4 · 1 · 1351 |   4 · 1 · 1774 |
| `notre servers suggest`               | gen query                |      4 · 1 · 1199 |   4 · 1 · 1511 |     4 · 1 · 1344 |   4 · 1 · 1592 |
| `notre sessions dsh-get`              | gen query                |     80 · 2 · 2274 |  80 · 2 · 2259 |      3 · 1 · 837 |   3 · 1 · 2053 |
| `notre sessions dsh-list`             | gen query                |     80 · 2 · 2361 |  80 · 2 · 2306 |     3 · 1 · 1216 |   3 · 1 · 1352 |
| `notre sessions import`               | gen mutation             |     80 · 2 · 3067 |  80 · 2 · 1942 |     5 · 1 · 1461 |   5 · 1 · 1710 |
| `notre sessions import-recent`        | gen mutation             |     80 · 2 · 2903 |  80 · 2 · 1840 |     5 · 1 · 1378 |   5 · 1 · 1782 |
| `notre sessions index`                | gen mutation             |     80 · 2 · 2521 |  80 · 2 · 1796 |     5 · 1 · 1694 |   5 · 1 · 1504 |
| `notre sessions search`               | gen query                |     80 · 2 · 2717 |  80 · 2 · 2069 |     3 · 1 · 1452 |   3 · 1 · 1478 |
| `notre sessions settings apply`       | gen mutation             |       0 · 0 · 636 |    0 · 0 · 426 |      0 · 0 · 640 |    0 · 0 · 409 |
| `notre sessions settings preview`     | gen query                |     80 · 2 · 3165 |  80 · 2 · 2148 |     3 · 1 · 1715 |   3 · 1 · 1077 |
| `notre sessions show`                 | gen query                |     80 · 2 · 2507 |  80 · 2 · 1570 |     3 · 1 · 1115 |    3 · 1 · 795 |
| `notre sessions sources`              | gen query                |     80 · 2 · 2516 |  80 · 2 · 1792 |      3 · 1 · 858 |   3 · 1 · 1333 |
| `notre skills add`                    | gen mutation             |     80 · 2 · 2534 |  80 · 2 · 2259 |     5 · 1 · 1348 |   5 · 1 · 1331 |
| `notre skills import`                 | gen mutation             |     80 · 2 · 2159 |  80 · 2 · 2900 |     5 · 1 · 1573 |   5 · 1 · 1221 |
| `notre skills importable`             | gen query                |     80 · 2 · 2587 |  80 · 2 · 2586 |     3 · 1 · 1508 |    3 · 1 · 839 |
| `notre skills list`                   | gen query                |     80 · 2 · 2559 |  80 · 2 · 2060 |     3 · 1 · 1122 |    3 · 1 · 845 |
| `notre skills remove`                 | gen mutation             |       0 · 0 · 592 |    0 · 0 · 431 |      0 · 0 · 398 |    0 · 0 · 421 |
| `notre terminal close`                | gen mutation             |     80 · 2 · 2552 |  80 · 2 · 1761 |     6 · 1 · 2491 |   6 · 1 · 1140 |
| `notre terminal input`                | gen mutation             |     80 · 2 · 2584 |  80 · 2 · 1619 |     6 · 1 · 1428 |    6 · 1 · 931 |
| `notre terminal list`                 | gen query                |     80 · 2 · 2402 |  80 · 2 · 1576 |     4 · 1 · 1312 |    4 · 1 · 717 |
| `notre terminal open`                 | gen mutation             |     80 · 2 · 2577 |  80 · 2 · 1950 |     6 · 1 · 1546 |   6 · 1 · 1655 |
| `notre terminal resize`               | gen mutation             |     80 · 2 · 2519 |  80 · 2 · 1649 |     6 · 1 · 1131 |   6 · 1 · 1021 |
| `notre workspaces pr list`            | gen query                |      5 · 1 · 1421 |    5 · 1 · 845 |     5 · 1 · 1279 |   5 · 1 · 1009 |
| `notre workspaces pr open`            | gen mutation             |       0 · 0 · 658 |    0 · 0 · 334 |      0 · 0 · 686 |    0 · 0 · 434 |
| `notre threads access`                | gen query                |      5 · 1 · 1347 |    5 · 1 · 824 |     5 · 1 · 1858 |   5 · 1 · 1473 |
| `notre threads approvals set`         | gen mutation             |     68 · 1 · 2458 |  68 · 1 · 3223 |     6 · 1 · 1435 |    6 · 1 · 746 |
| `notre threads archive`               | gen mutation             |     68 · 1 · 2486 |  68 · 1 · 2162 |     6 · 1 · 1831 |   6 · 1 · 1839 |
| `notre threads archive-holds`         | gen query                |      7 · 1 · 1952 |   7 · 1 · 1709 |     7 · 1 · 1752 |   7 · 1 · 1375 |
| `notre threads diff`                  | gen query                |      4 · 1 · 2122 |   4 · 1 · 1330 |     4 · 1 · 1450 |    4 · 1 · 951 |
| `notre threads export`                | gen query                |      4 · 1 · 1383 |   4 · 1 · 1247 |     4 · 1 · 1289 |   4 · 1 · 1022 |
| `notre threads fork`                  | gen mutation             |     68 · 1 · 2252 |  68 · 1 · 2369 |     6 · 1 · 1491 |   6 · 1 · 1152 |
| `notre threads handoff`               | gen mutation             |     80 · 2 · 3255 |  80 · 2 · 2767 |     7 · 1 · 1703 |   7 · 1 · 2208 |
| `notre threads housekeeping`          | gen query                |      3 · 1 · 1492 |   3 · 1 · 1174 |     3 · 1 · 1761 |   3 · 1 · 1638 |
| `notre threads list`                  | gen query                |      5 · 1 · 1071 |   5 · 1 · 1441 |     5 · 1 · 2224 |   5 · 1 · 1510 |
| `notre threads model`                 | gen query                |       4 · 1 · 854 |   4 · 1 · 1343 |     4 · 1 · 1982 |   4 · 1 · 1047 |
| `notre threads mute`                  | gen mutation             |     80 · 2 · 2584 |  80 · 2 · 2823 |     8 · 1 · 2318 |   8 · 1 · 1396 |
| `notre threads purge`                 | gen mutation             |       0 · 0 · 393 |    0 · 0 · 819 |      0 · 0 · 713 |    0 · 0 · 614 |
| `notre threads purgeable`             | gen query                |       3 · 1 · 922 |   3 · 1 · 2282 |     3 · 1 · 1897 |   3 · 1 · 1124 |
| `notre threads rename`                | gen mutation             |     68 · 1 · 2637 |  68 · 1 · 4332 |     6 · 1 · 2640 |   6 · 1 · 1179 |
| `notre threads replay`                | gen query                |     68 · 1 · 1487 |  68 · 1 · 2489 |    68 · 1 · 4705 |  68 · 1 · 4717 |
| `notre threads search`                | gen query                |       4 · 1 · 962 |   4 · 1 · 1782 |     4 · 1 · 2518 |   4 · 1 · 1839 |
| `notre threads set-project`           | gen mutation             |     68 · 1 · 1349 |  68 · 1 · 2602 |     5 · 1 · 2168 |   5 · 1 · 2396 |
| `notre threads share`                 | gen mutation             |     68 · 1 · 1682 |  68 · 1 · 2290 |     6 · 1 · 1943 |   6 · 1 · 1797 |
| `notre threads side ask`              | gen mutation             |     68 · 1 · 2286 |  68 · 1 · 2171 |     8 · 1 · 1677 |   8 · 1 · 1894 |
| `notre threads side open`             | gen mutation             |     68 · 1 · 1768 |  68 · 1 · 1647 |     8 · 1 · 2128 |   8 · 1 · 1429 |
| `notre threads side promote`          | gen mutation             |     68 · 1 · 1614 |  68 · 1 · 1938 |     8 · 1 · 2601 |   8 · 1 · 1350 |
| `notre threads subscribe`             | gen mutation             |     80 · 2 · 1782 |  80 · 2 · 2634 |     8 · 1 · 1924 |   8 · 1 · 1451 |
| `notre threads subscriptions`         | gen query                |     80 · 2 · 1840 |  80 · 2 · 1640 |     6 · 1 · 1194 |   6 · 1 · 1362 |
| `notre threads tree`                  | gen query                |       4 · 1 · 913 |    4 · 1 · 822 |     4 · 1 · 1033 |    4 · 1 · 770 |
| `notre threads unarchive`             | gen mutation             |     68 · 1 · 1581 |  68 · 1 · 1474 |     6 · 1 · 1342 |   6 · 1 · 1126 |
| `notre threads unshare`               | gen mutation             |     68 · 1 · 1602 |  68 · 1 · 1767 |     6 · 1 · 1588 |    6 · 1 · 884 |
| `notre threads unsubscribe`           | gen mutation             |     80 · 2 · 1715 |  80 · 2 · 2284 |     8 · 1 · 1743 |   8 · 1 · 1073 |
| `notre todos get`                     | gen query                |     80 · 2 · 1699 |  80 · 2 · 3408 |     3 · 1 · 1298 |    3 · 1 · 863 |
| `notre todos write`                   | gen mutation             |     80 · 2 · 1783 |  80 · 2 · 2756 |     5 · 1 · 1733 |    5 · 1 · 859 |
| `notre toolchain plan`                | gen query                |     80 · 2 · 2169 |  80 · 2 · 2758 |     3 · 1 · 1977 |   3 · 1 · 1605 |
| `notre toolchain requirements`        | gen query                |     80 · 2 · 2108 |  80 · 2 · 2178 |     3 · 1 · 1239 |    3 · 1 · 850 |
| `notre toolchain upgrade`             | gen mutation             |     80 · 2 · 2434 |  80 · 2 · 2528 |     5 · 1 · 2895 |   5 · 1 · 1622 |
| `notre toolkit describe` †            | gen query                |     80 · 2 · 3575 |  80 · 2 · 3296 |    78 · 2 · 1759 | (as no server) |
| `notre tools call`                    | gen mutation             |     80 · 2 · 3092 |  80 · 2 · 3083 |    80 · 2 · 5035 |  80 · 2 · 4691 |
| `notre tools describe`                | gen query                |     80 · 2 · 2426 |  80 · 2 · 2287 |    80 · 2 · 3199 |  80 · 2 · 1598 |
| `notre tools`                         | gen query                |     80 · 2 · 2742 |  80 · 2 · 2386 |    80 · 2 · 4185 |  80 · 2 · 1799 |
| `notre tools search`                  | gen query                |     80 · 2 · 2085 |  80 · 2 · 1946 |    80 · 2 · 4708 |  80 · 2 · 1678 |
| `notre tools surface`                 | gen query                |     80 · 2 · 2605 |  80 · 2 · 2236 |    80 · 2 · 3682 |  80 · 2 · 2098 |
| `notre triggers create`               | gen mutation             |     80 · 2 · 2029 |  80 · 2 · 1796 |    80 · 2 · 3236 |  80 · 2 · 2060 |
| `notre triggers disable`              | gen mutation             |     68 · 1 · 2194 |  68 · 1 · 1490 |    68 · 1 · 3384 |  68 · 1 · 1418 |
| `notre triggers enable`               | gen mutation             |     68 · 1 · 2165 |  68 · 1 · 1380 |    68 · 1 · 3016 |  68 · 1 · 1233 |
| `notre triggers fire`                 | gen mutation             |     80 · 2 · 2721 |  80 · 2 · 1716 |    80 · 2 · 3955 |  80 · 2 · 1506 |
| `notre triggers show`                 | gen query                |     68 · 1 · 2528 |  68 · 1 · 1553 |    68 · 1 · 2825 |  68 · 1 · 1472 |
| `notre triggers history`              | gen query                |     68 · 1 · 2588 |  68 · 1 · 1958 |    68 · 1 · 3151 |  68 · 1 · 1491 |
| `notre triggers list`                 | gen query                |     68 · 1 · 2852 |  68 · 1 · 1847 |    68 · 1 · 2970 |  68 · 1 · 1248 |
| `notre triggers remove`               | gen mutation             |       0 · 0 · 629 |    0 · 0 · 499 |      0 · 0 · 663 |    0 · 0 · 293 |
| `notre triggers sources`              | gen query                |     68 · 1 · 2288 |  68 · 1 · 1570 |    68 · 1 · 3448 |  68 · 1 · 1599 |
| `notre triggers update`               | gen mutation             |     80 · 2 · 2831 |  80 · 2 · 1770 |    80 · 2 · 4083 |  80 · 2 · 2341 |
| `notre trust grant`                   | gen mutation             |     80 · 2 · 2756 |  80 · 2 · 2187 |     4 · 1 · 2280 |   4 · 1 · 1271 |
| `notre trust revoke`                  | gen mutation             |       0 · 0 · 785 |    0 · 0 · 674 |     0 · 0 · 1243 |    0 · 0 · 511 |
| `notre trust status`                  | gen query                |     68 · 1 · 2320 |  68 · 1 · 2030 |    68 · 1 · 3700 |  68 · 1 · 1825 |
| `notre tui call`                      | gen mutation             |     68 · 1 · 2079 |  68 · 1 · 1625 |     5 · 1 · 1862 |   5 · 1 · 1336 |
| `notre tui tools`                     | gen query                |      3 · 1 · 1573 |    3 · 1 · 974 |     3 · 1 · 1634 |   3 · 1 · 1211 |
| `notre tunnel start`                  | gen mutation             |     68 · 1 · 2119 |  68 · 1 · 1767 |     5 · 1 · 3080 |   5 · 1 · 1154 |
| `notre tunnel status`                 | gen query                |      3 · 1 · 1139 |   3 · 1 · 1033 |     3 · 1 · 2234 |   3 · 1 · 1256 |
| `notre tunnel stop`                   | gen mutation             |     68 · 1 · 1910 |  68 · 1 · 1650 |     5 · 1 · 1617 |   5 · 1 · 1692 |
| `notre turns summary`                 | gen query                |     80 · 2 · 2241 |  80 · 2 · 2367 |     5 · 1 · 1742 |   5 · 1 · 1788 |
| `notre turns timing`                  | gen query                |     80 · 2 · 2742 |  80 · 2 · 2185 |     5 · 1 · 1794 |   5 · 1 · 1520 |
| `notre ui context-cards`              | gen query                |      3 · 1 · 1717 |   3 · 1 · 1222 |     3 · 1 · 1510 |   3 · 1 · 1530 |
| `notre ui contributions`              | gen query                |     68 · 1 · 1921 |  68 · 1 · 2383 |    68 · 1 · 4205 |  68 · 1 · 2977 |
| `notre ui status-items`               | gen query                |      3 · 1 · 1015 |   3 · 1 · 1109 |     3 · 1 · 1199 |   3 · 1 · 1163 |
| `notre usage dashboard`               | gen query                |     80 · 2 · 4186 |  80 · 2 · 2200 |     3 · 1 · 1539 |   3 · 1 · 1344 |
| `notre usage requests`                | gen query                |     80 · 2 · 2702 |  80 · 2 · 2078 |     3 · 1 · 1766 |   3 · 1 · 1548 |
| `notre usage thread`                  | gen query                |      3 · 1 · 1560 |    3 · 1 · 987 |     3 · 1 · 1675 |   3 · 1 · 1475 |
| `notre usage thread-routes`           | gen query                |      5 · 1 · 1692 |   5 · 1 · 1127 |     5 · 1 · 1611 |   5 · 1 · 1400 |
| `notre usage thread-timing`           | gen query                |      3 · 1 · 1631 |    3 · 1 · 999 |     3 · 1 · 1206 |   3 · 1 · 1300 |
| `notre vcs abandon`                   | gen mutation             |       0 · 0 · 561 |    0 · 0 · 460 |      0 · 0 · 381 |    0 · 0 · 581 |
| `notre vcs bookmark set`              | gen mutation             |     70 · 1 · 1409 |  70 · 1 · 1776 |     7 · 1 · 2487 |   7 · 1 · 2005 |
| `notre vcs describe`                  | gen mutation             |     70 · 1 · 1959 |  70 · 1 · 1374 |     7 · 1 · 1462 |   7 · 1 · 1705 |
| `notre vcs diff`                      | gen query                |      5 · 1 · 1226 |    5 · 1 · 854 |     5 · 1 · 1317 |   5 · 1 · 1531 |
| `notre vcs duplicate`                 | gen mutation             |     70 · 1 · 1722 |  70 · 1 · 1470 |     7 · 1 · 1831 |   7 · 1 · 1720 |
| `notre vcs edit`                      | gen mutation             |     70 · 1 · 1834 |  70 · 1 · 1589 |     7 · 1 · 2116 |   7 · 1 · 1580 |
| `notre vcs fetch`                     | gen mutation             |     70 · 1 · 1743 |  70 · 1 · 2184 |     7 · 1 · 1555 |   7 · 1 · 1324 |
| `notre vcs log`                       | gen query                |      5 · 1 · 1037 |   5 · 1 · 1201 |     5 · 1 · 1833 |   5 · 1 · 1294 |
| `notre vcs new`                       | gen mutation             |     70 · 1 · 1663 |  70 · 1 · 1667 |     7 · 1 · 2069 |   7 · 1 · 1440 |
| `notre vcs push`                      | gen mutation             |       0 · 0 · 469 |    0 · 0 · 451 |      0 · 0 · 759 |    0 · 0 · 479 |
| `notre vcs rebase`                    | gen mutation             |     70 · 1 · 1720 |  70 · 1 · 1347 |     7 · 1 · 1872 |   7 · 1 · 1148 |
| `notre vcs revert`                    | gen mutation             |     70 · 1 · 1810 |  70 · 1 · 1456 |     7 · 1 · 2161 |   7 · 1 · 1166 |
| `notre vcs show`                      | gen query                |      5 · 1 · 1070 |   5 · 1 · 1515 |     5 · 1 · 1572 |   5 · 1 · 1052 |
| `notre vcs tag set`                   | gen mutation             |     70 · 1 · 1879 |  70 · 1 · 2449 |     7 · 1 · 1698 |   7 · 1 · 1065 |
| `notre vcs undo`                      | gen mutation             |     70 · 1 · 1879 |  70 · 1 · 2654 |     7 · 1 · 1707 |   7 · 1 · 1068 |
| `notre vision look`                   | gen query                |     80 · 2 · 2100 |  80 · 2 · 3044 |     6 · 1 · 1981 |   6 · 1 · 1117 |
| `notre watchtower diff`               | gen query                |      3 · 1 · 1070 |   3 · 1 · 1259 |     3 · 1 · 1371 |    3 · 1 · 904 |
| `notre watchtower featuremap`         | gen query                |     80 · 2 · 2161 |  80 · 2 · 2235 |     3 · 1 · 1532 |   3 · 1 · 1176 |
| `notre watchtower report`             | gen mutation             |     69 · 1 · 1992 |  69 · 1 · 2209 |    69 · 1 · 2928 |  69 · 1 · 1879 |
| `notre watchtower runs`               | gen query                |      3 · 1 · 1111 |   3 · 1 · 1445 |     3 · 1 · 1377 |    3 · 1 · 847 |
| `notre watchtower scan`               | gen mutation             |      long-running |   long-running |     long-running |   long-running |
| `notre watchtower sources`            | gen query                |     80 · 2 · 2829 |  80 · 2 · 1831 |     3 · 1 · 1383 |    3 · 1 · 880 |
| `notre web requests`                  | gen query                |      3 · 1 · 1281 |    3 · 1 · 772 |     3 · 1 · 1325 |    3 · 1 · 842 |
| `notre approve`                       | gen mutation             |     68 · 1 · 2708 |  68 · 1 · 1194 |     5 · 1 · 1905 |   5 · 1 · 2143 |
| `notre deny`                          | gen mutation             |     68 · 1 · 1951 |  68 · 1 · 1218 |     5 · 1 · 1538 |   5 · 1 · 1593 |
| `notre web extend`                    | gen mutation             |     68 · 1 · 1912 |  68 · 1 · 1219 |     5 · 1 · 1359 |   5 · 1 · 1161 |
| `notre web fetch`                     | gen query                |      3 · 1 · 1039 |    3 · 1 · 683 |     3 · 1 · 1163 |   3 · 1 · 1635 |
| `notre web login`                     | gen mutation             |      0 · 0 · 1102 |  68 · 1 · 1276 |      0 · 0 · 847 |   5 · 1 · 1685 |
| `notre web open`                      | gen mutation             |     68 · 1 · 1985 |  68 · 1 · 1160 |     6 · 1 · 2232 |   6 · 1 · 1473 |
| `notre web providers`                 | gen query                |       3 · 1 · 830 |    3 · 1 · 602 |     3 · 1 · 1969 |   3 · 1 · 1168 |
| `notre web origin`                    | gen query                |       4 · 1 · 974 |    4 · 1 · 583 |     4 · 1 · 1555 |   4 · 1 · 1520 |
| `notre web revoke`                    | gen mutation             |       0 · 0 · 558 |    0 · 0 · 301 |      0 · 0 · 684 |    0 · 0 · 593 |
| `notre web search`                    | gen query                |      3 · 1 · 1369 |    3 · 1 · 605 |     3 · 1 · 1165 |   3 · 1 · 1667 |
| `notre web start`                     | gen mutation             |     68 · 1 · 2157 |  68 · 1 · 1114 |     6 · 1 · 1952 |   6 · 1 · 1571 |
| `notre web servers`                   | gen query                |      4 · 1 · 1237 |    4 · 1 · 644 |     4 · 1 · 1198 |   4 · 1 · 1463 |
| `notre web sessions`                  | gen query                |      3 · 1 · 1273 |    3 · 1 · 602 |     3 · 1 · 1635 |   3 · 1 · 1298 |
| `notre webmcp page`                   | gen query                |      3 · 1 · 1212 |    3 · 1 · 651 |     3 · 1 · 1339 |   3 · 1 · 1600 |
| `notre webmcp pairings`               | gen query                |      3 · 1 · 1205 |    3 · 1 · 626 |     3 · 1 · 1179 |   3 · 1 · 1391 |
| `notre workflows run`                 | gen mutation             |     80 · 2 · 3577 |  80 · 2 · 2584 |     8 · 1 · 1855 |   8 · 1 · 1876 |
| `notre workspaces diff`               | gen query                |     80 · 2 · 2684 |  80 · 2 · 1646 |     5 · 1 · 1663 |   5 · 1 · 2265 |
| `notre workspaces forge`              | gen query                |      5 · 1 · 1443 |    5 · 1 · 617 |     5 · 1 · 1729 |   5 · 1 · 2420 |
| `notre workspaces path`               | gen query                |      5 · 1 · 1481 |    5 · 1 · 620 |     5 · 1 · 1151 |   5 · 1 · 1862 |
| `notre workspaces integrate`          | gen mutation             |     70 · 1 · 2525 |  70 · 1 · 1141 |     7 · 1 · 1540 |   7 · 1 · 2184 |
| `notre workspaces list`               | gen query                |     80 · 2 · 2581 |  80 · 2 · 1362 |     5 · 1 · 1061 |   5 · 1 · 1559 |
| `notre workspaces project`            | gen query                |      5 · 1 · 1377 |    5 · 1 · 685 |     5 · 1 · 1162 |   5 · 1 · 1480 |
| `notre workspaces remove`             | gen mutation             |       0 · 0 · 629 |    0 · 0 · 330 |      0 · 0 · 464 |    0 · 0 · 749 |
| `notre workspaces snapshot`           | gen mutation             |     70 · 1 · 2090 |  70 · 1 · 1152 |     7 · 1 · 1537 |   7 · 1 · 1821 |
| `notre workspaces start-default`      | gen mutation             |     70 · 1 · 1989 |  70 · 1 · 1076 |     7 · 1 · 1615 |   7 · 1 · 1297 |
| `notre workspaces start-options`      | gen query                |      5 · 1 · 1064 |    5 · 1 · 685 |     5 · 1 · 1519 |   5 · 1 · 1430 |
| `notre workspaces start`              | gen mutation             |     70 · 1 · 1882 |  70 · 1 · 1117 |     7 · 1 · 1924 |   7 · 1 · 1494 |
| `notre workspaces status`             | gen query                |      5 · 1 · 1257 |    5 · 1 · 756 |     5 · 1 · 1523 |   5 · 1 · 1343 |
| `notre workstream asks capture`       | gen mutation             |     80 · 2 · 2468 |  80 · 2 · 1286 |     5 · 1 · 1660 |   5 · 1 · 1365 |
| `notre workstream asks close`         | gen mutation             |     80 · 2 · 2225 |  80 · 2 · 1381 |     5 · 1 · 1388 |   5 · 1 · 1398 |
| `notre workstream asks decide`        | gen mutation             |     80 · 2 · 1894 |  80 · 2 · 1356 |     5 · 1 · 1254 |    5 · 1 · 886 |
| `notre workstream asks get`           | gen query                |     80 · 2 · 3323 |  80 · 2 · 1341 |     3 · 1 · 1147 |    3 · 1 · 626 |
| `notre workstream asks list`          | gen query                |     80 · 2 · 5765 |  80 · 2 · 1615 |     3 · 1 · 1604 |    3 · 1 · 657 |
| `notre workstream asks merge`         | gen mutation             |     80 · 2 · 2380 |  80 · 2 · 1507 |     5 · 1 · 1094 |    5 · 1 · 917 |
| `notre workstream asks stale`         | gen query                |     80 · 2 · 2222 |  80 · 2 · 1358 |     3 · 1 · 1083 |    3 · 1 · 808 |
| `notre workstream board`              | gen query                |     80 · 2 · 2513 |  80 · 2 · 1501 |      3 · 1 · 808 |    3 · 1 · 737 |
| `notre workstream changelog`          | gen query                |     80 · 2 · 3291 |  80 · 2 · 1457 |      3 · 1 · 753 |   3 · 1 · 1242 |
| `notre workstream check`              | gen query                |     80 · 2 · 2742 |  80 · 2 · 1522 |      3 · 1 · 969 |   3 · 1 · 1398 |
| `notre workstream link`               | gen mutation             |     80 · 2 · 3283 |  80 · 2 · 1168 |      5 · 1 · 870 |    5 · 1 · 929 |
| `notre workstream recap`              | gen query                |     80 · 2 · 3192 |  80 · 2 · 1284 |      3 · 1 · 796 |   3 · 1 · 1970 |
| `notre workstream thread`             | gen query                |     80 · 2 · 3446 |  80 · 2 · 1272 |      3 · 1 · 681 |   3 · 1 · 1531 |
| `notre workstream unlink`             | gen mutation             |     80 · 2 · 3462 |  80 · 2 · 1384 |      5 · 1 · 943 |   5 · 1 · 1509 |
