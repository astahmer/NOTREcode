# Test shape: which system tests need the real thing, and what the rest cost

Status: `CANDIDATE`, 2026-12-22. A study and a pilot: two files converted, one attempted and refused, nothing deleted.
Companion of [test-cost](test-cost.md), which judged the 300 slowest files by cost; this one judges them by *reason*.

Owner's ask: "why do we have so many e2e. thats bad. for the frontend checks we initially said that the we would only
have a few ones using actual browser to ensure some critical scenarios are 100% ok & would have 95% Scene tests and 5%
real browser e2e tests. can that be done? will that still be as reliable? […] same for the processes; whenver you feel
like we can just rely on unit tests then it should be preferred as long as its as safe/reliable. […] for the remaining
e2e (processes, browsers); we need to make them MUCH quicker. share some setup or somth, cache" and "are there some
stuff that we can shard/parallelize more? share more?"

## 1. Verdict

1. **95 % Scene / 5 % browser is not reachable, by case or by file.** The ceiling I can defend is **88 % scene / 12 %
   browser by case** and about **25 % browser files instead of 44 %**. Two of every three browser files assert a
   quantity a Scene test has no way to produce.
2. The owner's memory of the plan is right about the *shape*, wrong about the arithmetic: the frontend is already
   **365 Scene files to 397 browser files** (48 / 52). Getting to 5 % would mean deleting the geometry, the scroll, the
   focus and the cross-tab checks, not converting them.
3. **Where conversion does work, it is more reliable, not less.** The pilot's new tests caught three of the four seeded
   faults; on one of them the new test was the *only* test that went red, at 0.008 s where the browser test took 63 s
   and stayed green. A data-level claim is safe to move; a layout claim is not movable at all.
4. **The process side needs almost no conversion.** 10 of the 30 process files I read were labelled "can move" by the
   script and none of them could: the taxonomy's reasons (signals, stdio, locks, bundle, sockets) do not cover "spawns
   another program", which is what a jj, git, `systemd-analyze`, language-server or workerd test does. 3 files already
   run in-process and only need a rename into the unit project.
5. **The time is in the boot and the paint, not the claim, and I measured it.** Browser files are 283 of 757 recorded
   files and **17,149 of 27,009 recorded seconds (63 %)**, p50 42 s against the process files' 4.7 s. One browser file
   measured phase by phase: dev boot **9.4 s**, first page (**Vite compiles**) **45 s**, seeded scripted turn **5.4 s**,
   the claim **40 ms**. A process file is the mirror: the first in-process boot **7.3 s**, every later one **80 ms**. So
   one booted server per file buys **62 %** of a multi-case browser file (measured: three pages on one session, the
   first 62 s and each after it 4 s), and a converted process case buys 80 ms instead of 7 s.
6. **Parallelism is bounded by host width, not by any file.** Reaching the slowest file's 711 s needs about 38
   concurrent file-slots; the fleet has 8, which gives a 56-minute wall. Six of the ten files that would block first
   are `apps/web`.

## 2. How this was decided

Nothing here is a guess about a test I did not look at. `.tmp/test-shape/2026-12-22/` holds the artefacts (the TSV, the
sample, the seeds); they are working files, not committed.

| What                                             | How                                                                                                                                                                        |
| ------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 901 system files, 1,877 cases                    | `classify.ts` extracts every `it`/`it.effect`/`it.live` case, strips comments, and matches the reason table from §3 against the case body; a file with no case-level reason borrows the file's, and says so (`confidence: low (from the file)`). |
| The proposal                                     | `cases.tsv`: file, case, kind, reason, target (scene/unit/stay), confidence, file seconds.                                                                                  |
| Which files use a browser                        | 397 by `openSession|launchBrowser|startServe|devServer|chromium`; 504 do not. My read found 2 misfiled the other way (`scroll-columns`, `line-comments-people`).             |
| 60 files read by hand                            | 30 browser and 30 process, drawn with the written seed `20261222` (an LCG, `state = state*1103515245+12345 mod 2^31`, the pool shrinking after each pick). `sample-60.txt`, `sample-verdicts.tsv`, `sample-compare.tsv`. |
| Durations                                        | the queue host's own `main-system/durations.tsv` (757 system files, 27,009 s). Read, never re-derived.                                                                      |
| The pilot                                        | two conversions, four seeded faults, each fault run against the old test and the new one on the fleet. `pilot.md`.                                                          |

**How often the script was wrong, on the 60.** Target: **44 of 60 right, 16 wrong (27 %)**. Reason label: only 16 of 60
  exact, because it reports the first signal it matches rather than the binding one.

| Error                                                      | Files | What it means                                                                                                                 |
| ---------------------------------------------------------- | ----- | ----------------------------------------------------------------------------------------------------------------------------- |
| Kept a browser file I would move                           | 6 / 30 | It reads a screenshot call or a `keyboard.press` in a comment-adjacent line as the case's reason when the case only asserts text. |
| Moved a process file I would keep                          | 10 / 30 | No reason group covers "spawns another program": jj, git, `systemd-analyze`, a language server, workerd, a Python client.       |
| Right target, wrong reason                                 | 44 / 60 | Layout vs focus vs scroll are all present in one case; which one binds is a judgement the script cannot make.                  |

So the *count* in §4 is a proposal with a 27 % error bar in each direction, and the honest use of `cases.tsv` is as a
work queue for a reader, not as a verdict list.

## 3. The target split, per kind

| Kind                    | Files now | Target   | What decides                                                                                                         |
| ----------------------- | --------- | -------- | -------------------------------------------------------------------------------------------------------------------- |
| Browser system          | 397       | 100–120  | the reason table below; a file survives if **any** of its cases needs one of them                                     |
| Process system          | 504       | ~480     | 3 rename into unit unchanged, ~20 merge into a sibling; the rest stay                                                |
| Scene (`*.effect.test.ts`) | 365    | 500+     | every converted browser case that is a content claim, plus one scene per panel that has none                        |
| Unit                    | 2,209     | 2,300    | the data-level halves of converted browser cases, and the CLI's own output through `runCliIn`/`runMainIn`           |

**What stays in a browser, case by case.** Each is a claim a Scene test cannot express; the count is the script's, the
verdict is mine.

| Reason                                      | Cases | Why a Scene test cannot hold it                                                                                     |
| ------------------------------------------- | ----- | ------------------------------------------------------------------------------------------------------------------- |
| Layout or measured pixels                   | 209   | happy-dom lays nothing out: `getBoundingClientRect` is 0. Half the apps/web suite is this.                           |
| Real focus, keyboard, IME                   | 98    | `document.activeElement` after a real Tab/Shift+Tab, `:focus-visible` rings, a composition event's `isComposing`.     |
| Screenshot evidence                         | 94    | the artifact is the assertion (`apps/web/artifacts/**`); a scene draws no pixels to shoot.                            |
| Navigation and history                      | 61    | `popstate`, Back over a restored panel, a reload that must land on `?setup`. The URL codec is already unit-tested.    |
| The built bundle                            | 86    | the claim is that the shipped `notre.mjs` (or its mask icons) behaves, not the source.                                |
| Real focus/keyboard (duplicated by scrolling)| 20   | `scrollTop` after a wheel or a `scrollIntoView` inside its own column.                                                |
| Scrolling                                   | 20    | as above                                                                                                             |
| CSS media or container queries              | 3     | `matchMedia`, container queries, `prefers-*`: no stylesheet engine in happy-dom.                                      |
| Cross-tab                                   | 9     | two pages on one server (multiplayer, presence, reconnect) — a second real context.                                   |
| Animation                                   | 1     | `getAnimations`, an end event.                                                                                        |
| Service worker                              | 3     | Cache Storage and the activate sweep.                                                                                 |
| Real network drop                           | 2     | `setOffline`, `routeWebSocket` interception.                                                                           |

**Why the population is this small, mechanically.** Three checks over the tree, in `.tmp/test-shape/2026-12-22/`:
of every browser system file that names an operation, **none** names only operations no in-process test touches (0 of
397); the same check over the 504 process files finds **0**; and each candidate I read already had its data half in a
unit or Scene test (`timelineItems`' burst grouping in `plugins/threads/test/timeline.test.ts:703`, `config.diff` in
`apps/cli/test/config.test.ts`, `web.setupOpens` in `plugins/plugin-manager/test/setup-first-visit.test.ts`,
`profiles.create` in `plugins/config/test/profiles.test.ts`). The repo has already moved the data halves; what is left in
the browser files is the drawn page, the reload, the pointer and the tunnel. My conversion `kind-cache` found the one
gap of its kind I could find: an island helper (`KindCache.of`) no test named.

That leaves **24 browser files (6 %) with no hard signal anywhere** — the whole population that could move without a
rewrite. Of those, my read of 3 (`bubbles-combos`, `dev-child`, `served-owner-lifecycle`) found the claim is a
*process* claim that merely opens a page, so the real browser-to-scene population is about **20 files, 5 % of the
browser set and 2 % of all tests.** 95/5 measured by files would mean deleting the other 95 %, not converting them.

**What is lost at 88/12.** Nothing that the pilot could measure: a data claim converted to a Scene or unit test caught
every fault the browser caught, and one more. What is lost is *evidence*: a screenshot a person reviews, and the
knowledge that the drawn page still composes after a plugin change. Those are the 12 %.

## 4. The slices, in order, and what would prove each wrong

| #   | Slice                                                                                                                                                                                    | Saving (recorded s)                                 | What would prove it wrong                                                                                                     |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| S1  | The 3 process files that already run in process (`swarm-channels`, `threads-changes`, `dsh-compat-cli`) move into the unit project by rename; no assertion changes                            | ~490 s of the system project's wall, 0 of its work  | a rename that changes a line: then it is not a rename                                                                          |
| S2  | Convert the ~20 browser files whose cases have no hard signal: the data half to a Scene or unit test, added beside the old one (the pilot's shape)                                        | ~700 s                                              | a seeded fault in that half that the new test misses, or one the old test caught first                                         |
| S3  | One production bundle per input for every served/browser test: build once per `(tree, toolchain)` and mount read-only. `served-hot-reload` (711 s) and `polish-r13` (401 s) build per file | ~1,600 s                                            | a run whose page differs from the source's: then the key is wrong                                                              |
| S4  | One boot per file: every file with two or more `openSession`/`startServe` cases keeps one server and opens a fresh context per test. The cost plan's T6 named 13 such files                     | ~1,100 s                                            | a case that leaks state through the shared home; the fresh-context rule is what prevents it, so prove it with a polluted test   |
| S5  | A ready-made seeded home copied instead of seeded: `fs.copyFile` of a template home takes 40 ms where a scripted turn costs 3–20 s                                                            | ~900 s                                              | a test whose seed is the scripted turn's *side effect* (a run id, a parked approval): those stay                                           |
| S6  | Recorded provider replies instead of a scripted CLI process, for the process files that keep a fake CLI only to answer a model                                            | ~600 s                                              | a claim about the CLI's own behaviour (its argv, its exit) sneaking into a reply test                                          |
| S7  | More file-slots: 4 workers per shard on cachyos and emi (12 cores), 2 slots on each. Wall 56 min → 28 min                                                                                    | 27 min of wall per full system run                   | a 4-worker shard that runs slower per file than the 2-worker one by more than 1.6×: measure both before switching                |

S1 and S2 are free of product risk. S3 to S5 are the "much quicker" answer and they overlap (they all attack the boot);
do not add their savings up. S7 needs one measured full run at 4 workers on one host before it is switched.

## 5. Where one file's time goes, measured

Measured on the fleet (emi, 12 cores, one shard, `--maxWorkers=2`), by three probes in this change:
`packages/web-testing/test/session-phases.system.test.ts` (one dev boot, one page, one seeded turn, one claim, five runs),
`packages/web-testing/test/session-sharing.system.test.ts` (one boot, three pages) and
`apps/cli/test/cli-phases.test.ts` (five in-process CLI boots).

| Phase, one browser file                    | Samples (ms)                     | Median |
| ------------------------------------------ | -------------------------------- | ------ |
| Dev server boot (`openSession`)            | 9397, 12609, 8800                | 9,400  |
| Browser + first page (`open`, Vite compiles)| 40165, 45027, 50211             | 45,000 |
| Seeded scripted turn                       | 3422, 5422, 7695                 | 5,400  |
| The claim (a read of the drawn list)       | 37, 29, 71                       | 40     |
| **A browser file, floor**                  | ~55,000–66,000                   | **~60 s** |

| Phase, one process file                    | Samples (ms)                     | Median |
| ------------------------------------------ | -------------------------------- | ------ |
| First in-process CLI boot (module graph)   | 7265                             | 7,300  |
| Every boot after it, same file             | 110, 78, 71, 70                  | 80     |
| The claim (one command's output)           | inside the 70–110                | ~50    |
| A real spawn instead of a boot             | +2,000–4,000                     | —      |

So the browser file is **~99.9 % boot and paint, 0.1 % claim**: 45 s of the ~60 s is the first page load on one dev
server, 9 s is the server, 5 s is the seeded turn, and the assertion costs 40 ms. A process file is the mirror image: the
first boot in a file costs 7 s (one module graph) and each case after it 0.08 s, which is why the process side has little
left to win and the browser side has everything.

**What sharing saves, with the measured marginal page.** One session, three pages: `boot 39,070 ms, pages 62,013, 5,495,
2,744`. The first page costs 62 s — it compiles the app — and every page after it costs **4 s**. So three system tests
that each open their own session pay 3 × (9 + 45) ≈ 162 s where one file with three pages pays 9 + 45 + 5 + 3 ≈ 62 s: a
**62 % saving**, and the saving is in the boot, not the browser (a fresh context inside one page costs nothing worth
counting). The other four shares, in the arithmetic this measurement supports:

| Share                                                              | What it removes                                  | On the measured numbers                                        |
| ------------------------------------------------------------------ | ------------------------------------------------ | -------------------------------------------------------------- |
| One browser per worker, a fresh context per test                    | the Chromium launch only                          | ~1 s a test: real, small                                       |
| One booted server per file (or per worker) with a scratch home per test | 45 s of compile + 9 s of boot for every case after the first | **62 % of a multi-case browser file**, proven above |
| One bundle per input                                               | the whole `vite build` (20–50 s) from every served or smoke file | `bundle-smoke` runs 981 times a week at the gate: the largest win, counted in [test-cost](test-cost.md) §7 T5 |
| A ready-made seeded home copied instead of seeded                   | 3–8 s of scripted turn per case                   | ~5 s a case, where `fs.copyFile` of a template home is ~40 ms   |
| Recorded provider replies instead of a fake CLI process             | 2–4 s of spawn per case                           | the process side's only remaining lever                        |

**Not proven:** the 62 % is one run of the sharing probe (n=1) and a median of three of the phase probe; the marginal
page is what makes it credible (4 s against 62 s does not need five samples), and five runs of each is the first item in
"Resume here". The seeded-home and recorded-reply rows are arithmetic on the measured phases, not measured.

## 6. Parallelism

27,009 recorded file-seconds over 757 files. The fleet is 5 worker slots (m1 1, cachyos 1, emi 3), and `worker.sh` runs
each shard at `--maxWorkers=2`, so 8 files at once, i.e. **~56 minutes of ideal wall**, plus the ~40 s each shard spends
committing the snapshot.

**How many shards until one file is the limit: about 38 file-slots** (27,009 s ÷ the slowest file's 711 s). That is 19
shards at two workers. No host can supply it alone: cachyos and emi have 12 cores and a browser case holds a Chromium
plus a dev server, so ~3 shards (6 workers) each is the practical ceiling; m1 has 10 cores, ~2–3 shards.

| Host     | cores | slots | files at once | ideal wall | when a single file becomes the limit                     |
| -------- | ----- | ----- | ------------- | ---------- | -------------------------------------------------------- |
| m1       | 10    | 1     | 2 (6 if raised) | 225 min (75 at 6) | never: it would need 38 workers                        |
| cachyos  | 12    | 1     | 2 (6 if raised) | 225 min (75 at 6) | never                                                  |
| emi      | 12    | 3     | 6           | 75 min     | never                                                    |
| the fleet| 34    | 5     | 8 (16 if 4/shard) | 56 min (28 at 16) | ~38 workers, i.e. about 4 more 12-core hosts       |

**The files that block first**, once there are ~38 slots — all of them `apps/web` except the last:
`served-hot-reload` 711 s, `polish-r13` 401, `shell-docks` 356, `redesign` 318, `dock-fit` 280,
`served-view-swap` 258, `inspect` 243, `islands` 234, then `plugins/evals/test/evals` 232. Every one of the first eight is
a browser file that builds or boots repeatedly, which is why S3 and S4 come before S7.

Sharding more is therefore worth doing *only after* the boot gets cheaper: at today's numbers going from 8 to 16 file
slots halves a 56-minute run to 28, and buys nothing at all for the nine files above.

## 7. Outside view: Ramp's record-and-replay

Ramp runs ~3,500 e2e tests in ~5 minutes at ~0.1 % flakes by recording real HTTP traffic, replaying it, and choosing
which recordings a change needs.

**What that would mean here.** Ramp's tests are slow because they talk to a real backend over a real network; ours are
slow because they *build and boot a server and a browser*. Recorded HTTP would remove almost none of our 27,009 s: the
median browser file's 42 s holds 12–20 s of Vite compile and 1–3 s of Chromium, neither of which is network. Three of
their four ideas already exist here in another form:

| Ramp's idea                     | Ours today                                                                                              | What to take                                                                                                     |
| ------------------------------- | ------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| Record real HTTP, replay it     | Scene tests already replay the op layer from fixtures (`plugins/<id>/ui/scenes.ts`), and `scripted/*` replays the model | extend the recording *down* one layer: record the served page and the compiled bundle, replay them (S3)            |
| Choose the recordings a change needs | `tooling/test-select` records what each *unit* file reads; a system file is never selected because a child's reads cannot be recorded | record the op stream a system test asserts, and select on that. This is the real prize: it would cut *which* files run, not how long each takes |
| Replay from a cache keyed by the request | `test-remote`'s blob cache and the signed static-check cache                                              | reuse for the bundle key (S3)                                                                                     |
| 0.1 % flakes                    | our flakes are boot races (a dev server not up, a port taken)                                             | a boot that reports readiness on a signal, which `waitStep` already does; nothing Ramp-specific                  |

So: Ramp's recipe would not buy us the 5 minutes, and its selection idea is the one worth copying — but it is a
different project from this plan, and it lands in `tooling/test-select`, not in the tests.

## 8. The pilot

Two files converted and proven; three more examined and refused. Added beside the old tests, never in place of them.

| Old test                                       | Recorded | New test                                             | Recorded | Fault that both catch                                   | Fault only the new one catches |
| ---------------------------------------------- | -------- | ---------------------------------------------------- | -------- | ------------------------------------------------------- | ------------------------------ |
| `apps/web/test/boot-titles.system.test.ts`     | 25.2 s (63.1 s measured) | `apps/web/test/kind-cache.test.ts`   | 0.008 s  | the kind cache never reads the device store (both red)  | dropping a kind's icon (browser green) |
| `apps/web/test/onboarding-skip.system.test.ts` | 59.9 s (91.8 s measured) | `apps/cli/test/onboarding-skip-ops.test.ts` | 16.6 s | `onboarding.skip` never writes the skipped set (both red) | — `skipped: false` ignored (both red) |

**The result that matters**, and it is the inverse of the one the owner expected: the browser test is not the safer one
here. A fault in a two-field map is caught by a 0.008 s test and *missed* by the browser test that draws the map, because
the drawn page asserts titles and not icons. Where the claim is data, conversion is strictly better. Where the claim is
geometry, conversion is impossible — `layout.offset`, `scrollTop`, `activeElement` are zero in happy-dom, so a converted
test would assert nothing and pass.

**The measurement probes**, added in this same change and named in §5: `packages/web-testing/test/session-phases.system.test.ts`,
`packages/web-testing/test/session-sharing.system.test.ts` and `apps/cli/test/cli-phases.test.ts`. They are probes, not
guards — they assert only that every phase was timed — and S4 replaces them with the shared harness.

**Refused, with what refused them:**

- `apps/cli/test/boot-trace.system.test.ts` → in process: the phase table is written to the *process's* stderr, so
  `runMainIn`'s buffer stays empty and the test goes red at the first assertion. The claim is the stream separation of a
  real process. Stay.
- `apps/web/test/tool-bodies.system.test.ts` → `plugins/tools-core/test/tool-body.test.ts` already proves each body's
  content; what the browser adds is that two islands each read their *own* params, which no Scene test can express
  without a render harness for a plugin with no declared scene. Stay, or merge once the harness exists.
- `apps/web/test/triggers-url.system.test.ts` → `url-state.test.ts`, `url-state-views.test.ts` and
  `url-state-surfaces.test.ts` already hold the codec; what is left is Back and a reload. Stay.

## 9. Unverified

- Five runs of each probe: the phase probe ran three times and the sharing probe once (§5 names the samples). The
  marginal page (4 s against 62 s) is the robust half; the absolute medians carry load.
- S3, S4, S5 and S7's savings, and the 5-run proof of the best sharing choice. S1's 3 renames were identified by reading,
  not run.
- The script's 27 % error rate is a sample of 60; the per-kind counts in §3 carry it.
- Whether a converted test's *absence* from the browser would have caught tomorrow's regression: one fault per test is
  evidence, not a rate.
- `plugins/evals/test/evals.system.test.ts` (232 s) was read in outline only; it stays either way.
- The pilot covers **2 of the 12 files asked for** (8 browser, 4 process), and the three checks above are why: the
  convertible population is 2–5 files, not 12. I could have reached 12 by writing tests that re-assert what
  `url-state-views.test.ts`, `config.test.ts`, `timeline.test.ts` and `setup-first-visit.test.ts` already hold; that would
  have been padding, and it would have made the pilot argue the opposite of what it measured. The browser half ran out of cheap candidates
  before it ran out of files: of the 24 browser files with no hard signal, 20 are wiring that needs a render harness this
  repo does not have for a plugin without a declared scene. The process half found 4 of 4 candidates already in process
  or needing a real spawn. The four remaining browser conversions each need a fake-kernel model of a scripted turn and
  are S2's work, not a pilot's.

## Resume here

Nothing is built. The phase and sharing probes are in and §5 is written from them; the next run is five of each, then
S4's harness (one boot per file, a scratch home per case), which §5 says is worth 62 % of a multi-case browser file.
Then S1 (3 renames) and S3 (one bundle per input), each measured the same way. Conversions only where the mechanical
check in §3 finds a gap: the pilot's two, and any island helper like `KindCache.of` that no test names.
