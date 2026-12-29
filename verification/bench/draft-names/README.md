# What one typed letter costs the names in a draft

```sh
node verification/bench/draft-names/typing.ts
```

Bundles the matcher (`plugins/draft-names/src/ui/draft-names.ts`) and runs it in Chromium at 390 × 844 with the processor
slowed four times, on invented names. A sentence is typed letter by letter, in an empty message and after 3,000
characters. One JSON line per case; no timing assertion.

| field           | what it is                                                      |
| --------------- | --------------------------------------------------------------- |
| `loadMs`        | taking in every name, files 1,000 at a time                     |
| `longestLoadMs` | the longest of those steps, what a letter could have to wait on |
| `firstMs`       | the first letter, which reads the whole draft once              |
| `medianMs`      | the middle letter; `p95Ms` and `maxMs` are the slow ones        |

2026-12-27, Ryzen 5 2600 (cachyos), headless Chromium, one run, 200 parts and 20,000 files:

| threads | draft                  | load | longest step | first letter | median | p95 |
| ------- | ---------------------- | ---- | ------------ | ------------ | ------ | --- |
| 200     | one sentence           | 322  | 20.8         | 15.5         | 0.2    | 1.0 |
| 200     | after 3,000 characters | 301  | 19.4         | 28.6         | 0.4    | 1.2 |
| 2,000   | one sentence           | 337  | 35.7         | 15.4         | 0.7    | 2.5 |
| 2,000   | after 3,000 characters | 347  | 42.2         | 52.0         | 0.6    | 1.7 |

Before each sentence kept its answer, a letter after 3,000 characters took 13.8 ms (p95 24.5) with 200 threads, and the
names loaded in one step of 450 ms.

This is the matcher alone. The message box around it, the drawer and a real phone are not measured here.
