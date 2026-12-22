# Phone quick actions fan: hold, hover and frames

```sh
node verification/src/scratch/main.ts up
node verification/bench/quick-actions-fan/fan.ts '<page url>' [runs=5] [slowdown=4]
node verification/src/scratch/main.ts down
```

Drives the scratch page in headless Chromium at 390 × 844 (DPR 3, touch), a fresh browser profile per run, with the CPU
slowed through `Emulation.setCPUThrottlingRate`. Each run holds the corner button (`#phone-nav-new`), sweeps the pointer
over every bubble and back (6 steps per bubble, 120 ms pause), returns to the button and releases. One JSON line,
medians over runs; no timing assertion. The behaviour is `apps/web/test/phone-nav.system.test.ts`.

| field                             | what it is                                                                       |
| --------------------------------- | -------------------------------------------------------------------------------- |
| `holdToOpenMs`                    | pointer down to the fan marked open (the hold delay, `fan.holdMs`, included)     |
| `hoverMs`                         | pointer move to the bubble marked hovered (the shell's update)                   |
| `hoverGrownMs`                    | pointer move to the bubble drawn at 95 % of its hovered size (what the eye sees) |
| `frameP95Ms`                      | 95th percentile gap between animation frames over the whole gesture              |
| `framesOver33`                    | frames that took longer than two 60 Hz frames                                    |
| `longestTaskMs`                   | longest main-thread task (0 = none over 50 ms)                                   |
| `scriptMs`, `styleMs`, `layoutMs` | CDP `Performance.getMetrics` time spent over the gesture                         |

## 2026-12-21, Linux x86-64 workstation (this checkout's host), 4× slowdown, 5 runs

Owner: "the button's animation feels a bit laggy". Frames were never the problem (no long task, p95 16.8 ms); the
delays were the CSS ones: the open stagger (`--qd`, up to 75 ms) also delayed each hover, on top of a 180 ms
transition, and the hold waited 300 ms with no change on screen.

| field              | before | after |
| ------------------ | -----: | ----: |
| `holdToOpenMs`     |  328.5 | 281.0 |
| `hoverMs`          |   17.9 |  16.6 |
| `hoverGrownMs`     |  134.4 |  67.5 |
| hover grown, worst |  185.0 |  68.8 |
| `frameP95Ms`       |   16.8 |  16.8 |
| `framesOver33`     |      1 |   0–2 |
| `longestTaskMs`    |      0 |     0 |
| `styleMs`          |  155.3 | 130.5 |

After: hover transition 100 ms with no delay once the finger moves, open 150 ms with a 15 ms stagger, hold 250 ms.
Headless Chromium on a workstation is not a phone: a real-device check is still owed.
