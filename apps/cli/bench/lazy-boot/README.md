# lazy-boot: what a one-shot command loads

The numbers behind the lazy-boot chunks in the retired lazy-boot plan. See also plans/03-harness.md "Performance budgets".

## Method

Machine: Apple M4, macOS, Node 24.11.1 (`fnm`, repo `.node-version`), hyperfine 2.0.0. The machine runs a dozen other
agents, so wall time swings with the load: every row records `/usr/bin/uptime` next to it. **Compare instructions, CPU
ms and module counts, never wall time.**

Every run uses a **fresh `NOTRECODE_HOME`** (an empty directory; a copy of `~/.notrecode` whose profile extends `full` is
refused with `GenerationRejected` on this base commit, so the profile-layering numbers of the plan are not reproducible
here) and an **empty project directory** as `NOTRECODE_PROJECT`, so no plugin file is loaded. Warm up first, or the first
run refreshes the command manifest (key = build) and boots everything.

### Retired instructions and CPU

    export NOTRECODE_HOME=/tmp/lb-c/after/home NOTRECODE_PROJECT=/tmp/lb-c/project
    node apps/cli/src/main.ts -h                                   # writes the command manifest once
    node apps/cli/src/main.ts threads list                         # first boot after the manifest
    hyperfine -N --warmup 2 --runs 8 --export-json /tmp/lb-c/after/hf-threads.json \
      'node apps/cli/src/main.ts threads list'
    # per measurement: time_wall_clock, time_cpu, instructions, cpu_cycles, memory_peak_resident

`hyperfine` on this macOS reports `instructions` and `cpu_cycles` per run; the medians below are the medians of the
`--export-json` measurements.

### Loaded module count

A load hook counts the distinct `file:` URLs Node loads, one count line per run:

    // /tmp/lb-c/hook.mjs
    import { appendFileSync } from 'node:fs'
    import { registerHooks } from 'node:module'
    const loaded = new Set()
    registerHooks({
      load(url, context, nextLoad) {
        if (url.startsWith('file:')) loaded.add(url)
        return nextLoad(url, context)
      },
    })
    process.on('exit', () => appendFileSync(process.env.MODULE_COUNT_FILE, `${loaded.size}\n`))

    export NOTRECODE_HOME=/tmp/lb-c/after/home NOTRECODE_PROJECT=/tmp/lb-c/project \
           MODULE_COUNT_FILE=/tmp/lb-c/after/counts/threads.txt
    for i in 1 2 3; do node --import file:///tmp/lb-c/hook.mjs apps/cli/src/main.ts threads list; done

The no-op hook itself costs ~+2 % instructions (plans/lazy-boot §6.5): it is in both sides of every row, never shipped.

## 2026-11-26 18:33, load 30.7–44.6

`node apps/cli/src/main.ts threads list`, fresh home and project. "before" is the parent commit (`1019bd11`), "after"
the C chunk (capability entries load their plugins on demand).

| Measure                              | before    | after     | delta                                        |
| ------------------------------------ | --------- | --------- | -------------------------------------------- |
| Retired instructions (median of 8)   | 7 781.6 M | 6 789.6 M | −12.8 %                                      |
| CPU time (median of 8)               | 1.690 s   | 1.525 s   | −9.8 %                                       |
| Loaded modules                       | 581       | 505       | −76 (−13.1 %)                                |
| Peak RSS (median of 8)               | 249 MB    | 215 MB    | −34 MB                                       |
| Wall clock (median of 8, load-bound) | 7.05 s    | 7.44 s    | not a signal                                 |
| `notre -h` loaded modules            | 61        | 61        | unchanged: root help never loads the profile |

`threads list` was measured with the same `NOTRECODE_HOME` kind on both sides; the plan's larger absolute counts (1 113 →
965 modules) came from a home whose profile enabled every capability, which this base commit cannot boot here.

## 2026-11-26 19:00, load 20.8–34.2 (E chunk: task-collab's installation key)

`node apps/cli/src/main.ts tasks list --json` with a home whose config turns on the two entries that command needs:

    {"plugins":{"builtin":{"task-collab":{"enabled":true},"backlog":{"enabled":true}}}}

The command signs nothing, so "before" (the C chunk) loaded the installation key and ran federation's
migrations in setup, and "after" (C+E) loads neither.

| Measure                                                     | before (C) | after (C+E) |
| ----------------------------------------------------------- | ---------- | ----------- |
| Loaded modules                                              | 537        | 537         |
| Steady state: retired instructions (median of 8)            | 6 900.7 M  | 6 963.1 M   |
| Steady state: CPU (median of 8)                             | 1.521 s    | 1.557 s     |
| Federation state absent: retired instructions (median of 6) | 6 994.6 M  | 6 874.6 M   |
| Federation state absent: CPU (median of 6)                  | 1.574 s    | 1.213 s     |

Steady state is inside the run-to-run spread (±2 % on instructions, load 20.8–34.2): a migrated home costs one
`migrate` transaction and one `identities` SELECT per boot, which the whole-command A/B cannot resolve. The second row
drops federation's tables and key before every run (fresh install, or state lost), so each "before" run migrates and
generates the Ed25519 key: −361 ms CPU. RSA/Ed25519 and SQLite are native code, so that work shows in CPU time, not in
V8 instructions (−1.7 %).

`--prepare` script for the second row (`HOME_SQLITE` points at `<home>/data/notrecode.sqlite`):

    import { DatabaseSync } from 'node:sqlite'
    const db = new DatabaseSync(process.env.HOME_SQLITE, { readOnly: false })
    for (const name of ['identities', 'host_records', 'held_capabilities', 'revocations', 'federation_remote_threads',
      'issued_capabilities', 'share_audit', 'shared_runs']) db.exec(`DROP TABLE IF EXISTS ${name}`)
    db.exec("DELETE FROM _migrations WHERE plugin = 'federation'")
    db.close()

The behaviour is stronger than the timing: after one `tasks list` on a fresh home, `sqlite_master` holds the 8 federation
tables and 3 federation migrations before the chunk, and none after it (the unit tests read the same tables).

## 2026-11-26 20:47–20:57, load 18.5–33.3 (D chunk: the runtime's built-in entries import only settings)

"before" is `35a6e644` (the commit before D), "after" the D chunk. `threads list` from source, and from a bundle built
the same way on both sides (`node apps/cli/build.ts --no-binaries --no-web --out-dir <side>/dist`; `--no-web` keeps the
build off the device's web step and is identical on both sides). Fresh home and empty project per side, `-h` then one
`threads list` before measuring.

| Measure                                                  | before        | after         |
| -------------------------------------------------------- | ------------- | ------------- |
| Loaded modules, source (3 runs, identical)               | 887           | 889 (+2)      |
| Retired instructions, source (median of 8, three rounds) | 6.78–7.02 G   | 6.81–7.09 G   |
| CPU time, source (same rounds)                           | 0.91–1.12 s   | 1.02–1.37 s   |
| Loaded modules, bundle (3 runs, identical)               | 106           | 107 (+1)      |
| Retired instructions, bundle (median of 8, two rounds)   | 2.844–2.845 G | 2.813–2.846 G |
| Static closure of `packages/runtime/src/builtins.ts`     | 433 modules   | 406           |
| … of which under `plugins/*/src`                         | 74            | 53            |
| … and not a settings or contracts file                   | 31            | 11            |

The command is flat, and the reason is exact: every entry D moved to `load:` is on by default (`usage`, `decisions`,
`health`, `agent-presets`, `secret-stores`, and the activity/leftovers docklayout UI reader), so those modules load at
boot either way, and `profiles.ts` imports the `@notrecode/usage` barrel for its store layers. What D shrinks is
the **static** closure: what a boot that leaves an entry off pays for. `packages/runtime/test/builtin-imports.test.ts`
pins it (no static value import of a bare package or an implementation subpath), and chunk F's narrowed boot is where it
shows up.

The closure numbers come from a load hook over the module alone:

    // /tmp/lb-d/closure-list.mjs
    import { registerHooks } from 'node:module'
    const loaded = new Set()
    registerHooks({ load(url, context, nextLoad) { if (url.startsWith('file:')) loaded.add(new URL(url).pathname); return nextLoad(url, context) } })
    await import(`file://${process.argv[2]}/packages/runtime/src/builtins.ts`)
    process.stdout.write([...loaded].sort().join('\n') + '\n')

    node closure-list.mjs "$PWD" | wc -l                                    # file modules
    node closure-list.mjs "$PWD" | grep -c '/plugins/[^/]*/src/'            # plugin modules

## 2026-11-26 21:47–21:52, load 12.2–20.8 (F chunk: a query boots only its plan's built-ins)

"before" is `64b9f57c` (main with A, C, D and E), "after" the F chunk. Both bundles were built the same way (`node
apps/cli/build.ts --no-binaries --no-web --out-dir <side>/dist`); per side a fresh home and an empty project, then `-h`
(writes the manifest) and `threads new bench`, so `threads list` has a row to print. Instructions: median of 8, two
rounds (both shown); modules: the load hook above, 3 runs each, identical.

| Command (bundle) | Retired instructions before | after                 | Loaded modules before → after | Narrows?                                                                  |
| ---------------- | --------------------------- | --------------------- | ----------------------------- | ------------------------------------------------------------------------- |
| `threads list`   | 2 842–2 882 M               | 2 019–2 028 M (−29 %) | 107 → 55                      | yes: `threads`, `members`, `runs`, `plugin-manager` and what they require |
| `status`         | 2 309–2 331 M               | 2 313–2 321 M         | 105 → 105                     | no: hand-written, and it prints what the runtime booted                   |
| `accounts list`  | 3 226–3 255 M               | 3 212–3 269 M         | 138 → 138                     | no: `ai-accounts` defines `accounts.rank`, which is keyed (an open entry) |

CPU time followed (`threads list` 0.48–0.53 s → 0.39–0.40 s) but swings with the load; wall clock is not a signal here.
The plan's prototype measured 2 996 → 2 449 M on its own base; this base already starts lower (C, D and E landed), and
the narrowed set is the plan's own entries plus `runs` and `plugin-manager` (the on-by-default `participants`, for one,
stays down: the system test checks its chunk is not loaded).

Why `accounts list` and `status` stay: a query whose own plan names an entry that defines an operation `explain` cannot
plan without an input (`leftovers.scan`, `activity.scan`, `accounts.rank`, …) never narrows, because who contributes to
such an operation is unknown and `leftovers.list` / `activity.list` report a missing contributor as "unavailable"
instead of failing; `accounts list` also names no capability, so it loads the plugin host. `status` is a hand-written
command that prints the booted plugin set. Of the 169 exposed queries on a fresh home, the manifest records a boot set
for 111; the 60 of those whose exposure names its capabilities (`cli.capabilities`) narrow, the others load the plugin
host and every built-in as before.

Chunks one run loads, without a hook: `NODE_V8_COVERAGE=<dir> node dist/notre.mjs threads list` writes one JSON per
process whose `result[].url` lists every script V8 compiled; `apps/cli/test/narrow-boot.system.test.ts` reads it.

## Reproduce

1. Two jj workspaces on the same base: `main@origin` for "before", the chunk for "after"; `pnpm install --offline
   --frozen-lockfile` in the "after" one.
2. `mkdir -p /tmp/lb-c/{before,after}/{home,counts} /tmp/lb-c/project`, then run the two blocks above from each
   workspace root with its own home.
3. `uptime` before and after each hyperfine run; keep the load in the record.
