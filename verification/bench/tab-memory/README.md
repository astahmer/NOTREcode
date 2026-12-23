# One browser tab over a very long thread

A reader scrolls a thread up to its first message, comes back, and an agent keeps answering. The question is what the tab
still holds then, and what each streamed chunk costs it. Before the message window every page read stayed loaded and drawn,
and each chunk of the answer drew all of them again.

```sh
node verification/bench/tab-memory/tab.ts                              # 6,000 messages, 1280 px, one run
node verification/bench/tab-memory/tab.ts --width 390 --runs 5         # phone width, five browsers on one server
node verification/bench/tab-memory/tab.ts --dist /path/to/built-page   # keep the built page, or measure an older one
node verification/bench/tab-memory/tab.ts --profile out --snapshot out # a CPU profile and a heap snapshot per stage
```

Each stage prints one JSON line; the script's own comment says what the fields are. `--dist` reuses the page in that
folder: build one from another commit to compare two pages on the same server and thread.

## The thread it generates

6,000 messages of agent work, imported into a scratch home: turns of 40 steps with prose, tool calls and a picture every
25 messages. The model is offline and streams a fixed answer, so no run spends a token.

## Budget

- **Messages in the document: 240 plus the page being read** (`windowLimit` in
  [message-window.ts](../../../plugins/threads/src/ui/message-window.ts)), however far the reader scrolled. The suite holds
  it: [message-window.test.ts](../../../plugins/threads/test/message-window.test.ts) counts the loaded messages page by
  page, and [message-window.system.test.ts](../../../plugins/threads/test/message-window.system.test.ts) counts the drawn
  ones in a browser at 1280 and 390 px.
- **Heap after the whole thread was scrolled: under 60 MB** for this thread. A hand-run reading, not an assertion.

## Numbers

Measured on 2026-12-24 on an M1 Pro (10 cores, 16 GB, macOS) shared with other jobs, whose load was between 17 and 67 as the
runs started. Both pages are built from the same commit, before and after the window. Median, with the range in brackets,
of 5 runs, or of the 4 that finished within ten minutes for "before" at 390 px.

| After scrolling to the first message | before, 1280 px     | after, 1280 px   | before, 390 px    | after, 390 px    |
| ------------------------------------ | ------------------- | ---------------- | ----------------- | ---------------- |
| Heap, MB                             | 110.2 (109.8–110.5) | 46.3 (46.3–46.9) | 108.4 (108–108.8) | 44.7 (44.3–45.3) |
| Renderer's resident size, MB         | 776 (652–862)       | 422 (338–425)    | 772 (709–875)     | 454 (436–464)    |
| DOM nodes                            | 58,911              | 3,154            | 59,005            | 3,836            |
| Messages drawn                       | 3,083               | 49               | 3,081             | 87               |
| CPU while scrolling, % of a core     | 108 (107–108)       | 33 (32–38)       | 101 (94–104)      | 39 (31–43)       |
| Time to get there, s                 | 55.8 (54.3–57)      | 27.2 (23.7–28.6) | 60.3 (59.1–61.5)  | 24.3 (22.5–32.8) |

| Back at the end, an answer streaming | before, 1280 px   | after, 1280 px | before, 390 px    | after, 390 px    |
| ------------------------------------ | ----------------- | -------------- | ----------------- | ---------------- |
| Heap, MB                             | 110.9 (110.5–114) | 47.6 (47.4–48) | 109.2 (109–109.3) | 49.6 (48.9–54.4) |
| CPU, % of a core                     | 120 (119–122)     | 24 (23–24)     | 116 (115–118)     | 26 (25–27)       |

The same thread just opened, an answer streaming, costs 31 to 34 MB of heap and 23 to 30 % of a core with either page.

## Reading it, and what it does not say

- **The CPU follows the rows.** A streamed chunk compares every loaded message with its last draw. With 3,000 loaded that
  alone is more than one core; with a window it is what a thread just opened costs.
- **`rssMb` and `cpuPct` move with the machine's load**, `heapMb`, `nodes` and `drawn` hardly do. Compare the last three
  across machines, the first two only between runs taken side by side.
- **The renderer gives memory back late.** Its resident size stays above the heap's by the freed pages it keeps.
- **One thread, one tab.** Several open threads, pictures in full size and previews add their own memory and are not here.
- **Find and a text selection hold the window whole**, so a tab with Find open over this thread still costs what the
  first column says.
