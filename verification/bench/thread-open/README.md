# Thread open: the first page and what it costs

Opening a thread reads `messages.watch`. Before this change it always answered with **every** message after the cursor
in one `Snapshot`, and the transport puts one element in one WebSocket frame, so a long thread arrived as one multi-MB
frame no matter how much of it the view drew.

```sh
node verification/bench/thread-open/open.ts [messages=2000] [tail]
```

Seeds a scratch home in `/tmp` with one thread of `messages` messages — each an agent step with a text part, a tool call
and a 4 KB tool result, and every eighth a human turn with an attachment reference, which is the shape of a long real
history — then opens `messages.watch` over the local channel (the kernel boundary the transport wraps) and records:

| field                                       | what it is                                                                                                     |
| ------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `openBytes`                                 | UTF-8 bytes of the open's elements, JSON-encoded as the transport puts them in a frame                         |
| `firstDataMs`                               | stream start → the first element (the snapshot)                                                                |
| `decodeMs`                                  | the client's decode of that element with the operation's output codec                                          |
| `deriveMs`                                  | `timelineItems`, the rows the thread view draws                                                                |
| `deltaEncodeFreshUs`, `deltaEncodeSharedUs` | one live delta encoded with a codec built per element, against one built per operation                         |
| `cursorDecodeMs`                            | a second decode of the page — what the transport paid per element to read the resume cursor before this change |

Pass `tail` for the size of the first page; without it the watch opens on the newest 50 messages. The "all messages"
column below was measured when an open without `tail` still answered the whole thread.
JSON line, no timing assertion. Each configuration is run three times; the medians are below.

Hardware: AMD Ryzen 7 3800X (8 cores, 16 threads), 25 GB RAM, WSL2 on Linux 6.18.58.1-microsoft-standard-WSL2, Node
24.22.3, effect 4.1.5. `verification/bench/thread-open/results/open.jsonl` holds every sample.

## Numbers

2 000 messages (7.8 MB of history), medians of three runs each:

|                              | all messages (before) | newest 80 (after) | change                                 |
| ---------------------------- | --------------------- | ----------------- | -------------------------------------- |
| open payload                 | 7 844 277 B           | 314 259 B         | **25×** smaller                        |
| time to first data           | 100.4 ms              | 10.1 ms           | 10× faster                             |
| client decode                | 14.3 ms               | 0.8 ms            | 18× faster                             |
| timeline derive              | 7.8 ms                | 0.3 ms            | 26× faster                             |
| second decode for the cursor | 15.1 ms               | 0.9 ms            | the transport no longer does it at all |

500 messages (2.0 MB), medians of three runs each:

|                    | all messages (before) | newest 80 (after) | change       |
| ------------------ | --------------------- | ----------------- | ------------ |
| open payload       | 1 956 360 B           | 313 567 B         | 6.2× smaller |
| time to first data | 27.3 ms               | 8.3 ms            | 3.3× faster  |
| client decode      | 3.4 ms                | 0.8 ms            | 4× faster    |
| timeline derive    | 1.4 ms                | 0.3 ms            | 5× faster    |

Payload bytes are exact and repeat run to run. The timings drift with what else the machine runs: the same 2 000-message
pair measured 55.2 ms against 4.4 ms earlier in the same session, at load average 3.5 against 11.1 for the run above, so
read the _ratio_ in one row, never a single number across rows.

The page is 313–314 KB whatever the history behind it: 80 messages of this shape. That is the point — the open no longer
scales with the thread.

`deltaEncodeFreshUs` and `deltaEncodeSharedUs` stay within noise of each other (8–12 µs on every run): a per-element
codec build was never the cost worth chasing. What a second codec cost was the _decode_ it forced on every element — the
last row of the first table — and that decode is gone from the wire path.

## What changed

1. `messages.watch` takes `tail` (1…5000). With it the snapshot carries the newest `tail` messages and `earlier`, the
   seq to page backwards from with `messages.list`; without it, at that time, the old unbounded shape (since 2026-12-24: the newest 50). Both new fields are
   `optionalKey` and Schema decode ignores an unknown key, so an old client keeps the unbounded shape against a new
   server and a new client draws the last page of an old server's full answer. A replay asks for what its recording
   asked for (the web sends `tail` only on a live open), so archives recorded before paging still replay byte for byte.
   `plugins/threads/test/open-page.test.ts` proves the paging: no gap or repeat while messages are appended, the
   snapshot cursor replays the live sequence, and a `tail` above the ceiling is `InvalidInput`, never clamped.
2. The kernel encodes each streamed element once, with one codec per Schema (`packages/kernel/src/codecs.ts`), and emits
   the element's resume cursor from the typed value. The transport no longer decodes an element it just encoded to find
   that cursor, and the CLI, the web, the transport and replay share one codec per operation instead of building one each.
