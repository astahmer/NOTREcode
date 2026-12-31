# What a frame of the built web page costs

```sh
node verification/bench/web-frame/frame.ts [--messages 2000] [--rounds 3] [--profile <dir>] [--minify] [--paste-only] [--send-only] [--live] [--draft 0,1000000] [--annotation 1000,1000000]
```

Builds the page in production mode (unminified unless `--minify`, so a profile names its functions), seeds a scratch home
in `/tmp` over the SDK with one long thread (`--messages`, every third an agent step with a paragraph, a tool call and its
result) and one 30-message thread, starts `notre serve` from source on that home with `NOTRECODE_WEB_DIST` naming the build,
signs the owner in with a `web.signIn` link and drives Chromium with Playwright. One JSON line per interaction and round; no
timing assertion. [`verification/bench/web-open`](../web-open/README.md) measures the first open and the heap on the dev entry; this one
measures the everyday interactions on the page people get.

| interaction          | actions | what it does                                                                  |
| -------------------- | ------- | ----------------------------------------------------------------------------- |
| `open-long-thread`   | 1       | click the long thread's sidebar row until its last message is in `#messages`  |
| `type-in-composer`   | 82      | type 41 characters 40 ms apart into the composer, then 41 Backspaces          |
| `scroll-long-thread` | 40      | 20 wheel-ups of 800 px and 20 wheel-downs over the timeline, one frame apart  |
| `open-palette`       | 1       | `Mod+K` until `#palette-input` is visible                                     |
| `type-in-palette`    | 5       | type `runs ` 40 ms apart into the palette                                     |
| `switch-thread`      | 2       | the short thread's row, then the long thread's, each until its rows are drawn |

`paste-text` (a 64 KB file), `paste-image` (a 3 MB PNG) and `paste-inline` (25 KB of text, which stays in the box) print
`visibleMs`, from the paste event until the file's tile or the text's last line is on screen, and `readyMs`, until the file
is read and can be sent. Each runs once with the server answering (`"server":"idle"`) and once with its process stopped
(`"frozen"`), which is a server too busy to answer. The page reloads before each pair: the `"first"` paste asks the server
for the size limit, the next one finds the answer kept, if one came. `--paste-only` runs just these, with the long thread
open; `--live` also sends that thread a message every 250 ms, as while an agent works in it.

`--send-only` runs only sends, each once with the server answering (`"idle"`) and once with its process stopped for 400 ms
of every 500 (`"slowed"`): a text alone, and a text with annotations and a picture. In ms after Enter it prints when the
text, the annotations and the picture left the composer, when the message showed and its "Sending…" went, and when each
call left the page and was answered. Turns answer from a script, so no model is timed. The sends with a picture run with
`artifacts.uploadEarly` on and off in turn: `send-annotated` types for about 2 s between the paste and Enter,
`send-picture-at-once` presses Enter as soon as the picture shows.

`--draft <sizes>` runs only typing: 20 letters at the end of a draft that already holds that many characters
(`type-in-draft-<size>`). `--annotation <sizes>` opens a thread whose one message has that many characters
(`open-with-passage-<size>`) and types 20 letters three times: before anything is annotated, with the whole message annotated
under a comment as long (`type-with-annotation-<size>`), and with that annotation sent (`type-after-sent-annotation-<size>`).

| field                                          | what it is                                                                                                     |
| ---------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `taskMsPerAction`, `scriptMsPerAction`, …      | `Performance.getMetrics` deltas (TaskDuration, ScriptDuration, RecalcStyleDuration, LayoutDuration) ÷ actions  |
| `slowInputs` / `worstInputMs`                  | Event Timing interactions of 16 ms or more (input → next paint), and the longest                               |
| `longFrames` / `longestFrameMs` / `blockingMs` | `long-animation-frame` entries (over 50 ms) during the interaction                                             |
| `topSelfMs` (with `--profile`)                 | the top self-time functions of that interaction's CPU profile; the `.cpuprofile` and the build stay in `<dir>` |

`TaskDuration` counts every main-thread task, Playwright's input dispatch and the bench's own polling included, so compare
it between runs of this script, not with other numbers. The profiler roughly doubles it: take timings without `--profile`
and attributions with it. Event Timing rounds to 8 ms, so `16` is "the next frame".

## Measured 2026-12-24: a very long annotation

`--annotation 1000,1000000 --messages 300 --rounds 3`, m1 (load 19-33), headless Chromium, the code that has no size limit
(there is no "before": it refused these). Median of three rounds, main-thread ms per key; the slowest key in brackets.

| typing 20 letters in the composer        | 1,000 characters | 1,000,000 characters |
| ---------------------------------------- | ---------------- | -------------------- |
| before anything is annotated             | 6.5 (16)         | 5.7 (24)             |
| with the whole message annotated         | 4.8 (24)         | 24.1 (40)            |
| after the annotation went with a message | 4.7 (16)         | 6.2 (24)             |

1. Opening the thread took 397-435 ms with the long message, with a longest frame of 150-165 ms, against 183-186 ms (941 the
   first time) with the short one.
2. While a passage of a million characters waits to be sent, a key costs about 18 ms more. No frame was over 50 ms. Under 1 ms
   of it is script and 0.6 ms style and layout, so the rest is most likely the browser painting the mark over the whole
   passage; no profile was taken. It ends when the annotation is sent.

## Measured 2026-12-25: typing at the end of a very long draft

`--draft 0,200000,1000000 --messages 300 --rounds 2`, m1 (load about 21), headless Chromium, run in the order split, whole,
whole, split. "Whole" is the same code with the draft drawn as one block; everything else is equal, so this is the gain of
drawing a long draft in blocks alone. Median of four rounds, main-thread ms per key; the slowest key of all rounds in
brackets.

| characters already in the draft | drawn whole | split in blocks |
| ------------------------------- | ----------- | --------------- |
| 0                               | 5.6 (24)    | 6.5 (32)        |
| 200,000                         | 12.3 (184)  | 7.7 (24)        |
| 1,000,000                       | 33.0 (40)   | 15.8 (24)       |

An empty draft is not split, so its difference is noise. The 184 ms key came once, in the first round of the whole drawing,
with the only frame over 50 ms (125 ms).

## Measured 2026-12-24: a pasted file shows before it is read

`--paste-only --live --messages 1000`, headless Chromium, a thread that keeps receiving output; median (slowest) in ms.
Visible is the file's tile, or the picture's pixels; ready is when it can be sent (a Send pressed before that waits by
itself). Before, both were the same moment. In a frozen server's rows the server's process is stopped.

m1 with its CPU busy (load 50-79), three rounds of the old code, then three of the new:

| paste              | server | visible, first paste | visible, next paste | ready, first paste    |
| ------------------ | ------ | -------------------- | ------------------- | --------------------- |
| `paste-text` 64 KB | idle   | 72 (278) → 14 (22)   | 22 (24) → 19 (90)   | 72 (278) → 166 (383)  |
| `paste-text` 64 KB | frozen | 124 (236) → 17 (19)  | 122 (125) → 20 (32) | 124 (236) → 116 (117) |
| `paste-image` 3 MB | idle   | 77 (158) → 17 (17)   | 68 (166) → 18 (25)  | 77 (158) → 192 (444)  |
| `paste-image` 3 MB | frozen | 167 (169) → 18 (22)  | 174 (175) → 17 (21) | 167 (169) → 171 (196) |

eve (Linux, load 2-5), new, old, old, new, so neither code has the quieter half; three or four rounds each:

| paste              | server | visible, first paste | ready, first paste    |
| ------------------ | ------ | -------------------- | --------------------- |
| `paste-text` 64 KB | idle   | 74 (102) → 23 (25)   | 74 (102) → 56 (58)    |
| `paste-text` 64 KB | frozen | 142 (149) → 35 (39)  | 142 (149) → 161 (165) |
| `paste-image` 3 MB | idle   | 192 (223) → 30 (61)  | 192 (223) → 232 (252) |
| `paste-image` 3 MB | frozen | 265 (289) → 36 (37)  | 265 (289) → 279 (289) |

1. Every paste shows in under 100 ms, whatever the server does.
2. Ready did not get faster. The alternating run has a picture 15-40 ms later and a text between 18 ms earlier and 19 ms
   later. The larger gap on m1 with an idle server is not in the alternating run; there the old code always ran first.
3. What is left of ready is the wait for the server's size limit, at most 100 ms (`attachment-limit.ts`), and the read.

## Measured 2026-12-24: a paste while the server is busy

eve (12 threads, Linux, load 14-16), headless Chromium, `--paste-only --messages 200 --rounds 5`, old and new code one
after the other in one run; median of five, slowest in brackets. Before, a paste waited up to 3 s for the server's size
limit; after, up to 100 ms for a file the default limit allows.

| paste              | server | first after a reload    | the next one            |
| ------------------ | ------ | ----------------------- | ----------------------- |
| `paste-text` 64 KB | idle   | 79 (160) → 93 (119) ms  | 58 (78) → 53 (89) ms    |
| `paste-text` 64 KB | frozen | 3073 (3100) → 168 (206) | 3058 (3079) → 146 (158) |
| `paste-image` 3 MB | idle   | 268 (305) → 147 (286)   | 123 (182) → 120 (130)   |
| `paste-image` 3 MB | frozen | 3154 (3271) → 258 (293) | 3122 (3178) → 208 (241) |

With an idle server the difference is within the spread between rounds. The next paste is slow too while the server is
frozen, since no answer came to keep; once one came, a frozen server delays nothing before or after.

## Measured 2026-12-24: what a send waits for

The `--send-only` sends, old and new code in turn on one machine (m1, busy with other work), a thread of 20,000 messages;
median (fastest-slowest) in ms after Enter. "Sending…" ends when the message is known to be on the server.

Four sends of each code, load 45-76:

| send                      | server | annotations leave the composer | "Sending…" ends               |
| ------------------------- | ------ | ------------------------------ | ----------------------------- |
| text                      | idle   |                                | 237 (67-1833) → 112 (62-325)  |
| text                      | slowed |                                | 383 (381-384) → 378 (369-387) |
| annotations and a picture | slowed | 448 (420-874) → 51 (50-57)     | 457 (427-897) → 437 (426-919) |

Twelve sends of the old code and six of the new, load 28-61 (the run reached its time limit before the new code's second
six, so the old code alone has the slowest minutes):

| send with annotations and a picture, idle server | old → new                     |
| ------------------------------------------------ | ----------------------------- |
| annotations leave the composer                   | 231 (138-834) → 51 (50-56)    |
| the upload starts                                | 48 (45-59) → 65 (62-69)       |
| "Sending…" ends                                  | 301 (175-887) → 258 (161-597) |
| of which after the server had answered           | 70 (50-112) → 14 (13-18)      |

1. The annotations leave with the text and the picture, whatever the server does.
2. "Sending…" no longer waits for the message to be pushed back: about 55 ms less. The upload starts about 17 ms later,
   since the composer empties first. The rest, about 40 ms, is the gain.
3. What is left is the server: the picture's upload (62 to 626 ms here, a 600x600 picture of noise) and its answer to `messages.send`. The spread of the
   uploads is larger than the gain, so the medians of "Sending…" say little on their own: in the four sends of the first
   run it read 177 → 345 with an idle server, all of it upload time. On a slowed server it is nearly all waiting.

## Measured 2026-12-24: a picture that goes while the message is written

The `--send-only` sends with a 600x600 picture of noise, `artifacts.uploadEarly` off and on in turn in one build on one
machine (cascade, load 11-20), a thread of 20,000 messages, six rounds; median (fastest-slowest) in ms from Enter until
"Sending…" ends. The run reached its 600 s limit in its last round, so one case has five sends.

| send                                               | server | with the message | while writing  | faster in |
| -------------------------------------------------- | ------ | ---------------- | -------------- | --------- |
| annotations and a picture, 2 s of typing after it  | idle   | 410 (378-2629)   | 298 (188-668)  | 6 of 6    |
| annotations and a picture, 2 s of typing after it  | slowed | 1214 (477-4527)  | 484 (436-1476) | 5 of 6    |
| a picture, Enter as soon as it shows               | idle   | 480 (291-1136)   | 366 (324-469)  | 4 of 6    |
| a picture, Enter as soon as it shows (5 sends off) | slowed | 955 (473-22063)  | 982 (525-2945) | 4 of 5    |

1. After 2 s of typing the picture was on the server in all 12 sends: none sent a byte of it after Enter, only the small
   `artifacts.put` that names it. What is left is that call and `messages.send`.
2. A send pressed at once waits for the rest of the upload, so it gains little or nothing. The read of the setting before
   the first part did not show as a cost, but on a slowed server the spread hides anything under some 500 ms.
3. The server was slowed from just before Enter, not while the message was written.

## Measured 2026-12-29: one selector that restyled the whole page

`--minify --rounds 3`, Apple M2 Pro, headless Chromium, 2 000 messages, run in the order before, after, after, before (load
27 falling to 7). Median of six rounds (two for `open-long-thread`), ms per action.

| interaction        | task          | style        | script        |
| ------------------ | ------------- | ------------ | ------------- |
| `type-in-palette`  | 22.0 → 15.6   | 9.2 → 4.8    | 0.8 → 0.8     |
| `switch-thread`    | 122.3 → 107.9 | 41.2 → 26.2  | 43.0 → 43.3   |
| `open-palette`     | 77.0 → 62.9   | 13.9 → 5.6   | 23.8 → 24.6   |
| `open-long-thread` | 394.7 → 352.3 | 102.4 → 61.9 | 143.7 → 134.7 |
| `type-in-composer` | 3.0 → 2.8     | 0.3 → 0.1    | 0.5 → 0.5     |

1. The model chip's `&:not([data-part="composer-bar"]:has([data-mode="plan"]) *)` made Chrome restyle every element whenever
   anything under any `:has()` changed. Replayed on the page's own DOM, adding one row restyled 1,534 elements with that rule
   and 407 without it. `tree:check` (`page-wide-has`) refuses the shape now.
2. The first `open-palette` of each run is slower than the rest in both, so its median says less than the others.

## Measured 2026-12-06: the three fixes of roadmap row 23

Apple M4, macOS, Node 24.11.1, headless Chromium (Playwright), 5 000 messages, `--rounds 5`, no profiler; median of five
rounds (one for `open-long-thread`). Before is `qxsnllts` (this bench on `main`), after is the tip of the series.

| interaction          | task ms/action | script ms/action | style + layout ms | worst input |
| -------------------- | -------------- | ---------------- | ----------------- | ----------- |
| `open-long-thread`   | 232.7 → 175.5  | 37.5 → 37.0      | 18.1 → 17.2       | 96 → 40 ms  |
| `type-in-composer`   | 3.9 → 2.5      | 0.5 → 0.4        | 0.3 → 0.2         | 16 → 16 ms  |
| `scroll-long-thread` | 0.8 → 0.8      | 0.1 → 0.0        | 0 → 0             | —           |
| `open-palette`       | 33.5 → 46.4    | 10.9 → 12.1      | 0.9 → 2.1         | 16 → 16 ms  |
| `type-in-palette`    | 5.5 → 4.7      | 0.5 → 0.5        | 0.5 → 0.6         | 32 → 32 ms  |
| `switch-thread`      | 70.7 → 55.4    | 21.1 → 18.5      | 11.3 → 11.3       | 16 → 16 ms  |

The CPU profiles of the last round (`--profile`, same machine) say where the JavaScript went, in ms of samples:

| interaction        | JS before → after | what the profile led with before                                                                                       |
| ------------------ | ----------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `type-in-composer` | 155.5 → 119.4     | the whole timeline redrawn per key: `itemView`, `actionsView`, `bareNodes` (markdown), `clockOf` under `Timeline.view` |
| `switch-thread`    | 101.8 → 87.4      | `Stamp.full` 8.8-10.6 ms and `Stamp.absolute` 3.3-5.7 ms, the top self-time functions: an ICU formatter per row        |
| `type-in-palette`  | 16.7 → 12.6       | `toolDescription`, `toolTitle`, `readableWords`: every operation's row rebuilt per key                                 |

1. **The timeline redrew on every composer keystroke.** `windowItems` slices a new array per call, so the thread view
   published new `items` to the timeline's channel on every draw and its identity check never held
   (`mqykztyk`). After it the timeline no longer appears in the composer's profile.
2. **Each stamp built ICU formatters.** `Date#toLocale*String` with options builds a formatter per call, three per row
   per draw; the timeline's divider had a second copy of the same clock. One `TextKit.clock`/`TextKit.fullDate` now keeps
   one `Intl.DateTimeFormat` per shape (`qwunqwmz`), and the stamps left the top of the switch profile.
3. **The palette rebuilt its operation rows per keystroke** (`wqoqkyuu`): they are kept per `tools.list` answer.

`open-palette` did not change with these (none touches it); its spread between runs (33-47 ms task) is the run-to-run
noise of a single action. Windowing holds: 2 000 and 5 000 messages cost the same per interaction, and scrolling 40 wheel
events costs under 0.1 ms of script each.

## What is left, by size

1. **A thread switch is the Effect UI patch** — `patch`/`patchElement`/`patchList` ~26 ms of 87 ms JS in the profile,
   the Effect runtime (`runLoop`, `evaluate`) most of the rest, no single app function above 5 ms: the timeline's 80 rows
   are replaced. The next cut is fewer nodes per row, not a cache.
2. **The shell root redraws on each composer keystroke** — the draft lives in the root model, so `region`, `panelView`,
   the dock and the slot views run per key (0.65 ms of JS a key on the M4). Moving the draft into the composer component
   removes it.
3. **Every palette open decodes `tools.list` again** (deliberate, so a newly exposed operation shows without a reload):
   `JSON.parse` and `Schema.Json`'s `isTree` 4-7 ms per open. A revision on the answer would let an unchanged list skip it.
4. **A palette keystroke paints two frames later** (Event Timing 32 ms) with 0.5 ms of script and 0.6 ms of style and
   layout: the time is in paint or raster, which these metrics do not split. Next measurement: a `devtools.timeline` trace.
