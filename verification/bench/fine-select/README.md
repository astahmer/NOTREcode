# Which tests can a change affect?

Five ways to choose tests more finely than "every file that loads a changed module", compared on the same 30 landed commits (measured 2026-12-22 and 23). A proof of concept: the parts that held are in `plugins/project-checks/src/related.ts` and `module-units.ts`, behind `LAND_RELATED` and `LAND_RED_BEFORE`, both off.

| approach | files p50 / p90 | recorded test s p50 / p90 | verdict |
| --- | --- | --- | --- |
| today, by module | 1075 / 3428 | 9644 / 13569 | |
| (b) symbol graph | 875 / 1632 | 8841 / 10823 | shipped, off by default |
| (a) graph and functions V8 saw run | 860 / 1613 | 8824 / 10795 | loses 5 of 20 caught faults; no gain for a landing |
| (c) per test, 24 slow files | 24 files only | keeps 99.7 % of their test seconds | does not work |
| (d) system files, children recorded, 18 files | 16 / 18 | 63 / 77 of 77 | recording works, by module it chooses nearly all |
| (e) files that were red before, first | same files | same | reds found after 300 s go from 15 to 7 in 59 red gates |

Files and seconds are calculated from recordings, before the gate's 900 s budget cuts the list. Only 688 of 3,428 files have a function recording; the others count as the graph's choice, so (a) is a lower bound.

## Planted faults

60 faults (33 in functions, 27 in top-level code) across kernel, plugins, web and CLI, each behind a run-time switch, on m1.

- **The graph lost none.** Every file it skips that loads a faulty module ran with the faults on (187 files for the function faults, 338 for the top-level ones). Four went red, all load timeouts; each passed with no fault and with each fault alone.
- **The files it keeps caught 20 by a failed assertion.** Five more went red once by a timeout and never again in the reruns that finished (two or three each: 11, 15, 20, 45, 56), and one was red in one rerun, green in one and unfinished in one (14): neither is counted. For 11 faults every kept file ran and none noticed. For the other 23 only the first 32 to 48 kept files ran, so whether a later one notices is unknown.
- **The function choice (a) loses 5 of those 20**: 17 and 23 (`default-profile.test.ts`), 55, 57 and 59 (`plugin-surfaces.test.ts`). Both files had a recording. `plugin-surfaces` loads each command with `import(url)` and reads it as `load[name]`, a use the step cannot follow by name; why it drops `default-profile` was not traced. The first four were red in three reruns of three; 59 was red in its only run. All five are in top-level code. Main's check would find them only after the push, so (a) is not safe as a gate.
- This compares the unit files that load the changed module. No literal run of the whole suite was made per fault.

## Limits

- The graph follows names, so shared code that everything starts with still selects everything that starts it. For one edited function in shared code it keeps 104 files at p50, the same as today.
- (a) needs a recording per file (hours of a busy host) that goes stale with each landing.
- (c) fails because in 17 of the 24 files every single test runs at least 1,280 of the same functions: each starts the harness itself.
- (d) a child killed with `SIGKILL` writes no coverage; no browser file and no bundle chunk was recorded.

## Files

- `baseline.ts`, `static.ts` + `graph.ts` + `units.ts` (b), `covered.ts` + `record.setup.ts` (a), `per-test.ts` + `per_test_table.py` (c), `system_record.py` + `system_select.py` (d), `order.py` + `replay.ts` + `replay_score.py` (e; the last reads this thread's `.tmp`).
- `mutate.ts` plans the faults, `mutant.setup.ts` switches one on, `mutant_run.py` runs the files a choice would skip (`gfn`, `gtop`), reruns each red alone (`confirm`) and asks which faults the kept files catch (`caught`, then `check`).
- `real-edit.ts`, `budget.ts`, `canary.ts`, `cold.ts`, `plugin-use.ts`: smaller questions asked on the way.
