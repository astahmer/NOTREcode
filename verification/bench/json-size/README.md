# json-size bench

What sizing one traced answer costs. The tracing `around` contribution annotates every operation span with
`output.bytes` (`plugins/observability/src/json-size.ts`), so a thread page of messages is sized on every
`messages.list` call.

```sh
node --expose-gc verification/bench/json-size/run.ts [--messages 500] [--rounds 200]
```

## 2026-12-19, M4, Node 24.11.1, 500 messages (343 231 bytes of JSON)

| sizer                                                                          | heap one call grows by | time per call |
| ------------------------------------------------------------------------------ | ---------------------- | ------------- |
| before (`entries()` iterators, `Object.entries` pairs, `String(n)` per number) | 2 975 KiB              | 10.6 ms       |
| after (indexed loops, `for…in` own keys, digit count, one ancestor stack)      | 16 KiB                 | 5.7 ms        |
| `JSON.stringify` + `TextEncoder` (for scale)                                   | 336 KiB                | 1–6 ms        |

Times swing with forced GCs; the heap column is the claim. On a scratch serve over a copy of the owner's data, the old
sizer allocated 524 MB of the 2.3 GB a 75 s boot allocated (sampling allocation profile,
`.tmp/serve-memory/2026-12-19/boot-alloc-source.txt`).
