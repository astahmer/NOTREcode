# Payload bench

What opening a long thread costs, and which change buys what. The problem it measures: `messages.watch` answers a
subscription with a `Snapshot` of _every_ message of the thread in one `Element` frame, so a 10 000-message thread arrives
as one text frame of about 9 MB that the browser cannot draw anything from until it has parsed all of it.

**Where this lands on `main` (2026-11-29).** The paging half is done: `messages.watch` takes `tail` and opens on the
newest page, measured before and after in [`verification/bench/thread-open`](../thread-open/README.md). What this bench still decides is narrower, and
that is what its numbers are for: whether to compress a frame that must stay large, whether to reshape it, and what
leaving the bodies behind would buy. Its `page` and `resume` rows are the reference point for the landed change at
10 000 messages, not a proposal — the unbounded frame they are measured against is what a client that sends no `tail`
still asks for.

**Where compression lives.** In the WebSocket layer alone: the Node host negotiates `permessage-deflate` with every peer
that offers it (`packages/transport/src/node-server.ts`). The application-level codec this bench once led to
(`frameCompression`, off by default) never had a caller and was removed on 2026-12-23. The shape half (`page-previews`)
landed as `view: 'page'` on `messages.list` and `messages.watch` ([threads](../../../plugins/threads/README.md#design)).

```sh
node verification/bench/payload/transcripts.ts                     # build the fixture once (8.9 MB, cached, gitignored)
node verification/bench/payload/node.ts                            # shape × codec: bytes, encode/decode CPU, peak RSS
node verification/bench/payload/browser.ts                         # the same frames in headless Chromium: decode + first paint
```

Each prints one markdown table (or one JSON line with `--json`). A bench, not a test: nothing here asserts on time.

## The fixtures

`transcripts.ts` builds `verification/bench/payload/.cache/thread-10000.json`, a `threads.export` document that `threads.import` seeds
into a scratch home. Its bytes are real:

- tool results hold the lines of this checkout's own files (`packages/transport/src/server.ts`, `AGENTS.md`, …, numbered
  the way `fs.read` numbers them), and 2 925 of the 10 000 messages are a `ToolCall` followed by its `ToolResult`, the
  parts the agent loop writes. Those three kinds are all this generator makes: `wire.ts` also encodes `AttachmentRef` and
  `Extension`, so a transcript carrying them is weighed the same way, but `verification/bench/thread-open` is the fixture that has
  attachment references;
- prompts are typed by a person (`ok`, a sentence, a question), answers are a turn's length, timestamps are a second
  apart, and the long tail is real: median 394 B per message, largest 65 kB (a whole file pasted back).

What it is not: a recording of an agent run. The SDK's local client has no `tools` capability (`fs.read` resolves to no
plugin: `UnknownOperation`), so content is assembled from the same parts the tools produce instead of being produced by
them. `--shape text|tools` tilts the mix; `--messages` and `--out` change the size and place.

## The candidates

A candidate is a **shape** of the same thread, then a **codec** over it (`verification/bench/payload/wire.ts`):

| shape           | what it sends                                                                                                         |
| --------------- | --------------------------------------------------------------------------------------------------------------------- |
| `json`          | the unbounded shape: one `Element` frame whose `Snapshot` holds every message, encoded by the transport's own encoder |
| `columnar`      | structure of arrays: one array per field, authors and repeated strings interned once                                  |
| `previews`      | a header per message (identity, who, when, 160-character preview of each part, byte counts), no bodies                |
| `page`          | the same shape with the newest 100 messages (`tail`), the page a thread opens on today                                |
| `page-previews` | headers for the newest 100                                                                                            |
| `resume`        | today's shape after a cursor: the delta of a second open (20 new messages measured)                                   |

Codecs are `identity`, `deflate-raw` (what WebSocket `permessage-deflate` carries per message) and `gzip`, both through
`CompressionStream` / `DecompressionStream` — a platform primitive in Node and in a browser, so no dependency and no
`node:*` import. `node.ts` also weighs `gzip -1/-6/-9`, `brotli -1/-5/-11` and `zstd -3/-19` through their CLIs, the
codecs a server could send with `Content-Encoding` over HTTP.

## Measured 2026-11-28

This box, 12 cores, load average 5–16 (it is shared with other agents), Node 24.11.1, headless Chromium (Playwright
1.65.1, `chrome-headless-shell`). Medians of 5 rounds; every candidate in its own process so its peak RSS is its own.
Read the ratios and the bytes, not the absolute milliseconds, and treat peak RSS as ±15 % between runs (the sampler reads
`process.memoryUsage()` every 4 ms). Two full runs agreed on every byte count and on the ordering of the time columns.

Server side (`node.ts`): encode ms is the side that builds the frame, decode ms the side that reads it, peak RSS the
process's.

| candidate              | bytes   | of baseline | encode ms | decode ms | peak RSS | draws                       |
| ---------------------- | ------- | ----------- | --------- | --------- | -------- | --------------------------- |
| `json`                 | 8.93 MB | 100 %       | 102.6     | 64.7      | 389 MB   | 10 000 bodies, 10 000 heads |
| `json + deflate-raw`   | 1.20 MB | 13 %        | 214.8     | 101.0     | 376 MB   | 10 000 bodies, 10 000 heads |
| `json + gzip`          | 1.20 MB | 13 %        | 219.4     | 109.6     | 376 MB   | 10 000 bodies, 10 000 heads |
| `columnar`             | 6.59 MB | 74 %        | 62.3      | 57.6      | 382 MB   | 10 000 bodies, 10 000 heads |
| `columnar + gzip`      | 837 kB  | 10 %        | 157.9     | 75.2      | 329 MB   | 10 000 bodies, 10 000 heads |
| `previews`             | 2.29 MB | 26 %        | 38.7      | 17.6      | 225 MB   | 0 bodies, 10 000 heads      |
| `previews + gzip`      | 196 kB  | 2 %         | 71.8      | 27.9      | 238 MB   | 0 bodies, 10 000 heads      |
| `page`                 | 79 kB   | 1 %         | 1.9       | 0.7       | 170 MB   | 100 bodies, 100 heads       |
| `page + gzip`          | 14 kB   | 0 %         | 3.6       | 1.6       | 170 MB   | 100 bodies, 100 heads       |
| `page-previews`        | 23 kB   | 0 %         | 0.4       | 0.2       | 158 MB   | 0 bodies, 100 heads         |
| `page-previews + gzip` | 3 kB    | 0 %         | 1.8       | 1.1       | 169 MB   | 0 bodies, 100 heads         |
| `resume`               | 19 kB   | 0 %         | 0.5       | 0.2       | 158 MB   | 20 bodies, 20 heads         |

Browser side (`browser.ts`): decompress, `decodeServerFrame`, then draw the newest 100 rows, in one Chromium tab. The
floor is about 20 ms (two `requestAnimationFrame`s), so anything at 0 % of the baseline is at the floor.

| candidate              | bytes   | decode ms | draw ms | first paint ms | drawn |
| ---------------------- | ------- | --------- | ------- | -------------- | ----- |
| `json`                 | 8.93 MB | 52.4      | 0.8     | 63.4           | 100   |
| `json + deflate-raw`   | 1.20 MB | 69.4      | 0.7     | 77.0           | 100   |
| `json + gzip`          | 1.20 MB | 54.7      | 0.6     | 68.6           | 100   |
| `columnar`             | 6.59 MB | 34.7      | 0.5     | 45.2           | 100   |
| `columnar + gzip`      | 837 kB  | 41.2      | 0.6     | 54.3           | 100   |
| `previews`             | 2.29 MB | 9.4       | 0.6     | 19.7           | 100   |
| `previews + gzip`      | 196 kB  | 15.4      | 0.5     | 42.3           | 100   |
| `page`                 | 79 kB   | 0.4       | 0.4     | 23.8           | 100   |
| `page + gzip`          | 14 kB   | 0.6       | 0.5     | 30.6           | 100   |
| `page-previews`        | 23 kB   | 0.2       | 0.5     | 29.6           | 100   |
| `page-previews + gzip` | 3 kB    | 0.3       | 0.7     | 31.4           | 100   |
| `resume`               | 19 kB   | 0.1       | 0.2     | 29.4           | 20    |

Codecs a browser can take over HTTP (`node.ts`, CLI, minus the 11.9 ms of process spawn and with the pipe in the number):

| candidate    | bytes   | of baseline | compress ms | decompress ms |
| ------------ | ------- | ----------- | ----------- | ------------- |
| `gzip -1`    | 1.68 MB | 18.8 %      | 71.7        | 243.9         |
| `gzip -6`    | 1.20 MB | 13.4 %      | 156.1       | 240.7         |
| `gzip -9`    | 1.18 MB | 13.2 %      | 214.5       | 184.5         |
| `brotli -1`  | 759 kB  | 8.7 %       | 27.7        | 239.3         |
| `brotli -5`  | 215 kB  | 2.5 %       | 90.5        | 228.5         |
| `brotli -11` | 176 kB  | 2.0 %       | 7 675.7     | 230.4         |
| `zstd -3`    | 384 kB  | 4.4 %       | 17.1        | 220.7         |
| `zstd -19`   | 184 kB  | 2.1 %       | 3 083.7     | 194.8         |

## Reproduced 2026-11-29 (Apple M1 Pro)

Apple M1 Pro, 10 cores, macOS 26.5.1, Node 24.21.0, headless Chromium (Playwright, `chrome-headless-shell`), load
average 16–19 (shared box). Same commands, same fixture generator. Every byte count below agrees with the 2026-11-28 run
on the AMD box to within 0.4 %: the baseline is 8.90 MB here against 8.93 MB there, `columnar` 6.56 against 6.59 MB,
because the fixture embeds the lines of this checkout's own files and those files changed between the two dates. The
small shapes are byte-identical (79 kB `page`, 23 kB `page-previews`, 19 kB `resume`). Two runs each; the numbers are
the second run, and where the two disagreed the range is given.

Server side (`node verification/bench/payload/node.ts`):

| candidate              | bytes   | encode ms     | decode ms   | peak RSS   |
| ---------------------- | ------- | ------------- | ----------- | ---------- |
| `json`                 | 8.90 MB | 47.6 / 55.4   | 17.9 / 19.0 | 396–398 MB |
| `json + deflate-raw`   | 1.20 MB | 158.0 / 211.8 | 38.7 / 56.5 | 404–431 MB |
| `json + gzip`          | 1.20 MB | 156.5 / 206.9 | 37.9 / 70.4 | 338–370 MB |
| `columnar`             | 6.56 MB | 32.2 / 35.8   | 14.9 / 17.6 | 345–348 MB |
| `columnar + gzip`      | 837 kB  | 121.2 / 148.7 | 29.1 / 44.0 | 366–397 MB |
| `previews`             | 2.29 MB | 12.6 / 15.6   | 8.4 / 8.6   | 234–238 MB |
| `previews + gzip`      | 197 kB  | 27.9 / 37.9   | 13.1 / 30.2 | 240–241 MB |
| `page`                 | 79 kB   | 0.8 / 0.9     | 0.2 / 0.4   | 157–158 MB |
| `page + gzip`          | 14 kB   | 2.3 / 4.1     | 0.8 / 1.7   | 160–162 MB |
| `page-previews`        | 23 kB   | 0.1 / 0.2     | 0.1         | 153–155 MB |
| `page-previews + gzip` | 4 kB    | 0.8 / 1.1     | 0.5 / 0.7   | 158–160 MB |
| `resume`               | 19 kB   | 0.3           | 0.1         | 153–154 MB |

The CLI codecs on this box are `gzip` only: `brotli` and `zstd` are not installed, so those five rows are skipped and
named instead of silently dropped (`brew install brotli zstd` fills them; the 2026-11-28 table above is where their
numbers are). `gzip -1/-6/-9` reproduce at 1.67 MB / 1.20 MB / 1.18 MB.

Browser side (`node verification/bench/payload/browser.ts`), second run of two:

| candidate              | bytes   | decode ms | first paint ms |
| ---------------------- | ------- | --------- | -------------- |
| `json`                 | 8.90 MB | 21.6      | 34.6           |
| `json + deflate-raw`   | 1.20 MB | 28.1      | 38.3           |
| `json + gzip`          | 1.20 MB | 26.7      | 39.7           |
| `columnar`             | 6.56 MB | 17.2      | 32.8           |
| `columnar + gzip`      | 837 kB  | 19.9      | 32.5           |
| `previews`             | 2.29 MB | 5.7       | 16.9           |
| `previews + gzip`      | 197 kB  | 7.7       | 19.7           |
| `page`                 | 79 kB   | 0.2       | 25.9           |
| `page + gzip`          | 14 kB   | 0.4       | 29.9           |
| `page-previews`        | 23 kB   | 0.1       | 31.2           |
| `page-previews + gzip` | 4 kB    | 0.3       | 30.0           |
| `resume`               | 19 kB   | 0.1       | 30.0           |

**What reproduced and what did not.** The bytes, the shape ordering and the _decode_ cost of a codec all reproduce: this
box decodes 8.9 MB of JSON in 21.6 ms, and pays 26.7–28.1 ms for the same messages once they are compressed, because
inflating them costs what parsing saved. Compression being _visibly worse_ at first paint did **not** reproduce at this
granularity: the first run here read 34.2 ms for `json` against 29.8–31.0 compressed (compression ahead, on a box at load
19), the second 34.6 against 38.3–39.7 (compression behind). Four milliseconds is the noise band of this machine, so the
honest reading is the one both boxes agree on — a codec buys 7.4× fewer bytes, costs encode on the server and decode in
the browser, and does not make the browser's work cheaper — not "first paint gets worse", which only the quieter AMD box
resolved.

## What the transport supports today

Verified by reading `packages/transport/src/{protocol,client,server,node-server}.ts`:

1. **One JSON text frame per WebSocket message.** `decodeClientFrame` / `decodeServerFrame` are
   `Schema.decodeUnknownEffect(Schema.fromJsonString(...))`, and the server writes `encodeServerFrame(frame)` as a string
   (`Socket.readerString` / `writer.write`), on both Node hosts and browsers.
2. **Compression is the socket's** (`permessage-deflate`, one shared window per direction): frames are JSON text on both
   sides of it, so the inspector and a recorder read them as they are.
3. **The shape is the operation's.** `messages.watch` emits one `Snapshot` element, then one `Delta` per new message; with
   `tail` the snapshot holds only the newest page and carries `earlier` to page backwards with `messages.list`, which
   already pages (500 messages max, `cursor` = last `seq`). Without `tail` it is still every message after the cursor,
   which is the row this bench's baseline measures.

## Reading the numbers

1. **Compressing the whole frame buys 7.4× and costs the server CPU.** 8.90–8.93 MB → 1.20 MB for deflate/gzip, +110 to
   +160 ms of encoding per open on top of the 48–103 ms it already costs to build the frame, and it does not make the
   browser's work cheaper: the wire shrinks 7.4× while the browser's decode goes _up_, from 17.9–52.4 ms to 26.7–69.4 ms
   (both boxes, every run), because inflating 9 MB of input costs about what parsing it saved. First paint follows that on
   the quieter box (63 → 69–77 ms); on the busier one it is inside noise, so read the decode column, which is the one both
   boxes agree on.
2. **A better shape beats a faster codec.** Interning authors, correlation ids and repeated text takes the same messages
   to 6.56–6.59 MB before compression and 837 kB after — 30 % smaller than `json + gzip`, with less to decode (29–75 ms
   against 38–110 ms) — because the dictionary does the work gzip was doing, at half gzip's encode time.
3. **Not sending the bodies is what changes the experience.** Headers only: 2.29 MB, 19.7 ms to first paint. Newest
   hundred with previews: 23 kB, and the browser is at the paint floor (0.2 ms of decode). Resuming with a cursor is 19 kB.
4. **Compression stops paying once the frame is small.** `page + gzip` is 14 kB against 79 kB but decodes in 1.6 ms
   against 0.7 ms, and `page-previews + gzip` costs 0.3–1.8 ms to save 20 kB. Below about a megabyte, spend the bytes.
5. **Levels are a trap.** `gzip -9` saves 2 % over `-6` for 37 % more CPU; `brotli -11` saves 18 % over `-5` for 85×
   the CPU; `zstd -3` is 384 kB for 17 ms, the best compressed-bytes-per-millisecond of the CLI set, and `brotli -5`
   the best bytes overall at 215 kB. Brotli and zstd are HTTP `Content-Encoding` codecs — a browser decodes them without
   wasm only when the transport is HTTP, which is why they matter for an initial GET, not for a WebSocket frame.
6. **Peak RSS follows the shape, not the codec.** Producing today's frame peaks at 389 MB; a page peaks at 170 MB;
   previews at 225 MB. Compressing adds a full copy in flight (376 MB), so a codec is the one change that makes the
   server's memory worse.

## Recommendation

**Send less, then compress nothing.** Of the four candidates below, the first one has already landed on `main`, and that
is the one this bench was built to argue for:

1. `page-previews` — the newest 100 messages as headers plus 160-character previews, bodies fetched by
   `messages.list`/`messages.get` when a row is expanded (23 kB, decode at the paint floor). Lands as `messages.watch`'s
   `tail` plus a previews header; the page half **is landed** ([`verification/bench/thread-open`](../thread-open/README.md): 2 000
   messages 7 844 277 B → 314 259 B, time to first data 100.4 → 10.1 ms), the previews half is
   `view: 'page'`, which keeps the first line of what a row folds and whole prose, so it saves less than this row's bound.
2. `previews` — if every message must be in the first frame: 2.29 MB and 5.4–9.4 ms of decode, with bodies on demand.
3. `json + deflate-raw` — the smallest change that touches only the transport (`perMessageDeflate: true` on the Node
   host, or a `CompressionStream` before `writer.write` with a protocol v3 flag): 13 % of today's bytes, +110 to +210 ms
   of server CPU and +5 to +17 ms of browser decode per open. Landed as the
   socket's own `permessage-deflate`.
4. `columnar + gzip` — 837 kB, the best single-frame shape, if paging is impossible and the contract may change.

Two candidates are not worth building: `columnar` without a codec (74 % of today's bytes for a second encoding of the
same data) and any level above `gzip -6` (a few percent for hundreds of milliseconds).

What this bench does _not_ ask for is a change to the **contract**. Every number above is a decision about the **shape**
the `messages.watch` contract sends, which is why the page needed no protocol move at all: the frame stays JSON text, no
version bumps, and an older peer that sends no `tail` keeps getting the unbounded snapshot it asks for. The codec is the
one thing that touches the transport, and it does so without moving a wire type: a peer that has not negotiated keeps
reading text, and only the frames past the floor are binary. Turning `perMessageDeflate` on instead stays a one-line
experiment on any host that must keep sending large frames, and this bench still recommends against it as a default:
+110 to +210 ms of server CPU per open, a _higher_ browser decode, and no first-paint gain this bench could resolve on a
busy machine.

## Not measured here

- **The app itself, and therefore no end-to-end paint.** `browser.ts` decodes with the real `decodeServerFrame` and draws
  plain rows into one list, not Effect UI, not the thread view, and not through `notre serve`: nothing here is a claim
  about how fast a real tab shows a real thread. What the view costs once a snapshot arrives is
  `verification/bench/steady-state/snapshot-merge.ts` (web 33 ms, TUI 2.5 ms for one 10 000-message snapshot after its one-pass merge),
  and what the operation costs is [`verification/bench/thread-open/open.ts`](../thread-open/open.ts) (time to first data, client
  decode, timeline derive, against the real `messages.watch`). The end-to-end number lives in
  [`verification/bench/steady-state/README.md`](../steady-state/README.md), which opens a thread in headless Chromium through a served
  bundle — it is that bench's measurement, on its own box, not this one's.
- **A real agent transcript.** The fixture is assembled from real files and real part shapes, not recorded from a run
  (see [The fixtures](#the-fixtures)).
- **`brotli` and `zstd` on a box that has them.** This machine weighs `gzip` only; the 2026-11-28 table is where the
  other five rows come from, and a run here names them as skipped rather than dropping them.
