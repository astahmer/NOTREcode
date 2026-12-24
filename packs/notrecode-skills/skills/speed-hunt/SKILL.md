---
name: speed-hunt
description: Three task briefs that led to measured speed, memory or disk gains when given to one agent each — fix one cause of waste everywhere it occurs, try an idea on real records before building it, and find the cause of a symptom on the running app. Use when something should get much faster or lighter, when tests or landings are slow, when memory or disk writes grow, or when delegating "find optimizations".
---

# Speed hunt

Taken from the delegated threads of 17 to 24 December 2026 and what they landed. "Find optimizations" alone gives a list
of opinions. These three briefs gave numbers. Pick one, fill the `<…>`, give it to one agent in its own workspace.

| Brief                    | Pick it when                                        | What it gave that week                                                                                                 |
| ------------------------ | --------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| 1. One cause, every case | the same waste is likely in many places             | review test 12.0 → 2.0 s, lint scope test 29.2 → 9.3 s, queue decision tests 2.8 → 0.1 s                               |
| 2. Trial on real records | the idea is large and may not pay                   | first red test of a landing 77 → 2 s (replayed over 59 red gates); a plan for one long test run dropped at 2.5 s saved |
| 3. Cause of a symptom    | a person sees it: slow page, growing memory or disk | rows for one streamed word 57-66 → 13-18 ms; trace writes 51 → about 3 GB an hour                                      |

## Rules for all three

1. Before starting, search main, the unlanded branches and the open work items for the same fix. On 24 December two
   threads wrote the same sidebar fix the same night.
2. No number, no change. Measure old and new in turn on the same machine, at least two rounds, and write the machine,
   its load and the command in the commit. Say "calculated" when nothing was timed.
3. Name what the time is spent on before proposing a fix: starting a process, waiting, reading the same thing again,
   loading what nobody uses, or real work. The first four gave almost every gain; faster code for real work was rare.
4. A faster test keeps its cases. Plant a fault: it is red before and after.
5. One commit per cause. Stop when the next case saves less than its review costs, and say what is left.

## 1. One cause, every case

```text
<Tests that start every plugin> waste <time>. Find every case, not the first one.
1. Measure all <files> once. Write a table, slowest first: file, total, share spent on this cause.
2. Fix the slowest three. If one shared helper fixes them, move the others to it.
3. Work down the table until a case saves under <1 s>. List the ones you left and why.
4. Old and new in turn, two rounds, same machine. A planted fault stays red.
Report: cases found, fixed, left; total before and after; one line per commit.
```

Causes worth a hunt: a process started per item, a fixed wait, every plugin loaded for one, the same rows read again on
each event, one database commit per small write.

## 2. Trial on real records

```text
Idea: <never run the same check twice>. Prove or drop it before any design.
1. Take <a week> of real records (<landing history, traces, test times>). Count how often the case occurs.
2. Replay them with the idea: what would have been saved, and what would have gone wrong (a red missed, stale data)?
3. Below <20 %> saved, or one wrong result you cannot rule out: stop, write the numbers down, build nothing.
4. Otherwise build the smallest version, switched off, and compare it with the replay on live use.
Report: the count, the saving replayed and then real, the wrong results, keep or drop.
```

A replay is calculated, not measured: label it so until live use confirms it.

## 3. Cause of a symptom

```text
Symptom, as the person saw it: <a long thread's tab grows to 2.4 GB>.
1. Reproduce it on a scratch home with the same amount of data. No reproduction: say so and stop guessing.
2. Read the traces, a profile or a heap snapshot. Name the one line that owns most of it, with its share.
3. Test that explanation: switch only that off. The symptom must go.
4. Fix it there. Then search for the same cause elsewhere and list those places; fix them only if small.
Report: cause with its share, before and after on the same data, the other places.
```

Start with [traces-first](../traces-first/SKILL.md). A symptom on the live server is read there and reproduced elsewhere.

## What did not pay

1. A study with no limit: "should we split the web server" cost about $370 (list price) and ended in one row that says
   no. Brief 2 with a stop number answers that question for much less.
2. A native rewrite as the first idea. Three functions were tried in other languages; the useful result was why the
   TypeScript was slow (it walked a parsed file again for every pass). Fixed in TypeScript, one web build went from
   29.8 to 18.0 s.
3. Several threads on neighbouring causes with no shared list: they meet in the same files, or write the same fix.
